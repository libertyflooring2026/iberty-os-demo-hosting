'use strict';
/**
 * Team performance — the numbers a business operator runs the company by.
 *
 * Nothing here is stored except the owner's targets: every figure is worked out from the shared
 * records already in the app (clients, quotes, jobs, calendar, samples, realtor + $100 Down activity,
 * Imported import), so this page can never drift from them.
 *
 *   build({ period })  ->  one response with a "view" for the whole team and one per salesperson:
 *     results      closed sales, average ticket, margin / gross profit, commission cost, discounting
 *     conversion   win rate, sent-quote close rate, sales cycle, quote engagement (views)
 *     activity     quotes written / sent, appointments, show rate, follow-ups, outreach contacts
 *     funnel       leads -> appointment -> quote -> sent -> sold, speed to appointment / quote
 *     sources      where the business comes from (leads, sales, close rate, ticket)
 *     pipeline     open quotes, aging, weighted value, coverage of the goal, quotes with no next step
 *     pace         this month against the goal, projection, what it takes per day to hit it
 *     mix          flooring type by square footage and (allocated) revenue
 *   plus company-only: install operations, receivables (invoiced / unpaid / days to pay), 12-month and
 *   12-week trends, a scorecard against the owner's targets and plain-language coaching call-outs.
 *
 * First contact = the day the client was added to the app, so every speed measure runs from that day. A lead who never
 * answers can be marked "Couldn't reach" on the client: those are counted on their own instead of dragging conversion down.
 * Lost quotes carry the reason picked when they were marked Declined / Expired (older ones show "No reason given").
 * Known gap (shown on the page): margin is only known for quotes saved after commission tracking began.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const sync = require('../data/syncStore');
const date = require('../ai/tools/dateService');
const team = require('../team/teamStore');
const home = require('../home/homeService')._internal;
let quoteShare = null; try { quoteShare = require('../quoteShare'); } catch (e) { /* optional */ }

const TARGETS_FILE = process.env.PERFORMANCE_TARGETS_FILE || path.join(path.dirname(config.ai.dataDir), 'performance_targets.json');
// Call-outs (and the clients in them) marked Done: { items: { '<kind>:<id>': { at, by } }, cards: { '<card key>': { at, by } } }
// Quotes marked "don't count" (old clients filled in when the office moved to the app): kept out of open quotes, win / close rates and the
// pipeline. Kept apart from the quotes themselves so the sync never undoes it. A signed quote is never left out (it is a real sale).
const EXCLUDE_FILE = process.env.PERFORMANCE_EXCLUDE_FILE || path.join(path.dirname(config.ai.dataDir), 'performance_not_counted.json');
function readExcluded() { try { const d = JSON.parse(fs.readFileSync(EXCLUDE_FILE, 'utf8')); return (d && d.quotes) || {}; } catch (e) { return {}; } }
function writeExcluded(q) { fs.mkdirSync(path.dirname(EXCLUDE_FILE), { recursive: true }); fs.writeFileSync(EXCLUDE_FILE + '.tmp', JSON.stringify({ quotes: q })); fs.renameSync(EXCLUDE_FILE + '.tmp', EXCLUDE_FILE); }
const DISMISS_FILE = process.env.PERFORMANCE_DISMISS_FILE || path.join(path.dirname(config.ai.dataDir), 'performance_dismissed.json');
const DEFAULT_TARGETS = {
  winRate: 35,              // % of decided quotes that are won
  sentCloseRate: 30,        // % of quotes sent that end up sold
  marginTarget: 42,         // average margin on closed deals, %
  marginFloor: 38,          // below this a deal needs the owner's approval
  maxDiscount: 5,           // average discount given, %
  pipelineCoverage: 3,      // open weighted pipeline as a multiple of what is still needed for the goal
  quotesSentPerWeek: 8,     // per salesperson
  apptsPerWeek: 6,          // estimates + measures completed, per salesperson
  staleQuoteDays: 7,        // a sent quote older than this with no next step is "stale"
  quoteWithinDays: 2,       // days from creating a quote to sending it
  daysToAppt: 3,            // new lead -> first appointment
  maxNoShow: 10,            // % of appointments
  unscheduledJobDays: 5,    // sold job still without an install date
  arDays: 30,               // invoiced but unpaid longer than this is late
  quoteViewRate: 70,        // % of sent quotes the customer opened
};
const TARGET_LABEL = {
  winRate: ['Win rate (won ÷ decided)', '%'], sentCloseRate: ['Close rate (clients quoted)', '%'], marginTarget: ['Average margin', '%'],
  marginFloor: ['Margin floor (needs approval below)', '%'], maxDiscount: ['Average discount (max)', '%'], pipelineCoverage: ['Pipeline coverage of the goal', '×'],
  quotesSentPerWeek: ['Quotes sent per rep per week', ''], apptsPerWeek: ['Appointments done per rep per week', ''], staleQuoteDays: ['Quote is stale after (days, no next step)', 'days'],
  quoteWithinDays: ['Send a quote within (days)', 'days'], daysToAppt: ['New lead to first appointment (days)', 'days'], maxNoShow: ['No-show rate (max)', '%'],
  unscheduledJobDays: ['Sold job needs an install date within (days)', 'days'], arDays: ['Invoice should be paid within (days)', 'days'], quoteViewRate: ['Sent quotes opened by the customer', '%'],
};
function readJson(file, dflt) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; } }
function targets() {
  const saved = readJson(TARGETS_FILE, {}), out = {};
  Object.keys(DEFAULT_TARGETS).forEach(function (k) { const v = Number(saved[k]); out[k] = (isFinite(v) && v >= 0 && saved[k] !== '' && saved[k] != null) ? v : DEFAULT_TARGETS[k]; });
  return out;
}
function saveTargets(body) {
  const cur = targets(), out = {};
  Object.keys(DEFAULT_TARGETS).forEach(function (k) {
    if (body && body[k] != null && body[k] !== '') { const v = Number(body[k]); out[k] = (isFinite(v) && v >= 0 && v <= 100000) ? v : cur[k]; } else out[k] = cur[k];
  });
  try { fs.mkdirSync(path.dirname(TARGETS_FILE), { recursive: true }); fs.writeFileSync(TARGETS_FILE + '.tmp', JSON.stringify(out)); fs.renameSync(TARGETS_FILE + '.tmp', TARGETS_FILE); } catch (e) { /* best effort */ }
  return out;
}

// ---------------------------------------------------------------- small helpers
function str(v) { return (v == null ? '' : String(v)).trim(); }
function num(v) { const n = Number(v); return isFinite(n) ? n : 0; }
function r2(n) { return Math.round(num(n) * 100) / 100; }
function r1(n) { return Math.round(num(n) * 10) / 10; }
function sum(a) { return a.reduce(function (s, x) { return s + num(x); }, 0); }
function median(a) { a = a.filter(function (x) { return x != null && isFinite(x); }).sort(function (x, y) { return x - y; }); if (!a.length) return null; const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; }
function pct(a, b) { return b > 0 ? r1(a / b * 100) : null; }
function ymd(v) { return v ? date.toYMD(v) : null; }
/** Where a new lead stands when they never had an appointment (null if they did). Picked reasons win; otherwise what we can tell from the record. */
const NO_REASON = 'No reason yet';
function noApptKind(c) {
  if (c.firstApptAt) return null;
  if (c.hasSale) return 'Bought without an appointment';
  if (c.unreached) return 'Never answered';
  if (c.noApptReason) return c.noApptReason;
  if (c.hasQuote) return 'Quoted without an appointment';
  return NO_REASON;
}
function days(a, b) { const n = date.daysBetweenYMD(a, b); return n == null || !isFinite(n) ? null : n; }
function inP(day, P) { return !!day && (!P.start || (day >= P.start && day <= P.end)); }
function dow(d) { return new Date(d + 'T12:00:00Z').getUTCDay(); }
function msDays(a, b) { const x = Date.parse(a), y = Date.parse(b); return (isFinite(x) && isFinite(y)) ? (y - x) / 86400000 : null; }

// ---------------------------------------------------------------- periods
const PERIOD_LABELS = [['this_week', 'This week'], ['last_week', 'Last week'], ['this_month', 'This month'], ['last_month', 'Last month'], ['this_quarter', 'This quarter'],
  ['last_quarter', 'Last quarter'], ['this_year', 'This year'], ['last_30_days', 'Last 30 days'], ['last_90_days', 'Last 90 days'], ['last_12_months', 'Last 12 months'], ['all', 'All time']];
function monthStart(ymdv) { return ymdv.slice(0, 8) + '01'; }
function shiftMonths(ymdv, n) { let y = +ymdv.slice(0, 4), m = +ymdv.slice(5, 7) - 1 + n; y += Math.floor(m / 12); m = ((m % 12) + 12) % 12; return y + '-' + (m + 1 < 10 ? '0' : '') + (m + 1) + '-' + ymdv.slice(8, 10); }
function monthEnd(ymdv) { const y = +ymdv.slice(0, 4), m = +ymdv.slice(5, 7); const last = new Date(Date.UTC(y, m, 0)).getUTCDate(); return ymdv.slice(0, 8) + (last < 10 ? '0' : '') + last; }
function quarterStart(t) { const m = +t.slice(5, 7); const q0 = Math.floor((m - 1) / 3) * 3 + 1; return t.slice(0, 5) + (q0 < 10 ? '0' : '') + q0 + '-01'; }
function resolvePeriod(key, today) {
  key = String(key || 'this_month');
  if (!PERIOD_LABELS.some(function (p) { return p[0] === key; })) key = 'this_month';
  const label = (PERIOD_LABELS.filter(function (p) { return p[0] === key; })[0] || [key, key])[1];
  let P, prev;
  const t = today;
  if (key === 'this_quarter' || key === 'last_quarter') {
    let s = quarterStart(t); if (key === 'last_quarter') s = shiftMonths(s, -3);
    P = { start: s, end: monthEnd(shiftMonths(s, 2)) };
  } else if (key === 'last_12_months') P = { start: shiftMonths(monthStart(t), -11), end: t };
  else { const p = date.resolvePeriod(key); P = { start: p.start, end: p.end }; }
  P.key = key; P.label = label;
  P.inProgress = !!(P.end && P.end > t);
  const effEnd = P.end && P.end > t ? t : P.end;
  if (!P.start) { prev = null; } else {
    const len = days(P.start, effEnd) + 1;
    if (key === 'this_week' || key === 'last_week') { const s = date.addDays(P.start, -7); prev = { start: s, end: date.addDays(s, len - 1) }; }
    else if (key === 'this_month' || key === 'last_month') { const s = shiftMonths(P.start, -1); prev = { start: s, end: (function () { const e = date.addDays(s, len - 1), me = monthEnd(s); return e > me ? me : e; })() }; }
    else if (key === 'this_quarter' || key === 'last_quarter') { const s = shiftMonths(P.start, -3); prev = { start: s, end: (function () { const e = date.addDays(s, len - 1), me = monthEnd(shiftMonths(s, 2)); return e > me ? me : e; })() }; }
    else if (key === 'this_year') { const s = (+P.start.slice(0, 4) - 1) + P.start.slice(4); prev = { start: s, end: date.addDays(s, len - 1) }; }
    else { const e = date.addDays(P.start, -1); prev = { start: date.addDays(e, -(len - 1)), end: e }; }
  }
  P.prev = prev; P.effEnd = effEnd; P.days = P.start ? days(P.start, effEnd) + 1 : null;
  return P;
}

// ---------------------------------------------------------------- facts (everything, enriched, once)
const WON = { ACCEPTED: 1, CONVERTED_TO_JOB: 1 }, LOST = { DECLINED: 1, EXPIRED: 1 }, OPEN = { SENT: 1, OPEN: 1, FOLLOW_UP: 1 };
const SALES_APPT = { ESTIMATE: 1, MEASUREMENT: 1 };
const CONTACT = { 'Phone Call': 1, Voicemail: 1, Email: 1, Text: 1, 'In Person': 1, 'Open House': 1, 'Lunch & Learn': 1 };


/**
 * A "new lead" is someone who first got in touch in the period — not every client record with a recent date. The date on a client is the day the record
 * was made, so these are left out of the lead counts (they are still clients, with their quotes and sales counted everywhere else):
 *   - customers brought in from a customer file or from the catalog (the day they were imported says nothing about when they first called)
 *   - quick-quote placeholders that were never given a name
 *   - a pile of records made within minutes of each other (an import or a first-time load that was not marked as one)
 */
const BURST_N = 8, BURST_MS = 5 * 60 * 1000;
function markNotLeads(list) {
  list.forEach(function (o) {
    const c = o.c;
    if (c.importedFrom || c.importBatch) o.notLead = 'import';
    else if (c.unassigned) o.notLead = 'placeholder';
    else if (str(c.rmCustomerId) && !str(c.assignedSalesperson) && !str(c.referralType)) o.notLead = 'rollmaster';   // made from a Catalog customer, never given a rep or a source
  });
  const t = list.filter(function (o) { return !o.notLead; }).map(function (o) { return { o: o, t: Date.parse(o.createdAt) }; }).filter(function (x) { return isFinite(x.t); }).sort(function (a, b) { return a.t - b.t; });
  // records made one after another, each within a few minutes of the last, form a batch: a batch of BURST_N or more is an import
  let from = 0;
  for (let i = 1; i <= t.length; i++) {
    if (i === t.length || t[i].t - t[i - 1].t > BURST_MS) {
      if (i - from >= BURST_N) for (let k = from; k < i; k++) t[k].o.notLead = 'bulk';
      from = i;
    }
  }
}

