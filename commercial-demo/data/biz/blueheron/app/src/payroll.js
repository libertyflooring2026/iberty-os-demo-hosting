'use strict';
/**
 * Payroll: what the company pays its salespeople (commission) and installers (install pay), by pay period.
 *
 *   Pay periods are twice a month: the 1st-15th and the 16th-end of the month.  key = "2026-10-1" / "2026-10-2".
 *
 * Nothing is guessed. A job becomes PAYABLE when
 *   - sales:      the customer has paid (Closed Deals "Invoice Paid")        -> pay = the commission worked out when it was signed
 *   - installer:  the install is marked complete on the calendar, OR the installer tapped "Yes, the job is finished"
 *                 on their work order                                         -> pay = the work order's installer pay
 * An admin goes through what is payable, adjusts the amount if needed and checks the jobs to pay in a period.
 * That check is the record ("entry"): it keeps the amount as it was approved, so later price changes never rewrite
 * history. Each person (and installer, on their own page) sees what is approved for the period, earlier periods,
 * and year to date.
 *
 * CHECKS: when the admin writes a check, they type its number and the date it was written. The check is logged and the
 * approved jobs it pays are marked paid by that check (checkId / checkNo / checkDate on each entry). A job on a check
 * can't be changed or undone until the check is voided. Approved pay that isn't on a check yet is what goes on the
 * next check. (Pay approved in a period that ended before checks were logged here counts as paid.)
 *
 *   file = <data root>/payroll.json   { entries: { "<kind>:<ref>": { id, kind, ref, person, amount, periodKey, ... } },
 *                                       checks:  { "<id>": { id, kind, person, checkNo, date, amount, entryIds, by, at, voided? } } }
 */
const path = require('path');
const config = require('./config');
const store = require('./ai/store');
const date = require('./ai/tools/dateService');
const sync = require('./data/syncStore');

const FILE = process.env.PAYROLL_FILE || path.join(path.dirname(config.ai.dataDir), 'payroll.json');
const KINDS = ['sales', 'installer'];

function str(v, max) { return String(v == null ? '' : v).trim().slice(0, max || 200); }
function num(v) { const n = Number(v); return isFinite(n) ? n : 0; }
function money(n) { return Math.round(num(n) * 100) / 100; }
function ymd(v) { try { return v ? date.toYMD(v) : ''; } catch (e) { return ''; } }
function slug(n) { return str(n).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function samePerson(a, b) {
  const x = slug(a), y = slug(b); if (!x || !y) return false; if (x === y) return true;
  const xs = x.split(' '), ys = y.split(' ');   // "Avery" matches "Avery Smith", but "Avery A" never matches "Avery B"
  return (xs.length === 1 || ys.length === 1) && xs[0] === ys[0];
}
function fail(code, msg, status) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = status || 400; return e; }

// ---------- pay periods (twice a month) ----------
function pad2(n) { return (n < 10 ? '0' : '') + n; }
function lastDay(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function periodByKey(key) {
  const m = /^(\d{4})-(\d{2})-([12])$/.exec(String(key || '')); if (!m) return null;
  const y = +m[1], mo = +m[2], half = +m[3]; if (mo < 1 || mo > 12) return null;
  const sd = half === 1 ? 1 : 16, ed = half === 1 ? 15 : lastDay(y, mo);
  return { key: y + '-' + pad2(mo) + '-' + half, year: y, start: y + '-' + pad2(mo) + '-' + pad2(sd), end: y + '-' + pad2(mo) + '-' + pad2(ed),
    label: MON[mo - 1] + ' ' + sd + '–' + (half === 1 ? '' : MON[mo - 1] + ' ') + ed + ', ' + y };
}
function periodOf(ymdStr) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymdStr || '')); if (!m) return null; return periodByKey(m[1] + '-' + m[2] + '-' + (+m[3] <= 15 ? 1 : 2)); }
function shift(key, n) {
  const p = periodByKey(key); if (!p) return null;
  let idx = (p.year * 12 + (+p.key.slice(5, 7) - 1)) * 2 + (+p.key.slice(8) - 1) + n;
  const half = (idx % 2 + 2) % 2; idx = (idx - half) / 2;
  const y = Math.floor(idx / 12), mo = idx - y * 12 + 1;
  return periodByKey(y + '-' + pad2(mo) + '-' + (half + 1));
}
function currentPeriod() { return periodOf(date.todayYMD()); }

// ---------- store ----------
function readAll() { const d = store.readJSON(FILE, null) || {}; return { entries: (d.entries && typeof d.entries === 'object') ? d.entries : {}, checks: (d.checks && typeof d.checks === 'object') ? d.checks : {}, removed: Array.isArray(d.removed) ? d.removed : [],
  hidden: (d.hidden && typeof d.hidden === 'object') ? d.hidden : {} }; }
// `hidden` = installs the office removed from "Not on the pay list yet" (eventId -> { at, by, client, label, date, person, reason }); revivable
function writeAll(d) { store.writeJSON(FILE, { entries: d.entries, checks: d.checks, removed: d.removed, hidden: d.hidden }); }
function entries() { return readAll().entries; }
function checksAll() { return readAll().checks; }
// `removed` = approved pay that was taken back out (Undo): kept with who, when and why, never lost
function saveEntries(e) { const d = readAll(); d.entries = e; writeAll(d); }
function saveBoth(e, c) { const d = readAll(); d.entries = e; d.checks = c; writeAll(d); }
// Checks started being logged in the app with this pay period: approved pay in an earlier period was paid outside the app.
const CHECKS_FROM = process.env.PAYROLL_CHECKS_FROM || '2026-10-16';
/** 'check' = paid by a logged check, 'before' = paid before checks were logged here, '' = approved, waiting for a check */
function paidHow(e) { if (e && e.checkId) return 'check'; const p = periodByKey(e && e.periodKey); return p && p.end < CHECKS_FROM ? 'before' : ''; }

