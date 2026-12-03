'use strict';
/**
 * The personal home page ("My Day") for one salesperson, built from the company's
 * shared records. Nothing here is stored: every number is worked out from what is
 * already in the app (clients, quotes, jobs, calendar, samples), the $100 Down list,
 * Realtor Outreach and the Imported import — so the page can never drift from them.
 *
 * Closed business = app quotes marked Accepted / Converted to Job (signed in the app).
 * Imported quotes are not counted as closes (see INCLUDE_JOBBER_CLOSES).
 *
 * Points are a game layer on top of real work (quotes, follow-ups, closes, realtor
 * outreach); they are recalculated from the records each time, so they cannot be gamed
 * by tapping around.
 */
const sync = require('../data/syncStore');
const date = require('../ai/tools/dateService');
const team = require('../team/teamStore');
const taskDone = require('./taskDone');
let quoteShare = null; try { quoteShare = require('../quoteShare'); } catch (e) { /* optional */ }
let jobberStore = null, downStore = null, realtorStore = null;
try { jobberStore = require('../jobber/jobberStore'); } catch (e) { /* optional */ }
try { downStore = require('../downClients/downClientStore'); } catch (e) { /* optional */ }
try { realtorStore = require('../realtors/realtorStore'); } catch (e) { /* optional */ }
let openHouseStore = null;
try { openHouseStore = require('../realtors/openHouseStore'); } catch (e) { /* optional */ }

const POINTS = { quoteCreated: 10, quoteSent: 15, apptDone: 10, followUpSet: 5, contact: 5, closeBase: 100, closePer: 250, closeMax: 400,
  signCall: 10, openHouse: 15, lunchLearn: 50 };   // realtor outreach: calling a yard-sign realtor, visiting an open house, booking a lunch & learn
// Monthly points needed for each level. Each step takes about 1.5x the work of the one before it
// (gaps 250, 500, 750, 1100, 1600), so Legend is an exceptional month, not a normal one.
const LEVELS = [[0, 'Rookie'], [250, 'Apprentice'], [750, 'Pro'], [1500, 'Closer'], [2600, 'All-Star'], [4200, 'Legend']];
const TYPE_LABEL = { ESTIMATE: 'Estimate', MEASUREMENT: 'Measure', INSTALLATION: 'Install', PAINT: 'Paint', FOLLOW_UP: 'Follow-up', SITE_CHECK: 'Site check',
  DELIVERY: 'Delivery', PICKUP: 'Pickup', INTERNAL_TASK: 'Task', MEETING: 'Meeting', NETWORKING: 'Networking', OTHER: 'Appointment' };
const OPEN_QUOTE = { SENT: 1, OPEN: 1, FOLLOW_UP: 1 };
const CONTACT = { 'Phone Call': 1, Voicemail: 1, Email: 1, Text: 1, 'In Person': 1, 'Open House': 1, 'Lunch & Learn': 1 };
const CALL = { 'Phone Call': 1, Voicemail: 1 };
// Every point-earning action that is "reaching out to someone".
const CONTACT_KINDS = { contact: 1, sign_call: 1, open_house: 1, lunch_learn: 1 };