function facts() {
  const D = home.gather();
  const today = date.todayYMD();
  const staff = team.list();
  function canon(name) {
    const n = str(name); if (!n) return 'Unassigned';
    for (let i = 0; i < staff.length; i++) if (home.isPerson(n, staff[i].name)) return staff[i].name;
    return n;
  }
  const quotesById = {}; D.quotes.forEach(function (q) { if (q && q.quoteId) quotesById[q.quoteId] = q; });
  const views = {};
  function viewsOf(q) {
    if (!quoteShare || !q.shareToken) return null;
    if (!(q.quoteId in views)) { try { views[q.quoteId] = quoteShare.viewsOf(q.shareToken); } catch (e) { views[q.quoteId] = null; } }
    return views[q.quoteId];
  }
  const clients = {}, clientList = [];
  D.clients.forEach(function (c) {
    if (!c || !c.clientId) return;
    const o = { c: c, id: c.clientId, createdDay: ymd(c.createdAt), createdAt: c.createdAt, source: str(c.referralType) || 'Unknown', customerType: str(c.customerType) || 'Unknown',
      repRaw: str(c.assignedSalesperson), rep: null, unreachableFlag: !!c.unreachable, noApptReason: str(c.noApptReason), noApptNote: str(c.noApptNote), unreached: false, firstApptDay: null, firstApptAt: null, firstQuoteAt: null, firstSentAt: null, hasQuote: false, hasSale: false, saleTotal: 0 };
    clients[c.clientId] = o; clientList.push(o);
  });
  markNotLeads(clientList);

  const quotes = [], notCounted = [], EX = readExcluded();
  // A client who bought (any of their quotes signed, a job made, or sold in the old system) on or after a quote was written has moved
  // forward: the other quotes sent with it (other offerings) are not open any more. Same rule as the Home follow-ups.
  // A sale from before the quote doesn't count: that is a returning client with a new project.
  const soldDay = home.soldDayByClient(D);
  D.quotes.forEach(function (q) {
    if (!q || !q.quoteId) return;
    const sentAt = q.sentAt || (q.sharedAt ? new Date(Number(q.sharedAt)).toISOString() : null);
    const status = q.status || 'DRAFT';
    const won = !!WON[status], lost = !!LOST[status];
    const e = { q: q, id: q.quoteId, no: q.quoteNo || '', rep: canon(home.quoteSeller(q, D.byClient)), clientId: q.clientId || null, status: status,
      total: r2(won && Number(q.acceptedTotal) > 0 ? q.acceptedTotal : q.quoteTotal), createdAt: q.createdAt || null, createdDay: ymd(q.createdAt), sentAt: sentAt, sentDay: ymd(sentAt),
      closeDay: won ? ymd(q.closedAt || q.acceptedAt || q.updatedAt || q.createdAt) : null, lostDay: lost ? ymd(q.updatedAt) : null,
      won: won, lost: lost, lostReason: str(q.lostReason), lostNote: str(q.lostNote), open: !!OPEN[status] && !q.replacedBy && !home.boughtAround(soldDay, q.clientId, ymd(q.createdAt || sentAt || q.updatedAt)), draft: status === 'DRAFT' && !q.replacedBy && !home.boughtAround(soldDay, q.clientId, ymd(q.createdAt || q.updatedAt)), comm: q.commission || null, disc: num(q.snapshot && q.snapshot.disc),
      view: viewsOf(q), client: home.clientName(D, q) };
    if (!won && EX[q.quoteId]) { e.excl = EX[q.quoteId]; notCounted.push(e); return; }   // marked "don't count": in no number, only on its own list
    quotes.push(e);
    const co = clients[q.clientId];
    if (co) {
      co.hasQuote = true;
      if (q.createdAt && (!co.firstQuoteAt || q.createdAt < co.firstQuoteAt)) co.firstQuoteAt = q.createdAt;
      if (sentAt && (!co.firstSentAt || sentAt < co.firstSentAt)) co.firstSentAt = sentAt;
      if (won) { co.hasSale = true; co.saleTotal += e.total; }
      if (!co.repQuote) co.repQuote = e.rep;
    }
  });
  const qById = {}; quotes.forEach(function (e) { qById[e.id] = e; });

  // appointments
  const events = [];
  D.events.forEach(function (ev) {
    if (!ev || !ev.startDateTime) return;
    const e = { ev: ev, type: ev.eventType || 'OTHER', status: ev.status || 'SCHEDULED', day: ymd(ev.startDateTime), start: ev.startDateTime, rep: canon(ev.assignedTo), clientId: ev.clientId || null,
      quoteId: ev.quoteId || null, jobId: ev.jobId || null, crew: str(ev.crewName || ev.crewId), cancelled: ev.status === 'CANCELLED' };
    events.push(e);
    const co = clients[ev.clientId];
    if (co && SALES_APPT[e.type] && !e.cancelled && (!co.firstApptAt || e.start < co.firstApptAt)) { co.firstApptAt = e.start; co.firstApptDay = e.day; }
  });
  clientList.forEach(function (co) {
    co.rep = co.repRaw ? canon(co.repRaw) : (co.repQuote || 'Unassigned');
    co.unreached = co.unreachableFlag && !co.hasQuote && !co.firstApptAt;   // marked unreachable and nothing happened since: if they ever answer, they count as reached again
  });

  // closed deals (app + Imported, de-duplicated by the home page's own rules), enriched
  const deals = home.closedDeals(D).map(function (d) {
    const q = d.quoteId ? qById[d.quoteId] : null, co = d.clientId ? clients[d.clientId] : null;
    const comm = q && q.comm && num(q.comm.base) > 0 ? q.comm : null;
    const x = { id: d.id, source: d.source, quoteId: d.quoteId || null, clientId: d.clientId || null, client: d.client, no: d.quoteNo, total: d.total, day: d.day, at: d.at,
      rep: canon(d.seller), q: q, comm: comm, base: comm ? num(comm.base) : null, ms: comm ? num(comm.marginSold) : null,
      gp: comm ? r2(num(comm.base) * num(comm.marginSold) / 100) : null, commAmt: comm && comm.amount != null && comm.amount !== '' && isFinite(Number(comm.amount)) ? r2(comm.amount) : null, approved: !!(comm && comm.approvedBy),
      disc: q ? q.disc : null, leadSource: co ? co.source : (q && clients[q.clientId] ? clients[q.clientId].source : 'Unknown'), customerType: co ? co.customerType : 'Unknown' };
    return x;
  });
  actualMargins(deals);

  const jobs = D.jobs.filter(function (j) { return j && j.jobId; }).map(function (j) {
    return { j: j, id: j.jobId, status: j.status || 'UNSCHEDULED', total: r2(j.jobTotal), createdDay: ymd(j.createdAt), schedDay: ymd(j.scheduledStart), completedDay: ymd(j.completedAt),
      invoicedDay: ymd(j.invoicedAt), paidDay: ymd(j.paidAt), rep: canon(j.salesperson), clientId: j.clientId, sourceQuoteId: j.sourceQuoteId, jobNo: j.jobNo };
  });

  // outreach contacts logged (realtors + $100 Down)
  const contacts = [];
  function addContacts(list) { (list || []).forEach(function (r) { (r.activities || []).forEach(function (a) { if (a && CONTACT[a.type] && a.createdAt) contacts.push({ day: ymd(a.createdAt), rep: canon(a.createdBy) }); }); }); }
  addContacts(D.realtors); addContacts(D.down);
  (D.openHouses || []).forEach(function (v) { if (v && v.createdAt) contacts.push({ day: ymd(v.createdAt), rep: canon(v.createdBy) }); });

  const apptDays = {};   // client -> sorted days of their (non-cancelled) estimate / measure appointments
  events.forEach(function (e) { if (e.clientId && e.day && SALES_APPT[e.type] && !e.cancelled) (apptDays[e.clientId] = apptDays[e.clientId] || []).push(e.day); });
  Object.keys(apptDays).forEach(function (k) { apptDays[k].sort(); });
  return { D: D, today: today, soldDay: soldDay, apptDays: apptDays, staff: staff, canon: canon, clients: clients, clientList: clientList, quotes: quotes, notCounted: notCounted, qById: qById, events: events, deals: deals, jobs: jobs, contacts: contacts };
}

// ---------------------------------------------------------------- period metrics (rep == null -> whole team)
function metrics(F, P, rep, T) {
  const R = function (x) { return rep == null || x.rep === rep; };
  // For one rep, "bought" means bought from that rep (not a sale another rep made, before or after).
  // A job made for that rep counts too (a job can be made without a signed quote, e.g. a deposit paid).
  const repDeals = {}, repJobs = {};
  if (rep != null) {
    F.deals.forEach(function (d) { if (d.rep === rep && d.clientId) (repDeals[d.clientId] = repDeals[d.clientId] || []).push(d); });
    F.jobs.forEach(function (j) { if (j.rep === rep && j.clientId && !j.j.deleted && j.status !== 'CANCELLED') (repJobs[j.clientId] = repJobs[j.clientId] || []).push(j); });
  }
  const saleOf = function (cid, fromDay) {
    if (rep == null) { const c = F.clients[cid]; return c && c.hasSale ? { sold: true, total: c.saleTotal } : { sold: false, total: 0 }; }
    const on = function (day) { return !fromDay || (day || '') >= fromDay; };
    const dl = (repDeals[cid] || []).filter(function (d) { return on(d.day); });
    if (dl.length) return { sold: true, total: r2(sum(dl.map(function (d) { return d.total; }))) };
    const jl = (repJobs[cid] || []).filter(function (j) { return on(j.createdDay); });
    return { sold: jl.length > 0, total: r2(sum(jl.map(function (j) { return j.total; }))) };
  };
  const deals = F.deals.filter(function (d) { return R(d) && inP(d.day, P); });
  const known = deals.filter(function (d) { return d.comm; });
  const revenue = r2(sum(deals.map(function (d) { return d.total; })));
  const tickets = deals.map(function (d) { return d.total; }).filter(function (t) { return t > 0; });
  const base = sum(known.map(function (d) { return d.base; })), gp = r2(sum(known.map(function (d) { return d.gp; })));
  const commission = r2(sum(known.map(function (d) { return d.commAmt; })));
  const discDeals = deals.filter(function (d) { return d.disc != null; });
  const created = F.quotes.filter(function (e) { return R(e) && inP(e.createdDay, P); });
  const sent = F.quotes.filter(function (e) { return R(e) && inP(e.sentDay, P); });
  const wonQ = F.quotes.filter(function (e) { return R(e) && e.won && inP(e.closeDay, P); });
  const lostQ = F.quotes.filter(function (e) { return R(e) && e.lost && inP(e.lostDay, P); });
  const sentWon = sent.filter(function (e) { return e.won; });
  const withLink = sent.filter(function (e) { return e.view !== null && e.q.shareToken; });
  const viewed = withLink.filter(function (e) { return e.view && e.view.views > 0; });
  const cycle = deals.filter(function (d) { return d.q && d.q.sentAt; }).map(function (d) { return days(d.q.sentDay, d.day); }).filter(function (x) { return x != null && x >= 0; });
  const toClose = deals.filter(function (d) { return d.q && d.q.createdDay; }).map(function (d) { return days(d.q.createdDay, d.day); }).filter(function (x) { return x != null && x >= 0; });
  // appointment -> sold: from the client's first estimate/measure appointment (on or before the day it sold) to the day it sold
  const apptToSold = deals.map(function (d) {
    const list = d.clientId && F.apptDays[d.clientId]; if (!list || !list.length || !d.day) return null;
    const first = list.filter(function (x) { return x <= d.day; })[0]; return first ? days(first, d.day) : null;
  }).filter(function (x) { return x != null && x >= 0; });
  const sendLag = sent.map(function (e) { return e.createdDay && e.sentDay ? days(e.createdDay, e.sentDay) : null; }).filter(function (x) { return x != null && x >= 0; });

  const appts = F.events.filter(function (e) { return R(e) && SALES_APPT[e.type] && inP(e.day, P); });
  const apptDone = appts.filter(function (e) { return e.status === 'COMPLETED'; }), apptNo = appts.filter(function (e) { return e.status === 'NO_SHOW'; });
  const apptCancel = appts.filter(function (e) { return e.cancelled; });
  const apptClients = {}; apptDone.forEach(function (e) { if (e.clientId) apptClients[e.clientId] = 1; });
  const apptClientIds = Object.keys(apptClients);
  const apptQuoted = apptClientIds.filter(function (id) { return F.clients[id] && F.clients[id].hasQuote; });
  const apptFirst = {}; apptDone.forEach(function (e) { if (e.clientId && (!apptFirst[e.clientId] || e.day < apptFirst[e.clientId])) apptFirst[e.clientId] = e.day; });
  const apptSale = {}; apptClientIds.forEach(function (id) { apptSale[id] = rep == null ? saleOf(id) : saleOf(id, apptFirst[id]); });
  const apptSold = apptClientIds.filter(function (id) { return F.clients[id] && apptSale[id].sold; });
  const fuDone = F.events.filter(function (e) { return R(e) && e.type === 'FOLLOW_UP' && e.status === 'COMPLETED' && inP(e.day, P); }).length;
  const fuOverdueList = F.events.filter(function (e) { return R(e) && e.type === 'FOLLOW_UP' && e.status !== 'COMPLETED' && !e.cancelled && e.day < F.today; }), fuOverdue = fuOverdueList.length;
  const contactN = F.contacts.filter(function (c) { return R(c) && inP(c.day, P); }).length;

  const leads = F.clientList.filter(function (c) { return R(c) && !c.notLead && inP(c.createdDay, P); });
  const leadsSkipped = F.clientList.filter(function (c) { return R(c) && c.notLead && inP(c.createdDay, P); }).length;
  const toAppt = leads.filter(function (c) { return c.firstApptAt; }).map(function (c) { return msDays(c.createdAt, c.firstApptAt); }).filter(function (x) { return x != null && x >= -0.5; }).map(function (x) { return Math.max(0, x); });
  const toQuote = leads.filter(function (c) { return c.firstQuoteAt; }).map(function (c) { return msDays(c.createdAt, c.firstQuoteAt); }).filter(function (x) { return x != null && x >= -0.5; }).map(function (x) { return Math.max(0, x); });
  const toSent = leads.filter(function (c) { return c.firstSentAt; }).map(function (c) { return msDays(c.createdAt, c.firstSentAt); }).filter(function (x) { return x != null && x >= -0.5; }).map(function (x) { return Math.max(0, x); });

  const decided = wonQ.length + lostQ.length;
  // ---- close rates PER CLIENT: one client is often sent several quotes (different options). They count once, and
  // they count as sold when they bought any of them (or a job was made / it sold in the old system) on or after those quotes were written.
  const ck = function (e) { return e.clientId || ('q:' + e.id); };
  const soldSince = function (cid, day) { return rep == null ? !!(F.soldDay[cid] && F.soldDay[cid] >= (day || '')) : saleOf(cid, day || '').sold; };
  const sentBy = {};
  sent.forEach(function (e) { const k = ck(e), g = sentBy[k] || (sentBy[k] = { key: k, clientId: e.clientId || null, client: e.client, quotes: [], first: e.createdDay || e.sentDay, offer: 0 }); g.quotes.push(e); if ((e.createdDay || e.sentDay) < g.first) g.first = e.createdDay || e.sentDay; if (e.total > g.offer) g.offer = e.total; });
  const sentClients = Object.keys(sentBy).map(function (k) {
    const g = sentBy[k];
    g.sold = g.quotes.some(function (e) { return e.won; }) || (g.clientId ? soldSince(g.clientId, g.first) : false);
    const dl = g.clientId ? F.deals.filter(function (d) { return d.clientId === g.clientId && d.day >= g.first && (rep == null || d.rep === rep); }) : [];
    g.soldAmt = g.sold ? r2(dl.length ? sum(dl.map(function (d) { return d.total; })) : sum(g.quotes.filter(function (e) { return e.won; }).map(function (e) { return e.total; }))) : 0;
    return g;
  });
  const sentSold = sentClients.filter(function (g) { return g.sold; });
  // win rate: clients who bought in the period ÷ (those + clients whose quotes were all turned down and who never bought)
  const wonC = {}; wonQ.forEach(function (e) { const k = ck(e), g = wonC[k] || (wonC[k] = { key: k, clientId: e.clientId || null, client: e.client, total: 0, quotes: [] }); g.total = r2(g.total + e.total); g.quotes.push(e); });
  const lostC = {}; lostQ.forEach(function (e) { const k = ck(e); if (wonC[k] || (e.clientId && soldSince(e.clientId, e.createdDay))) return; const g = lostC[k] || (lostC[k] = { key: k, clientId: e.clientId || null, client: e.client, total: 0, quotes: [], reason: e.lostReason || '' }); if (e.total > g.total) g.total = e.total; g.quotes.push(e); });
  // Quotes really lost: an option a client passed on because they bought another one (on or after this quote was written) is not a loss.
  // A quote written after their purchase (a new project) that they turn down still is.
  const realLost = lostQ.filter(function (e) { return !(e.clientId && soldSince(e.clientId, e.createdDay)); });
  const reasonBy = {};
  realLost.forEach(function (e) { const k = e.lostReason || 'No reason given'; const r = reasonBy[k] || (reasonBy[k] = { reason: k, count: 0, total: 0 }); r.count++; r.total = r2(r.total + e.total); });
  const lostReasons = Object.keys(reasonBy).map(function (k) { return reasonBy[k]; }).sort(function (a, b) { return b.count - a.count || b.total - a.total; });
  const wonList = Object.keys(wonC).map(function (k) { return wonC[k]; }), lostList = Object.keys(lostC).map(function (k) { return lostC[k]; });
  const weeks = P.days ? Math.max(1, P.days / 7) : null;
  const m = {
    revenue: revenue, count: deals.length, avgTicket: tickets.length ? r2(sum(tickets) / tickets.length) : null, medianTicket: tickets.length ? r2(median(tickets)) : null,
    largest: tickets.length ? Math.max.apply(null, tickets) : null,
    gp: gp, margin: base > 0 ? r1(gp / base * 100) : null, marginKnown: known.length, belowFloor: known.filter(function (d) { return d.ms < T.marginFloor; }).length,
    approvals: known.filter(function (d) { return d.approved; }).length, commission: commission, commissionPct: base > 0 ? r1(commission / base * 100) : null,
    discAvg: discDeals.length ? r1(sum(discDeals.map(function (d) { return d.disc; })) / discDeals.length) : null, discDeals: discDeals.filter(function (d) { return d.disc > 0; }).length,
    quotesCreated: { count: created.length, total: r2(sum(created.map(function (e) { return e.total; }))) },
    quotesSent: { count: sent.length, total: r2(sum(sent.map(function (e) { return e.total; }))) },
    won: { count: wonQ.length, total: r2(sum(wonQ.map(function (e) { return e.total; }))) }, lost: { count: realLost.length, total: r2(sum(realLost.map(function (e) { return e.total; }))), noReason: realLost.filter(function (e) { return !e.lostReason; }).length },
    lostReasons: lostReasons,
    winRate: pct(wonList.length, wonList.length + lostList.length), winRateDollar: pct(sum(wonList.map(function (g) { return g.total; })), sum(wonList.map(function (g) { return g.total; })) + sum(lostList.map(function (g) { return g.total; }))),
    sentCloseRate: pct(sentSold.length, sentClients.length), sentCloseRateDollar: pct(sum(sentSold.map(function (g) { return g.soldAmt; })), sum(sentClients.map(function (g) { return Math.max(g.offer, g.soldAmt); }))),
    clientsWon: wonList.length, clientsLost: lostList.length, sentClients: sentClients.length, sentClientsSold: sentSold.length,
    quoteWinRate: pct(wonQ.length, decided), quoteSentCloseRate: pct(sentWon.length, sent.length),   // the old per-quote figures, for reference
    viewRate: pct(viewed.length, withLink.length), viewedN: viewed.length, trackedN: withLink.length, signedOnline: sent.filter(function (e) { return e.q.acceptedBy; }).length,
    apptToSoldDays: apptToSold.length ? r1(median(apptToSold)) : null, apptToSoldAvg: apptToSold.length ? r1(sum(apptToSold) / apptToSold.length) : null, apptToSoldN: apptToSold.length,
    apptToSoldWithin7: pct(apptToSold.filter(function (x) { return x <= 7; }).length, apptToSold.length), apptToSoldSameDay: pct(apptToSold.filter(function (x) { return x === 0; }).length, apptToSold.length),
    cycleDays: cycle.length ? r1(median(cycle)) : null, createToCloseDays: toClose.length ? r1(median(toClose)) : null, sendLagDays: sendLag.length ? r1(median(sendLag)) : null,
    appts: { total: appts.length - apptCancel.length, done: apptDone.length, noShow: apptNo.length, cancelled: apptCancel.length, showRate: pct(apptDone.length, apptDone.length + apptNo.length),
      noShowRate: pct(apptNo.length, apptDone.length + apptNo.length), toQuote: pct(apptQuoted.length, apptClientIds.length), toSale: pct(apptSold.length, apptClientIds.length), clients: apptClientIds.length },
    followUps: { done: fuDone, overdue: fuOverdue }, contacts: contactN,
    leads: leads.length,
    noAppt: (function () {
      const by = {}; let n = 0;
      leads.forEach(function (c) { const k = noApptKind(c); if (!k) return; n++; by[k] = (by[k] || 0) + 1; });
      const list = Object.keys(by).map(function (k) { return { reason: k, count: by[k] }; }).sort(function (a, b) {
        const w = function (x) { return x.reason === NO_REASON ? 1 : 0; }; return (w(a) - w(b)) || (b.count - a.count); });
      return { count: n, noReason: by[NO_REASON] || 0, reasons: list };
    })(),
    speed: { toApptDays: toAppt.length ? r1(median(toAppt)) : null, toQuoteDays: toQuote.length ? r1(median(toQuote)) : null, toSentDays: toSent.length ? r1(median(toSent)) : null },
    funnel: { leads: leads.length, notCounted: leadsSkipped, unreachable: leads.filter(function (c) { return c.unreached; }).length, reached: leads.filter(function (c) { return !c.unreached; }).length, appt: leads.filter(function (c) { return c.firstApptAt; }).length, quoted: leads.filter(function (c) { return c.hasQuote; }).length,
      sent: leads.filter(function (c) { return c.firstSentAt; }).length, sold: leads.filter(function (c) { return saleOf(c.id).sold; }).length, soldValue: r2(sum(leads.map(function (c) { return saleOf(c.id).total; }))) },
    perWeek: weeks ? { quotesSent: r1(sent.length / weeks), apptsDone: r1(apptDone.length / weeks), leads: r1(leads.length / weeks), closed: r1(deals.length / weeks) } : null,
    effort: { sentPerClose: deals.length ? r1(sent.length / deals.length) : null, apptsPerClose: deals.length ? r1(apptDone.length / deals.length) : null,
      revPerAppt: apptDone.length ? r2(revenue / apptDone.length) : null, revPerQuoteSent: sent.length ? r2(revenue / sent.length) : null, gpPerDeal: known.length ? r2(gp / known.length) : null },
  };
  hide(m, '_L', { lostQuotes: realLost, deals: deals, sent: sent, sentClients: sentClients, won: wonList, lost: lostList, withLink: withLink, appts: appts, apptClientIds: apptClientIds, apptSale: apptSale, saleOf: saleOf, leads: leads, created: created, fuDone: F.events.filter(function (e) { return R(e) && e.type === 'FOLLOW_UP' && e.status === 'COMPLETED' && inP(e.day, P); }), fuOverdue: fuOverdueList });
  hide(m, '_fuOverdue', fuOverdueList); hide(m, '_lostNoReason', realLost.filter(function (e) { return !e.lostReason; }));
  return m;
}