// ---------- what is payable ----------
function salesItems() {
  const CD = require('./closedDeals'), all = CD.list('');
  // a job made of several signed quotes is ONE commission line (paid under the job's first quote; it covers every quote on the job)
  const inGroup = {}, groups = CD.combinedDeals(all).filter(function (g) { return g.stages.every(function (st) { return st === 'invoice_paid'; }); });
  groups.forEach(function (g) { g.quoteRefs.forEach(function (id) { inGroup[id] = 1; }); });
  const rows = all.filter(function (r) { return r.stage === 'invoice_paid' && !inGroup[r.quoteId]; }).concat(groups);
  const fin = rows.length ? finishedJobs() : null;
  return rows.map(function (r) {
    return { quoteRefs: r.quoteRefs || undefined, kind: 'sales', ref: r.quoteId, person: r.seller, client: r.client,
      label: (r.quoteRefs ? 'Job #' + (r.jobNo || '') + ' · Quotes #' + r.quoteNo : (r.quoteNo ? 'Quote #' + r.quoteNo : 'Quote')) + (r.project ? ' · ' + r.project : ''),
      payDate: r.invoicePaidAt || r.closedAt, amount: r.commission ? money(r.commission.amount) : 0, tracked: !!r.commission, total: r.total, jobNo: r.jobNo,
      margin: r.margin, base: r.marginBase, dealKey: r.quoteId,
      sold: num(r.total) > 0 ? money(r.total) : null,                                          // the total price the customer was sold
      rate: r.commission && r.commission.rate != null ? num(r.commission.rate) : null,          // the commission % that was worked out when it was signed
      commBase: r.commission && r.commission.base != null && num(r.commission.base) > 0 ? money(r.commission.base) : null };   // ...and the sale amount that % applies to
  }).map(function (it) { return withFinishedMargin(it, fin); });
}

// ---------- commission on the finished job's margin ----------
// The commission scale (the same one the quote screen uses): the margin decides the rate, paid on the sale before tax.
const COMM_TABLE = [{ min: 44, rate: 12 }, { min: 38, rate: 8 }, { min: 33, rate: 4 }, { min: -1e9, rate: 0 }];
function commRate(marginPct) { const x = Math.round(num(marginPct) * 100) / 100; for (let i = 0; i < COMM_TABLE.length; i++) { if (x >= COMM_TABLE[i].min) return COMM_TABLE[i].rate; } return 0; }
// a cost Job profit could not find at all (not an estimate): the finished job's margin isn't known yet
const MISSING_COST = [/^No POs for this job/, /has no cost on it/, /^No installer pay found/];
/** quoteId -> { row, missing } for every finished job on Job profit (what it actually made: changes, extra material, freight, installer pay). */
function finishedJobs() {
  let R; try { R = require('./jobProfit').report({ from: '0000-01-01', to: '9999-12-31' }); } catch (e) { return null; }
  if (!R || (R.failed && R.failed.length)) return null;   // a store could not be read: never cut pay on half the picture
  const byQuote = {};
  R.jobs.concat(R.needsUpdate || []).forEach(function (row) {
    if (!row || !(num(row.revenue && row.revenue.net) > 0) || row.grossMargin == null) return;
    const missing = !row.confirmed && (row.checks || []).some(function (t) { return MISSING_COST.some(function (re) { return re.test(String(t)); }); });
    (row.quoteIds || []).forEach(function (qid) { byQuote[qid] = { row: row, missing: missing }; });
  });
  return byQuote;
}
/**
 * The margin that sets the commission is the finished job's: when changes on the job (changes and charges after signing, extra or
 * dearer material, freight, installer pay) brought it below the margin it was sold at, the rate comes from the lower margin
 * (46%+ 15% · 40–45.99% 10% · 36–39.99% 5% · under 36% 0%), paid on the same sale. A finished job that made more than it was sold at
 * keeps the rate it was sold at. Until the job's costs are found, the margin sold stands, and the line says so.
 */