function str(v) { return (v == null ? '' : String(v)).trim(); }
function norm(v) { return str(v).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim(); }
function num(v) { const n = Number(v); return isFinite(n) ? n : 0; }
function money(n) { return Math.round(num(n) * 100) / 100; }
// "Avery", "josh", "Avery Smith" all mean Avery.
function isPerson(value, name) {
  const a = norm(value), b = norm(name); if (!a || !b) return false;
  return a === b || a.split(' ')[0] === b.split(' ')[0];
}
function ymd(v) { return date.toYMD(v); }
function timeOf(iso) {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: date.TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(iso)); } catch (e) { return ''; }
}
function dayName(d) { try { return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long' }).format(new Date(d + 'T12:00:00Z')); } catch (e) { return d; } }
function shortDay(d) { try { return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(d + 'T12:00:00Z')); } catch (e) { return d; } }
function dow(d) { return new Date(d + 'T12:00:00Z').getUTCDay(); }

function safe(fn, dflt) { try { const v = fn(); return v == null ? dflt : v; } catch (e) { return dflt; } }

// ---------------------------------------------------------------------------
// Gather everything once.
// ---------------------------------------------------------------------------
function gather() {
  const clients = safe(function () { return sync.liveRecords('clients'); }, []);
  const byClient = {}; clients.forEach(function (c) { if (c && c.clientId) byClient[c.clientId] = c; });
  const realtorsRaw = realtorStore ? safe(function () { return realtorStore.list({}); }, []) : [];
  return {
    clients: clients, byClient: byClient,
    quotes: safe(function () { return sync.liveRecords('quotes'); }, []),
    jobs: safe(function () { return sync.liveRecords('jobs'); }, []),
    events: safe(function () { return sync.liveRecords('events'); }, []),
    samples: safe(function () { return sync.liveRecords('sampleCheckouts'); }, []),
    jobberQuotes: jobberStore ? safe(function () { return jobberStore.rawList('quotes').map(function (r) { return (r && r.raw) || {}; }); }, []) : [],
    jobberJobs: jobberStore ? safe(function () { return jobberStore.rawList('jobs').map(function (r) { return (r && r.raw) || {}; }); }, []) : [],
    down: downStore ? safe(function () { return downStore.list({}).clients; }, []) : [],
    realtors: Array.isArray(realtorsRaw) ? realtorsRaw : (realtorsRaw.realtors || []),
    openHouses: openHouseStore ? safe(function () { return openHouseStore.list(); }, []) : [],
  };
}
function clientName(D, q) {
  const c = (q && q.clientId && D.byClient[q.clientId]) || (q && q.clientSnapshot) || null;
  const n = c ? str((c.firstName || '') + ' ' + (c.lastName || '')) : '';
  const co = c ? str(c.companyName) : '';
  const shown = co ? (n ? co + ' \u2014 ' + n : co) : n;   // contractors: "Company — Contact"
  return shown || str(q && q.projectName) || 'Client';
}
// Who gets credit for a quote: the salesperson on it, else who created it, else the client's assigned salesperson,
// else (for a signed quote) whoever sent the signed page — so a quote with a blank salesperson is never orphaned.
function senderOfSigned(q) {
  try {
    const tok = q && (q.acceptedToken || q.shareToken); if (!tok) return '';
    const snap = require('../quoteShare').load(tok);
    return str(snap && snap.sender && snap.sender.name);
  } catch (e) { return ''; }
}
function quoteSeller(q, byClient) {
  if (!q) return '';
  const direct = str(q.salesperson) || str(q.createdBy); if (direct) return direct;
  const c = byClient && q.clientId ? byClient[q.clientId] : null;
  const assigned = c ? str(c.assignedSalesperson) : ''; if (assigned) return assigned;
  return (q.status === 'ACCEPTED' || q.status === 'CONVERTED_TO_JOB') ? senderOfSigned(q) : '';
}
// What the customer actually signed for beats the quote's stored total (which can be 0 or stale).
function soldTotal(q) { const a = num(q.acceptedTotal); return money(a > 0 ? a : q.quoteTotal); }

// Imported (API 2025-04-16) sends a salesperson's name as { full } and a client as first/last/company
// name; older mirrored records (and the tests) have plain strings. Read both.
function jobberRep(sp) {
  if (!sp || !sp.name) return '';
  const n = sp.name;
  if (typeof n === 'object') return str(n.full || [n.first, n.last].filter(Boolean).join(' '));
  return str(n);
}
function jobberClientName(c) {
  if (!c) return '';
  if (typeof c.name === 'string' && str(c.name)) return str(c.name);
  if (c.name && typeof c.name === 'object' && c.name.full) return str(c.name.full);
  return str([c.firstName, c.lastName].filter(Boolean).join(' ')) || str(c.companyName);
}

// ---------------------------------------------------------------------------
// Closed deals (app + Imported, de-duplicated)
// ---------------------------------------------------------------------------
const INCLUDE_JOBBER_CLOSES = false;   // flip to true to count Imported approved/converted quotes again
function closedDeals(D) {
  const jobsById = {}; D.jobs.forEach(function (j) { if (j && j.jobId) jobsById[j.jobId] = j; });
  const deals = [], linked = {};
  D.quotes.forEach(function (q) {
    if (!q || (q.status !== 'ACCEPTED' && q.status !== 'CONVERTED_TO_JOB')) return;
    if (q.jobberQuoteId) linked[String(q.jobberQuoteId)] = 1;
    const job = q.convertedJobId ? jobsById[q.convertedJobId] : null;
    const when = q.closedAt || q.acceptedAt || (job && job.createdAt) || q.updatedAt || q.createdAt;
    deals.push({ source: 'app', id: q.quoteId, quoteId: q.quoteId, clientId: q.clientId || null, quoteNo: q.quoteNo || null,
      client: clientName(D, q), total: soldTotal(q), seller: quoteSeller(q, D.byClient), day: ymd(when), at: when });
  });
  // Closed business is what customers sign in the app. Imported approved/converted quotes are NOT
  // counted: they credited salespeople with deals that weren't theirs to close (Oct 2026).
  if (!INCLUDE_JOBBER_CLOSES) return deals;
  const appByJobber = {}; D.clients.forEach(function (c) { if (c && c.jobberClientId) appByJobber[String(c.jobberClientId)] = c; });
  D.jobberQuotes.forEach(function (jq) {
    const st = String(jq.quoteStatus || '').toLowerCase();
    if (st !== 'approved' && st !== 'converted') return;
    if (linked[String(jq.id)]) return;
    const jName = jobberClientName(jq.client);
    const when = jq.transitionedAt || jq.createdAt, total = money(jq.amounts && jq.amounts.total), cn = norm(jName), d = ymd(when);
    // The same deal entered in both systems: same client, same amount, close together → count once.
    const dup = deals.some(function (x) {
      return x.source === 'app' && cn && norm(x.client) === cn && Math.abs(x.total - total) <= Math.max(1, total * 0.01) &&
        Math.abs(date.daysBetweenYMD(x.day, d) || 0) <= 45;
    });
    if (dup) return;
    // Credit: the salesperson on the Imported quote, else whoever the client is assigned to in the app.
    const appClient = jq.client && jq.client.id ? appByJobber[String(jq.client.id)] : null;
    deals.push({ source: 'jobber', id: 'jq_' + jq.id, quoteNo: jq.quoteNumber || null, client: jName || 'Client', clientId: appClient ? appClient.clientId : null,
      total: total, seller: jobberRep(jq.salesperson) || (appClient ? str(appClient.assignedSalesperson) : ''), day: d, at: when });
  });
  return deals;
}
// The latest day each client bought anything: a signed app quote, a job, or a Imported quote approved / job made
// (Imported matched through the client's jobberClientId or a quote's jobberQuoteId). { clientId: 'YYYY-MM-DD' }
// A client counts as having moved forward on a quote when they bought (any quote signed, a job made, or sold in the old system)
// on or after it was written, or up to SOLD_LOOKBACK days before (changed copies and variations written after a sale).
// A sale longer ago than that is a returning client with a new project.
const SOLD_LOOKBACK = Number(process.env.SOLD_LOOKBACK_DAYS || 45);
function boughtAround(soldDay, cid, whenYmd) {
  if (!cid || !soldDay[cid] || !whenYmd) return false;
  return soldDay[cid] >= date.addDays(whenYmd, -SOLD_LOOKBACK);
}
/** A materials-only sale (Cash & Carry, or every room marked "materials only", or a Catalog quote with no labor
 *  lines): nothing to install, so no "schedule the install" for it. q = the quote the job came from. */
function materialsOnlyQuote(q) {
  const sn = q && q.snapshot; if (!sn || typeof sn !== 'object') return false;
  if (sn.cashCarry === true) return true;
  const st = sn.stairs || {}; if (Object.keys(st).some(function (k) { return Number(st[k]) > 0; })) return false;
  const hw = sn.hwStairs || {}; if (Object.keys(hw).some(function (k) { return hw[k] && Number(hw[k].steps) > 0; })) return false;
  const rooms = (Array.isArray(sn.rooms) ? sn.rooms : []).filter(function (r) { return r && r.ftype && r.ftype !== 'undecided' && (r.sfOnly || (Number(r.length) || 0) * (Number(r.width) || 0) > 0); });
  if (rooms.length) return rooms.every(function (r) { return r.sfOnly && !r.sfInstall; });
  const lines = sn.rmImp && Array.isArray(sn.rmImp.lines) ? sn.rmImp.lines.filter(function (l) { return l && Number(l.qty) > 0; }) : [];
  return lines.length > 0 && !lines.some(function (l) { return l.kind === 'labor'; });
}
function jobIsMaterialsOnly(j, quotesById) {
  if (!j) return false; if (j.materialsOnly === true) return true; if (j.materialsOnly === false) return false;   // set by hand on the job card
  const q = (j.sourceQuoteId && quotesById[j.sourceQuoteId]) || null;
  return materialsOnlyQuote(q);
}
function soldDayByClient(D) {
  const out = {};
  function mark(cid, when) { const d = ymd(when); if (cid && d && (!out[cid] || d > out[cid])) out[cid] = d; }
  const byJobberClient = {}, byJobberQuote = {};
  D.clients.forEach(function (c) { if (c && c.clientId && c.jobberClientId) byJobberClient[String(c.jobberClientId)] = c.clientId; });
  D.quotes.forEach(function (q) {
    if (!q || q.deleted) return;
    if (q.jobberQuoteId && q.clientId) byJobberQuote[String(q.jobberQuoteId)] = q.clientId;
    if (q.status === 'ACCEPTED' || q.status === 'CONVERTED_TO_JOB') mark(q.clientId, q.closedAt || q.acceptedAt || q.updatedAt || q.createdAt);
  });
  D.jobs.forEach(function (j) {
    if (!j || j.deleted || j.status === 'CANCELLED') return;
    mark(j.clientId, j.createdAt || j.updatedAt);
  });
  function jobberCid(r) { return (r.id && byJobberQuote[String(r.id)]) || (r.client && r.client.id && byJobberClient[String(r.client.id)]) || null; }
  (D.jobberQuotes || []).forEach(function (jq) {
    const st = String(jq.quoteStatus || '').toLowerCase();
    if (st === 'approved' || st === 'converted') mark(jobberCid(jq), jq.transitionedAt || jq.updatedAt || jq.createdAt);
  });
  (D.jobberJobs || []).forEach(function (jj) { if (jj && jj.client && jj.client.id) mark(byJobberClient[String(jj.client.id)], jj.createdAt || jj.startAt); });
  // A signed page that never got attached to any quote in the app (the customer signed, but nobody linked it) still means the client bought.
  // Pages that ARE attached to a quote are already covered above (and respect "sale undone").
  try {
    if (quoteShare && typeof quoteShare.acceptedSince === 'function') {
      const attached = {};
      D.quotes.forEach(function (q) { if (q && !q.deleted) { if (q.shareToken) attached[q.shareToken] = 1; if (q.acceptedToken) attached[q.acceptedToken] = 1; } });
      const dig = function (v) { return String(v || '').replace(/\D/g, '').slice(-10); };
      const byPhone = {}, byEmail = {};
      D.clients.forEach(function (c) { if (!c || !c.clientId || c.deleted) return; const ph = dig(c.phone); if (ph.length === 10) byPhone[ph] = c.clientId; const em = str(c.email).toLowerCase(); if (em) byEmail[em] = c.clientId; });
      const live = {}; D.clients.forEach(function (c) { if (c && c.clientId && !c.deleted) live[c.clientId] = 1; });
      quoteShare.acceptedSince('').forEach(function (sn) {
        if (!sn || !sn.accepted || attached[sn.token]) return;
        const cid = (sn.clientId && live[sn.clientId] && sn.clientId) || byPhone[dig(sn.phone)] || byEmail[str(sn.email).toLowerCase()] || null;
        if (cid) mark(cid, sn.accepted.at);
      });
    }
  } catch (e) { /* best effort: the quote and job records above still decide */ }
  return out;
}
function sum(list) { return { count: list.length, total: money(list.reduce(function (s, d) { return s + d.total; }, 0)) }; }
function within(list, p) { return list.filter(function (d) { return d.day && date.inRange(d.day, p.start, p.end); }); }

// ---------------------------------------------------------------------------
// Point-earning actions for one person: [{ day, pts, kind, label }]
// ---------------------------------------------------------------------------
function actions(D, name, deals) {
  const out = [];
  function add(when, pts, kind, label, who, ref) { const d = ymd(when); if (d) out.push({ day: d, pts: pts, kind: kind, label: label, who: who || null, ref: ref || null }); }
  D.quotes.forEach(function (q) {
    if (!q || !isPerson(quoteSeller(q, D.byClient), name)) return;
    const cn = clientName(D, q);
    if (q.createdAt) add(q.createdAt, POINTS.quoteCreated, 'quote_created', 'Quote #' + (q.quoteNo || '') + ' for ' + cn, cn);
    if (q.sentAt) add(q.sentAt, POINTS.quoteSent, 'quote_sent', 'Sent quote #' + (q.quoteNo || '') + ' to ' + cn, cn);
  });
  deals.forEach(function (d) {
    if (!isPerson(d.seller, name)) return;
    add(d.at || d.day, Math.min(POINTS.closeMax, POINTS.closeBase + Math.round(d.total / POINTS.closePer)), 'closed', 'Closed ' + d.client, d.client);
  });
  D.events.forEach(function (ev) {
    if (!ev || !isPerson(ev.assignedTo, name)) return;
    const who = ev.clientId && D.byClient[ev.clientId] ? clientName(D, { clientId: ev.clientId }) : null;
    if (ev.status === 'COMPLETED') add(ev.completedAt || ev.startDateTime, POINTS.apptDone, 'appt_done', (TYPE_LABEL[ev.eventType] || 'Appointment') + ' done' + (who ? ' with ' + who : ''), who);
    if (ev.eventType === 'FOLLOW_UP' && ev.createdAt) add(ev.createdAt, POINTS.followUpSet, 'followup_set', 'Follow-up booked' + (who ? ' with ' + who : ''), who);
  });
  // Realtor outreach. Open houses can be logged two ways (the Open House Visits list, or an
  // "Open House" entry on a realtor); one visit logged both ways on the same day counts once.
  const ohDays = {};
  (D.openHouses || []).forEach(function (v) {
    if (!v || !v.createdAt || !isPerson(v.createdBy, name)) return;
    ohDays[ymd(v.createdAt)] = 1;
    add(v.createdAt, POINTS.openHouse, 'open_house', 'Open house visit' + (v.address ? ' \u2014 ' + str(v.address) : ''), str(v.address) || 'Open house');
  });
  D.realtors.forEach(function (r) {
    const fromSign = Array.isArray(r.listings) && r.listings.length > 0;   // we found this realtor on a yard sign
    const rn = str(r.name), team1 = str(r.agency) || rn;
    (r.activities || []).forEach(function (a) {
      if (!a || !CONTACT[a.type] || !isPerson(a.createdBy, name)) return;
      if (a.type === 'Lunch & Learn') add(a.createdAt, POINTS.lunchLearn, 'lunch_learn', 'Lunch & learn booked with ' + team1, rn, r.id);
      else if (a.type === 'Open House') { if (!ohDays[ymd(a.createdAt)]) add(a.createdAt, POINTS.openHouse, 'open_house', 'Open house with realtor ' + rn, rn); }
      else if (CALL[a.type] && fromSign) add(a.createdAt, POINTS.signCall, 'sign_call', 'Called yard-sign realtor ' + rn, rn, r.id);
      else add(a.createdAt, POINTS.contact, 'contact', a.type + ' with realtor ' + rn, rn);
    });
  });
  D.down.forEach(function (c) {
    (c.activities || []).forEach(function (a) {
      if (a && CONTACT[a.type] && isPerson(a.createdBy, name)) add(a.createdAt, POINTS.contact, 'contact', a.type + ' with ' + str(c.name), str(c.name));
    });
  });
  return out;
}
function points(list, p) { return list.filter(function (a) { return date.inRange(a.day, p.start, p.end); }).reduce(function (s, a) { return s + a.pts; }, 0); }

// Workdays in a row (Sundays don't break it) with at least one point-earning action.
function streak(acts, today) {
  const days = {}; acts.forEach(function (a) { days[a.day] = 1; });
  let d = today, n = 0, guard = 0;
  if (!days[d]) d = date.addDays(d, -1);                             // today isn't over yet: count from the last day
  while (guard++ < 400) {
    if (dow(d) === 0 && !days[d]) { d = date.addDays(d, -1); continue; }
    if (!days[d]) break;
    n++; d = date.addDays(d, -1);
  }
  return n;
}
function level(pts) {
  let i = 0; while (i + 1 < LEVELS.length && pts >= LEVELS[i + 1][0]) i++;
  const next = LEVELS[i + 1];
  return { number: i + 1, name: LEVELS[i][1], points: pts, floor: LEVELS[i][0], next: next ? next[0] : null, nextName: next ? next[1] : null };
}

// ---------------------------------------------------------------------------
// Commission potential: every quote this person has SENT, summed by the day it went out.
// Each sent quote carries its commission (rate from the margin sold, paid on the pre-tax
// job total) worked out by the app at the time; quotes sent before that existed have none.
// Declined / expired quotes no longer count toward what could still be earned.
// ---------------------------------------------------------------------------
const OUT_QUOTE = { DECLINED: 1, EXPIRED: 1 };
function sentQuotes(D, name) {
  const out = [];
  D.quotes.forEach(function (q) {
    if (!q || !isPerson(quoteSeller(q, D.byClient), name)) return;
    const sent = q.sentAt || (q.sharedAt ? new Date(Number(q.sharedAt)).toISOString() : null);
    if (!sent || OUT_QUOTE[q.status]) return;
    if (q.replacedBy && q.status !== 'ACCEPTED' && q.status !== 'CONVERTED_TO_JOB') return;   // a changed copy was sent instead: count that one, not both
    const c = q.commission || null;
    out.push({ quoteId: q.quoteId, clientId: q.clientId || null, quoteNo: q.quoteNo || null, client: clientName(D, q), day: ymd(sent), at: sent,
      total: money(q.quoteTotal), status: q.status || '', sold: q.status === 'ACCEPTED' || q.status === 'CONVERTED_TO_JOB',
      base: c ? money(c.base) : null, rate: c ? num(c.rate) : null, marginSold: c ? num(c.marginSold) : null, amount: c ? money(c.amount) : null,
      upTo: !!(c && c.upTo), option: c ? str(c.optionName) : '', known: !!c,
      views: (quoteShare && q.shareToken) ? safe(function () { return quoteShare.viewText(quoteShare.viewsOf(q.shareToken)); }, '') : '' });
  });
  return out;
}
function commSum(list, p) {
  const rows = list.filter(function (x) { return x.day && date.inRange(x.day, p.start, p.end); });
  // "Potential" is what can still be earned: quotes the customer hasn't signed yet. Signed ones are sold (the commission is earned, not potential) and are shown separately.
  const known = rows.filter(function (x) { return x.known && !x.sold; }), soldRows = rows.filter(function (x) { return x.sold; }), soldKnown = soldRows.filter(function (x) { return x.known; });
  return { count: rows.length, openCount: rows.length - soldRows.length, soldCount: soldRows.length,
    potential: money(known.reduce(function (s, x) { return s + x.amount; }, 0)), sales: money(known.reduce(function (s, x) { return s + x.base; }, 0)),
    soldCommission: money(soldKnown.reduce(function (s, x) { return s + x.amount; }, 0)),
    unknown: rows.length - soldRows.length - known.length, upTo: known.some(function (x) { return x.upTo; }), start: p.start, end: p.end,
    rows: rows.slice().sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); }).slice(0, 50) };
}
// Commission EARNED: deals this person sold (signed) in the period, with the commission worked out when signed and whether it has been paid.
// Commission PAID year to date: what Payroll approved for them in this calendar year's pay periods (plus older "commission paid" ticks).
function earnedRows(name) {
  let rows = []; try { rows = require('../closedDeals').list(name); } catch (e) { rows = []; }
  let pm = {}; try { pm = require('../payroll').salesPaidMap(); } catch (e) { pm = {}; }
  return rows.map(function (r) {
    const pay = pm[r.quoteId] || null;
    return { quoteId: r.quoteId, clientId: r.clientId, quoteNo: r.quoteNo, client: r.client, project: r.project, day: r.closedAt, stage: r.stage,
      amount: r.commission ? r.commission.amount : null, rate: r.commission ? r.commission.rate : null, base: r.commission ? r.commission.base : null, margin: r.margin,
      known: !!r.commission, paidAt: r.commissionPaidAt || '', paidAmount: pay && pay.amount != null ? money(pay.amount) : (r.commissionPaidAt && r.commission ? r.commission.amount : null),
      paidYear: pay && pay.periodKey ? +String(pay.periodKey).slice(0, 4) : (r.commissionPaidAt ? +String(r.commissionPaidAt).slice(0, 4) : null) };
  });
}
function earnedSum(rows, p) {
  const inP = rows.filter(function (x) { return x.day && date.inRange(x.day, p.start, p.end); });
  const known = inP.filter(function (x) { return x.known; });
  return { count: inP.length, earned: money(known.reduce(function (s, x) { return s + x.amount; }, 0)),
    paid: money(inP.reduce(function (s, x) { return s + (x.paidAt ? num(x.paidAmount) : 0); }, 0)), unknown: inP.length - known.length,
    start: p.start, end: p.end, rows: inP.slice().sort(function (a, b) { return String(b.day).localeCompare(String(a.day)); }).slice(0, 50) };
}
function paidYTD(rows, today) {
  const year = +String(today).slice(0, 4);
  const paid = rows.filter(function (x) { return x.paidAt && x.paidYear === year; }).sort(function (a, b) { return String(b.paidAt).localeCompare(String(a.paidAt)); });
  const owed = rows.filter(function (x) { return x.stage === 'invoice_paid' && x.known; });
  return { year: year, total: money(paid.reduce(function (s, x) { return s + num(x.paidAmount); }, 0)), count: paid.length, rows: paid.slice(0, 50),
    owed: money(owed.reduce(function (s, x) { return s + x.amount; }, 0)), owedCount: owed.length };
}
function commissionBlock(D, name, P, opts) {
  const list = sentQuotes(D, name);
  const out = { today: commSum(list, P.today), week: commSum(list, P.week), month: commSum(list, P.month), custom: null,
    recent: list.slice().sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); }).slice(0, 10) };
  const er = earnedRows(name);
  out.earned = { today: earnedSum(er, P.today), week: earnedSum(er, P.week), month: earnedSum(er, P.month), custom: null };
  out.paidYTD = paidYTD(er, date.todayYMD());
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (opts && re.test(opts.commFrom || '') && re.test(opts.commTo || '')) {
    const a = opts.commFrom <= opts.commTo ? opts.commFrom : opts.commTo, b = opts.commFrom <= opts.commTo ? opts.commTo : opts.commFrom;
    out.custom = commSum(list, { start: a, end: b });
    out.customRows = list.filter(function (x) { return x.day && date.inRange(x.day, a, b); }).sort(function (x, y) { return String(y.at).localeCompare(String(x.at)); }).slice(0, 50);
    out.earned.custom = earnedSum(er, { start: a, end: b });
  }
  return out;
}