// ---------------------------------------------------------------- lead sources (period)
function sources(F, P, rep) {
  const R = function (x) { return rep == null || x.rep === rep; };
  const by = {};
  function row(s) { return by[s] || (by[s] = { source: s, leads: 0, unreached: 0, quoted: 0, sold: 0, revenue: 0, soldAll: 0, quotedAll: 0 }); }
  F.clientList.forEach(function (c) {
    if (!R(c)) return;
    const r = row(c.source);
    if (c.hasQuote) r.quotedAll++; if (c.hasSale) r.soldAll++;
    if (!c.notLead && inP(c.createdDay, P)) { r.leads++; if (c.hasQuote) r.quoted++; if (c.unreached) r.unreached++; }
  });
  F.deals.forEach(function (d) { if (R(d) && inP(d.day, P)) { const r = row(d.leadSource || 'Unknown'); r.sold++; r.revenue = r2(r.revenue + d.total); } });
  return Object.keys(by).map(function (k) {
    const r = by[k];
    return { source: r.source, leads: r.leads, unreached: r.unreached, quoted: r.quoted, sold: r.sold, revenue: r.revenue, avgTicket: r.sold ? r2(r.revenue / r.sold) : null,
      lifetimeCloseRate: pct(r.soldAll, r.quotedAll), lifetimeClients: r.quotedAll };
  }).filter(function (r) { return r.leads || r.sold || r.revenue; }).sort(function (a, b) { return b.revenue - a.revenue || b.leads - a.leads; });
}

// ---------------------------------------------------------------- product mix (period) — by flooring type
/**
 * What a sold job actually made, in place of the margin it was sold at, for the product mix: once the job is finished and its
 * costs are in, Job profit knows its real revenue (the price plus changes and charges, less credits, before tax) and its real
 * costs (vendor invoices or POs — so extra material and a changed material cost count — freight, installer pay). Gross profit
 * is on the same basis as "margin sold" (before commission). A finished job still missing its material (no POs, or a PO with no
 * cost) or its installer pay is NOT used — its margin would look better than it is — so it keeps the margin it was sold at.
 * Several deals on one job share the job's figures by their price.
 */
const MISSING_COST = [/^No POs for this job/, /has no cost on it/, /^No installer pay found/];
function actualMargins(deals) {
  let R;
  try { R = require('../jobProfit').report({ from: '0000-01-01', to: '9999-12-31' }); } catch (e) { return; }
  if (!R || (R.failed && R.failed.length)) return;   // a store that could not be read: keep the sold margins rather than half the picture
  const byQuote = {};
  R.jobs.concat(R.needsUpdate || []).forEach(function (row) {
    if (!row || !(Number(row.revenue && row.revenue.net) > 0) || row.grossProfit == null) return;
    // (a job someone confirmed on Job profit as complete as it is — a refinish with no material to buy, say — counts as it stands)
    if (!row.confirmed && (row.checks || []).some(function (t) { return MISSING_COST.some(function (re) { return re.test(String(t)); }); })) return;
    (row.quoteIds || []).forEach(function (qid) { byQuote[qid] = row; });
  });
  const groups = {};
  deals.forEach(function (d) { const row = d.quoteId && byQuote[d.quoteId]; if (row) (groups[row.jobId] = groups[row.jobId] || { row: row, deals: [] }).deals.push(d); });
  Object.keys(groups).forEach(function (k) {
    const g = groups[k], tot = sum(g.deals.map(function (d) { return num(d.total); }));
    g.deals.forEach(function (d) {
      const share = tot > 0 ? num(d.total) / tot : 1 / g.deals.length;
      d.actual = { base: r2(num(g.row.revenue.net) * share), gp: r2(num(g.row.grossProfit) * share), margin: g.row.grossMargin, soldMargin: d.ms, jobNo: g.row.jobNo, estimated: !!g.row.estimated };
    });
  });
}
// the profit figures the product mix uses for a deal: what the job actually made when known, else what it was sold at
function profitOf(d) { if (d.actual) return { base: d.actual.base, gp: d.actual.gp, actual: true }; if (d.comm) return { base: d.base, gp: d.gp, actual: false }; return null; }

function mix(F, P, rep) {
  const by = {};
  F.deals.forEach(function (d) {
    if (!(rep == null || d.rep === rep) || !inP(d.day, P) || !d.q) return;
    const snap = d.q.q.snapshot; if (!snap || !Array.isArray(snap.rooms)) return;
    const opts = Array.isArray(snap.quoteOptions) ? snap.quoteOptions : [];
    let op = null;
    const want = str(d.q.q.acceptedOptionName).split(' + ')[0];
    if (want) op = opts.filter(function (o) { return o && o.name === want; })[0] || null;
    if (!op && d.q.q.selectedOptionId) op = opts.filter(function (o) { return o && o.id === d.q.q.selectedOptionId; })[0] || null;
    if (!op) op = opts[snap.activeOptionIdx] || null;
    const rows = [];
    snap.rooms.forEach(function (r) {
      const sf = num(r.length) * num(r.width); if (!(sf > 0)) return;
      const ov = op && op.overrides && op.overrides[r.id], df = op && op.defaultFlooring;
      const ft = (ov && ov.flooringType) || (df && df.flooringType) || r.ftype;
      if (!ft || ft === 'undecided') return;
      rows.push({ ft: ft, sf: sf });
    });
    const tot = sum(rows.map(function (x) { return x.sf; })); if (!(tot > 0)) return;
    const seen = {}, pf = profitOf(d);
    rows.forEach(function (x) {
      const b = by[x.ft] || (by[x.ft] = { ft: x.ft, sf: 0, revenue: 0, jobs: 0, base: 0, gp: 0, gsf: 0, mjobs: 0, ajobs: 0 });
      b.sf += x.sf; b.revenue += d.total * x.sf / tot; if (pf) { b.base += pf.base * x.sf / tot; b.gp += pf.gp * x.sf / tot; b.gsf += x.sf; }
      if (!seen[x.ft]) { seen[x.ft] = 1; b.jobs++; if (pf) b.mjobs++; if (pf && pf.actual) b.ajobs++; }
    });
  });
  const list = Object.keys(by).map(function (k) { return { ftype: k, sf: Math.round(by[k].sf), revenue: r2(by[k].revenue), jobs: by[k].jobs, margin: by[k].base > 0 ? r1(by[k].gp / by[k].base * 100) : null, marginDeals: by[k].mjobs, actualDeals: by[k].ajobs, gp: r2(by[k].gp), gpSf: by[k].gsf > 0 && by[k].mjobs ? r2(by[k].gp / by[k].gsf) : null }; });
  const totalRev = sum(list.map(function (x) { return x.revenue; }));
  list.forEach(function (x) { x.share = pct(x.revenue, totalRev); x.perSf = x.sf ? r2(x.revenue / x.sf) : null; });
  return list.sort(function (a, b) { return b.revenue - a.revenue; });
}

// ---------------------------------------------------------------- product mix — manufacturers, styles and colors that were sold
// Same idea as mix(): a closed deal's price is shared across its rooms by square footage, and each room is credited to what was chosen for it
// (this option's per-room choice, else the option's default flooring, else the room itself): flooring type, manufacturer, style, color.
function roomProducts(d) {
  if (!d.q) return null;
  const snap = d.q.q.snapshot; if (!snap || !Array.isArray(snap.rooms)) return null;
  const opts = Array.isArray(snap.quoteOptions) ? snap.quoteOptions : [];
  let op = null;
  const want = str(d.q.q.acceptedOptionName).split(' + ')[0];
  if (want) op = opts.filter(function (o) { return o && o.name === want; })[0] || null;
  if (!op && d.q.q.selectedOptionId) op = opts.filter(function (o) { return o && o.id === d.q.q.selectedOptionId; })[0] || null;
  if (!op) op = opts[snap.activeOptionIdx] || null;
  const rows = [];
  snap.rooms.forEach(function (r) {
    const sf = num(r.length) * num(r.width); if (!(sf > 0)) return;
    const ov = op && op.overrides && op.overrides[r.id], df = op && op.defaultFlooring, a = ov || df || {};
    const ft = a.flooringType || r.ftype; if (!ft || ft === 'undecided') return;
    // the room itself only knows the product of whichever option was open when the quote was saved, so it is a fallback for single-option quotes only
    const rr = (!(ov || df) || opts.length <= 1) ? r : {};
    const mfr = str(a.mfr) || str(rr.mfr), style = str(a.rmStyleName) || str(a.sc) || str(rr.rmStyleName) || str(rr.sc);
    const color = (a.colorTBD || rr.colorTBD) && !(str(a.color) || str(rr.color)) ? 'Color to be decided' : (str(a.color) || str(rr.color));
    rows.push({ ft: ft, sf: sf, mfr: mfr, style: style, color: color });
  });
  const tot = sum(rows.map(function (x) { return x.sf; })); if (!(tot > 0)) return null;
  return { rows: rows, tot: tot };
}
function mixAgg(F, P, rep, withDeals) {
  const L = { mfr: {}, style: {}, color: {} };
  let jobNoOf = null;
  F.deals.forEach(function (d) {
    if (!(rep == null || d.rep === rep) || !inP(d.day, P)) return;
    const rp = roomProducts(d); if (!rp) return;
    const seen = {}, pf = profitOf(d);
    if (withDeals && !jobNoOf) { jobNoOf = {}; (F.D.jobs || []).forEach(function (j) { if (j && j.jobId) jobNoOf[j.jobId] = j.jobNo; }); }
    rp.rows.forEach(function (x) {
      const money = d.total * x.sf / rp.tot, M = x.mfr || '(not recorded)', St = x.style || '(not recorded)', C = x.color || '(not recorded)';
      [['mfr', [x.ft, M]], ['style', [x.ft, M, St]], ['color', [x.ft, M, St, C]]].forEach(function (lv) {
        const key = lv[1].join('|').toLowerCase(), b = L[lv[0]][key] || (L[lv[0]][key] = { ftype: x.ft, mfr: M, style: lv[0] === 'mfr' ? '' : St, color: lv[0] === 'color' ? C : '', sf: 0, revenue: 0, jobs: 0, base: 0, gp: 0, gsf: 0, mjobs: 0, ajobs: 0 });
        b.sf += x.sf; b.revenue += money; if (pf) { b.base += pf.base * x.sf / rp.tot; b.gp += pf.gp * x.sf / rp.tot; b.gsf += x.sf; }
        if (!seen[lv[0] + key]) { seen[lv[0] + key] = 1; b.jobs++; if (pf) b.mjobs++; if (pf && pf.actual) b.ajobs++; }
        if (withDeals) {   // the deals it was sold on (this product's share of each), for the list under the row
          const dl = b.deals || (b.deals = {}), q = d.q && d.q.q, jid = q && q.convertedJobId;
          const e = dl[d.id] || (dl[d.id] = { id: d.id, client: str(d.client, 80), clientId: d.clientId || '', quoteId: d.quoteId || '', quoteNo: str(d.no, 20), jobNo: jid && jobNoOf[jid] != null ? String(jobNoOf[jid]) : '',
            day: d.day, rep: d.rep, revenue: 0, sf: 0, cost: null, gp: null, margin: pf && pf.base > 0 ? r1(pf.gp / pf.base * 100) : null, actual: !!(pf && pf.actual) });
          e.revenue += money; e.sf += x.sf;
          if (pf) { e.gp = (e.gp || 0) + pf.gp * x.sf / rp.tot; e.cost = (e.cost || 0) + (pf.base - pf.gp) * x.sf / rp.tot; }
        }
      });
    });
  });
  return L;
}
/** Per level (mfr / style / color): what sold this period and in the period before it, so growing and fading choices show. */
function mixDetail(F, P, rep) {
  const cur = mixAgg(F, P, rep, true), prv = P.prev ? mixAgg(F, P.prev, rep) : null, out = { hasPrev: !!prv };
  ['mfr', 'style', 'color'].forEach(function (lv) {
    const keys = Object.keys(cur[lv]);
    const list = keys.map(function (k) {
      const b = cur[lv][k], pb = prv && prv[lv][k];
      return { ftype: b.ftype, mfr: b.mfr, style: b.style, color: b.color, revenue: r2(b.revenue), sf: Math.round(b.sf), jobs: b.jobs, base: r2(b.base), gp: r2(b.gp), gsf: Math.round(b.gsf), gpSf: b.gsf > 0 ? r2(b.gp / b.gsf) : null, margin: b.base > 0 ? r1(b.gp / b.base * 100) : null, marginDeals: b.mjobs, actualDeals: b.ajobs,
        cost: b.mjobs ? r2(b.base - b.gp) : null,   // what we spent on the deals with costs known (price before tax − gross profit)
        deals: Object.keys(b.deals || {}).map(function (k) { const e = b.deals[k]; return { id: e.id, client: e.client, clientId: e.clientId, quoteId: e.quoteId, quoteNo: e.quoteNo, jobNo: e.jobNo, day: e.day, rep: e.rep,
          revenue: r2(e.revenue), sf: Math.round(e.sf), cost: e.cost == null ? null : r2(e.cost), gp: e.gp == null ? null : r2(e.gp), margin: e.margin, actual: e.actual }; }).sort(function (a, c) { return String(c.day).localeCompare(String(a.day)); }),
        prevJobs: prv ? (pb ? pb.jobs : 0) : null, prevRevenue: prv ? (pb ? r2(pb.revenue) : 0) : null, prevSf: prv ? (pb ? Math.round(pb.sf) : 0) : null };
    });
    const tot = sum(list.map(function (x) { return x.revenue; }));
    list.forEach(function (x) { x.share = pct(x.revenue, tot); });
    out[lv] = list.sort(function (a, b) { return b.revenue - a.revenue; }).slice(0, 150);
  });
  return out;
}