function withFinishedMargin(it, fin) {
  if (!fin) return it;
  const f = fin[it.ref] || (it.quoteRefs || []).map(function (q) { return fin[q]; }).filter(Boolean)[0];
  if (!f) { it.finished = null; return it; }
  const fm = Math.round(num(f.row.grossMargin) * 10) / 10;
  it.finished = { margin: fm, jobNo: f.row.jobNo || null, jobId: f.row.jobId || null, estimated: !!f.row.estimated, missing: !!f.missing };
  if (f.missing || it.margin == null || !(fm < num(it.margin))) return it;
  const soldRate = it.rate != null ? num(it.rate) : commRate(it.margin), nr = commRate(fm);
  it.marginSold = it.margin; it.margin = fm;
  if (nr < soldRate) {
    it.rateSold = soldRate; it.amountSold = it.amount;
    it.rate = nr;
    it.amount = it.commBase ? money(it.commBase * nr / 100) : (soldRate > 0 ? money(it.amount * nr / soldRate) : it.amount);
  }
  return it;
}
/** The % this pay works out to on the sale it is a commission on (null when that sale amount isn't known). */
function rateOf(amount, commBase) { return num(commBase) > 0 ? Math.round(num(amount) / num(commBase) * 10000) / 100 : null; }
/** Installs the installer finished themselves on the work order ("Yes, the job is finished"): eventId -> { at, installer } */
function installerFinished() {
  const out = {};
  let d = null; try { d = require('./ai/store').readJSON(require('./jobTimes')._file, null); } catch (e) { d = null; }
  const jobs = (d && d.jobs) || {};
  Object.keys(jobs).forEach(function (k) { const r = jobs[k]; if (r && r.complete && r.eventId) out[r.eventId] = { at: str(r.completedAt), installer: str(r.installer, 80), token: k }; });
  return out;
}
function installItems() {
  const wo = require('./workOrders');
  const fin = installerFinished();
  const D = { clients: sync.liveRecords('clients'), jobs: sync.liveRecords('jobs'), quotes: sync.liveRecords('quotes'), events: sync.liveRecords('events') };
  const byC = {}; D.clients.forEach(function (c) { if (c && c.clientId) byC[c.clientId] = c; });
  const byJ = {}; D.jobs.forEach(function (j) { if (j && j.jobId) byJ[j.jobId] = j; });
  const byQ = {}; D.quotes.forEach(function (q) { if (q && q.quoteId) byQ[q.quoteId] = q; });
  const CD = require('./closedDeals'), deals = CD.list(''), dealBy = {};
  deals.forEach(function (r) { dealBy[r.quoteId] = r; if (r.jobId) dealBy['job:' + r.jobId] = r; });
  CD.combinedDeals(deals).forEach(function (d) { dealBy['job:' + d.jobId] = d; d.quoteRefs.forEach(function (id) { dealBy[id] = d; }); });
  // installs booked on any quote of a job made of several signed quotes are that ONE job (one work order, one pay line)
  const JQ = require('./jobQuotes'), jobOfQ = JQ.jobByQuote(D.jobs, D.quotes);
  const combinedJob = function (qid) { const jid = qid && jobOfQ[qid]; return jid && byJ[jid] && JQ.combined(byJ[jid], D.quotes) ? jid : ''; };
  const out = [];
  D.events.forEach(function (e) {
    if (!e || e.deleted || (e.eventType !== 'INSTALLATION' && e.eventType !== 'PAINT')) return;   // installs and paint jobs are paid the same way
    const f = fin[e.eventId];
    if (e.status === 'CANCELLED') return;
    const crew = str(e.crewId, 80) || (f && f.installer) || '';
    const jid = e.jobId || combinedJob(e.quoteId);
    const grp = slug(crew) + '|' + (e.eventType === 'PAINT' ? 'p' : 'i') + '|' + (jid ? 'j:' + jid : e.quoteId ? 'q:' + e.quoteId : e.clientId ? 'c:' + e.clientId : 't:' + str(e.title));
    if (e.status !== 'COMPLETED' && !f) {                          // done = completed on the calendar, or the installer said it's finished
      if (crew) out.push({ _open: true, _g: grp, _strict: !!(e.jobId || e.quoteId), _s: Date.parse(e.startDateTime) || 0, _e: Date.parse(e.endDateTime || e.startDateTime) || 0 });
      return;
    }
    if (!crew) return;
    const c = e.clientId ? byC[e.clientId] : null, j = jid ? byJ[jid] : null, q = e.quoteId ? byQ[e.quoteId] : null;
    let pay = 0;
    try { const t = wo.tokenForEvent(e.eventId), rec = t ? wo.load(t) : null; pay = money(rec && rec.data && rec.data.pay && rec.data.pay.total); } catch (err) { pay = 0; }
    if (!(pay > 0)) pay = money(e.payOverride);
    const name = c ? (str(c.firstName) + ' ' + str(c.lastName)).trim() : '';
    const deal = (jid && dealBy['job:' + jid] && dealBy['job:' + jid].quoteRefs ? dealBy['job:' + jid] : null) || (e.quoteId && dealBy[e.quoteId]) || (jid && dealBy['job:' + jid]) || (j && j.sourceQuoteId && dealBy[j.sourceQuoteId]) || null;
    let woTok = (f && f.token) || ''; try { woTok = woTok || wo.tokenForEvent(e.eventId) || ''; } catch (err) { /* no work order for this one */ }
    let site = str(e.location, 300).trim();
    if (!site) { try { const rec = woTok ? wo.load(woTok) : null; site = str(rec && rec.data && rec.data.job && rec.data.job.address, 300).trim(); } catch (err) { site = ''; } }
    if (!site) site = str((j && (j.address || j.propertyAddress)) || (q && (q.address || q.propertyAddress)) || (c && (c.propertyAddress || c.address)), 300).trim();
    out.push({ kind: 'installer', ref: e.eventId, person: crew, client: name || str(e.title) || 'Customer', byInstaller: !!f && e.status !== 'COMPLETED', woToken: woTok,
      installDate: ymd(e.startDateTime), installEnd: ymd(e.endDateTime || e.startDateTime), address: site,   // the day(s) the work was scheduled for, not the day it was marked complete
      label: (e.eventType === 'PAINT' ? 'Paint \u00b7 ' : '') + (j && j.jobNo ? 'Job #' + j.jobNo : (q && (q.rmQuoteNo || q.quoteNo) ? 'Quote #' + (q.rmQuoteNo || q.quoteNo) : (e.eventType === 'PAINT' ? 'Paint' : 'Install'))),
      payDate: ymd(e.completedAt || (f && f.at) || e.startDateTime), amount: pay, tracked: pay > 0, jobNo: j ? j.jobNo : null, jobId: j ? j.jobId : null,
      margin: deal ? deal.margin : null, base: deal ? deal.marginBase : null, dealKey: deal ? deal.quoteId : (e.jobId || e.eventId),
      _g: grp,
      _strict: !!(e.jobId || e.quoteId), _s: Date.parse(e.startDateTime) || 0, _e: Date.parse(e.endDateTime || e.startDateTime) || 0 });
  });
  return mergeInstallDays(out);
}
/**
 * Installers are paid per job, not per install day: a job that was scheduled over several days (or put on the calendar twice
 * for the same installer) is ONE pay item. Events merge when they are the same installer and the same job/quote (or, with no
 * job linked, the same client within 14 days of each other). The item keeps the earliest event as its ref; if any of the days
 * was already approved, the whole job counts as approved so it can never be paid twice. The pay figure is the largest one
 * found on the days (a work order's total is for the whole job), and the admin can still change it with a reason.
 */
function mergeInstallDays(list) {
  const groups = {}; list.forEach(function (it) { (groups[it._g] = groups[it._g] || []).push(it); });
  const have = entries(), out = [];
  Object.keys(groups).forEach(function (k) {
    const items = groups[k].filter(function (x) { return !x._open || x._strict; }).sort(function (a, b) { return a._s - b._s; });
    const clusters = [];
    items.forEach(function (it) {
      const c = clusters[clusters.length - 1];
      if (c && (it._strict || it._s - c.end <= 14 * 86400000)) { c.list.push(it); c.end = Math.max(c.end, it._e, it._s); }
      else clusters.push({ list: [it], end: Math.max(it._e, it._s) });
    });
    clusters.forEach(function (c) {
      if (c.list.some(function (x) { return x._open && x._strict; })) return;   // another day of the same job/quote is still open: not payable until the whole job is done
      const first = c.list.filter(function (x) { return have['installer:' + x.ref]; })[0] || c.list[0];
      const m = Object.assign({}, first);
      if (c.list.length > 1) {
        m.amount = Math.max.apply(null, c.list.map(function (x) { return num(x.amount); }));
        m.tracked = m.amount > 0;
        m.payDate = c.list.map(function (x) { return x.payDate; }).sort().pop();
        const starts = c.list.map(function (x) { return x.installDate; }).filter(Boolean).sort(), ends = c.list.map(function (x) { return x.installEnd || x.installDate; }).filter(Boolean).sort();
        m.installDate = starts[0] || ''; m.installEnd = ends.length ? ends[ends.length - 1] : '';
        m.address = (c.list.filter(function (x) { return x.address; })[0] || {}).address || '';
        m.days = c.list.length; m.eventRefs = c.list.map(function (x) { return x.ref; });
        m.label = m.label + ' \u00b7 ' + c.list.length + ' install days';
        m.byInstaller = c.list.every(function (x) { return x.byInstaller; });
        m.woToken = m.woToken || (c.list.filter(function (x) { return x.woToken; })[0] || {}).woToken || '';
      }
      delete m._g; delete m._strict; delete m._s; delete m._e; out.push(m);
    });
  });
  return out;
}
/**
 * Installs and paint jobs from the last 90 days that are NOT on the pay list, and why, so the office can fix them:
 *   not_done      the install is not marked complete on the calendar and the installer has not finished it on their work order
 *   no_installer  it is done but nobody is assigned to it (no installer on the calendar event or the work order)
 * Already-approved installs and cancelled / deleted ones are left out.
 */