// ---------------------------------------------------------------------------
// Trophy case: every badge each person has ever earned, worked out from the dated
// records (so it goes back to the start and can't drift). Each badge earned is worth
// BADGE_POINTS, counted on the day it was reached. Weekly = Sunday 12 AM - Saturday
// 11:59 PM; monthly = calendar month; "Top of the board" is only awarded once the
// month is over (the lead can change until then); "On fire" once per 5-day streak.
// ---------------------------------------------------------------------------
const BADGE_POINTS = 50;
const BADGE_DEFS = [
  { id: 'first_close', emoji: '🎯', title: 'First close', per: 'month', need: 1, m: 'closeCount' },
  { id: 'hat_trick', emoji: '🎩', title: 'Hat trick', per: 'week', need: 3, m: 'closeCount' },
  { id: 'ten_k_week', emoji: '💰', title: '$10K week', per: 'week', need: 10000, m: 'closeTotal' },
  { id: 'quote_machine', emoji: '⚡', title: 'Quote machine', per: 'week', need: 10, m: 'quotes' },
  { id: 'follow_up_pro', emoji: '📞', title: 'Follow-up pro', per: 'week', need: 15, m: 'followUps' },
  { id: 'on_fire', emoji: '🔥', title: 'On fire', per: 'streak', need: 5 },
  { id: 'big_month', emoji: '🏆', title: '$50K month', per: 'month', need: 50000, m: 'closeTotal' },
  { id: 'sign_caller', emoji: '🪧', title: 'Sign caller', per: 'week', need: 10, m: 'signRealtors' },
  { id: 'open_house_regular', emoji: '🏡', title: 'Open house regular', per: 'week', need: 2, m: 'openHouses' },
  { id: 'lunch_learn', emoji: '🥪', title: 'Lunch & learn', per: 'month', need: 1, m: 'lunch' },
  { id: 'top_dog', emoji: '👑', title: 'Top of the board', per: 'month', top: true },
];
function weekStart(d) { return date.addDays(d, -dow(d)); }
function periodKey(d, per) { return per === 'week' ? weekStart(d) : d.slice(0, 7) + '-01'; }
function monthEnd(m) { let d = m; while (date.addDays(d, 1).slice(0, 7) === m.slice(0, 7)) d = date.addDays(d, 1); return d; }
function periodLabel(per, key, day) {
  try {
    if (per === 'week') return 'Week of ' + new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(key + 'T12:00:00Z'));
    if (per === 'month') return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(new Date(key + 'T12:00:00Z'));
    return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(day + 'T12:00:00Z'));
  } catch (e) { return key; }
}
// How much one record adds to a badge's measure (null = nothing).
function contributes(m, ev) {
  if (m === 'closeCount') return ev.kind === 'close' ? 1 : null;
  if (m === 'closeTotal') return ev.kind === 'close' ? ev.amount : null;
  if (m === 'quotes') return ev.kind === 'quote_created' ? 1 : null;
  if (m === 'followUps') return (ev.kind === 'quote_sent' || CONTACT_KINDS[ev.kind] || ev.kind === 'followup_set' || ev.kind === 'appt_done') ? 1 : null;
  if (m === 'signRealtors') return ev.kind === 'sign_call' ? 'set' : null;
  if (m === 'openHouses') return ev.kind === 'open_house' ? 1 : null;
  if (m === 'lunch') return ev.kind === 'lunch_learn' ? 1 : null;
  return null;
}
// Months that are over, and who led the team in closed business in each (ties all count).
function topOfBoard(deals, staff, today) {
  const byMonth = {};
  deals.forEach(function (d) {
    if (!d.day) return;
    const m = d.day.slice(0, 7) + '-01'; if (monthEnd(m) >= today) return;
    staff.forEach(function (e) { if (isPerson(d.seller, e.name)) { byMonth[m] = byMonth[m] || {}; byMonth[m][e.id] = (byMonth[m][e.id] || 0) + d.total; } });
  });
  const out = {};
  Object.keys(byMonth).forEach(function (m) {
    const t = byMonth[m], best = Math.max.apply(null, Object.keys(t).map(function (k) { return t[k]; }));
    if (best > 0) out[m] = Object.keys(t).filter(function (k) { return t[k] === best; });
  });
  return out;
}
function badgeHistory(empId, name, deals, acts, tops, today) {
  const evs = deals.filter(function (d) { return d.day && isPerson(d.seller, name); }).map(function (d) { return { day: d.day, kind: 'close', amount: d.total }; })
    .concat(acts.filter(function (a) { return a.kind !== 'badge'; })).filter(function (e) { return e.day && e.day <= today; })
    .sort(function (a, b) { return a.day < b.day ? -1 : a.day > b.day ? 1 : 0; });
  const won = [];
  function award(def, key, day) { won.push({ id: def.id, emoji: def.emoji, title: def.title, per: def.per, key: key, day: day, label: periodLabel(def.per, key, day) }); }
  BADGE_DEFS.forEach(function (def) {
    if (def.top) {
      Object.keys(tops).forEach(function (m) { if (tops[m].indexOf(empId) >= 0) award(def, m, monthEnd(m)); });
      return;
    }
    if (def.per === 'streak') {
      const days = {}; acts.forEach(function (a) { if (a.kind !== 'badge' && a.day <= today) days[a.day] = 1; });
      const list = Object.keys(days).sort(); if (!list.length) return;
      let d = list[0], run = 0, guard = 0;
      while (d <= today && guard++ < 3000) {
        if (days[d]) { run++; if (run === def.need) award(def, d, d); }
        else if (dow(d) !== 0 && d !== today) run = 0;                 // Sundays don't break a streak; today isn't over yet
        d = date.addDays(d, 1);
      }
      return;
    }
    const acc = {}, sets = {}, done = {};
    evs.forEach(function (ev) {
      const c = contributes(def.m, ev); if (c == null) return;
      const k = periodKey(ev.day, def.per); if (done[k]) return;
      if (c === 'set') { sets[k] = sets[k] || {}; sets[k][ev.ref || ev.who || ev.label] = 1; acc[k] = Object.keys(sets[k]).length; }
      else acc[k] = (acc[k] || 0) + c;
      if (acc[k] >= def.need) { done[k] = 1; award(def, k, ev.day); }
    });
  });
  return won.sort(function (a, b) { return a.day < b.day ? 1 : a.day > b.day ? -1 : 0; });
}
function badgeActs(hist) {
  return hist.map(function (h) { return { day: h.day, pts: BADGE_POINTS, kind: 'badge', label: h.emoji + ' ' + h.title + ' badge earned', who: null }; });
}
function trophySummary(hist) {
  const counts = BADGE_DEFS.map(function (def) {
    const mine = hist.filter(function (h) { return h.id === def.id; });
    return { id: def.id, emoji: def.emoji, title: def.title, per: def.per, count: mine.length, last: mine.length ? mine[0].label : null };
  });
  return { total: hist.length, points: hist.length * BADGE_POINTS, counts: counts, history: hist };
}
// Everyone's actions + trophies, worked out once per request.
function teamContext(D, deals, today) {
  const staff = team.list(), tops = topOfBoard(deals, staff, today), byId = {};
  staff.forEach(function (e) {
    const base = actions(D, e.name, deals), hist = badgeHistory(e.id, e.name, deals, base, tops, today);
    byId[e.id] = { emp: e, base: base, hist: hist, acts: base.concat(badgeActs(hist)) };
  });
  return { staff: staff, tops: tops, byId: byId };
}
/** The Trophy Room: every team member's badges, most decorated first. */
function trophyRoom() {
  const D = gather(), today = date.todayYMD(), deals = closedDeals(D), ctx = teamContext(D, deals, today);
  return {
    badgePoints: BADGE_POINTS,
    badges: BADGE_DEFS.map(function (b) { return { id: b.id, emoji: b.emoji, title: b.title, per: b.per }; }),
    team: ctx.staff.map(function (e) { return Object.assign({ id: e.id, name: e.name }, trophySummary(ctx.byId[e.id].hist)); })
      .sort(function (a, b) { return b.total - a.total || String(a.name).localeCompare(String(b.name)); }),
    generatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
function build(employee, opts) {
  const name = employee.name;
  const D = gather();
  const today = date.todayYMD();
  const P = { today: date.resolvePeriod('today'), week: date.resolvePeriod('this_week'), lastWeek: date.resolvePeriod('last_week'),
    month: date.resolvePeriod('this_month'), lastMonth: date.resolvePeriod('last_month') };
  // "Yesterday" = the last working day (Monday looks back to Saturday).
  let yday = date.addDays(today, -1); if (dow(yday) === 0) yday = date.addDays(yday, -1);
  const PY = { start: yday, end: yday };

  const deals = closedDeals(D);
  const mine = deals.filter(function (d) { return isPerson(d.seller, name); });
  const closed = {
    today: sum(within(mine, P.today)), week: sum(within(mine, P.week)), lastWeek: sum(within(mine, P.lastWeek)),
    month: sum(within(mine, P.month)), lastMonth: sum(within(mine, P.lastMonth)),
    recent: within(mine, { start: date.addDays(today, -30), end: today }).sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); }).slice(0, 8)
      .map(function (d) { return { client: d.client, total: d.total, day: d.day, quoteNo: d.quoteNo, quoteId: d.quoteId || null, clientId: d.clientId || null, source: d.source }; }),
  };

  const ctx = teamContext(D, deals, today);
  const own = ctx.byId[employee.id] || (function () {
    const base = actions(D, name, deals), hist = badgeHistory(employee.id, name, deals, base, ctx.tops, today);
    return { base: base, hist: hist, acts: base.concat(badgeActs(hist)) };
  })();
  const acts = own.acts;                                   // includes BADGE_POINTS for every badge earned
  const level0 = level(points(acts, P.month));
  const game = { pointsToday: points(acts, P.today), pointsWeek: points(acts, P.week), pointsMonth: level0.points, level: level0, streak: streak(own.base, today) };

  // ---- yesterday ----
  const yActs = acts.filter(function (a) { return a.day === yday; });
  const people = {}; yActs.forEach(function (a) { if (a.who) people[a.who] = 1; });
  const yesterday = {
    day: yday, label: yday === date.addDays(today, -1) ? 'Yesterday' : dayName(yday),
    quotesCreated: yActs.filter(function (a) { return a.kind === 'quote_created'; }).length,
    quotesSent: yActs.filter(function (a) { return a.kind === 'quote_sent'; }).length,
    appointments: yActs.filter(function (a) { return a.kind === 'appt_done'; }).length,
    contacts: yActs.filter(function (a) { return CONTACT_KINDS[a.kind]; }).length,
    closed: sum(within(mine, PY)),
    people: Object.keys(people).slice(0, 12), points: yActs.reduce(function (s, a) { return s + a.pts; }, 0),
    feed: yActs.slice(0, 12).map(function (a) { return { label: a.label, pts: a.pts, kind: a.kind }; }),
  };

  // ---- agenda: today + the next 6 days ----
  const horizon = date.addDays(today, 6);
  const myEvents = D.events.filter(function (ev) {
    return ev && (isPerson(ev.assignedTo, name) || (Array.isArray(ev.alsoAttending) && ev.alsoAttending.some(function (n) { return isPerson(n, name); }))) && ev.status !== 'CANCELLED' && ev.startDateTime;
  }).map(function (ev) {
    const c = ev.clientId && D.byClient[ev.clientId];
    return { eventId: ev.eventId, day: ymd(ev.startDateTime), time: ev.allDay ? 'All day' : timeOf(ev.startDateTime), at: ev.startDateTime,
      type: TYPE_LABEL[ev.eventType] || 'Appointment', kind: ev.eventType || 'OTHER', title: str(ev.title) || (TYPE_LABEL[ev.eventType] || 'Appointment'),
      client: c ? clientName(D, { clientId: ev.clientId }) : null, clientId: ev.clientId || null, location: str(ev.location) || (c ? str(c.propertyAddress) : ''),
      done: ev.status === 'COMPLETED' };
  }).sort(function (a, b) { return String(a.at).localeCompare(String(b.at)); });
  const agenda = {
    today: myEvents.filter(function (e) { return e.day === today; }),
    week: [],
  };
  for (let i = 1; i <= 6; i++) {
    const d = date.addDays(today, i), list = myEvents.filter(function (e) { return e.day === d; });
    if (list.length) agenda.week.push({ day: d, label: i === 1 ? 'Tomorrow' : dayName(d), short: shortDay(d), events: list });
  }

  // ---- to-do list (follow-ups that move deals forward) ----
  const tasks = [];
  // overdue follow-ups / tasks on the calendar
  myEvents.forEach(function (e) {
    if (!e.done && e.day < today && (e.kind === 'FOLLOW_UP' || e.kind === 'INTERNAL_TASK')) {
      tasks.push({ kind: 'event', key: 'event:' + e.eventId, snooze: 0, urgency: 3, title: (e.kind === 'FOLLOW_UP' ? 'Follow up' : e.title) + (e.client ? ' with ' + e.client : ''),
        detail: 'Was due ' + shortDay(e.day), pts: POINTS.apptDone, link: { type: 'event', id: e.eventId } });
    }
  });
  const futureFollow = {}; D.events.forEach(function (ev) { if (ev && ev.quoteId && ev.status !== 'CANCELLED' && ymd(ev.startDateTime) >= today) futureFollow[ev.quoteId] = 1; });
  const soldDay = soldDayByClient(D);
  // Follow-ups are per CLIENT: a client sent several quotes (options) gets one follow-up, not one per quote.
  const futureClient = {}; D.events.forEach(function (ev) { if (ev && ev.clientId && !ev.quoteId && ev.status !== 'CANCELLED' && ev.eventType === 'FOLLOW_UP' && ymd(ev.startDateTime) >= today) futureClient[ev.clientId] = 1; });
  const fuGroups = {}, fuOrder = [];
  D.quotes.forEach(function (q) {
    if (!q || !isPerson(quoteSeller(q, D.byClient), name)) return;
    const cn = clientName(D, q), amt = money(q.quoteTotal);
    // A client who bought (another quote signed, a job made, or sold in the old system) on or after this quote was written is sold:
    // no "follow up" on the leftover quote. A sale from before this quote doesn't count — that's a returning client.
    const sold = boughtAround(soldDay, q.clientId, ymd(q.createdAt || q.sentAt || q.updatedAt));
    if (OPEN_QUOTE[q.status] && !futureFollow[q.quoteId] && !(q.clientId && futureClient[q.clientId]) && !q.replacedBy && !sold) {
      const since = ymd(q.sentAt || q.updatedAt || q.createdAt), days = date.daysBetweenYMD(since, today);
      const qv = (quoteShare && q.shareToken) ? safe(function () { return quoteShare.viewsOf(q.shareToken); }, null) : null;
      const hot = !!(qv && !qv.accepted && qv.views >= 2 && qv.viewedAt && Date.now() - Date.parse(qv.viewedAt) < 48 * 3600 * 1000);
      const gk = q.clientId || ('q:' + q.quoteId);
      const g = fuGroups[gk] || (fuGroups[gk] = { cid: q.clientId || null, cn: cn, list: [] }); if (g.list.length === 0) fuOrder.push(gk);
      g.list.push({ q: q, amt: amt, days: days, qv: qv, hot: hot });
    }
    if (q.status === 'ACCEPTED' && !q.convertedJobId) tasks.push({ kind: 'convert', key: 'convert:' + q.quoteId, snooze: 0, urgency: 2, amount: amt, title: 'Turn ' + cn + '’s accepted quote into a job',
      detail: 'Quote #' + (q.quoteNo || '') + ' is accepted — schedule the install', pts: 0, link: { type: 'client', id: q.clientId || null, quoteId: q.quoteId } });
  });
  fuOrder.forEach(function (gk) {
    const g = fuGroups[gk], L = g.list.slice().sort(function (a, b) { return (a.days == null ? 1e9 : a.days) - (b.days == null ? 1e9 : b.days); });   // newest first
    const many = L.length > 1, newest = L[0], hotOnes = L.filter(function (x) { return x.hot; });
    const nos = L.map(function (x) { return x.q.quoteNo; }).filter(Boolean);
    const qText = many ? L.length + ' quotes (#' + nos.join(', #') + ')' : 'Quote #' + (newest.q.quoteNo || '');
    const top = Math.max.apply(null, L.map(function (x) { return x.amt || 0; }));
    const opened = L.filter(function (x) { return x.qv && x.qv.views > 0; }).sort(function (a, b) { return String(b.qv.viewedAt || '').localeCompare(String(a.qv.viewedAt || '')); })[0];
    const vt = opened ? ' · ' + quoteShare.viewText(opened.qv) + (many ? ' (#' + opened.q.quoteNo + ')' : '') : (L.some(function (x) { return x.qv; }) ? ' · Not opened yet' : '');
    const ids = L.map(function (x) { return x.q.quoteId; }).sort();
    const link = { type: 'client', id: g.cid, quoteId: newest.q.quoteId };
    if (hotOnes.length) {
      const views = hotOnes.reduce(function (s2, x) { return s2 + x.qv.views; }, 0);
      tasks.push({ kind: 'quote', key: 'quote-hot:' + (many ? g.cid + ':' : '') + (many ? ids.join('+') : newest.q.quoteId) + ':' + views, snooze: 0, urgency: 3, amount: top,
        title: g.cn + ' is looking at ' + (many ? 'their quotes' : 'the quote') + ' — call now', detail: qText + ' · ' + quoteShare.viewText(hotOnes[0].qv) + (many ? ' (#' + hotOnes[0].q.quoteNo + ')' : ''),
        pts: POINTS.quoteSent, link: link });
      return;
    }
    const days = newest.days;   // follow up from the latest quote sent (a new option yesterday means not yet)
    if (days == null || days < 3) return;
    tasks.push({ kind: 'quote', key: many ? 'quotes:' + (g.cid || '') + ':' + ids.join('+') : 'quote:' + newest.q.quoteId, snooze: 4, urgency: days >= 10 ? 3 : 2, amount: top,
      title: 'Follow up on ' + g.cn + '’s quote' + (many ? 's' : ''), detail: qText + (newest.q.sentAt ? ' · sent ' : ' · last touched ') + days + ' days ago' + vt + (many ? ' · biggest option' : ''),
      pts: POINTS.quoteSent, link: link, quoteIds: ids });
  });
  // An install already on the calendar for this job (matched by job, by its quote, or — when the client has only this one job waiting — by client) means it is scheduled,
  // whatever the job's own status says: putting an install on the calendar has not always updated the job.
  const booked = installBooked(D.events, D.jobs);
  const qById = {}; D.quotes.forEach(function (q) { if (q && q.quoteId) qById[q.quoteId] = q; });
  D.jobs.forEach(function (j) {
    if (j && j.status === 'UNSCHEDULED' && jobIsMaterialsOnly(j, qById)) return;   // materials only: nothing to install
    if (j && j.status === 'UNSCHEDULED' && booked(j)) return;
    if (j && j.status === 'UNSCHEDULED' && jobMovedOn(j)) return;   // already has an install date, or the work was finished / invoiced / paid: nothing left to schedule
    if (j && j.status === 'UNSCHEDULED' && isPerson(j.salesperson, name)) {
      const cn = clientName(D, { clientId: j.clientId });
      tasks.push({ kind: 'job', key: 'job:' + j.jobId, snooze: 0, urgency: 2, amount: money(j.jobTotal), title: 'Schedule the install for ' + cn, detail: 'Job #' + (j.jobNo || '') + ' has no install date yet', pts: 0,
        link: { type: 'client', id: j.clientId || null, jobId: j.jobId } });
    }
  });
  // Billing follow-through (CFO plan #9): a finished job with no final invoice, and an invoice due a payment reminder. The job's
  // salesperson gets it; one with nobody on it goes to the admins. Nothing is sent from here — the task opens the job / invoice.
  try {
    const BL = require('../receivables/billing').forHome();
    const mine = function (sp) { return sp ? isPerson(sp, name) : employee.role === 'admin'; };
    BL.ready.jobs.forEach(function (x) {
      if (!mine(x.salesperson) || x.cancelledInvoice) return;   // a job whose invoice was cancelled is left to the admins on To bill
      tasks.push({ kind: 'invoice', key: 'invoice:' + x.jobId, snooze: 1, urgency: x.daysSince >= 3 ? 3 : 2, amount: money(x.total), title: 'Send the final invoice for ' + (x.client || 'Job #' + x.jobNo),
        detail: 'Job #' + x.jobNo + ' was finished ' + (x.daysSince === 0 ? 'today' : x.daysSince === 1 ? 'yesterday' : x.daysSince + ' days ago') + ' and has no invoice yet', pts: 0,
        link: { type: 'jobinvoice', id: x.jobId } });
    });
    BL.reminders.reminders.forEach(function (x) {
      if (!mine(x.salesperson)) return;
      tasks.push({ kind: 'reminder', key: 'reminder:' + x.invoiceId + ':' + x.stage, snooze: 2, urgency: x.stage >= 30 ? 3 : 2, amount: money(x.balance), title: 'Payment reminder for ' + (x.client || x.number),
        detail: x.number + ' is ' + x.daysPastDue + ' days past due (' + x.stage + '-day reminder)', pts: POINTS.contact, link: { type: 'reminder', id: x.invoiceId } });
    });
    (BL.paid && BL.paid.invoices || []).forEach(function (x) {
      if (!mine(x.salesperson)) return;
      tasks.push({ kind: 'paidcopy', key: 'paidcopy:' + x.invoiceId, snooze: 2, urgency: 1, amount: money(x.total), title: 'Send ' + (x.client || x.number) + ' their paid-in-full invoice',
        detail: x.number + ' was paid in full ' + (x.daysSince === 0 ? 'today' : x.daysSince === 1 ? 'yesterday' : x.daysSince + ' days ago') + ' · the text thanks them and asks for a Google review', pts: POINTS.contact,
        link: { type: 'invoice', id: x.invoiceId } });
    });
  } catch (e) { /* receivables unreadable: the rest of Home still shows */ }
  D.down.forEach(function (c) {
    if (!c || c.isPaid || !isPerson(c.salesperson, name)) return;
    if (c.status === 'Collect Now') tasks.push({ kind: 'collect', key: 'collect:' + c.id, snooze: 3, urgency: 3, amount: money(c.balance), title: 'Collect from ' + str(c.name),
      detail: 'The home sold. Balance due', pts: POINTS.contact, link: { type: 'down', id: c.id } });
  });
  const checks = D.down.filter(function (c) { return c && !c.isPaid && c.needsCheck && (employee.role === 'admin' || isPerson(c.salesperson, name)); });   // admins see every home waiting on a check
  if (checks.length) tasks.push({ kind: 'zillow', key: 'zillow', snooze: 1, urgency: 1, title: 'Check ' + checks.length + ' Zillow listing' + (checks.length === 1 ? '' : 's'), detail: '$100 Down clients waiting on a home sale', pts: 0, link: { type: 'down' } });
  // realtors in an outreach strategy are on the Today's Outreach card instead (one reminder, not two)
  let covered = {}; try { covered = require('../outreach/outreachStore').coveredRealtors(); } catch (e) { covered = {}; }
  D.realtors.forEach(function (r) {
    if (!r || !r.nextFollowUpAt || ymd(r.nextFollowUpAt) > today || covered[r.id]) return;
    const acts2 = (r.activities || []).filter(function (a) { return a && a.createdBy; });
    const owner = str(r.assignedTo) || (acts2.length ? acts2[acts2.length - 1].createdBy : null);   // an explicit assignment wins over whoever logged the last activity
    if (owner ? !isPerson(owner, name) : employee.role !== 'admin') return;   // unowned realtors go to the admin
    tasks.push({ kind: 'realtor', key: 'realtor:' + r.id, snooze: 2, urgency: ymd(r.nextFollowUpAt) < today ? 2 : 1, title: 'Follow up with realtor ' + str(r.name), detail: str(r.agency) || 'Realtor Outreach',
      pts: POINTS.contact, link: { type: 'realtor', id: r.id } });
  });
  D.samples.forEach(function (s) {
    if (!s || s.status !== 'checked_out' || !s.expectedReturnAt || s.expectedReturnAt >= today || !isPerson(s.checkedOutBy, name)) return;
    tasks.push({ kind: 'sample', key: 'sample:' + (s.checkoutId || s.id || str(s.clientName)), snooze: 2, urgency: 1, title: 'Get samples back from ' + (str(s.clientName) || 'a client'), detail: 'Due back ' + shortDay(s.expectedReturnAt), pts: 0, link: { type: 'samples' } });
  });
  tasks.sort(function (a, b) { return b.urgency - a.urgency || (b.amount || 0) - (a.amount || 0); });
  // anything the person ticked Done stays off their list (for the days it was snoozed, or until the thing it is about changes)
  const doneMarks = taskDone.forEmployee(employee.id);
  const todo = tasks.filter(function (t) { return !t.key || !taskDone.hides(doneMarks[t.key], today); });

  // ---- leaderboard ----
  const board = team.list().map(function (e) {
    const theirs = deals.filter(function (d) { return isPerson(d.seller, e.name); });
    const theirActs = ctx.byId[e.id].acts;
    return { id: e.id, name: e.name, me: e.id === employee.id,
      week: Object.assign(sum(within(theirs, P.week)), { points: points(theirActs, P.week) }),
      month: Object.assign(sum(within(theirs, P.month)), { points: points(theirActs, P.month) }) };
  });

  // ---- badges ----
  const weekActs = acts.filter(function (a) { return date.inRange(a.day, P.week.start, P.week.end); });
  const followUps = weekActs.filter(function (a) { return a.kind === 'quote_sent' || CONTACT_KINDS[a.kind] || a.kind === 'followup_set' || a.kind === 'appt_done'; }).length;
  const signRealtors = {}; weekActs.forEach(function (a) { if (a.kind === 'sign_call') signRealtors[a.ref] = 1; });   // different realtors, not repeat calls
  const openHousesWeek = weekActs.filter(function (a) { return a.kind === 'open_house'; }).length;
  const lunchMonth = acts.filter(function (a) { return a.kind === 'lunch_learn' && date.inRange(a.day, P.month.start, P.month.end); }).length;
  const quotesWeek = weekActs.filter(function (a) { return a.kind === 'quote_created'; }).length;
  const topMonth = board.slice().sort(function (a, b) { return b.month.total - a.month.total; })[0];
  function badge(id, emoji, title, desc, have, need, money1, last) {
    const b = { id: id, emoji: emoji, title: title, desc: desc, earned: have >= need, progress: Math.min(1, need ? have / need : 0), have: have, need: need, money: !!money1 };
    if (last != null) b.lastWeek = { have: last, earned: last >= need };   // weekly badges reset Sunday; show how last week went
    return b;
  }
  const badges = [
    badge('first_close', '🎯', 'First close', 'Close a deal this month', closed.month.count, 1),
    badge('hat_trick', '🎩', 'Hat trick', 'Close 3 deals in one week', closed.week.count, 3, false, closed.lastWeek.count),
    badge('ten_k_week', '💰', '$10K week', 'Close $10,000 in one week', closed.week.total, 10000, true, closed.lastWeek.total),
    badge('quote_machine', '⚡', 'Quote machine', 'Write 10 quotes in one week', quotesWeek, 10),
    badge('follow_up_pro', '📞', 'Follow-up pro', '15 follow-ups in one week (quotes sent, calls, visits)', followUps, 15),
    badge('on_fire', '🔥', 'On fire', 'A 5-day streak', game.streak, 5),
    badge('big_month', '🏆', '$50K month', 'Close $50,000 in one month', closed.month.total, 50000, true),
    badge('sign_caller', '🪧', 'Sign caller', 'Call 10 different realtors from yard signs in one week', Object.keys(signRealtors).length, 10),
    badge('open_house_regular', '🏡', 'Open house regular', 'Visit 2 open houses in one week', openHousesWeek, 2),
    badge('lunch_learn', '🥪', 'Lunch & learn', 'Book a lunch & learn with a realty team this month', lunchMonth, 1),
    { id: 'top_dog', emoji: '👑', title: 'Top of the board', desc: 'Lead the team in closed business this month', earned: !!(topMonth && topMonth.id === employee.id && topMonth.month.total > 0), progress: topMonth && topMonth.month.total ? Math.min(1, closed.month.total / topMonth.month.total) : 0 },
  ];

  const jobberCount = D.jobberQuotes.length;
  return {
    employee: employee, today: today, todayLabel: date.niceDate(today), generatedAt: new Date().toISOString(),
    goal: { monthly: employee.goalMonthly || null, lastMonth: closed.lastMonth.total },
    commission: commissionBlock(D, name, P, opts),
    stockAlerts: (employee.role === 'admin') ? safe(function () { return require('../stock').alerts(); }, []) : [],   // admins: material that is running low / all assigned / out
    closed: closed, game: game, yesterday: yesterday, agenda: agenda, tasks: todo.slice(0, 12), taskCount: todo.length,
    leaderboard: board, badges: badges, trophies: trophySummary(own.hist), badgePoints: BADGE_POINTS,
    sources: { jobberQuotes: jobberCount, appQuotes: D.quotes.length },
  };
}