// ---------------------------------------------------------------- pipeline (as of today)
function pipeline(F, rep, T, winRate) {
  const R = function (x) { return rep == null || x.rep === rep; };
  const today = F.today;
  const future = { q: {}, c: {} };
  F.events.forEach(function (e) {
    if (e.cancelled || e.status === 'COMPLETED' || e.day < today || !(e.type === 'FOLLOW_UP' || SALES_APPT[e.type])) return;
    if (e.quoteId) future.q[e.quoteId] = 1; if (e.clientId) future.c[e.clientId] = 1;
  });
  const open = F.quotes.filter(function (e) { return R(e) && e.open; });
  const buckets = [['0–3 days', 0, 3], ['4–7 days', 4, 7], ['8–14 days', 8, 14], ['15–30 days', 15, 30], ['31+ days', 31, 99999]].map(function (b) { return { label: b[0], lo: b[1], hi: b[2], count: 0, total: 0 }; });
  let stale = { count: 0, total: 0 }, hot = { count: 0, total: 0 }; const staleList = [], hotList = [];
  open.forEach(function (e) {
    const age = days(e.sentDay || e.createdDay, today) || 0;
    const b = buckets.filter(function (x) { return age >= x.lo && age <= x.hi; })[0]; if (b) { b.count++; b.total = r2(b.total + e.total); }
    const covered = future.q[e.id] || (e.clientId && future.c[e.clientId]);
    if (age > T.staleQuoteDays && !covered) { stale.count++; stale.total = r2(stale.total + e.total); staleList.push({ client: e.client, no: e.no, total: e.total, age: age, rep: e.rep, quoteId: e.id, clientId: e.clientId }); }
    const v = e.view; if (v && !v.accepted && v.views >= 2 && v.viewedAt && Date.now() - Date.parse(v.viewedAt) < 48 * 3600 * 1000) { hot.count++; hot.total = r2(hot.total + e.total); hotList.push({ e: e, age: age, views: v.views, viewedAt: v.viewedAt }); }
  });
  staleList.sort(function (a, b) { return b.total - a.total; });
  const openTotal = r2(sum(open.map(function (e) { return e.total; })));
  const drafts = F.quotes.filter(function (e) { return R(e) && e.draft && e.total > 0 && (days(e.createdDay, today) || 0) >= 3 && (days(e.createdDay, today) || 0) <= 60; });
  const acc = F.quotes.filter(function (e) { return R(e) && e.status === 'ACCEPTED' && !e.q.convertedJobId; });
  const jobsR = F.jobs.filter(function (j) { return (rep == null || j.rep === rep) && j.status !== 'CANCELLED'; });
  const booked = F.D.installBooked || (F.D.installBooked = home.installBooked(F.D.events, F.D.jobs));   // an install already on the calendar (or done) means it IS scheduled, whatever the job's status says
  const unsched = jobsR.filter(function (j) { return j.status === 'UNSCHEDULED' && !booked(j.j) && !home.jobIsMaterialsOnly(j.j, F.D.quotesById || (F.D.quotesById = F.D.quotes.reduce(function (o, q) { if (q && q.quoteId) o[q.quoteId] = q; return o; }, {}))); });   // materials-only sales have nothing to install
  const sched = jobsR.filter(function (j) { return j.status === 'SCHEDULED' || j.status === 'IN_PROGRESS'; });
  const oldestUnsched = unsched.reduce(function (m, j) { const a = days(j.createdDay, today) || 0; return a > m ? a : m; }, 0);
  const rate = winRate != null ? winRate / 100 : 0.3;
  return hide({
    open: { count: open.length, total: openTotal }, weighted: r2(openTotal * rate), weightRate: r1(rate * 100), aging: buckets.map(function (b) { return { label: b.label, count: b.count, total: b.total }; }),
    stale: stale, staleTop: staleList.slice(0, 8), hot: hot, drafts: { count: drafts.length, total: r2(sum(drafts.map(function (e) { return e.total; }))) },
    acceptedNotConverted: { count: acc.length, total: r2(sum(acc.map(function (e) { return e.total; }))) },
    unscheduled: { count: unsched.length, total: r2(sum(unsched.map(function (j) { return j.total; }))), oldest: oldestUnsched },
    booked: { count: sched.length, total: r2(sum(sched.map(function (j) { return j.total; }))) },
  }, '_lists', { stale: staleList, hot: hotList, drafts: drafts, accepted: acc, unscheduled: unsched });
}

// ---------------------------------------------------------------- this month against the goal
function workdays(a, b) { let n = 0; for (let d = a; d <= b; d = date.addDays(d, 1)) if (dow(d) !== 0) n++; return n; }   // Mon–Sat, like the Home page
function pace(F, rep, goal, lastMonthRevenue) {
  const t = F.today, ms = monthStart(t), me = monthEnd(t);
  const P = { start: ms, end: me };
  const closed = r2(sum(F.deals.filter(function (d) { return (rep == null || d.rep === rep) && inP(d.day, P); }).map(function (d) { return d.total; })));
  const total = workdays(ms, me), elapsed = workdays(ms, t), left = Math.max(0, total - elapsed);
  const projected = elapsed > 0 ? r2(closed / elapsed * total) : 0;
  const gap = goal ? Math.max(0, r2(goal - closed)) : null;
  const perDay = gap != null ? (left > 0 ? r2(gap / left) : gap) : null;
  return { goal: goal || null, closed: closed, workdays: total, elapsed: elapsed, left: left, projected: projected, gap: gap, perDayNeeded: perDay,
    pctOfGoal: goal ? r1(closed / goal * 100) : null, projectedPct: goal ? r1(projected / goal * 100) : null, lastMonth: lastMonthRevenue, runRatePerDay: elapsed ? r2(closed / elapsed) : 0,
    expectedByNow: goal && total ? r2(goal * elapsed / total) : null };
}

// ---------------------------------------------------------------- trends (company or one rep)
function trends(F, rep, T) {
  const R = function (x) { return rep == null || x.rep === rep; };
  const t = F.today, months = [], wk = [];
  for (let i = 11; i >= 0; i--) {
    const s = shiftMonths(monthStart(t), -i), P = { start: s, end: monthEnd(s) };
    const deals = F.deals.filter(function (d) { return R(d) && inP(d.day, P); }), known = deals.filter(function (d) { return d.comm; });
    const base = sum(known.map(function (d) { return d.base; })), gp = sum(known.map(function (d) { return d.gp; }));
    const sent = F.quotes.filter(function (e) { return R(e) && inP(e.sentDay, P); });
    months.push({ start: s, label: new Date(s + 'T12:00:00Z').toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }) + (s.slice(5, 7) === '01' ? ' ’' + s.slice(2, 4) : ''),
      revenue: r2(sum(deals.map(function (d) { return d.total; }))), count: deals.length, gp: r2(gp), margin: base > 0 ? r1(gp / base * 100) : null,
      sent: sent.length, leads: F.clientList.filter(function (c) { return R(c) && !c.notLead && inP(c.createdDay, P); }).length,
      byRep: rep == null ? (function () { const o = {}; deals.forEach(function (d) { o[d.rep] = r2((o[d.rep] || 0) + d.total); }); return o; })() : null });
  }
  const sun = date.addDays(t, -dow(t));
  for (let i = 11; i >= 0; i--) {
    const s = date.addDays(sun, -7 * i), P = { start: s, end: date.addDays(s, 6) };
    wk.push({ start: s, label: s.slice(5).replace('-', '/'),
      revenue: r2(sum(F.deals.filter(function (d) { return R(d) && inP(d.day, P); }).map(function (d) { return d.total; }))),
      closed: F.deals.filter(function (d) { return R(d) && inP(d.day, P); }).length,
      sent: F.quotes.filter(function (e) { return R(e) && inP(e.sentDay, P); }).length,
      appts: F.events.filter(function (e) { return R(e) && SALES_APPT[e.type] && e.status === 'COMPLETED' && inP(e.day, P); }).length });
  }
  return { months: months, weeks: wk };
}

/**
 * What customers owe, from the receivables ledger (verified invoices and the payments applied to them, as of today).
 * This replaces the old "unpaid invoices by age" figure, which aged whole job totals from the Mark-invoiced date.
 */
function verifiedReceivables() {
  try {
    const g = require('../receivables/aging').aging({});
    const pastDue = function (b) { return Object.keys(b).filter(function (k) { return k !== 'current'; }).reduce(function (t, k) { return t + (Number(b[k]) || 0); }, 0); };
    return { ok: !!(g.checks.rowsMatchTotal && g.checks.bucketsMatchTotal && g.checks.ledger.ok), asOf: g.asOf, buckets: g.buckets,
      verifiedTotal: g.verifiedTotal, regular: { total: g.regular.total, count: g.regular.count, byBucket: g.regular.byBucket },
      down: { total: g.downProgram.total, count: g.downProgram.count, awaitingClosing: g.downProgram.awaitingClosing, byBucket: g.downProgram.byBucket },
      pastDue: r2(pastDue(g.regular.byBucket) + pastDue(g.downProgram.byBucket)),
      unverified: { total: g.excluded.total, count: g.excluded.count }, customerCredits: g.customerCredits.total, depositsHeld: g.depositsHeld.total, pendingPayments: g.pendingPayments };
  } catch (e) { return { ok: false, error: (e && e.friendly) || 'Receivables could not be read' }; }
}

// ---------------------------------------------------------------- install operations + receivables (company)
function operations(F, P, T) {
  const t = F.today;
  const jobsById = {}; F.jobs.forEach(function (j) { jobsById[j.id] = j; });
  const inst = F.events.filter(function (e) { return e.type === 'INSTALLATION' && !e.cancelled && e.day; });
  const doneInP = inst.filter(function (e) { return e.status === 'COMPLETED' && inP(e.day, P); });
  const by = {};
  function row(n) { n = n || 'Unassigned'; return by[n] || (by[n] = { name: n, done: 0, revenue: 0, upcoming: 0, upcomingRevenue: 0, _j: {}, _u: {} }); }
  function jobValue(e) { const j = e.jobId && jobsById[e.jobId]; if (j) return j.total; const q = e.quoteId && F.qById[e.quoteId]; return q ? q.total : 0; }
  doneInP.forEach(function (e) { const r = row(e.crew), key = e.jobId || e.quoteId || e.ev.eventId; r.done++; if (!r._j[key]) { r._j[key] = 1; r.revenue = r2(r.revenue + jobValue(e)); } });
  const horizon = date.addDays(t, 14);
  inst.forEach(function (e) { if (e.status !== 'COMPLETED' && e.day >= t && e.day <= horizon) { const r = row(e.crew), key = e.jobId || e.quoteId || e.ev.eventId; r.upcoming++; if (!r._u[key]) { r._u[key] = 1; r.upcomingRevenue = r2(r.upcomingRevenue + jobValue(e)); } } });
  const installers = Object.keys(by).map(function (k) { const r = by[k]; return { name: r.name, done: r.done, revenue: r.revenue, upcoming: r.upcoming, upcomingRevenue: r.upcomingRevenue, avgJob: r.done ? r2(r.revenue / r.done) : null }; })
    .sort(function (a, b) { return b.revenue - a.revenue || b.upcoming - a.upcoming; });
  // sale -> install
  const lead = [];
  F.jobs.forEach(function (j) { if (j.status !== 'CANCELLED' && j.schedDay && j.createdDay && inP(j.createdDay, P)) { const n = days(j.createdDay, j.schedDay); if (n != null && n >= 0) lead.push(n); } });
  const completedJobs = F.jobs.filter(function (j) { return j.status === 'COMPLETED' && inP(j.completedDay, P); });
  const next14 = inst.filter(function (e) { return e.status !== 'COMPLETED' && e.day >= t && e.day <= horizon; });
  const next14jobs = {}; next14.forEach(function (e) { next14jobs[e.jobId || e.quoteId || e.ev.eventId] = jobValue(e); });
  // receivables
  const live = F.jobs.filter(function (j) { return j.status !== 'CANCELLED'; });
  const notInv = live.filter(function (j) { return j.status === 'COMPLETED' && !j.invoicedDay; });
  const unpaid = live.filter(function (j) { return j.invoicedDay && !j.paidDay; });
  const ab = [['0–15 days', 0, 15], ['16–30 days', 16, 30], ['31–60 days', 31, 60], ['60+ days', 61, 99999]].map(function (b) { return { label: b[0], lo: b[1], hi: b[2], count: 0, total: 0 }; });
  unpaid.forEach(function (j) { const a = days(j.invoicedDay, t) || 0, b = ab.filter(function (x) { return a >= x.lo && a <= x.hi; })[0]; if (b) { b.count++; b.total = r2(b.total + j.total); } });
  const late = unpaid.filter(function (j) { return (days(j.invoicedDay, t) || 0) > T.arDays; });
  const paidInP = live.filter(function (j) { return j.paidDay && inP(j.paidDay, P); });
  const toPay = paidInP.filter(function (j) { return j.invoicedDay; }).map(function (j) { return days(j.invoicedDay, j.paidDay); }).filter(function (x) { return x != null && x >= 0; });
  const toInvoice = live.filter(function (j) { return j.completedDay && j.invoicedDay && inP(j.invoicedDay, P); }).map(function (j) { return days(j.completedDay, j.invoicedDay); }).filter(function (x) { return x != null && x >= 0; });
  return hide({
    installs: { done: doneInP.length, jobsCompleted: completedJobs.length, revenue: r2(sum(completedJobs.map(function (j) { return j.total; }))), upcoming14: next14.length, upcoming14Value: r2(sum(Object.keys(next14jobs).map(function (k) { return next14jobs[k]; }))),
      saleToInstallDays: lead.length ? r1(median(lead)) : null },
    installers: installers,
    verifiedReceivables: verifiedReceivables(),
    receivables: {
      notInvoiced: { count: notInv.length, total: r2(sum(notInv.map(function (j) { return j.total; }))), oldest: notInv.reduce(function (m, j) { const a = days(j.completedDay, t) || 0; return a > m ? a : m; }, 0) },
      unpaid: { count: unpaid.length, total: r2(sum(unpaid.map(function (j) { return j.total; }))) }, aging: ab.map(function (b) { return { label: b.label, count: b.count, total: b.total }; }),
      late: { count: late.length, total: r2(sum(late.map(function (j) { return j.total; }))) },
      paid: { count: paidInP.length, total: r2(sum(paidInP.map(function (j) { return j.total; }))) }, daysToPay: toPay.length ? r1(median(toPay)) : null, daysToInvoice: toInvoice.length ? r1(median(toInvoice)) : null,
    },
  }, '_recv', { late: late, notInv: notInv });
}

// ---------------------------------------------------------------- scorecard + coaching call-outs
function status(val, target, higherBetter, tol) {
  if (val == null) return 'na';
  tol = tol == null ? 0.1 : tol;
  if (higherBetter) return val >= target ? 'good' : (val >= target * (1 - tol * 2) ? 'warn' : 'bad');
  return val <= target ? 'good' : (val <= target * (1 + tol * 2) ? 'warn' : 'bad');
}
// lists the call-outs read, kept off the JSON the browser gets (non-enumerable)
function hide(o, k, v) { Object.defineProperty(o, k, { value: v, enumerable: false, configurable: true }); return o; }
function whenText(iso) { const t = Date.parse(iso); if (!isFinite(t)) return ''; const h = Math.round((Date.now() - t) / 3600e3); return h < 1 ? 'just now' : h < 24 ? h + ' h ago' : Math.round(h / 24) + ' d ago'; }
function usd(n) { return '$' + Math.round(num(n)).toLocaleString('en-US'); }
function scorecard(m, pipe, T, goalPaceInfo) {
  const rows = [];
  function add(key, label, value, unit, target, higher, hint) { rows.push({ key: key, label: label, value: value, unit: unit, target: target, higher: higher, status: target == null ? 'na' : status(value, target, higher), hint: hint || '' }); }
  add('winRate', 'Win rate', m.winRate, '%', T.winRate, true, 'Clients who bought ÷ (bought + turned every quote down) in the period. Several options to one client count once');
  add('sentClose', 'Close rate (clients quoted)', m.sentCloseRate, '%', T.sentCloseRate, true, 'Of the clients sent a quote in the period, how many bought (any of their quotes). Several options to one client count once');
  add('margin', 'Average margin', m.margin, '%', T.marginTarget, true, 'Weighted by deal size, quotes with margin tracked');
  add('discount', 'Average discount', m.discAvg, '%', T.maxDiscount, false, 'Discount % on closed quotes');
  add('view', 'Quotes opened by customer', m.viewRate, '%', T.quoteViewRate, true, 'Sent quotes with a link the customer opened');
  add('sendLag', 'Days to send a quote', m.sendLagDays, 'days', T.quoteWithinDays, false, 'Quote created → sent (median)');
  add('toAppt', 'New lead → first appointment', m.speed.toApptDays, 'days', T.daysToAppt, false, 'Median days, leads created in the period');
  add('noShow', 'No-show rate', m.appts.noShowRate, '%', T.maxNoShow, false, 'No-shows ÷ (done + no-shows)');
  if (m.perWeek) { add('sentWk', 'Quotes sent per week', m.perWeek.quotesSent, '', T.quotesSentPerWeek, true, 'Activity rate'); add('apptWk', 'Appointments done per week', m.perWeek.apptsDone, '', T.apptsPerWeek, true, 'Estimates + measures completed'); }
  add('coverage', 'Pipeline coverage of goal', goalPaceInfo && goalPaceInfo.coverage, '×', T.pipelineCoverage, true, 'Weighted open quotes ÷ what is still needed to hit this month’s goal');
  return rows;
}