function installsNotReady(opts) {
  const all = readAll(), fin = installerFinished(), have = all.entries, hidden = all.hidden, wantHidden = !!(opts && opts.hidden);
  const sinceMs = Date.now() - 90 * 86400000, nowMs = Date.now();
  const byC = {}; sync.liveRecords('clients').forEach(function (c) { if (c && c.clientId) byC[c.clientId] = c; });
  const rows = [], good = {};
  sync.liveRecords('events').forEach(function (e) {
    if (!e || e.deleted || (e.eventType !== 'INSTALLATION' && e.eventType !== 'PAINT') || e.status === 'CANCELLED' || e.status === 'NO_SHOW') return;
    const key = (e.clientId || str(e.title)) + '|' + e.eventType + '|' + ymd(e.startDateTime);
    if (have['installer:' + e.eventId]) { good[key] = 1; return; }        // already approved
    const f = fin[e.eventId], done = e.status === 'COMPLETED' || !!f, crew = str(e.crewId, 80) || (f && f.installer) || '';
    const t = Date.parse(e.startDateTime);
    if (!done && (!isFinite(t) || t > nowMs || t < sinceMs)) return;   // not finished: only jobs that have already happened (last 90 days)
    // finished but nobody assigned: shown whatever the date, since it can never reach the pay list
    let reason = '';
    if (!done) reason = 'not_done'; else if (!crew) reason = 'no_installer'; else { good[key] = 1; return; }   // done with an installer = already on the list
    const c = e.clientId ? byC[e.clientId] : null, name = c ? (str(c.firstName) + ' ' + str(c.lastName)).trim() : '';
    rows.push({ ref: e.eventId, client: name || str(e.title) || 'Customer', label: (e.eventType === 'PAINT' ? 'Paint' : 'Install'), date: ymd(e.startDateTime), person: crew, reason: reason,
      _k: key });
  });
  // The same install put on the calendar twice (same client, same type, same day) is ONE line: one Mark complete covers every copy.
  // A copy with no installer next to one that has an installer is just the duplicate, so it is not listed on its own.
  const groups = {}; rows.forEach(function (r) { (groups[r._k] = groups[r._k] || []).push(r); });
  const out = [];
  Object.keys(groups).forEach(function (k) {
    const g = groups[k], withCrew = g.filter(function (r) { return r.person; }), pick = withCrew[0] || g[0];
    const open = g.some(function (x) { return x.reason === 'not_done'; });
    if (!open && good[k]) return;                                         // a finished copy with an installer is already on the pay list: this is only its duplicate
    const r = Object.assign({}, pick); delete r._k;
    r.refs = g.map(function (x) { return x.ref; });                       // every copy: Mark complete marks them all
    if (open) r.reason = 'not_done';
    const h = r.refs.map(function (x) { return hidden[x]; }).filter(Boolean)[0];   // removed by the office: only on the Removed list
    if (!!h !== wantHidden) return;
    if (h) { r.hiddenAt = h.at || ''; r.hiddenBy = h.by || ''; }
    out.push(r);
  });
  return out.sort(function (a, b) { return String(b.date).localeCompare(String(a.date)); });
}
function payable(kind) { return kind === 'installer' ? installItems() : salesItems(); }
function unpaidItems(kind) {
  const have = entries();
  return payable(kind).filter(function (it) { return !have[kind + ':' + it.ref]; })
    .sort(function (a, b) { return String(b.payDate).localeCompare(String(a.payDate)); });
}

// ---------- recording pay ----------
/** An admin checks one job to be paid in a period. amount: what to pay (defaults to the worked-out amount). */
function pay(me, body) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  if (me.role !== 'admin') throw fail('admin_only', 'Only an admin can run payroll.', 403);
  body = body || {};
  const kind = str(body.kind); if (KINDS.indexOf(kind) < 0) throw fail('bad_request', 'Sales or installer pay?');
  const p = periodByKey(body.periodKey); if (!p) throw fail('bad_request', 'Pick a pay period.');
  const have = entries(), id = kind + ':' + str(body.ref, 80);
  const item = unpaidItems(kind).filter(function (x) { return x.ref === str(body.ref, 80); })[0];
  const old = have[id];
  if (!item && !old) throw fail('not_payable', 'That job isn’t ready to pay yet.', 404);
  if (old && old.checkId) throw fail('on_check', 'That job was paid by check #' + old.checkNo + '. Void the check first to change it.', 409);
  const base = item || old;
  const amount = body.amount === undefined || body.amount === null || body.amount === '' ? money(base.amount) : money(body.amount);
  if (!(amount >= 0)) throw fail('bad_amount', 'Type the amount to pay.');
  // Every change to the pay is tracked: what it was, what it became, who changed it, when, and why. A reason is required
  // whenever the amount is not what the app figured (and not just being put back to it).
  const figured = money(base.worked != null ? base.worked : base.amount), prev = old ? money(old.amount) : figured, reason = str(body.note, 300);
  const moved = Math.abs(amount - prev) > 0.004, offFigure = Math.abs(amount - figured) > 0.004;
  if (moved && offFigure && !reason) throw fail('need_reason', 'Type a short reason for changing the pay from ' + figured.toFixed(2) + ' to ' + amount.toFixed(2) + '.');
  const changes = (old && Array.isArray(old.changes) ? old.changes.slice() : []);
  const cb = base.commBase != null && num(base.commBase) > 0 ? money(base.commBase) : null;
  const figRate = base.figuredRate != null ? num(base.figuredRate) : (base.rate != null ? num(base.rate) : null);   // an approved line being edited keeps the rate that was first figured
  if (moved) { const ch = { at: new Date().toISOString(), by: me.name || '', from: prev, to: amount, note: reason }; if (cb) { ch.fromRate = rateOf(prev, cb); ch.toRate = rateOf(amount, cb); } changes.push(ch); }
  have[id] = { id: id, kind: kind, ref: base.ref, person: base.person, client: base.client, label: base.label, payDate: base.payDate,
    amount: amount, worked: money(base.worked != null ? base.worked : base.amount), margin: base.margin == null ? null : num(base.margin), base: base.base == null ? null : money(base.base), dealKey: base.dealKey || base.ref,
    commBase: cb, rate: cb ? rateOf(amount, cb) : figRate, figuredRate: figRate, quoteRefs: Array.isArray(base.quoteRefs) ? base.quoteRefs.slice() : undefined, sold: base.sold != null && num(base.sold) > 0 ? money(base.sold) : null, periodKey: p.key, note: reason || (old ? str(old.note, 300) : ''), changes: changes,
    approvedAt: old ? old.approvedAt : new Date().toISOString(), approvedBy: old ? old.approvedBy : (me.name || ''), editedAt: old ? new Date().toISOString() : null };
  if (kind === 'sales' && base.marginSold != null) {   // paid on the finished job's lower margin: what it was sold at is kept with it
    have[id].marginSold = num(base.marginSold);
    if (base.rateSold != null) { have[id].rateSold = num(base.rateSold); have[id].amountSold = money(base.amountSold); }
  }
  saveEntries(have);
  return { entry: have[id] };
}