/**
 * Is an install on the calendar for this job? Matched by the job, by its quote, or (when the client has only this one job waiting)
 * by the client. Booked or already done both count: putting an install on the calendar has not always updated the job's own status.
 * Returns a test function for jobs.
 */
/** A job whose status still says UNSCHEDULED although it has an install date, was completed, or has been invoiced or paid: the status just was not updated. */
function jobMovedOn(j) { return !!(j && (j.scheduledStart || j.completedAt || j.invoicedAt || j.invoiceSentAt || j.invoiceToken || j.groupInvoiceToken || j.arInvoiceId || j.paidAt)); }
function installBooked(events, jobs) {
  const byJob = {}, byQuote = {}, byClient = {}, waiting = {};
  (events || []).forEach(function (ev) {
    if (!ev || ev.deleted || ev.eventType !== 'INSTALLATION' || ev.status === 'CANCELLED' || ev.status === 'NO_SHOW') return;
    if (ev.jobId) byJob[ev.jobId] = 1; if (ev.quoteId) byQuote[ev.quoteId] = 1; if (ev.clientId) byClient[ev.clientId] = 1;
  });
  (jobs || []).forEach(function (j) { if (j && !j.deleted && j.status === 'UNSCHEDULED' && j.clientId) waiting[j.clientId] = (waiting[j.clientId] || 0) + 1; });
  return function (j) {
    if (!j) return false;
    return !!(byJob[j.jobId] || (j.sourceQuoteId && byQuote[j.sourceQuoteId]) || (j.clientId && byClient[j.clientId] && waiting[j.clientId] === 1));
  };
}
module.exports = { installBooked, build: build, trophyRoom: trophyRoom, _internal: { installBooked: installBooked, badgeHistory: badgeHistory, topOfBoard: topOfBoard, BADGE_POINTS: BADGE_POINTS, soldTotal: soldTotal, jobberRep: jobberRep, jobberClientName: jobberClientName, isPerson: isPerson, closedDeals: closedDeals, streak: streak, level: level, LEVELS: LEVELS, POINTS: POINTS, gather: gather, clientName: clientName, quoteSeller: quoteSeller, soldDayByClient: soldDayByClient, jobIsMaterialsOnly: jobIsMaterialsOnly, materialsOnlyQuote: materialsOnlyQuote, boughtAround: boughtAround, SOLD_LOOKBACK: SOLD_LOOKBACK, norm: norm } };