// ---- quotes marked "don't count" ----
/**
 * Mark quotes "don't count" (old clients filled in when the office moved to the app), or count them again.
 * body: { quoteIds: [], on: true|false, before: 'YYYY-MM-DD', rep, dry }
 *   quoteIds  those quotes (a signed quote is never left out: it is a real sale)
 *   before    every quote that is not signed and was made before that day (optionally one rep's); dry:true only says how many
 */
/** Who can be given a quote: salespeople and admins on the team list. */
function assignableReps() { return team.list().filter(function (e) { return e && (e.role === 'sales' || e.role === 'admin') && !e.disabled; }).map(function (e) { return e.name; }); }
/** Give an unassigned quote to a salesperson: the quote's salesperson (and the client's, when the client has none yet). */
function assignQuote(me, body) {
  body = body || {};
  const id = str(body.quoteId), want = str(body.rep).trim();
  const reps = assignableReps(), rep = reps.filter(function (n) { return n.toLowerCase() === want.toLowerCase(); })[0];
  if (!id) { const e = new Error('quote_required'); e.status = 400; e.friendly = 'Pick a quote.'; throw e; }
  if (!rep) { const e = new Error('unknown_rep'); e.status = 400; e.friendly = 'Pick a salesperson from the team list.'; throw e; }
  const q = sync.liveRecords('quotes').filter(function (x) { return x && x.quoteId === id; })[0];
  if (!q) { const e = new Error('not_found'); e.status = 404; e.friendly = 'That quote was not found.'; throw e; }
  const D = home.gather(), byClient = {}; (D.clients || []).forEach(function (c) { if (c && c.clientId) byClient[c.clientId] = c; });
  const was = str(home.quoteSeller(q, byClient));   // the quote's own salesperson, its maker, or the client's: only a quote with none is "Unassigned"
  if (was) { const e = new Error('already_assigned'); e.status = 409; e.friendly = 'That quote is already ' + was + '\u2019s.'; throw e; }
  const now = new Date().toISOString();
  sync.pushChanges('quotes', [Object.assign({}, q, { salesperson: rep, updatedAt: sync.stampAfter(q.updatedAt, now) })], []);
  const c = q.clientId ? byClient[q.clientId] : null;
  let client = false;
  if (c && !str(c.assignedSalesperson)) {
    const acts = (Array.isArray(c.activities) ? c.activities : []).concat([{ type: 'Note', content: 'Assigned to ' + rep + ' (from the open quotes on Team performance).', createdAt: now, createdBy: str(me && me.name) }]);
    sync.pushChanges('clients', [Object.assign({}, c, { assignedSalesperson: rep, activities: acts, updatedAt: sync.stampAfter(c.updatedAt, now) })], []);
    client = true;
  }
  return { ok: true, quoteId: id, rep: rep, client: client, count: 1 };
}
function setNotCounted(me, body) {
  body = body || {};
  const on = body.on !== false, F = facts(), ex = readExcluded(), at = new Date().toISOString(), by = str(me && me.name);
  let list = [];
  if (body.before) {
    const day = str(body.before);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) { const e = new Error('bad_date'); e.friendly = 'Pick the day you started using the app.'; e.status = 400; throw e; }
    const rep = body.rep ? str(body.rep) : null;
    list = F.quotes.filter(function (e) { return !e.won && e.createdDay && e.createdDay < day && (!rep || e.rep === rep); }).map(function (e) { return e.id; });
    if (body.dry) return { count: list.length, dry: true };
  } else {
    const want = (Array.isArray(body.quoteIds) ? body.quoteIds : []).map(function (x) { return str(x).slice(0, 80); }).filter(Boolean).slice(0, 500);
    if (on) { const live = {}; F.quotes.forEach(function (e) { if (!e.won) live[e.id] = 1; }); list = want.filter(function (id) { return live[id]; }); }
    else list = want;
  }
  let n = 0;
  list.forEach(function (id) { if (on) { if (!ex[id]) { ex[id] = { at: at, by: by, why: str(body.why).slice(0, 120) || 'Old client from before the app' }; n++; } } else if (ex[id]) { delete ex[id]; n++; } });
  if (n) writeExcluded(ex);
  return { count: n, on: on };
}

// ---- call-outs marked Done ----
function readDismissed() { try { const d = JSON.parse(fs.readFileSync(DISMISS_FILE, 'utf8')); return { items: d.items || {}, cards: d.cards || {} }; } catch (e) { return { items: {}, cards: {} }; } }
function writeDismissed(d) { fs.mkdirSync(path.dirname(DISMISS_FILE), { recursive: true }); fs.writeFileSync(DISMISS_FILE + '.tmp', JSON.stringify(d)); fs.renameSync(DISMISS_FILE + '.tmp', DISMISS_FILE); }
const ITEM_BACK_DAYS = 21;   // a client marked Done comes back if it is still unresolved this long after
const CARD_BACK_DAYS = 7;    // a call-out with no client list (pace, margin ...) comes back after a week
/** Mark call-outs / clients Done (or undo). body: { items:[ids], cards:[keys], undo } */
function dismiss(me, body) {
  body = body || {};
  const d = readDismissed(), at = new Date().toISOString(), by = str(me && me.name);
  const ids = (Array.isArray(body.items) ? body.items : []).map(function (x) { return str(x).slice(0, 120); }).filter(Boolean).slice(0, 200);
  const keys = (Array.isArray(body.cards) ? body.cards : []).map(function (x) { return str(x).slice(0, 200); }).filter(Boolean).slice(0, 50);
  ids.forEach(function (k) { if (body.undo) delete d.items[k]; else d.items[k] = { at: at, by: by }; });
  keys.forEach(function (k) { if (body.undo) delete d.cards[k]; else d.cards[k] = { at: at, by: by }; });
  // forget old ones so the file stays small
  const cut = Date.now() - 90 * 864e5;
  Object.keys(d.items).forEach(function (k) { if (Date.parse(d.items[k].at) < cut) delete d.items[k]; });
  Object.keys(d.cards).forEach(function (k) { if (Date.parse(d.cards[k].at) < cut) delete d.cards[k]; });
  writeDismissed(d);
  return { items: ids.length, cards: keys.length, undo: !!body.undo };
}

function insights(F, views, ops, T, reps) {
  const out = [], DZ = readDismissed();
  const ageOk = function (rec, daysBack) { return rec && Date.now() - Date.parse(rec.at) < daysBack * 864e5; };
  function cardKey(area, rep, title) { return area + '|' + (rep || 'team') + '|' + String(title).replace(/[$\d,.%×]+/g, '#'); }
  function add(level, title, detail, rep, area, metric) {
    const key = cardKey(area || 'general', rep, title);
    if (ageOk(DZ.cards[key], CARD_BACK_DAYS)) return;   // marked Done this week
    out.push({ level: level, title: title, detail: detail, rep: rep || null, area: area || 'general', key: key, metric: metric || null });   // metric: what the "Show details" sheet lists
  }
  // a call-out about specific clients: each one can be opened, called, or marked Done; the counts are of what is left
  function addList(level, rep, area, items, titleFn, detailFn) {
    const left = items.filter(function (it) { const rec = DZ.items[it.id]; return !(it.doneSince ? (rec && rec.at >= it.doneSince) : ageOk(rec, ITEM_BACK_DAYS)); });
    if (!left.length) return;
    const total = r2(sum(left.map(function (it) { return num(it.amount); })));
    const lv = typeof level === 'function' ? level(left, total) : level;
    const title = titleFn(left, total);
    out.push({ level: lv, title: title, detail: detailFn(left, total), rep: rep || null, area: area, key: cardKey(area, rep, title), items: left.map(function (it) { const o = Object.assign({}, it); delete o.doneSince; return o; }) });
  }
  function contactOf(cid) { const c = cid && F.clients[cid] && F.clients[cid].c; return c ? { phone: str(c.phone), email: str(c.email), name: (str(c.firstName) + ' ' + str(c.lastName)).trim() } : { phone: '', email: '', name: '' }; }
  function qItem(kind, e, sub, extra) { const k = contactOf(e.clientId); return Object.assign({ id: kind + ':' + e.id, client: e.client || k.name || 'Client', clientId: e.clientId || null, quoteId: e.id, no: e.no || '', amount: num(e.total), sub: sub, phone: k.phone, email: k.email }, extra || {}); }
  function jItem(kind, j, sub) { const k = contactOf(j.clientId); return { id: kind + ':' + j.id, client: k.name || 'Client', clientId: j.clientId || null, jobId: j.id, no: j.jobNo ? String(j.jobNo) : '', amount: num(j.total), sub: sub, phone: k.phone, email: k.email }; }
  const plural = function (n, a, b) { return n + ' ' + (n === 1 ? a : (b || a + 's')); };
  const team = views.team;
  const pc = team.pace;
  if (pc.goal) {
    if (pc.projected >= pc.goal) add('good', 'On pace to hit the monthly goal', 'Closed ' + usd(pc.closed) + ' so far; at this rate the month ends near ' + usd(pc.projected) + ' against the ' + usd(pc.goal) + ' goal.', null, 'pace', 'revenue');
    else add(pc.projectedPct < 75 ? 'bad' : 'warn', 'Behind the monthly goal pace', 'Closed ' + usd(pc.closed) + ' (' + pc.pctOfGoal + '% of ' + usd(pc.goal) + '). At today’s rate the month ends near ' + usd(pc.projected) + '. It takes ' + usd(pc.perDayNeeded) + ' a day for the remaining ' + pc.left + ' workday' + (pc.left === 1 ? '' : 's') + '.', null, 'pace', 'revenue');
  }
  if (team.pipe.coverage != null && team.pipe.coverage < T.pipelineCoverage && pc.gap > 0) add('warn', 'Thin pipeline for the goal', 'Weighted open quotes are ' + usd(team.pipe.weighted) + ' against ' + usd(pc.gap) + ' still needed — ' + team.pipe.coverage + '× coverage (target ' + T.pipelineCoverage + '×). More quotes need to go out.', null, 'pipeline', 'coverage');
  reps.forEach(function (name) {
    const v = views.reps[name], m = v.m, pp = v.pipe, pcr = v.pace;
    // going cold, one row per client (several options to one client are one follow-up); the amount is their biggest option
    const coldBy = {}, coldOrder = [];
    (pp._lists ? pp._lists.stale : []).forEach(function (x) { const k = x.clientId || ('q:' + x.quoteId); if (!coldBy[k]) { coldBy[k] = []; coldOrder.push(k); } coldBy[k].push(x); });
    addList(function (l, t) { return t >= 10000 ? 'bad' : 'warn'; }, name, 'pipeline',
      coldOrder.map(function (k) {
        const L = coldBy[k].slice().sort(function (a, b) { return b.total - a.total; }), top = L[0], newest = Math.min.apply(null, L.map(function (x) { return x.age; }));
        const it = qItem('stale', { id: top.quoteId, client: top.client, clientId: top.clientId, no: top.no, total: top.total },
          (L.length > 1 ? L.length + ' quotes (#' + L.map(function (x) { return x.no; }).filter(Boolean).join(', #') + ') · biggest option · ' : (top.no ? 'Quote #' + top.no + ' · ' : '')) + newest + ' days since the last one was sent · nothing booked next');
        if (top.clientId) it.id = 'stalec:' + top.clientId;
        return it;
      }),
      function (l) { return name + ' has ' + plural(l.length, 'client') + ' going cold'; },
      function (l, t) { return usd(t) + ' (biggest option per client) sent more than ' + T.staleQuoteDays + ' days ago with nothing booked next. Biggest: ' + l.slice(0, 3).map(function (x) { return x.client + ' ' + usd(x.amount); }).join(', ') + '.'; });
    addList('warn', name, 'pipeline', (pp._lists ? pp._lists.drafts : []).map(function (e) { return qItem('draft', e, 'Written ' + (days(e.createdDay, F.today) || 0) + ' days ago, never sent' + (e.no ? ' · Quote #' + e.no : '')); }),
      function (l) { return name + ' has ' + plural(l.length, 'quote') + ' written but never sent'; }, function (l, t) { return usd(t) + ' sitting in drafts for 3+ days.'; });
    // hot: a client marked Done comes back as soon as they open the quote again
    addList('info', name, 'pipeline', (pp._lists ? pp._lists.hot : []).map(function (h) { return qItem('hot', h.e, 'Opened ' + h.views + ' times · last ' + whenText(h.viewedAt) + (h.e.no ? ' · Quote #' + h.e.no : ''), { doneSince: h.viewedAt }); }),
      function (l) { return plural(l.length, 'hot quote') + ' for ' + name; }, function (l, t) { return 'Customers opened them 2+ times in the last 2 days (' + usd(t) + ') — a call now beats a text.'; });
    // quotes the customer accepted together (one signature on one link) are one job: one row
    const accBy = {}, accOrder = [];
    (pp._lists ? pp._lists.accepted : []).forEach(function (e) { const t = e.q && e.q.acceptedToken, k = t ? ('t:' + (e.clientId || '') + ':' + t) : ('q:' + e.id); if (!accBy[k]) { accBy[k] = []; accOrder.push(k); } accBy[k].push(e); });
    addList('warn', name, 'ops', accOrder.map(function (k) {
      const L = accBy[k].slice().sort(function (a, b) { return String(a.no).localeCompare(String(b.no), undefined, { numeric: true }); }), e = L[0];
      if (L.length === 1) return qItem('accepted', e, 'Accepted ' + (e.closeDay || '') + (e.no ? ' · Quote #' + e.no : '') + ' · no job yet');
      const it = qItem('accepted', { id: e.id, client: e.client, clientId: e.clientId, no: e.no, total: sum(L.map(function (x) { return num(x.total); })) },
        'Accepted together ' + (e.closeDay || '') + ' · Quotes #' + L.map(function (x) { return x.no; }).filter(Boolean).join(', #') + ' · one job, not made yet');
      it.id = 'acceptedg:' + k.slice(2); it.quoteIds = L.map(function (x) { return x.id; }); it.count = L.length;
      return it;
    }),
      function () { return name + ': accepted quotes not turned into jobs'; }, function (l, t) { const n = l.reduce(function (a, x) { return a + (x.count || 1); }, 0); return n + ' accepted' + (n > l.length ? ' (' + plural(l.length, 'job') + ')' : '') + ' (' + usd(t) + ') — convert and schedule the install.'; });
    addList('warn', name, 'activity', (m._fuOverdue || []).map(function (e) { const k = contactOf(e.clientId); return { id: 'fu:' + e.ev.eventId, client: k.name || str(e.ev.title) || 'Follow-up', clientId: e.clientId || null, eventId: e.ev.eventId, quoteId: e.quoteId || null, amount: null, sub: 'Was due ' + e.day + (e.ev.title ? ' · ' + str(e.ev.title).slice(0, 80) : ''), phone: k.phone, email: k.email }; }),
      function (l) { return name + ' has ' + plural(l.length, 'overdue follow-up') ; }, function () { return 'Follow-ups on the calendar that were never marked done.'; });
    if (m.perWeek && m.perWeek.quotesSent < T.quotesSentPerWeek * 0.6 && (m.revenue > 0 || m.leads > 0 || m.quotesCreated.count > 0)) add('warn', name + ' is sending ' + m.perWeek.quotesSent + ' quotes a week', 'Target is ' + T.quotesSentPerWeek + '. Activity drives revenue — this is the lever to pull first.', name, 'activity', 'quotesSent');
    if (m.margin != null && m.margin < T.marginTarget && m.marginKnown >= 2) add(m.margin < T.marginFloor ? 'bad' : 'warn', name + '’s margin is ' + m.margin + '%', 'Target ' + T.marginTarget + '%. ' + (m.belowFloor ? m.belowFloor + ' deal' + (m.belowFloor === 1 ? '' : 's') + ' closed under the ' + T.marginFloor + '% floor.' : 'Look at discounting and product choice.'), name, 'margin', 'marginSent');
    if (m.discAvg != null && m.discAvg > T.maxDiscount && m.discDeals >= 2) add('warn', name + ' is discounting ' + m.discAvg + '% on average', 'Max target ' + T.maxDiscount + '%. Every point of discount comes straight out of gross profit.', name, 'margin', 'discount');
    if (pcr.goal && pcr.projectedPct != null && pcr.projectedPct >= 100) add('good', name + ' is on pace to beat their goal', 'Projected ' + usd(pcr.projected) + ' vs goal ' + usd(pcr.goal) + '.', name, 'pace', 'revenue');
    if (m.winRate != null && m.clientsWon + m.clientsLost >= 4 && m.winRate >= T.winRate + 10) add('good', name + ' is winning ' + m.winRate + '% of decided clients', 'Well above the ' + T.winRate + '% target — worth learning what is working.', name, 'conversion', 'winRate');
    if (m.appts.noShowRate != null && m.appts.noShowRate > T.maxNoShow && m.appts.noShow >= 2) add('warn', name + ' had ' + m.appts.noShow + ' no-shows', m.appts.noShowRate + '% of appointments — confirm the day before.', name, 'activity', 'apptsDone');
  });
  const tm = team.m, pm = team.prev;
  if (pm && pm.revenue > 0 && tm.revenue < pm.revenue * 0.85) add('warn', 'Sales are down vs the prior period', usd(tm.revenue) + ' vs ' + usd(pm.revenue) + ' (' + Math.round((tm.revenue / pm.revenue - 1) * 100) + '%).', null, 'results', 'revenue');
  if (pm && pm.revenue > 0 && tm.revenue > pm.revenue * 1.15) add('good', 'Sales are up vs the prior period', usd(tm.revenue) + ' vs ' + usd(pm.revenue) + ' (+' + Math.round((tm.revenue / pm.revenue - 1) * 100) + '%).', null, 'results', 'revenue');
  if (tm.winRate != null && tm.clientsWon + tm.clientsLost >= 5 && tm.winRate < T.winRate - 10) add('warn', 'Team win rate is ' + tm.winRate + '%', 'Target ' + T.winRate + '%. Check pricing, follow-up speed and what is being declined.', null, 'conversion', 'winRate');
  const lr = tm.lostReasons.filter(function (x) { return x.reason !== 'No reason given'; });
  if (tm.lost.count >= 3 && lr.length && lr[0].count / tm.lost.count >= 0.4) add('info', '“' + lr[0].reason + '” is the top reason quotes are lost', lr[0].count + ' of ' + tm.lost.count + ' lost quotes (' + usd(lr[0].total) + ').', null, 'conversion', 'winRate');
  addList('warn', null, 'conversion', (tm._lostNoReason || []).map(function (e) { return qItem('lost', e, 'Lost ' + (e.lostDay || '') + (e.no ? ' · Quote #' + e.no : '') + ' · no reason picked'); }),
    function (l) { return plural(l.length, 'lost quote') + (l.length === 1 ? ' has' : ' have') + ' no reason'; }, function () { return 'Open the client’s Quotes tab and pick why it was lost — the reasons are how you find the leak.'; });
  const srcs = team.sources.filter(function (s) { return s.leads >= 3; });
  srcs.forEach(function (s) { if (s.unreached >= 2 && s.unreached / s.leads >= 0.3) add('info', Math.round(s.unreached / s.leads * 100) + '% of ' + s.source + ' leads never answer', s.unreached + ' of ' + s.leads + ' were marked “couldn’t reach”. A same-hour text or email before the call may get more replies.', null, 'sources', 'leads'); });
  srcs.forEach(function (s) { if (s.quoted === 0) add('warn', s.leads + ' leads from ' + s.source + ' never got a quote', 'Either poor-quality leads or nobody followed up.', null, 'sources', 'leads'); });
  const bestSrc = team.sources.filter(function (s) { return s.lifetimeClients >= 4 && s.lifetimeCloseRate != null; }).sort(function (a, b) { return b.lifetimeCloseRate - a.lifetimeCloseRate; })[0];
  if (bestSrc && bestSrc.lifetimeCloseRate >= 40) add('info', bestSrc.source + ' is the best source', 'Closes ' + bestSrc.lifetimeCloseRate + '% of the clients who get a quote' + (bestSrc.avgTicket ? ', average ticket ' + usd(bestSrc.avgTicket) : '') + '. Feed it.', null, 'sources', 'leads');
  if (ops) {
    const rc = ops.receivables;
    // past due comes from the receivables ledger (verified invoices and applied payments), not from whole job totals marked invoiced
    const vr = ops.verifiedReceivables;
    if (vr && vr.ok && vr.pastDue > 0) add('bad', usd(vr.pastDue) + ' of verified receivables is past due', 'From invoices and the payments applied to them. Details in Tools → Receivables.', null, 'cash');
    if (vr && vr.unverified && vr.unverified.count) add('warn', vr.unverified.count + ' receivable' + (vr.unverified.count === 1 ? '' : 's') + ' not verified yet', usd(vr.unverified.total) + ' is kept out of receivables until verified (Tools → Receivables → Review).', null, 'cash');
    if (vr && !vr.ok) add('warn', 'Receivables could not be checked', (vr.error || 'A reconciliation check failed') + '. See Tools → Receivables.', null, 'cash');
    const R0 = ops._recv || { late: [], notInv: [] };
    addList('warn', null, 'cash', R0.notInv.map(function (j) { return jItem('notinv', j, 'Finished ' + (days(j.completedDay, F.today) || 0) + ' days ago, not invoiced' + (j.jobNo ? ' · Job #' + j.jobNo : '')); }),
      function (l) { return plural(l.length, 'completed job') + ' not invoiced'; }, function (l, t) { return usd(t) + ' — finish and send the invoice.'; });
  }
  const us = team.pipe.unscheduled;
  if (us.count && us.oldest > T.unscheduledJobDays) addList('warn', null, 'ops', (team.pipe._lists ? team.pipe._lists.unscheduled : []).slice().sort(function (a, b) { return String(a.createdDay).localeCompare(String(b.createdDay)); }).map(function (j) { return jItem('unsched', j, 'Sold ' + (days(j.createdDay, F.today) || 0) + ' days ago, no install date' + (j.jobNo ? ' · Job #' + j.jobNo : '')); }),
    function (l) { return plural(l.length, 'sold job') + ' without an install date'; }, function (l, t) { return usd(t) + ' — sold but not scheduled is the easiest revenue to lose.'; });
  const top = reps.map(function (n) { return { n: n, r: views.reps[n].m.revenue }; }).sort(function (a, b) { return b.r - a.r; })[0];
  if (top && tm.revenue > 0 && reps.length > 1 && top.r / tm.revenue > 0.65) add('info', Math.round(top.r / tm.revenue * 100) + '% of sales come from ' + top.n, 'Heavy reliance on one person is a business risk.', top.n, 'results', 'revenue');
  const order = { bad: 0, warn: 1, info: 2, good: 3 };
  return out.sort(function (a, b) { return order[a.level] - order[b.level]; });
}