/** Approved pay not on a check yet, by person: what the next check(s) should cover. */
function toCheck(kind, who) {
  const have = entries(), by = {};
  Object.keys(have).forEach(function (k) {
    const e = have[k]; if (!e || e.kind !== kind || paidHow(e)) return;
    if (who && who !== 'all' && !samePerson(e.person, who)) return;
    const key = slug(e.person); const g = by[key] || (by[key] = { person: e.person, entries: [], total: 0 });
    const p = periodByKey(e.periodKey);
    g.entries.push({ id: e.id, client: e.client, label: e.label, amount: money(e.amount), periodKey: e.periodKey, period: p ? p.label : '' }); g.total = money(g.total + num(e.amount));
  });
  return Object.keys(by).sort().map(function (k) { by[k].entries.sort(function (a, b) { return String(a.periodKey).localeCompare(String(b.periodKey)); }); return by[k]; });
}
/**
 * Log a check: body { kind, person, checkNo, date: 'YYYY-MM-DD', entryIds?: [...] (default: all of that person's approved pay not on a check) }.
 * The amount is what those jobs add up to.
 */
function recordCheck(me, body) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  if (me.role !== 'admin') throw fail('admin_only', 'Only an admin can log checks.', 403);
  body = body || {};
  const kind = str(body.kind); if (KINDS.indexOf(kind) < 0) throw fail('bad_request', 'Sales or installer pay?');
  const person = str(body.person, 80); if (!person) throw fail('bad_request', 'Who is the check to?');
  // Paid through the payroll provider (salespeople, with their salary): no check number — it's logged as "Payroll", dated the pay day.
  const viaPayroll = body.method === 'payroll';
  const dt = str(body.date, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(dt) || isNaN(Date.parse(dt + 'T12:00:00Z'))) throw fail('bad_date', viaPayroll ? 'Pick the pay date.' : 'Pick the date the check was written.');
  const d = readAll(), have = d.entries, checks = d.checks;
  let checkNo = str(body.checkNo, 20).replace(/^#\s*/, '');
  if (viaPayroll) {   // "Payroll 2026-11-30 Avery" — unique per person and pay day (a second run the same day gets a number)
    const base = ('Payroll ' + dt + ' ' + person.split(/\s+/)[0]).slice(0, 40); let n = 1; checkNo = base;
    const used = function (no) { return Object.keys(checks).some(function (k) { return !checks[k].voided && checks[k].checkNo === no; }); };
    while (used(checkNo)) checkNo = base + ' (' + (++n) + ')';
  }
  if (!checkNo) throw fail('bad_check_no', 'Type the check number.');
  const dup = Object.keys(checks).map(function (k) { return checks[k]; }).filter(function (c) { return !c.voided && c.checkNo === checkNo; })[0];
  if (dup) throw fail('dup_check', 'Check #' + checkNo + ' is already logged (' + dup.person + ', ' + dup.date + ').', 409);
  const open = toCheck(kind, person).filter(function (g) { return samePerson(g.person, person); })[0];
  const ids = Array.isArray(body.entryIds) && body.entryIds.length ? body.entryIds.map(function (x) { return str(x, 100); }) : (open ? open.entries.map(function (e) { return e.id; }) : []);
  const list = ids.map(function (id) { return have[id]; }).filter(function (e) { return e && e.kind === kind && samePerson(e.person, person) && !paidHow(e); });
  if (!list.length || list.length !== ids.length) throw fail('nothing_to_pay', 'There is no approved pay for ' + person + ' waiting for a check.', 409);
  const id = 'chk_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const amount = money(list.reduce(function (s, e) { return s + num(e.amount); }, 0));
  checks[id] = { id: id, kind: kind, person: list[0].person, checkNo: checkNo, method: viaPayroll ? 'payroll' : 'check', date: dt, amount: amount, entryIds: list.map(function (e) { return e.id; }),
    jobs: list.map(function (e) { return { ref: e.ref, client: e.client, label: e.label, date: e.payDate || '', amount: money(e.amount) }; }), note: str(body.note, 200), by: me.name || '', at: new Date().toISOString() };
  list.forEach(function (e) { e.checkId = id; e.checkNo = checkNo; e.checkDate = dt; });
  saveBoth(have, checks);
  return { check: checks[id] };
}
/**
 * The payroll provider (Marcus only): who the pay-period email goes to, and each salesperson's salary per pay period, so the
 * app can write that email. Kept on the server, never shown to anyone else.
 */
const PROVIDER_FILE = process.env.PAYROLL_PROVIDER_FILE || path.join(path.dirname(FILE), 'payroll-provider.json');
function providerGet(me) {
  if (!require('./team/teamStore').isOwner(me)) throw fail('owner_only', 'Only Marcus can see the payroll provider settings.', 403);
  const d = store.readJSON(PROVIDER_FILE, null) || {};
  return { email: str(d.email, 120), name: str(d.name, 60), salaries: d.salaries && typeof d.salaries === 'object' ? d.salaries : {}, sign: str(d.sign, 60) };
}
function providerSet(me, body) {
  const cur = providerGet(me); body = body || {};
  if (body.email !== undefined) { const e = str(body.email, 120); if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) throw fail('bad_email', 'That email address doesn’t look right.'); cur.email = e; }
  if (body.name !== undefined) cur.name = str(body.name, 60);
  if (body.sign !== undefined) cur.sign = str(body.sign, 60);
  if (body.salaries && typeof body.salaries === 'object') {
    Object.keys(body.salaries).slice(0, 40).forEach(function (k) { const who = str(k, 80); if (!who) return; const v = body.salaries[k];
      if (v === null || v === '' || !(num(v) > 0)) delete cur.salaries[who]; else cur.salaries[who] = money(v); });
  }
  store.writeJSON(PROVIDER_FILE, cur);
  return cur;
}
/** A check written wrong or never cashed: void it, and its jobs go back to waiting for a check. */
function voidCheck(me, checkId) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  if (me.role !== 'admin') throw fail('admin_only', 'Only an admin can void a check.', 403);
  const d = readAll(), c = d.checks[str(checkId, 60)];
  if (!c || c.voided) throw fail('not_found', 'That check isn’t logged.', 404);
  c.voided = true; c.voidedAt = new Date().toISOString(); c.voidedBy = me.name || '';
  (c.entryIds || []).forEach(function (id) { const e = d.entries[id]; if (e && e.checkId === c.id) { delete e.checkId; delete e.checkNo; delete e.checkDate; } });
  saveBoth(d.entries, d.checks);
  return { check: c };
}
/** The installer opened their page and saw the "check is ready" note: remember it so it isn't shown again. */
function checkSeen(name, id) {
  const d = readAll(), c = d.checks[str(id, 60)];
  if (!c || c.voided || !samePerson(c.person, name)) return false;
  if (!c.seenAt) { c.seenAt = new Date().toISOString(); saveBoth(d.entries, d.checks); }
  return true;
}
/** Take installs off "Not on the pay list yet" (refs = event ids, every copy), or bring them back (restore). Admin only; nothing is deleted. */
function hideNotReady(me, refs, restore) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  if (me.role !== 'admin') throw fail('admin_only', 'Only an admin can change the payroll lists.', 403);
  refs = (Array.isArray(refs) ? refs : []).map(function (x) { return str(x, 100); }).filter(Boolean).slice(0, 2000);
  if (!refs.length) throw fail('bad_request', 'Pick at least one job.');
  const d = readAll(); let n = 0;
  if (restore) refs.forEach(function (r) { if (d.hidden[r]) { delete d.hidden[r]; n++; } });
  else {
    const rows = {}; installsNotReady().forEach(function (r) { (r.refs || [r.ref]).forEach(function (x) { rows[x] = r; }); });
    const at = new Date().toISOString();
    refs.forEach(function (r) { if (d.hidden[r]) return; const row = rows[r] || {};
      d.hidden[r] = { at: at, by: me.name || '', client: row.client || '', label: row.label || '', date: row.date || '', person: row.person || '', reason: row.reason || '' }; n++; });
  }
  writeAll(d);
  return { changed: n };
}
/** Logged checks, newest first. kind/who/year narrow it. */
function checkList(kind, who, year) {
  const c = checksAll();
  return Object.keys(c).map(function (k) { return c[k]; }).filter(function (x) {
    return x && (!kind || x.kind === kind) && (!who || who === 'all' || samePerson(x.person, who)) && (!year || String(x.date).slice(0, 4) === String(year));
  }).sort(function (a, b) { return String(b.date).localeCompare(String(a.date)) || String(b.at).localeCompare(String(a.at)); });
}
function unpay(me, id, reason) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  if (me.role !== 'admin') throw fail('admin_only', 'Only an admin can run payroll.', 403);
  const d = readAll(), have = d.entries; id = str(id, 100);
  if (!have[id]) throw fail('not_found', 'That entry isn’t in payroll.', 404);
  if (have[id].checkId) throw fail('on_check', 'That job was paid by check #' + have[id].checkNo + '. Void the check first.', 409);
  // the approval leaves payroll (the job goes back to "waiting"), but the record of it is kept
  d.removed.push({ entry: have[id], removedAt: new Date().toISOString(), removedBy: me.name || '', reason: str(reason, 300) });
  if (d.removed.length > 5000) d.removed = d.removed.slice(-5000);
  delete have[id];
  writeAll(d);
  return { removed: id };
}
/** Approved pay that was taken back out, newest first (who, when, why, and what it was). */
function removedList() { return readAll().removed.slice().reverse(); }
/** Closed Deals "commission paid" tick: the same record, in the current period. */
function paySalesFromDeal(me, quoteId, paid) {
  let id = 'sales:' + quoteId;
  if (paid === false) {
    // a combined job's commission line is kept under the job's first quote: unticking any of its quotes takes that line back
    if (!entries()[id]) { const all = entries(); Object.keys(all).forEach(function (k) { const e = all[k]; if (e && e.kind === 'sales' && Array.isArray(e.quoteRefs) && e.quoteRefs.indexOf(quoteId) >= 0) id = k; }); }
    return have_remove(me, id);
  }
  const item = unpaidItems('sales').filter(function (x) { return x.ref === quoteId || (Array.isArray(x.quoteRefs) && x.quoteRefs.indexOf(quoteId) >= 0); })[0];
  if (item) return pay(me, { kind: 'sales', ref: item.ref, periodKey: currentPeriod().key });
  // not "Invoice Paid" yet (paying early): still record it, with the commission worked out on the quote
  const row = require('./closedDeals').list('').filter(function (r) { return r.quoteId === quoteId; })[0];
  if (!row) throw fail('not_closed', 'That deal isn’t closed.', 404);
  const have = entries(); if (have[id]) return { entry: have[id] };
  have[id] = { id: id, kind: 'sales', ref: quoteId, person: row.seller, client: row.client, label: (row.quoteNo ? 'Quote #' + row.quoteNo : 'Quote') + (row.project ? ' · ' + row.project : ''),
    payDate: row.invoicePaidAt || row.closedAt, amount: money(row.commission ? row.commission.amount : 0), worked: money(row.commission ? row.commission.amount : 0), margin: row.margin, base: row.marginBase, dealKey: quoteId, periodKey: currentPeriod().key, note: 'Paid before the customer’s final payment',
    sold: num(row.total) > 0 ? money(row.total) : null, commBase: row.commission && row.commission.base != null && num(row.commission.base) > 0 ? money(row.commission.base) : null, rate: row.commission && row.commission.rate != null ? num(row.commission.rate) : null, figuredRate: row.commission && row.commission.rate != null ? num(row.commission.rate) : null,
    approvedAt: new Date().toISOString(), approvedBy: me.name || '', editedAt: null };
  saveEntries(have); return { entry: have[id] };
}
function have_remove(me, id) { try { return unpay(me, id); } catch (e) { if (e && e.code === 'not_found') return { removed: id }; throw e; } }
/** quoteId -> { at, by }: who has been paid commission (read by Closed Deals). */
function salesPaidMap() {
  const out = {}; const have = entries();
  Object.keys(have).forEach(function (k) {
    const e = have[k]; if (!e || e.kind !== 'sales') return;
    const rec = { at: e.approvedAt, by: e.approvedBy, periodKey: e.periodKey, amount: e.amount };
    out[e.ref] = rec;
    if (Array.isArray(e.quoteRefs)) e.quoteRefs.forEach(function (id) { if (id && !out[id]) out[id] = Object.assign({ combined: e.ref }, rec); });   // one line for a job of several quotes: each quote is paid
  });
  return out;
}