// ---------------------------------------------------------------- build
function build(opts) {
  opts = opts || {};
  const F = facts(), T = targets();
  const P = resolvePeriod(opts.period, F.today);
  const lastMonthP = date.resolvePeriod('last_month');
  // reps: everyone on the team list who is a salesperson/admin, plus anyone who has sold under another name
  const names = F.staff.map(function (e) { return e.name; });
  const extra = {}; F.deals.forEach(function (d) { if (d.rep && d.rep !== 'Unassigned' && names.indexOf(d.rep) < 0) extra[d.rep] = 1; });
  F.quotes.forEach(function (e) { if (e.rep && e.rep !== 'Unassigned' && names.indexOf(e.rep) < 0) extra[e.rep] = 1; });
  const reps = names.concat(Object.keys(extra));
  const goalOf = {}; F.staff.forEach(function (e) { goalOf[e.name] = num(e.goalMonthly) || null; });
  const teamGoal = sum(F.staff.map(function (e) { return num(e.goalMonthly); })) || null;

  function view(rep) {
    const m = metrics(F, P, rep, T), prev = P.prev ? metrics(F, P.prev, rep, T) : null;
    // win rate for weighting the pipeline: last 180 days of decided quotes, falling back to 30 %
    const wr = metrics(F, { start: date.addDays(F.today, -180), end: F.today, days: 181 }, rep, T).winRate;
    const lm = r2(sum(F.deals.filter(function (d) { return (rep == null || d.rep === rep) && inP(d.day, lastMonthP); }).map(function (d) { return d.total; })));
    const pipe = pipeline(F, rep, T, wr == null ? null : Math.min(70, Math.max(10, wr)));
    const pc = pace(F, rep, rep == null ? teamGoal : goalOf[rep], lm);
    pipe.coverage = pc.gap > 0 ? r1(pipe.weighted / pc.gap) : (pc.goal ? 99 : null);
    return { name: rep, m: m, prev: prev, pipe: pipe, pace: pc, sources: sources(F, P, rep), mix: mix(F, P, rep), mixDetail: mixDetail(F, P, rep), trend: trends(F, rep, T), goalMonthly: rep == null ? teamGoal : goalOf[rep],
      score: null };
  }
  const views = { team: view(null), reps: {} };
  reps.forEach(function (n) { views.reps[n] = view(n); });
  Object.keys(views.reps).concat(['__team']).forEach(function (k) {
    const v = k === '__team' ? views.team : views.reps[k];
    v.score = scorecard(v.m, v.pipe, T, { coverage: v.pipe.coverage });
  });
  const ops = operations(F, P, T);
  // drop reps with no footprint at all in the period or pipeline, so the table stays readable
  const seen = {};
  [F.quotes, F.clientList, F.events, F.jobs, F.deals, F.contacts].forEach(function (list) { list.forEach(function (x) { if (x.rep) seen[x.rep] = 1; }); });
  const active = reps.filter(function (n) { return n !== 'Unassigned' ? (seen[n] || goalOf[n]) : seen[n]; });   // someone with no records and no goal (a shared login, say) stays off the page
  const roster = F.staff.reduce(function (o, e) { o[e.name] = { id: e.id, role: e.role }; return o; }, {});
  return {
    ok: true, generatedAt: new Date().toISOString(), today: F.today,
    period: { key: P.key, label: P.label, start: P.start, end: P.end, days: P.days, inProgress: P.inProgress, prev: P.prev },
    periods: PERIOD_LABELS.map(function (p) { return { key: p[0], label: p[1] }; }),
    reps: active.map(function (n) { return { name: n, id: roster[n] ? roster[n].id : null, role: roster[n] ? roster[n].role : null, goalMonthly: goalOf[n] || null }; }),
    team: views.team, byRep: views.reps, ops: ops,
    insights: insights(F, views, ops, T, active), targets: T, defaults: DEFAULT_TARGETS, targetLabels: TARGET_LABEL,
    totals: { clients: F.clientList.length, quotes: F.quotes.length, deals: F.deals.length, jobs: F.jobs.length, events: F.events.length },
    gaps: [
      'First contact is counted as the day the client was added. Leads who never answer can be marked “Couldn’t reach” on the client, and they are counted separately from the funnel.',
      'Margin and gross profit are only known for quotes saved after commission tracking began (' + views.team.m.marginKnown + ' of ' + views.team.m.count + ' closed deals in this period).',
      'Quotes lost before reasons were recorded show “No reason given”. Open the client’s Quotes tab to add one.',
    ],
  };
}

/** The KPI block the Reports page shows: team + each salesperson's period metrics (and the same for the period before), plus the pipeline right now.
 *  periods: { reportKey: performancePeriodKey | 'today' }. Read-only. */
function kpiReport(periods) {
  const F = facts(), T = targets();
  const names = F.staff.map(function (e) { return e.name; });
  const extra = {}; F.deals.concat(F.quotes).forEach(function (x) { if (x.rep && x.rep !== 'Unassigned' && names.indexOf(x.rep) < 0) extra[x.rep] = 1; });
  const reps = names.concat(Object.keys(extra), ['Unassigned']);
  function resolve(key) {
    if (key === 'today') { const t = F.today; const y = date.addDays(t, -1); return { key: 'today', label: 'Today', start: t, end: t, days: 1, prev: { start: y, end: y } }; }
    return resolvePeriod(key, F.today);
  }
  const out = { generatedAt: new Date().toISOString(), targets: T, periods: {}, pipeline: {} };
  Object.keys(periods).forEach(function (name) {
    const P = resolve(periods[name]); const bucket = { team: { m: metrics(F, P, null, T), prev: P.prev ? metrics(F, P.prev, null, T) : null }, reps: {} };
    reps.forEach(function (n) { bucket.reps[n] = { m: metrics(F, P, n, T) }; });
    out.periods[name] = bucket;
  });
  const wr = metrics(F, { start: date.addDays(F.today, -180), end: F.today, days: 181 }, null, T).winRate, w = wr == null ? null : Math.min(70, Math.max(10, wr));
  out.pipeline.team = pipeline(F, null, T, w); reps.forEach(function (n) { out.pipeline[n] = pipeline(F, n, T, w); });
  out.marginNote = 'Margin and gross profit are only known for quotes saved after commission tracking began.';
  return out;
}