// ---------- the views ----------
function sumBy(list, f) { return money(list.reduce(function (s, e) { return s + num(e.amount); }, 0)); }
function inYear(e, year) { const p = periodByKey(e.periodKey); return !!p && p.year === year; }
/** Approved sales lines made before the rate and the sold price were kept on them: fill both in from the deal (a copy for the screen, never saved). */
function withDealFigures(list) {
  if (!list.some(function (e) { return e.kind === 'sales' && (e.sold == null || e.commBase == null); })) return list;
  let by = {}; try { require('./closedDeals').list('').forEach(function (r) { by[r.quoteId] = r; }); } catch (e) { by = {}; }
  return list.map(function (e) {
    if (e.kind !== 'sales' || (e.sold != null && e.commBase != null)) return e;
    const r = by[e.ref]; if (!r) return e;
    const o = Object.assign({}, e), c = r.commission || {};
    if (o.sold == null && num(r.total) > 0) o.sold = money(r.total);
    if (o.commBase == null && num(c.base) > 0) { o.commBase = money(c.base); o.rate = rateOf(o.amount, o.commBase); if (o.figuredRate == null && c.rate != null) o.figuredRate = num(c.rate); }
    return o;
  });
}
/**
 * Past payments: every check logged (any year) for this kind and person(s), each with the jobs on it.
 * The amounts are what the check paid (kept on the check); margin, the pay period and any pay changes come from the entry.
 */
function pastChecks(kind, who) {
  const have = entries();
  return checkList(kind, who, '').map(function (c) {
    const ids = c.entryIds || [];
    const jobs = (c.jobs || []).map(function (j, i) {
      const e = have[ids[i]] || null, pp = e ? periodByKey(e.periodKey) : null;
      return Object.assign({}, j, { periodKey: e ? e.periodKey : '', period: pp ? pp.label : '', margin: e && e.margin != null ? e.margin : null,
        note: e ? str(e.note, 300) : '', changes: e && Array.isArray(e.changes) ? e.changes : [], worked: e && e.worked != null ? e.worked : null });
    });
    return { id: c.id, checkNo: c.checkNo, date: c.date, person: c.person, amount: c.amount, by: c.by || '', at: c.at || '', note: c.note || '',
      voided: !!c.voided, voidedAt: c.voidedAt || '', voidedBy: c.voidedBy || '', seenAt: c.seenAt || '', jobs: jobs };
  });
}
/** Everything one screen needs. who: 'all' (admin only) or a person's name; period: key or ''. */
function view(kind, periodKey, who) {
  if (KINDS.indexOf(kind) < 0) kind = 'sales';
  const cur = currentPeriod(), p = periodByKey(periodKey) || cur;
  const all = Object.keys(entries()).map(function (k) { return entries()[k]; }).filter(function (e) { return e.kind === kind; });
  const mine = who && who !== 'all' ? all.filter(function (e) { return samePerson(e.person, who); }) : all;
  const paidHere = withDealFigures(mine.filter(function (e) { return e.periodKey === p.key; })).sort(function (a, b) { return String(a.person).localeCompare(String(b.person)) || String(b.payDate).localeCompare(String(a.payDate)); });
  const waiting = unpaidItems(kind).filter(function (it) { return !who || who === 'all' || samePerson(it.person, who); });
  // earlier periods this year (and every one with pay), newest first, so a person can cycle back
  const byKey = {}; mine.filter(function (e) { return inYear(e, p.year); }).forEach(function (e) { byKey[e.periodKey] = (byKey[e.periodKey] || 0) + num(e.amount); });
  const history = Object.keys(byKey).sort().reverse().map(function (k) { const pp = periodByKey(k); return { key: k, label: pp.label, total: money(byKey[k]) }; });
  const scoped = !!(who && who !== 'all');
  const people = {}; all.forEach(function (e) { const k = slug(e.person); people[k] = people[k] || { person: e.person, period: 0, ytd: 0 }; if (e.periodKey === p.key) people[k].period += num(e.amount); if (inYear(e, p.year)) people[k].ytd += num(e.amount); });
  waiting.forEach(function (it) { const k = slug(it.person); people[k] = people[k] || { person: it.person, period: 0, ytd: 0 }; });
  // average margin, weighted by each job's sale and counting each job once (a job with two installers isn't counted twice)
  function avgMargin(list) {
    const seen = {}, use = [];
    list.forEach(function (e) {
      if (e.margin == null || !(num(e.base) > 0)) return; const k = e.dealKey || e.ref; if (seen[k]) return; seen[k] = 1;
      use.push({ base: num(e.base), margin: num(e.margin) });
    });
    return { pct: require('./logic/metrics').weightedMarginPct(use, 1), jobs: use.length };   // the shared definition (src/logic/metrics.js)
  }
  const ytdList = mine.filter(function (e) { return inYear(e, p.year); });
  const prev = shift(p.key, -1), next = shift(p.key, 1);
  const allChecks = checkList(kind, scoped ? who : 'all', p.year), live = allChecks.filter(function (c) { return !c.voided; });
  return { kind: kind, period: p, current: cur.key === p.key,
    checks: allChecks, past: pastChecks(kind, scoped ? who : 'all'), instInvoices: kind === 'installer' ? (function () { try { return require('./installerInvoices').summaryByRef(); } catch (e) { return {}; } })() : {}, checksTotal: money(live.reduce(function (s, c) { return s + num(c.amount); }, 0)),
    toCheck: toCheck(kind, scoped ? who : 'all'), checksFrom: CHECKS_FROM, prevKey: prev.key, nextKey: next.key, canNext: next.start <= cur.end,
    avgMarginPeriod: avgMargin(paidHere), avgMarginYtd: avgMargin(ytdList),
    paid: paidHere, periodTotal: sumBy(paidHere), ytd: sumBy(mine.filter(function (e) { return inYear(e, p.year); })), year: p.year,
    waiting: waiting, waitingTotal: money(waiting.reduce(function (s, x) { return s + num(x.amount); }, 0)), history: history,
    scoped: scoped, notReady: (kind === 'installer' && !scoped) ? installsNotReady() : [], notReadyHidden: (kind === 'installer' && !scoped) ? installsNotReady({ hidden: true }) : [],
    people: scoped ? [] : Object.keys(people).map(function (k) { const mm = avgMargin(all.filter(function (e) { return slug(e.person) === k && inYear(e, p.year); })); return { person: people[k].person, period: money(people[k].period), ytd: money(people[k].ytd), avgMarginYtd: mm.pct, marginJobsYtd: mm.jobs }; }).sort(function (a, b) { return a.person.localeCompare(b.person); }) };
}

/**
 * An installer's own list: every install they finished (they said so on the work order, or the office marked it complete),
 * each with what it pays and where that pay is:
 *   paid     approved in a pay period that has ended            ("Paid · Oct 1–15, 2026")
 *   next     approved in the current (or a later) pay period    -> on the next check
 *   waiting  finished, the office hasn't approved the pay yet
 * plus the totals: next check, waiting for approval, paid this year. No margins.
 */
function installerInstalls(name) {
  const today = date.todayYMD(), year = +today.slice(0, 4);
  const have = entries(), rows = [], seen = {};
  const items = installItems(), info = {};
  items.forEach(function (it) { [it.ref].concat(it.eventRefs || []).forEach(function (r) { if (!info[r]) info[r] = it; }); });
  /** What the installer sees for a job: the day(s) it was installed (not the day it was marked complete), where, and its work order. */
  function where(ref, fallbackDate) {
    const it = info[ref] || {};
    return { date: it.installDate || fallbackDate || '', installEnd: it.installEnd && it.installEnd !== it.installDate ? it.installEnd : '', address: it.address || '', woToken: it.woToken || '' };
  }
  function status(e) { return paidHow(e) ? 'paid' : 'next'; }
  Object.keys(have).forEach(function (k) {
    const e = have[k]; if (!e || e.kind !== 'installer' || !samePerson(e.person, name)) return;
    const p = periodByKey(e.periodKey), st = status(e); seen[e.ref] = 1;
    rows.push(Object.assign({ ref: e.ref, client: e.client, label: e.label, amount: money(e.amount), tracked: true, status: st, period: p ? p.label : '', periodKey: e.periodKey,
      checkNo: e.checkNo || '', checkDate: e.checkDate || '' }, where(e.ref, e.payDate || '')));
  });
  items.forEach(function (it) {
    if (seen[it.ref] || !samePerson(it.person, name)) return;
    rows.push(Object.assign({ ref: it.ref, client: it.client, label: it.label, amount: money(it.amount), tracked: !!it.tracked, status: 'waiting', period: '', periodKey: '' }, where(it.ref, it.payDate || '')));
  });
  rows.sort(function (a, b) { return String(b.date).localeCompare(String(a.date)); });
  const sum = function (f) { return money(rows.filter(f).reduce(function (s, r) { return s + num(r.amount); }, 0)); };
  // paid this year: by the date the check was written (pay from before checks were logged: by its pay period)
  const paidYear = rows.filter(function (r) { if (r.status !== 'paid') return false; if (r.checkDate) return r.checkDate.slice(0, 4) === String(year); const p = periodByKey(r.periodKey); return !!p && p.year === year; });
  return {
    year: year, installs: rows,
    nextCheck: sum(function (r) { return r.status === 'next'; }),
    nextCount: rows.filter(function (r) { return r.status === 'next'; }).length,
    waiting: sum(function (r) { return r.status === 'waiting'; }),
    waitingCount: rows.filter(function (r) { return r.status === 'waiting'; }).length,
    waitingUnpriced: rows.filter(function (r) { return r.status === 'waiting' && !r.tracked; }).length,
    paidYtd: money(paidYear.reduce(function (s, r) { return s + num(r.amount); }, 0)),
    // every check written to them (any year), with the jobs on it: when each was finished and what it paid
    checks: checkList('installer', name, '').filter(function (c) { return !c.voided; }).map(function (c) {
      const jobs = (c.entryIds || []).map(function (id, i) {
        const e = have[id] || {}, j = (c.jobs || [])[i] || {};
        const w = where(e.ref, e.payDate || j.date || '');
        return { client: e.client || j.client || '', label: e.label || j.label || '', date: w.date, installEnd: w.installEnd, address: w.address, woToken: w.woToken, amount: money(e.amount != null ? e.amount : j.amount) };
      }).sort(function (a, b) { return String(a.date).localeCompare(String(b.date)); });
      return { id: c.id, checkNo: c.checkNo, date: c.date, amount: c.amount, jobs: jobs, seen: !!c.seenAt };
    }),
    installsThisYear: rows.filter(function (r) { return String(r.date).slice(0, 4) === String(year); }).length,
  };
}

/** Installers never see what Blue Heron makes on a job: take the margin figures out of a view. */
function withoutMargins(v) {
  const clean = function (e) { const o = Object.assign({}, e); delete o.margin; delete o.base; delete o.dealKey; delete o.changes; delete o.rate; delete o.commBase; delete o.figuredRate; delete o.sold; delete o.marginSold; delete o.rateSold; delete o.amountSold; delete o.finished; return o; };
  const cleanJob = function (j) { const o = Object.assign({}, j); delete o.margin; delete o.changes; delete o.worked; return o; };
  const out = Object.assign({}, v, { instInvoices: {}, paid: v.paid.map(clean), waiting: v.waiting.map(clean), past: (v.past || []).map(function (c) { return Object.assign({}, c, { jobs: (c.jobs || []).map(cleanJob) }); }) });
  delete out.avgMarginPeriod; delete out.avgMarginYtd; return out;
}

module.exports = { providerGet, providerSet, commRate, withFinishedMargin, hideNotReady, pastChecks, removedList, installsNotReady, checkSeen, recordCheck, voidCheck, checkList, toCheck, paidHow, CHECKS_FROM, installerInstalls, installerFinished, withoutMargins, view, pay, unpay, paySalesFromDeal, salesPaidMap, unpaidItems, periodByKey, periodOf, shift, currentPeriod, samePerson, entries, FILE };