// ---------------------------------------------------------------- what is behind a number (tap a tile)
/** opts: { metric, period, rep } -> { title, note, rows: [{ name, sub, value, tag, tone, clientId, phone }] } */
function detail(opts) {
  opts = opts || {};
  const F = facts(), T = targets(), key = str(opts.period) || 'this_month';
  const P = key === 'today' ? { key: 'today', label: 'Today', start: F.today, end: F.today, days: 1 } : resolvePeriod(key, F.today);
  const rep = opts.rep && opts.rep !== 'all' ? str(opts.rep) : null;
  const m = metrics(F, P, rep, T), L = m._L, metric = str(opts.metric);
  const money = function (n) { return n == null ? '' : '$' + num(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
  const phoneOf = function (cid) { const c = cid && F.clients[cid] && F.clients[cid].c; return c ? str(c.phone) : ''; };
  const nameOf = function (cid, fb) { const c = cid && F.clients[cid] && F.clients[cid].c; return (c ? (str(c.firstName) + ' ' + str(c.lastName)).trim() : '') || fb || 'Client'; };
  const row = function (o) { o.phone = o.phone != null ? o.phone : phoneOf(o.clientId); return o; };
  const who = (rep ? rep + ' · ' : '') + P.label;
  let title = '', note = '', rows = [], extra = null;
  // the flooring types on a deal (from its rooms), for filtering the list
  const typesOf = function (d) { try { const rp = roomProducts(d); if (!rp) return []; const t = {}; rp.rows.forEach(function (x) { if (x.ft) t[x.ft] = 1; }); return Object.keys(t); } catch (e) { return []; } };
  // newest sale first; each row also carries its day, amount, salesperson and flooring types so the list can be re-sorted and filtered
  const dealRows = function (val, sub) { return L.deals.slice().sort(function (a, b) { return String(b.day).localeCompare(String(a.day)) || b.total - a.total; }).map(function (d) { return row({ name: d.client || nameOf(d.clientId), clientId: d.clientId, sub: sub(d), value: val(d), day: d.day || '', amount: num(d.total), rep: d.rep || '', types: typesOf(d), no: d.no || '' }); }); };
  const dayTxt = function (d) { return d ? d.slice(5).replace('-', '/') : ''; };
  const dealSub = function (d) { return 'Sold ' + dayTxt(d.day) + (d.no ? ' · Quote #' + d.no : '') + (d.rep ? ' · ' + d.rep : ''); };
  const sold = function (c) { return L.saleOf(c.id).sold; };
  const leadAskWhy = function (c) { return !c.firstApptAt && !c.hasSale && !c.unreached; };
  const leadTag = function (c) { const k = noApptKind(c); return k && !(rep && k === 'Bought without an appointment' && !sold(c)) ? k : (sold(c) ? 'Bought' : (c.firstSentAt ? 'Quote sent' : 'Appointment')); };
  const leadRow = function (c, plain) {
    const k = noApptKind(c), age = c.createdDay ? days(c.createdDay, F.today) : null;
    return row({ name: nameOf(c.id), clientId: c.id,
      sub: 'Added ' + dayTxt(c.createdDay) + (age != null ? ' (' + plural(age, 'day') + ' ago)' : '') + ' · ' + c.source + (!rep && c.rep ? ' · ' + c.rep : '') + (c.firstApptDay ? ' · first appointment ' + dayTxt(c.firstApptDay) : '') + (c.noApptNote ? ' · “' + c.noApptNote + '”' : '') + (c.unreachableFlag && c.unreached ? ' · couldn’t reach' : ''),
      value: sold(c) ? money(L.saleOf(c.id).total) : '', tag: plain ? '' : leadTag(c), day: c.createdDay || '', amount: sold(c) ? num(L.saleOf(c.id).total) : null, rep: c.rep || '', source: c.source || '',
      tone: sold(c) ? 'good' : (k === NO_REASON ? 'warn' : (c.unreached ? 'bad' : '')), why: leadAskWhy(c), reason: c.noApptReason || '' });
  };
  if (metric.indexOf('noappt:') === 0) {
    const want = metric.slice(7), list = L.leads.filter(function (c) { return noApptKind(c) === want; }).sort(function (a, b) { return String(b.createdDay).localeCompare(String(a.createdDay)); });
    title = want; note = list.length + ' new lead' + (list.length === 1 ? '' : 's') + ' without an appointment · ' + (want === NO_REASON ? 'nobody has said why yet. Tap “Why?” to record it.' : want === 'Never answered' ? 'marked “couldn’t reach”.' : want === 'Bought without an appointment' ? 'they bought without a visit.' : want === 'Quoted without an appointment' ? 'a quote was written without a visit (phone, photo or text quote).' : 'the reason picked on the client.');
    return { metric: metric, title: title, who: who, note: note, rows: list.map(function (c) { return leadRow(c); }).slice(0, 300), more: Math.max(0, list.length - 300) };
  }
  if (metric.indexOf('lost:') === 0) {
    const want = metric.slice(5), list = (L.lostQuotes || []).filter(function (e) { return (e.lostReason || 'No reason given') === want; });
    title = 'Lost quotes · ' + want; note = list.length + ' quote' + (list.length === 1 ? '' : 's') + ' marked Declined or Expired with this reason · ' + money(list.reduce(function (t, e) { return t + num(e.total); }, 0)) + (want === 'No reason given' ? '. Open the client’s Quotes tab and tap “Add reason”.' : '');
    return { metric: metric, title: title, who: who, note: note, rows: list.map(function (e) { return row({ name: e.client || nameOf(e.clientId), clientId: e.clientId, sub: 'Sent ' + dayTxt(e.sentDay || e.createdDay) + (e.no ? ' · Quote #' + e.no : '') + (!rep && e.rep ? ' · ' + e.rep : '') + (e.lostNote ? ' · “' + e.lostNote + '”' : ''), value: money(e.total), tone: 'bad' }); }).slice(0, 300), more: 0 };
  }
  switch (metric) {
    case 'revenue': case 'avgTicket': case 'revPerAppt':
      title = 'Closed deals'; note = L.deals.length + ' deals · ' + money(m.revenue) + (m.avgTicket != null ? ' · average ' + money(m.avgTicket) : '');
      rows = dealRows(function (d) { return money(d.total); }, dealSub); break;
    case 'marginSent': {   // the margin call-out: which quotes went out (and which sold) under the target margin, lowest first
      const optsOf = function (e) {
        const c = e && e.comm; if (!c) return [];
        const arr = Array.isArray(c.options) && c.options.length ? c.options : [c];
        return arr.filter(function (o) { return o && o.marginSold != null && isFinite(Number(o.marginSold)) && num(o.base) > 0; }).map(function (o) { return { name: str(o.name || o.optionName), ms: num(o.marginSold) }; });
      };
      let tracked = 0; const low = [];
      L.sent.forEach(function (e) { const os = optsOf(e); if (!os.length) return; tracked++; const lo = Math.min.apply(null, os.map(function (o) { return o.ms; })); if (lo < T.marginTarget) low.push({ e: e, os: os, lo: lo }); });
      low.sort(function (a, b) { return a.lo - b.lo; });
      const soldLow = L.deals.filter(function (d) { return d.ms != null && d.ms < T.marginTarget; }).sort(function (a, b) { return a.ms - b.ms; });
      title = 'Low-margin quotes';
      note = 'Target ' + T.marginTarget + '%, floor ' + T.marginFloor + '%. ' + low.length + ' of the ' + tracked + ' quotes sent in this period (with margin tracked) have an option under the target' + (rep ? ' (' + rep + ')' : '') + '. The percentage is the lowest option on the quote. ' + soldLow.length + ' closed deal' + (soldLow.length === 1 ? ' is' : 's are') + ' also under target (marked Sold).';
      rows = low.map(function (x) {
        return row({ name: x.e.client || nameOf(x.e.clientId), clientId: x.e.clientId, sub: 'Sent ' + dayTxt(x.e.sentDay) + (x.e.no ? ' · Quote #' + x.e.no : '') + (x.e.rep && !rep ? ' · ' + x.e.rep : '') + ' · ' + money(x.e.total) + ' · ' + x.os.map(function (o) { return (o.name || 'Option') + ' ' + r1(o.ms) + '%'; }).join(' · '), value: r1(x.lo) + '%', tag: 'Sent', tone: x.lo < T.marginFloor ? 'bad' : 'warn' });
      }).concat(soldLow.map(function (d) {
        return row({ name: d.client || nameOf(d.clientId), clientId: d.clientId, sub: dealSub(d) + ' · ' + money(d.total) + (d.gp != null ? ' · profit ' + money(d.gp) : ''), value: r1(d.ms) + '%', tag: 'Sold', tone: d.ms < T.marginFloor ? 'bad' : 'warn' });
      }));
      break;
    }
    case 'gp': case 'margin': case 'gpPerDeal':
      title = 'Margin on each deal'; note = 'Weighted margin ' + (m.margin == null ? '—' : m.margin + '%') + ' · target ' + T.marginTarget + '%, floor ' + T.marginFloor + '%. Deals without margin tracking show “—”.';
      rows = L.deals.slice().sort(function (a, b) { return (a.ms == null ? 999 : a.ms) - (b.ms == null ? 999 : b.ms); }).map(function (d) { return row({ name: d.client || nameOf(d.clientId), clientId: d.clientId, sub: dealSub(d) + (d.gp != null ? ' · profit ' + money(d.gp) : ''), value: d.ms == null ? '—' : r1(d.ms) + '%', tone: d.ms == null ? '' : (d.ms < T.marginFloor ? 'bad' : (d.ms < T.marginTarget ? 'warn' : 'good')) }); }); break;
    case 'discount':
      title = 'Discount on each deal'; note = 'Average ' + (m.discAvg == null ? '—' : m.discAvg + '%') + ' · a negative discount means the price was set above the calculated price.';
      rows = L.deals.filter(function (d) { return d.disc != null; }).sort(function (a, b) { return num(b.disc) - num(a.disc); }).map(function (d) { return row({ name: d.client || nameOf(d.clientId), clientId: d.clientId, sub: dealSub(d) + ' · ' + money(d.total), value: r1(num(d.disc)) + '%', tone: num(d.disc) > T.maxDiscount ? 'bad' : '' }); }); break;
    case 'commission':
      title = 'Commission on each deal'; note = money(m.commission) + ' total';
      rows = L.deals.filter(function (d) { return d.commAmt != null; }).sort(function (a, b) { return b.commAmt - a.commAmt; }).map(function (d) { return row({ name: d.client || nameOf(d.clientId), clientId: d.clientId, sub: dealSub(d) + ' · sale ' + money(d.base), value: money(d.commAmt) }); }); break;
    case 'winRate':
      title = 'Clients won and lost'; note = m.clientsWon + ' won · ' + m.clientsLost + ' lost (turned every quote down). A client sent several options counts once. Clients still deciding are not counted.';
      rows = L.won.map(function (g) { return row({ name: g.client || nameOf(g.clientId), clientId: g.clientId, sub: plural(g.quotes.length, 'quote') + ' signed' + (g.quotes[0] && g.quotes[0].no ? ' · Quote #' + g.quotes.map(function (e) { return e.no; }).filter(Boolean).join(', #') : ''), value: money(g.total), tag: 'Won', tone: 'good' }); })
        .concat(L.lost.map(function (g) { return row({ name: g.client || nameOf(g.clientId), clientId: g.clientId, sub: plural(g.quotes.length, 'quote') + ' declined/expired' + (g.reason ? ' · ' + g.reason : ''), value: money(g.total), tag: 'Lost', tone: 'bad' }); })); break;
    case 'sentClose': case 'sentCloseDollar':
      title = 'Clients sent a quote'; note = m.sentClientsSold + ' of ' + m.sentClients + ' clients bought (' + (m.sentCloseRate == null ? '—' : m.sentCloseRate + '%') + ') from ' + L.sent.length + ' quotes sent. By dollars: what they bought ÷ the biggest option each was offered (' + (m.sentCloseRateDollar == null ? '—' : m.sentCloseRateDollar + '%') + ').';
      rows = L.sentClients.slice().sort(function (a, b) { return (b.sold - a.sold) || (Math.max(b.offer, b.soldAmt) - Math.max(a.offer, a.soldAmt)); }).map(function (g) { return row({ name: g.client || nameOf(g.clientId), clientId: g.clientId, sub: plural(g.quotes.length, 'quote') + ' sent · biggest option ' + money(g.offer), value: g.sold ? money(g.soldAmt) : money(g.offer), tag: g.sold ? 'Bought' : (g.quotes.every(function (e) { return e.lost; }) ? 'Lost' : 'Open'), tone: g.sold ? 'good' : (g.quotes.every(function (e) { return e.lost; }) ? 'bad' : '') }); }); break;
    case 'apptToQuote': case 'apptToSale':
      title = 'Clients seen at an appointment'; note = L.apptClientIds.length + ' clients with a completed estimate or measure';
      rows = L.apptClientIds.map(function (cid) { const c = F.clients[cid] || {}, sa = L.apptSale[cid] || {}; return row({ name: nameOf(cid), clientId: cid, sub: (c.hasQuote ? 'Quoted' : 'No quote yet') + (sa.sold ? ' · bought ' + money(sa.total) : ''), value: '', tag: sa.sold ? 'Bought' : (c.hasQuote ? 'Quoted' : 'No quote'), tone: sa.sold ? 'good' : (c.hasQuote ? '' : 'warn') }); })
        .sort(function (a, b) { return String(a.tag).localeCompare(String(b.tag)); }); break;
    case 'viewRate':
      title = 'Quotes sent by link'; note = m.viewedN + ' of ' + m.trackedN + ' opened by the customer';
      rows = L.withLink.map(function (e) { const v = e.view || {}; return row({ name: e.client || nameOf(e.clientId), clientId: e.clientId, sub: 'Sent ' + dayTxt(e.sentDay) + (e.no ? ' · Quote #' + e.no : '') + ' · ' + money(e.total), value: v.views ? plural(v.views, 'view') : 'Not opened', tone: v.views ? 'good' : 'warn' }); })
        .sort(function (a, b) { return String(a.value).localeCompare(String(b.value)); }); break;
    case 'quotesSent': case 'sendLag': case 'sentPerClose': case 'revPerQuoteSent':
      title = 'Quotes sent'; note = L.sent.length + ' quotes to ' + m.sentClients + ' clients · ' + money(m.quotesSent.total);
      rows = L.sent.slice().sort(function (a, b) { return String(b.sentDay).localeCompare(String(a.sentDay)); }).map(function (e) { const lag = e.createdDay && e.sentDay ? days(e.createdDay, e.sentDay) : null; return row({ name: e.client || nameOf(e.clientId), clientId: e.clientId, sub: 'Sent ' + dayTxt(e.sentDay) + (e.no ? ' · Quote #' + e.no : '') + (lag != null ? ' · ' + plural(lag, 'day') + ' after it was written' : '') + (e.rep ? ' · ' + e.rep : ''), value: money(e.total), tag: e.won ? 'Sold' : (e.lost ? 'Lost' : ''), tone: e.won ? 'good' : (e.lost ? 'bad' : '') }); }); break;
    case 'apptToSold': case 'cycle': case 'createToClose':
      title = metric === 'apptToSold' ? 'Days from first appointment to sold' : metric === 'cycle' ? 'Days from quote sent to sold' : 'Days from quote written to sold';
      rows = L.deals.map(function (d) {
        let n = null;
        if (metric === 'apptToSold') { const list = d.clientId && F.apptDays[d.clientId]; const first = list && list.filter(function (x) { return x <= d.day; })[0]; n = first ? days(first, d.day) : null; }
        else if (metric === 'cycle') n = d.q && d.q.sentDay ? days(d.q.sentDay, d.day) : null;
        else n = d.q && d.q.createdDay ? days(d.q.createdDay, d.day) : null;
        return row({ name: d.client || nameOf(d.clientId), clientId: d.clientId, sub: dealSub(d) + ' · ' + money(d.total), value: n == null ? '—' : plural(n, 'day'), _n: n == null ? 1e9 : n });
      }).sort(function (a, b) { return a._n - b._n; }).map(function (r) { delete r._n; return r; }); note = 'Median is the middle deal in this list.'; break;
    case 'apptsDone': case 'showRate': case 'apptsPerClose':
      title = 'Estimates and measures'; note = m.appts.done + ' done · ' + m.appts.noShow + ' no-show · ' + m.appts.cancelled + ' cancelled';
      rows = L.appts.slice().sort(function (a, b) { return String(b.day).localeCompare(String(a.day)); }).map(function (e) { return row({ name: nameOf(e.clientId, str(e.ev.title)), clientId: e.clientId, sub: (e.type === 'MEASUREMENT' ? 'Measure' : 'Estimate') + ' · ' + dayTxt(e.day) + (e.rep ? ' · ' + e.rep : ''), value: '', tag: e.cancelled ? 'Cancelled' : (e.status === 'NO_SHOW' ? 'No-show' : (e.status === 'COMPLETED' ? 'Done' : 'Booked')), tone: e.status === 'COMPLETED' ? 'good' : (e.status === 'NO_SHOW' ? 'bad' : '') }); }); break;
    case 'leads': case 'fn_leads': {
      // New leads, split into who never had an appointment (with why) and who did
      const noA = L.leads.filter(function (c) { return !c.firstApptAt; }).sort(function (a, b) { return ((noApptKind(a) === NO_REASON ? 0 : 1) - (noApptKind(b) === NO_REASON ? 0 : 1)) || String(b.createdDay).localeCompare(String(a.createdDay)); });
      const yesA = L.leads.filter(function (c) { return c.firstApptAt; }).sort(function (a, b) { return String(b.createdDay).localeCompare(String(a.createdDay)); });
      const askable = noA.filter(function (c) { return leadAskWhy(c); }).length, noWhy = noA.filter(function (c) { return noApptKind(c) === NO_REASON; }).length;
      title = 'New leads'; note = L.leads.length + ' clients added in the period · ' + noA.length + ' never had an appointment' + (noWhy ? ' (' + noWhy + ' with no reason yet — tap “Why?” to say why)' : '') + '.';
      rows = [{ header: true, name: 'No appointment · ' + noA.length, sub: askable ? 'Tap “Why?” on a lead to record why they didn’t get one.' : '' }].concat(noA.map(function (c) { return leadRow(c); }))
        .concat([{ header: true, name: 'Had an appointment · ' + yesA.length, sub: '' }]).concat(yesA.map(function (c) { return leadRow(c); })); break;
    }
    case 'fn_reached': case 'fn_appt': case 'fn_quoted': case 'fn_sent': case 'fn_sold': case 'fn_unreached': case 'fn_leadToSold': case 'fn_reachedToSold': {
      const T2 = {
        fn_reached: ['Leads who answered', function (c) { return !c.unreached; }, 'Leads added in the period who were not marked “couldn’t reach”.'],
        fn_appt: ['Leads who had an appointment', function (c) { return !!c.firstApptAt; }, 'Leads added in the period with an estimate or measure on the calendar.'],
        fn_quoted: ['Leads who got a quote', function (c) { return c.hasQuote; }, 'Leads added in the period with a quote written. A quote can be written without an appointment (phone, photo or text quotes).'],
        fn_sent: ['Leads who were sent a quote', function (c) { return !!c.firstSentAt; }, 'Leads added in the period whose quote was sent to them.'],
        fn_sold: ['Leads who bought', function (c) { return sold(c); }, 'Leads added in the period who have bought.'],
        fn_leadToSold: ['Leads who bought', function (c) { return sold(c); }, 'Bought ÷ all new leads.'],
        fn_reachedToSold: ['Leads who bought', function (c) { return sold(c); }, 'Bought ÷ the leads who answered. Leads who never answered are left out of this rate.'],
        fn_unreached: ['Leads who never answered', function (c) { return c.unreached; }, 'Marked “couldn’t reach” on the client, with nothing since (no quote, no appointment).'],
      }[metric];
      const list = L.leads.filter(T2[1]).sort(function (a, b) { return String(b.createdDay).localeCompare(String(a.createdDay)); });
      title = T2[0]; note = list.length + ' of ' + L.leads.length + ' new leads · ' + T2[2];
      rows = list.map(function (c) { return leadRow(c, metric === 'fn_unreached'); }); break;
    }
    case 'toAppt': case 'toQuote': case 'toSent': {
      const f = metric === 'toAppt' ? 'firstApptAt' : metric === 'toQuote' ? 'firstQuoteAt' : 'firstSentAt', what = metric === 'toAppt' ? 'first appointment' : metric === 'toQuote' ? 'first quote' : 'quote sent';
      const list = L.leads.filter(function (c) { return c[f]; }).map(function (c) { const n = days(c.createdDay, ymd(c[f])); return { c: c, n: n == null ? 1e9 : n }; }).sort(function (a, b) { return a.n - b.n; });
      title = 'Days from new lead to ' + what; note = 'Median is the middle lead in this list. ' + (L.leads.length - list.length) + ' of the ' + L.leads.length + ' new leads have no ' + what + ' yet.';
      rows = list.map(function (x) { const r = leadRow(x.c); r.value = x.n === 1e9 ? '—' : plural(x.n, 'day'); r.tag = ''; return r; }); break;
    }
    case 'signedOnline':
      title = 'Quotes signed online'; note = L.sent.filter(function (e) { return e.q && e.q.acceptedBy; }).length + ' quotes accepted from the customer’s link';
      rows = L.sent.filter(function (e) { return e.q && e.q.acceptedBy; }).map(function (e) { return row({ name: e.client || nameOf(e.clientId), clientId: e.clientId, sub: 'Sent ' + dayTxt(e.sentDay) + (e.no ? ' · Quote #' + e.no : '') + ' · signed by ' + str(e.q.acceptedBy), value: money(e.total), tone: 'good' }); }); break;
    case 'belowFloor':
      title = 'Deals under the margin floor'; note = 'Floor ' + T.marginFloor + '% · ' + m.approvals + ' owner-approved';
      rows = L.deals.filter(function (d) { return d.ms != null && d.ms < T.marginFloor; }).sort(function (a, b) { return a.ms - b.ms; }).map(function (d) { return row({ name: d.client || nameOf(d.clientId), clientId: d.clientId, sub: dealSub(d) + ' · ' + money(d.total), value: r1(d.ms) + '%', tone: 'bad' }); }); break;
    case 'followUps':
      title = 'Follow-ups'; note = L.fuDone.length + ' done in the period · ' + L.fuOverdue.length + ' overdue now';
      rows = L.fuOverdue.map(function (e) { return row({ name: nameOf(e.clientId, str(e.ev.title)), clientId: e.clientId, sub: 'Was due ' + dayTxt(e.day) + (e.ev.title ? ' · ' + str(e.ev.title).slice(0, 80) : ''), value: '', tag: 'Overdue', tone: 'bad' }); })
        .concat(L.fuDone.map(function (e) { return row({ name: nameOf(e.clientId, str(e.ev.title)), clientId: e.clientId, sub: 'Done · ' + dayTxt(e.day), value: '', tag: 'Done', tone: 'good' }); })); break;
    default: {
      const pp = pipeline(F, rep, T, null), PL = pp._lists;
      if (metric === 'open' || metric === 'weighted') { title = 'Open quotes'; rows = F.quotes.filter(function (e) { return (rep == null || e.rep === rep) && e.open; }).sort(function (a, b) { return b.total - a.total; }).map(function (e) { return row({ name: e.client || nameOf(e.clientId), clientId: e.clientId, quoteId: e.id, unassigned: e.rep === 'Unassigned', sub: 'Sent ' + dayTxt(e.sentDay || e.createdDay) + (e.no ? ' · Quote #' + e.no : '') + (e.rep ? ' · ' + e.rep : '') + (e.createdDay ? ' · made ' + e.createdDay : ''), value: money(e.total) }); }); extra = { canExclude: true, reps: assignableReps(), notCounted: F.notCounted.filter(function (e) { return rep == null || e.rep === rep; }).length, rep: rep || '' }; note = rows.length + ' open quotes. Quotes for clients who already bought one of their options are left out.'; }
      else if (metric === 'notCounted') {
        title = 'Quotes not counted'; note = 'Marked “don’t count” (old clients filled in when we moved to the app). They are left out of open quotes, win rate, close rate and the pipeline. Tap Count it again to put one back.';
        rows = F.notCounted.filter(function (e) { return rep == null || e.rep === rep; }).sort(function (a, b) { return b.total - a.total; }).map(function (e) { return row({ name: e.client || nameOf(e.clientId), clientId: e.clientId, quoteId: e.id, back: true, sub: (e.no ? 'Quote #' + e.no : 'Quote') + (e.rep ? ' · ' + e.rep : '') + (e.createdDay ? ' · made ' + e.createdDay : '') + ' · ' + String(e.status || '').toLowerCase().replace(/_/g, ' '), value: money(e.total) }); });
        extra = { canExclude: true, rep: rep || '' };
      }
      else if (metric === 'stale') { title = 'Quotes going cold'; rows = PL.stale.map(function (x) { return row({ name: x.client, clientId: x.clientId, sub: x.age + ' days since it was sent' + (x.no ? ' · Quote #' + x.no : '') + ' · nothing booked next', value: money(x.total) }); }); }
      else if (metric === 'coverage') { title = 'Open quotes covering the goal'; rows = F.quotes.filter(function (e) { return (rep == null || e.rep === rep) && e.open; }).sort(function (a, b) { return b.total - a.total; }).map(function (e) { return row({ name: e.client || nameOf(e.clientId), clientId: e.clientId, sub: 'Sent ' + dayTxt(e.sentDay || e.createdDay) + (e.no ? ' · Quote #' + e.no : '') + (e.rep ? ' · ' + e.rep : ''), value: money(e.total) }); }); note = 'Coverage is the open quotes (weighted by win rate) compared with what is still needed for the monthly goal. These are the open quotes behind it.'; }
      else if (metric === 'hot') { title = 'Hot right now'; note = 'Opened 2 or more times in the last 2 days — a call now beats a text.'; rows = PL.hot.map(function (h) { const e = h.e; return row({ name: e.client || nameOf(e.clientId), clientId: e.clientId, sub: 'Opened ' + h.views + ' times' + (e.no ? ' · Quote #' + e.no : '') + (e.rep ? ' · ' + e.rep : ''), value: money(e.total), tag: 'Hot', tone: 'good' }); }); }
      else if (metric === 'drafts') { title = 'Written, never sent'; note = 'Quotes written 3 to 60 days ago that were never sent to the customer.'; rows = PL.drafts.slice().sort(function (a, b) { return String(a.createdDay).localeCompare(String(b.createdDay)); }).map(function (e) { return row({ name: e.client || nameOf(e.clientId), clientId: e.clientId, sub: 'Written ' + plural(days(e.createdDay, F.today) || 0, 'day') + ' ago' + (e.no ? ' · Quote #' + e.no : '') + (e.rep ? ' · ' + e.rep : ''), value: money(e.total) }); }); }
      else if (metric === 'notInvoiced' || metric === 'unpaid') {
        const live = F.jobs.filter(function (j) { return j.status !== 'CANCELLED'; });
        const list = metric === 'notInvoiced' ? live.filter(function (j) { return j.status === 'COMPLETED' && !j.invoicedDay; }) : live.filter(function (j) { return j.invoicedDay && !j.paidDay; });
        title = metric === 'notInvoiced' ? 'Installs done, not invoiced' : 'Invoiced, not paid';
        note = 'From the jobs marked done / invoiced in the app. For a list checked against your Catalog invoices and a way to record payments, open Management → Installs done, not paid.';
        rows = list.sort(function (a, b) { return String(metric === 'notInvoiced' ? a.completedDay : a.invoicedDay).localeCompare(String(metric === 'notInvoiced' ? b.completedDay : b.invoicedDay)); }).map(function (j) { return row({ name: nameOf(j.clientId), clientId: j.clientId, sub: (metric === 'notInvoiced' ? 'Finished ' + dayTxt(j.completedDay) + ' · ' + plural(days(j.completedDay, F.today) || 0, 'day') + ' ago' : 'Invoiced ' + dayTxt(j.invoicedDay) + ' · ' + plural(days(j.invoicedDay, F.today) || 0, 'day') + ' ago') + (j.jobNo ? ' · Job #' + j.jobNo : ''), value: money(j.total) }); });
      }
      else if (metric === 'acceptedNotConverted') { title = 'Signed, job not made'; rows = PL.accepted.map(function (e) { return row({ name: e.client || nameOf(e.clientId), clientId: e.clientId, sub: 'Accepted ' + dayTxt(e.closeDay) + (e.no ? ' · Quote #' + e.no : ''), value: money(e.total) }); }); }
      else if (metric === 'unscheduled') { title = 'Sold, not scheduled'; rows = PL.unscheduled.map(function (j) { return row({ name: nameOf(j.clientId), clientId: j.clientId, sub: 'Sold ' + dayTxt(j.createdDay) + (j.jobNo ? ' · Job #' + j.jobNo : '') + ' · ' + plural(days(j.createdDay, F.today) || 0, 'day') + ' waiting', value: money(j.total) }); }); }
      else if (metric === 'booked') { title = 'Booked installs'; rows = F.jobs.filter(function (j) { return (rep == null || j.rep === rep) && (j.status === 'SCHEDULED' || j.status === 'IN_PROGRESS'); }).map(function (j) { return row({ name: nameOf(j.clientId), clientId: j.clientId, sub: (j.schedDay ? 'Install ' + dayTxt(j.schedDay) : 'Scheduled') + (j.jobNo ? ' · Job #' + j.jobNo : ''), value: money(j.total) }); }); }
      else return { error: 'unknown_metric' };
    }
  }
  const NOW = { open: 1, weighted: 1, coverage: 1, stale: 1, hot: 1, drafts: 1, acceptedNotConverted: 1, unscheduled: 1, booked: 1, notInvoiced: 1, unpaid: 1, notCounted: 1 };
  return Object.assign({ metric: metric, title: title, who: NOW[metric] ? (rep ? rep + ' · ' : '') + 'Right now' : who, note: note, rows: rows.slice(0, 300), more: Math.max(0, rows.length - 300) }, extra || {});
}
function plural(n, a) { return n + ' ' + a + (n === 1 ? '' : 's'); }


// ---------------------------------------------------------------- one salesperson's own scorecard
/**
 * A salesperson's scorecard: only their own numbers (never the team's or anyone else's — with two reps a team figure
 * gives the other rep's away), against the owner's targets, with plain tips on what to work on.
 * opts: { period, rep } — rep is the signed-in salesperson's name (the route decides who may ask for whom).
 */
function repScorecard(opts) {
  opts = opts || {};
  const F = facts(), T = targets(), P = resolvePeriod(opts.period, F.today);
  const rep = str(opts.rep);
  const staff = F.staff.filter(function (e) { return e.name === rep; })[0] || null;
  const m = metrics(F, P, rep, T), prev = P.prev ? metrics(F, P.prev, rep, T) : null;
  // "likely" on open quotes uses this rep's close rate on quotes sent over the last 180 days (the scorecard has no win rate)
  const cr = metrics(F, { start: date.addDays(F.today, -180), end: F.today, days: 181 }, rep, T).sentCloseRate;
  const pipe = pipeline(F, rep, T, cr == null ? null : Math.min(70, Math.max(10, cr)));
  const lastMonthP = date.resolvePeriod('last_month');
  const lm = r2(sum(F.deals.filter(function (d) { return d.rep === rep && inP(d.day, lastMonthP); }).map(function (d) { return d.total; })));
  const goal = staff ? (num(staff.goalMonthly) || null) : null;
  const pc = pace(F, rep, goal, lm);
  pipe.coverage = pc.gap > 0 ? r1(pipe.weighted / pc.gap) : (pc.goal ? 99 : null);
  const score = scorecard(m, pipe, T, { coverage: pipe.coverage }).filter(function (x) { return x.key !== 'winRate'; });
  const tr = trends(F, rep, T);
  tr.months.forEach(function (x) { delete x.byRep; });   // only ever this rep's
  const avgComm = function (x) { const n = x && x._L ? x._L.deals.filter(function (d) { return d.commAmt != null; }).length : 0; return n ? r2(x.commission / n) : null; };
  const out = {
    ok: true, generatedAt: new Date().toISOString(), today: F.today, rep: rep, goalMonthly: goal,
    period: { key: P.key, label: P.label, start: P.start, end: P.end, days: P.days, inProgress: P.inProgress, prev: P.prev },
    periods: PERIOD_LABELS.map(function (p) { return { key: p[0], label: p[1] }; }),
    m: m, prev: prev, avgCommission: avgComm(m), prevAvgCommission: avgComm(prev),
    pipe: { open: pipe.open, weighted: pipe.weighted, weightRate: pipe.weightRate, aging: pipe.aging, stale: pipe.stale, hot: pipe.hot, drafts: pipe.drafts,
      acceptedNotConverted: pipe.acceptedNotConverted, unscheduled: pipe.unscheduled, booked: pipe.booked, coverage: pipe.coverage },
    pace: pc, trend: tr, score: score, sources: sources(F, P, rep), targets: T,
    note: 'Average commission and margin count the sales whose quote was saved after commission tracking began (' + m.marginKnown + ' of ' + m.count + ' in this period).',
  };
  out.tips = repTips(out, T);
  return out;
}
/** Plain "what to work on" lines from the rep's own numbers against the owner's targets, most important first. */
function repTips(x, T) {
  const m = x.m, tips = [];
  const add = function (weight, text, metric) { tips.push({ weight: weight, text: text, metric: metric || '' }); };
  if (m.followUps.overdue > 0) add(10, m.followUps.overdue + ' follow-up' + (m.followUps.overdue === 1 ? ' is' : 's are') + ' overdue. Clear those first — a quote with no follow-up is the easiest sale to lose.', 'followUps');
  if (x.pipe.stale.count > 0) add(9, x.pipe.stale.count + ' sent quote' + (x.pipe.stale.count === 1 ? '' : 's') + ' (' + usd(x.pipe.stale.total) + ') ha' + (x.pipe.stale.count === 1 ? 's' : 've') + ' no next step booked after ' + T.staleQuoteDays + ' days. Call and put a follow-up on the calendar.', 'stale');
  if (x.pipe.hot.count > 0) add(9, x.pipe.hot.count + ' customer' + (x.pipe.hot.count === 1 ? ' has' : 's have') + ' opened their quote more than once in the last two days. Call them today.', 'hot');
  if (x.pipe.acceptedNotConverted.count > 0) add(8, x.pipe.acceptedNotConverted.count + ' signed quote' + (x.pipe.acceptedNotConverted.count === 1 ? ' is' : 's are') + ' not a job yet. Convert ' + (x.pipe.acceptedNotConverted.count === 1 ? 'it' : 'them') + ' so the materials get ordered.', 'acceptedNotConverted');
  if (m.sentCloseRate != null && m.sentCloseRate < T.sentCloseRate) add(7, 'Close rate is ' + m.sentCloseRate + '% (target ' + T.sentCloseRate + '%). Follow up within 2 days of sending every quote and ask what would make them go ahead.', 'sentClose');
  if (m.appts.toSale != null && m.appts.clients >= 3 && m.appts.toSale < T.sentCloseRate) add(6, 'Of ' + m.appts.clients + ' clients you met, ' + m.appts.toSale + '% bought. Try closing at the appointment: price it there and ask for the deposit.', 'apptToSale');
  if (m.viewRate != null && m.viewRate < T.quoteViewRate) add(6, 'Only ' + m.viewRate + '% of your sent quotes were opened by the customer (target ' + T.quoteViewRate + '%). Text the link and call to walk them through it.', 'viewRate');
  if (m.sendLagDays != null && m.sendLagDays > T.quoteWithinDays) add(5, 'Quotes take ' + m.sendLagDays + ' days to go out (target ' + T.quoteWithinDays + '). Send them the same day as the appointment while you are fresh in their mind.', 'sendLag');
  if (m.speed.toApptDays != null && m.speed.toApptDays > T.daysToAppt) add(5, 'New leads wait ' + m.speed.toApptDays + ' days for a first appointment (target ' + T.daysToAppt + '). Book it on the first call.', 'toAppt');
  if (m.appts.noShowRate != null && m.appts.noShowRate > T.maxNoShow) add(4, m.appts.noShowRate + '% of appointments were no-shows (target ' + T.maxNoShow + '% or less). Confirm by text the day before.', 'showRate');
  if (m.margin != null && m.margin < T.marginTarget) add(5, 'Average margin is ' + m.margin + '% (target ' + T.marginTarget + '%). Higher margin pays you a higher commission rate.', 'margin');
  if (m.belowFloor > 0) add(4, m.belowFloor + ' sale' + (m.belowFloor === 1 ? ' was' : 's were') + ' below the ' + T.marginFloor + '% margin floor.', 'belowFloor');
  if (m.discAvg != null && m.discAvg > T.maxDiscount) add(4, 'Average discount is ' + m.discAvg + '% (keep it under ' + T.maxDiscount + '%). Sell the value before the price.', 'discount');
  if (m.perWeek && m.perWeek.quotesSent < T.quotesSentPerWeek) add(3, m.perWeek.quotesSent + ' quotes sent a week (target ' + T.quotesSentPerWeek + '). More quotes out means more sales.', 'quotesSent');
  if (m.perWeek && m.perWeek.apptsDone < T.apptsPerWeek) add(3, m.perWeek.apptsDone + ' appointments a week (target ' + T.apptsPerWeek + ').', 'apptsDone');
  if (m.lost.noReason > 0) add(2, m.lost.noReason + ' lost quote' + (m.lost.noReason === 1 ? ' has' : 's have') + ' no reason. Add one on the client’s Quotes tab so you can see what to fix.', 'lost:No reason given');
  if (m.lostReasons.length && m.lostReasons[0].reason !== 'No reason given' && m.lostReasons[0].count >= 2) add(2, 'Most lost: “' + m.lostReasons[0].reason + '” (' + m.lostReasons[0].count + '). Plan how you will answer that next time.', 'lost:' + m.lostReasons[0].reason);
  if (x.pace.goal && x.pace.gap > 0 && x.pace.perDayNeeded) add(6, usd(x.pace.gap) + ' to go to your ' + usd(x.pace.goal) + ' goal this month: about ' + usd(x.pace.perDayNeeded) + ' a working day.', '');
  tips.sort(function (a, b) { return b.weight - a.weight; });
  if (!tips.length) tips.push({ weight: 0, text: 'Everything is on or above target for this period. Keep it up.', metric: '' });
  return tips.slice(0, 8).map(function (t) { return { text: t.text, metric: t.metric }; });
}

module.exports = { _actualMargins: actualMargins, _profitOf: profitOf, assignQuote: assignQuote, notCountedIds: readExcluded, repScorecard: repScorecard, detail: detail, dismiss: dismiss, setNotCounted: setNotCounted, kpiReport: kpiReport, build: build, targets: targets, saveTargets: saveTargets, DEFAULT_TARGETS: DEFAULT_TARGETS, PERIOD_LABELS: PERIOD_LABELS, resolvePeriod: resolvePeriod, _internal: { facts: facts, metrics: metrics, median: median } };
