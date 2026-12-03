'use strict';
/**
 * $100 Down Clients store — a SHARED, file-backed JSON list for the sales and
 * office team, kept on the persistent disk (e.g. /var/data/down_clients.json).
 * Zero dependencies; reuses the atomic read/write helpers from the AI store.
 *
 * The program: the homeowner is selling the house. They pay $100 at signing,
 * Oak & Stone installs, and the balance is due when the home sale closes. This
 * module tracks who owes what, the listing status of each home, and how long
 * it takes to get paid. It replaces the "$100 Down Clients Master" spreadsheet.
 *
 * Record shape (what is stored):
 *   DownClient { id, name, phone, email, address, zillowUrl, salesperson, clientId, jobId, jobs[],
 *                installDate, contractTotal, payments[], listingStatus,
 *                listingCheckedAt, listingCheckedBy, closedDate,
 *                paidInFullDate, notes, activities[], createdAt, updatedAt }
 *   payment    { id, amount, date, note, createdBy, createdAt }
 *   activity   { id, type, content, createdAt, createdBy }
 *   job        { jobId, total, installDate, addedAt }   (jobs[] is kept only once a client has more than one $100 Down job)
 *
 * One entry per client: a client sold several jobs on the program (several quotes, or options signed together) is ONE
 * entry with one $100 deposit, the jobs' totals added together and the earliest install date. jobId is the first job.
 *
 * Dates that are calendar days (installDate, closedDate, paidInFullDate,
 * payment.date) are stored as 'YYYY-MM-DD' strings so they never shift across
 * time zones.
 *
 * paidInFullDate is the day the final payment came in. It is stamped the moment
 * the balance reaches zero (the "Paid in Full" button, or a recorded payment
 * that clears the balance) and is what freezes the client's day count. It is
 * cleared again if the balance ever reopens (a payment removed, the total raised).
 *
 * Money figures the screen shows (paid, balance, status, days) are DERIVED on
 * read by decorate() and never stored, so they cannot drift out of step.
 */
const { formatPhone } = require('../util/phone');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const store = require('../ai/store'); // reuse atomic readJSON/writeJSON (temp + rename)
const logger = require('../logger');

// Lives beside the other shared data on the persistent disk.
const FILE = process.env.DOWN_CLIENTS_DATA_FILE || path.join(path.dirname(config.ai.dataDir), 'down_clients.json');
const TIME_ZONE = process.env.DOWN_CLIENTS_TIMEZONE || 'America/New_York';

// Where the home is in its sale. "Sold" means the sale has closed: collect now.
const LISTING_STATUSES = ['Not Checked', 'Not Listed', 'For Sale', 'Under Contract', 'Sold', 'Off Market'];
// How often an open client's listing should be looked at.
const CHECK_EVERY_HOURS = 20; // "once a day", with slack so a morning check is not blocked by yesterday afternoon's

function ensureParent() { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); } catch (e) { /* ignore */ } }
function nowISO() { return new Date().toISOString(); }
function rid(p) { return (p || 'd') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); }
function str(v) { return (v == null ? '' : String(v)).trim(); }
function normLower(s) { return str(s).toLowerCase(); }
function cents(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function money(v) {
  if (typeof v === 'number') return isFinite(v) ? cents(v) : null;
  var n = parseFloat(str(v).replace(/[$,\s]/g, ''));
  return isFinite(n) ? cents(n) : null;
}
// Accepts 'YYYY-MM-DD' (or an ISO timestamp) and returns 'YYYY-MM-DD' or null.
function day(v) {
  var m = str(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  return m[1] + '-' + m[2] + '-' + m[3];
}
function today() {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
  catch (e) { return new Date().toISOString().slice(0, 10); }
}
function daysBetween(a, b) {
  if (!a || !b) return null;
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}
// 'YYYY-MM-DD' -> 'Oct 6, 2026' for the history log.
function niceDay(d) {
  try { return new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }); }
  catch (e) { return d; }
}
// "https://www.zillow.com/homedetails/3160-Bending-Birch-Pl-Charlotte-NC-28206/117_zpid/"
//   -> "3160 Bending Birch Pl, Durham, NC 28206"   (best effort; '' if it can't tell)
function addressFromZillow(url) {
  var m = str(url).match(/\/homedetails\/([^\/?#]+)/i);
  if (!m) return '';
  var parts = m[1].split('-');
  if (parts.length < 4) return '';
  var zip = parts[parts.length - 1], st = parts[parts.length - 2];
  if (!/^\d{5}$/.test(zip) || !/^[A-Za-z]{2}$/.test(st)) return parts.join(' ');
  // Street vs. city can't be split reliably from the slug, so keep them together.
  return parts.slice(0, -2).join(' ') + ', ' + st.toUpperCase() + ' ' + zip;
}
// "8020 Harpers Grove, Waxhaw, NC 28173" -> "https://www.zillow.com/homes/8020-Harpers-Grove,-Waxhaw,-NC-28173_rb/"
// Zillow's address search: opens that home's page when the address matches one property.
// Made automatically whenever a client has an address but nobody pasted a listing link.
function zillowFromAddress(address) {
  var a = str(address).replace(/[#?&\/\\]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!/\d/.test(a) || a.split(' ').length < 2) return '';   // needs at least a house number and a street
  return 'https://www.zillow.com/homes/' + encodeURI(a.replace(/ /g, '-')) + '_rb/';
}
function isAutoZillow(url) { return /^https:\/\/www\.zillow\.com\/homes\/[^\/]+_rb\/?$/i.test(str(url)); }
// Keep an automatic link in step with the address; a link someone pasted is never touched.
function autoZillow(r) {
  if (r.zillowUrl && !isAutoZillow(r.zillowUrl)) return;
  r.zillowUrl = zillowFromAddress(r.address);
}
function cleanUrl(u) {
  u = str(u);
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u.split('?')[0]; // drop share-tracking parameters
}

function readAll() { ensureParent(); var a = store.readJSON(FILE, []); return Array.isArray(a) ? a : []; }
function writeAll(arr) { ensureParent(); store.writeJSON(FILE, arr); }

// Migrate-on-read: fill any missing fields so older/partial records stay valid.
function normalizeRecord(r) {
  r = r || {};
  if (!r.id) r.id = rid('d');
  ['name', 'phone', 'email', 'address', 'zillowUrl', 'salesperson', 'notes'].forEach(function (k) { if (r[k] == null) r[k] = ''; });
  if (r.jobs != null && !Array.isArray(r.jobs)) r.jobs = null;
  r.installDate = day(r.installDate);
  r.closedDate = day(r.closedDate);
  r.paidInFullDate = day(r.paidInFullDate);
  r.contractTotal = cents(r.contractTotal);
  if (!Array.isArray(r.payments)) r.payments = [];
  if (!Array.isArray(r.activities)) r.activities = [];
  if (LISTING_STATUSES.indexOf(r.listingStatus) < 0) r.listingStatus = 'Not Checked';
  if (r.listingCheckedAt === undefined) r.listingCheckedAt = null;
  if (r.listingCheckedBy === undefined) r.listingCheckedBy = null;
  if (!r.createdAt) r.createdAt = nowISO();
  if (!r.updatedAt) r.updatedAt = r.createdAt;
  autoZillow(r);
  return r;
}
function allNormalized() { return readAll().map(normalizeRecord); }

/** The jobs on an entry: [{ jobId, total, installDate }]. One job (the usual case) is just jobId + the entry's own total. */
function jobsOf(r) {
  if (Array.isArray(r.jobs) && r.jobs.length) return r.jobs;
  return r.jobId ? [{ jobId: r.jobId, total: r.contractTotal, installDate: r.installDate || null, signToken: r.signToken || '', covered: r.depositCovered === true }] : [];
}
function jobIdsOf(r) { return jobsOf(r).map(function (j) { return j.jobId; }).filter(Boolean); }
function earliest(days) { var d = days.filter(Boolean).sort(); return d.length ? d[0] : null; }
const normAddr = require('../util/homeKey').homeKey;   // the same home however the address was typed ("Court" / "Ct")
function normName(n) { return normLower(n).replace(/\s+/g, ' '); }
/** Is this entry the same client selling the same home? Their client id when both have one (and the same address when both
 *  have one: a client selling two homes has two entries); otherwise the same name at the same address. */
function sameClient(r, data) {
  var cid = str(data.clientId), a1 = normAddr(r.address), a2 = normAddr(data.address);
  if (cid && str(r.clientId)) return str(r.clientId) === cid && (!a1 || !a2 || a1 === a2);
  return !!normName(data.name) && normName(r.name) === normName(data.name) && !!a2 && a1 === a2;
}
/** A down payment the app recorded by itself when the job went on the list (not one someone typed): the $100 deposit. */
function isDownPay(p) { return p && /^Down payment/.test(String(p.note || '')) && Number(p.amount) > 0 && Number(p.amount) <= 100; }

function paidOf(r) { return cents(r.payments.reduce(function (s, p) { return s + (Number(p.amount) || 0); }, 0)); }
function balanceOf(r) { return cents(Math.max(0, r.contractTotal - paidOf(r))); }
function isPaidUp(r) { return r.contractTotal > 0 && balanceOf(r) <= 0; }

// Keep the stored paid-in-full date in step with the money. Call after anything that
// changes payments or the job total. Returns true when it has just finalized the client.
function syncPaidInFull(r, dateIfNewlyPaid) {
  if (!isPaidUp(r)) { r.paidInFullDate = null; return false; }
  if (!r.paidInFullDate && dateIfNewlyPaid) { r.paidInFullDate = dateIfNewlyPaid; return true; }
  return false;
}
function daysAfterInstallText(r, date) {
  var n = daysBetween(r.installDate, date);
  return n == null ? '' : ', ' + n + ' day' + (n === 1 ? '' : 's') + ' after install';
}

// Add the derived figures the screen shows. Returns a copy; never stored.
function decorate(r) {
  var t = today();
  var paid = paidOf(r);
  var balance = balanceOf(r);
  var isPaid = r.contractTotal > 0 && balance <= 0;
  // Paid-in-full date = the finalized date when there is one. Clients paid off before that
  // was tracked fall back to the date on the payment that cleared the balance (the last one entered).
  var last = r.payments.length ? r.payments[r.payments.length - 1] : null;
  var paidInFullDate = isPaid ? (r.paidInFullDate || (last ? day(last.date) : null)) : null;
  var status = isPaid ? 'Paid' : (r.listingStatus === 'Sold' ? 'Collect Now' : 'Waiting on Sale');
  var daysElapsed = isPaid ? daysBetween(r.installDate, paidInFullDate) : daysBetween(r.installDate, t);
  var needsCheck = false;
  if (!isPaid && r.listingStatus !== 'Sold') {
    needsCheck = !r.listingCheckedAt || (Date.now() - Date.parse(r.listingCheckedAt)) > CHECK_EVERY_HOURS * 3600000;
  }
  var out = Object.assign({}, r);
  out.jobs = jobsOf(r); out.jobIds = jobIdsOf(r);
  out.paid = paid; out.balance = balance; out.isPaid = isPaid; out.status = status;
  out.paidInFullDate = paidInFullDate; out.daysElapsed = daysElapsed; out.needsCheck = needsCheck;
  out.daysSinceClosed = (!isPaid && r.listingStatus === 'Sold') ? daysBetween(r.closedDate, t) : null;
  return out;
}

function summarize(list) {
  var s = { clients: list.length, open: 0, paid: 0, outstanding: 0, collected: 0, potential: 0,
            collectNow: 0, collectNowAmount: 0, needsCheck: 0, avgDaysToPay: null, avgDaysSample: 0 };
  var dSum = 0;
  list.forEach(function (c) {
    s.outstanding += c.balance; s.collected += c.paid;
    if (c.isPaid) { s.paid++; if (c.daysElapsed != null) { dSum += c.daysElapsed; s.avgDaysSample++; } }
    else s.open++;
    if (c.status === 'Collect Now') { s.collectNow++; s.collectNowAmount += c.balance; }
    if (c.needsCheck) s.needsCheck++;
  });
  s.outstanding = cents(s.outstanding); s.collected = cents(s.collected);
  s.collectNowAmount = cents(s.collectNowAmount);
  s.potential = cents(s.outstanding + s.collected);
  if (s.avgDaysSample) s.avgDaysToPay = Math.round(dSum / s.avgDaysSample);
  return s;
}

// ---------------------------------------------------------------------------
// Predictive accounts receivable: when should each open balance come in?
//
// The only evidence is how long past $100 Down jobs took from install to paid in
// full. For an open job that has already waited N days, the jobs that paid faster
// than N days can no longer describe it, so the estimate is the average of the
// past jobs that took LONGER than N days. (A plain "install date + overall
// average" would put every job older than the average in the past.)
//
//   basis 'sold'            home sale closed: the balance is due now
//   basis 'history'         estimated from `sample` past jobs
//   basis 'beyond_history'  already older than every paid job: no estimate
//   basis 'no_install_date' / 'no_history': nothing to estimate from
//
// The "likely window" is the middle half of those past jobs (25th to 75th
// percentile) when there are at least 4 of them, otherwise fastest to slowest.
// ---------------------------------------------------------------------------
var FORECAST_BUCKETS = [
  { key: 'now', label: 'Due now' }, { key: 'd30', label: 'Next 30 days' }, { key: 'd60', label: '31 to 60 days' },
  { key: 'd90', label: '61 to 90 days' }, { key: 'later', label: 'After 90 days' }, { key: 'none', label: 'No estimate' },
];
function addDays(d, n) { return new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10); }
function mean(a) { return a.reduce(function (s, x) { return s + x; }, 0) / a.length; }
// Linear-interpolated percentile of an ascending list (q between 0 and 1).
function quantile(sorted, q) {
  var pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
function forecast(all) {
  var t = today();
  var history = all.filter(function (c) { return c.isPaid && c.daysElapsed != null && c.daysElapsed >= 0; })
    .map(function (c) { return c.daysElapsed; }).sort(function (a, b) { return a - b; });
  var avg = history.length ? mean(history) : null;

  var rows = all.filter(function (c) { return !c.isPaid && c.balance > 0; }).map(function (c) {
    var age = c.daysElapsed;
    var row = { id: c.id, name: c.name, address: c.address, balance: c.balance, installDate: c.installDate,
      daysElapsed: age, status: c.status, listingStatus: c.listingStatus,
      pastAverage: avg != null && age != null && age > avg,
      basis: null, sample: 0, expectedDays: null, expectedDate: null, earlyDate: null, lateDate: null, daysOut: null, bucket: 'none' };
    if (c.status === 'Collect Now') { row.basis = 'sold'; row.expectedDate = t; row.daysOut = 0; row.bucket = 'now'; return row; }
    if (age == null) { row.basis = 'no_install_date'; return row; }
    if (!history.length) { row.basis = 'no_history'; return row; }
    var longer = history.filter(function (d) { return d > age; });
    if (!longer.length) { row.basis = 'beyond_history'; return row; }
    row.basis = 'history'; row.sample = longer.length;
    row.expectedDays = Math.round(mean(longer));
    row.expectedDate = addDays(c.installDate, row.expectedDays);
    var lo = longer.length >= 4 ? quantile(longer, 0.25) : longer[0];
    var hi = longer.length >= 4 ? quantile(longer, 0.75) : longer[longer.length - 1];
    row.earlyDate = addDays(c.installDate, Math.max(age, Math.round(lo))); // never earlier than today
    row.lateDate = addDays(c.installDate, Math.round(hi));
    row.daysOut = row.expectedDays - age;
    row.bucket = row.daysOut <= 30 ? 'd30' : (row.daysOut <= 60 ? 'd60' : (row.daysOut <= 90 ? 'd90' : 'later'));
    return row;
  });
  // Soonest money first; clients with no estimate last (oldest first).
  rows.sort(function (a, b) {
    if (!a.expectedDate !== !b.expectedDate) return a.expectedDate ? -1 : 1;
    if (a.expectedDate && a.expectedDate !== b.expectedDate) return a.expectedDate < b.expectedDate ? -1 : 1;
    return (b.daysElapsed || 0) - (a.daysElapsed || 0);
  });

  var buckets = FORECAST_BUCKETS.map(function (b) { return { key: b.key, label: b.label, amount: 0, count: 0 }; });
  var months = {}, scheduled = 0, total = 0;
  rows.forEach(function (r) {
    var b = buckets.filter(function (x) { return x.key === r.bucket; })[0];
    b.amount += r.balance; b.count++; total += r.balance;
    if (!r.expectedDate) return;
    scheduled += r.balance;
    var m = r.expectedDate.slice(0, 7);
    if (!months[m]) months[m] = { month: m, amount: 0, count: 0 };
    months[m].amount += r.balance; months[m].count++;
  });
  buckets.forEach(function (b) { b.amount = cents(b.amount); });
  // Every month from this one through the last expected one, so empty months show as gaps.
  var monthList = [], keys = Object.keys(months).sort();
  if (keys.length) {
    var y = +t.slice(0, 4), mo = +t.slice(5, 7), last = keys[keys.length - 1];
    for (var guard = 0; guard < 36; guard++) {
      var k = y + '-' + (mo < 10 ? '0' : '') + mo;
      monthList.push(months[k] ? { month: k, amount: cents(months[k].amount), count: months[k].count } : { month: k, amount: 0, count: 0 });
      if (k >= last) break;
      mo++; if (mo > 12) { mo = 1; y++; }
    }
  }
  return {
    asOf: t, sample: history.length, avgDays: avg == null ? null : Math.round(avg),
    fastest: history.length ? history[0] : null, slowest: history.length ? history[history.length - 1] : null,
    outstanding: cents(total), scheduled: cents(scheduled), unscheduled: cents(total - scheduled),
    buckets: buckets, months: monthList, clients: rows,
  };
}

// Order: money to collect first, then homes waiting on a sale (oldest install first), then paid.
var RANK = { 'Collect Now': 0, 'Waiting on Sale': 1, 'Paid': 2 };
function sortForList(a, b) {
  if (RANK[a.status] !== RANK[b.status]) return RANK[a.status] - RANK[b.status];
  var ad = a.installDate || '9999', bd = b.installDate || '9999';
  if (a.status === 'Paid') return ad < bd ? 1 : (ad > bd ? -1 : 0); // newest first
  return ad < bd ? -1 : (ad > bd ? 1 : 0);                           // oldest first
}

function list(opts) {
  opts = opts || {};
  var q = normLower(opts.q), filter = opts.filter || '';
  var all = allNormalized().map(decorate);
  var out = all.filter(function (c) {
    if (filter === 'open' && c.isPaid) return false;
    if (filter === 'paid' && !c.isPaid) return false;
    if (filter === 'collect' && c.status !== 'Collect Now') return false;
    if (filter === 'check' && !c.needsCheck) return false;
    if (!q) return true;
    return [c.name, c.address, c.phone, c.email, c.salesperson].map(normLower).join(' ').indexOf(q) >= 0;
  });
  out.sort(sortForList);
  out = out.map(function (c) { return withTwins(c, all); });
  // summary and forecast always cover everyone, not just the filtered view
  return { clients: out, summary: summarize(all), forecast: forecast(all) };
}

function get(id) {
  var all = allNormalized().map(decorate);
  var m = all.filter(function (r) { return r.id === id; });
  return m[0] ? withTwins(m[0], all) : null;
}
/** Other open entries for the same client (the same name at the same address): they can be combined into one. */
function withTwins(c, all) {
  if (c.isPaid) return c;
  var tw = all.filter(function (o) { return o.id !== c.id && !o.isPaid && sameClient(o, c); });
  if (!tw.length) return c;
  return Object.assign({}, c, { sameClient: tw.map(function (o) {
    var dp = o.payments.filter(isDownPay)[0];
    return { id: o.id, contractTotal: o.contractTotal, installDate: o.installDate, paid: o.paid, downPayment: dp ? { amount: dp.amount, date: dp.date || null } : null };
  }) });
}

function fail(code, message) { var e = new Error(code); e.bad = true; e.friendly = message; return e; }

function buildPayment(p, fallbackBy) {
  p = p || {};
  var amt = money(p.amount);
  if (amt == null || amt === 0) throw fail('bad_amount', 'Enter a payment amount.');
  return { id: rid('p'), amount: amt, date: day(p.date), note: str(p.note), createdBy: str(p.createdBy || fallbackBy) || null, createdAt: nowISO() };
}

function create(data) {
  data = data || {};
  var name = str(data.name);
  if (!name) throw fail('name_required', 'Enter the client name.');
  var total = money(data.contractTotal);
  if (total == null || total <= 0) throw fail('total_required', 'Enter the job total.');
  var zillowUrl = cleanUrl(data.zillowUrl);
  var r = normalizeRecord({
    id: rid('d'), name: name, phone: formatPhone(str(data.phone)), email: str(data.email),
    address: str(data.address) || addressFromZillow(zillowUrl), zillowUrl: zillowUrl,
    salesperson: str(data.salesperson), installDate: day(data.installDate), contractTotal: total, jobId: str(data.jobId), clientId: str(data.clientId), signToken: str(data.signToken),
    payments: [], listingStatus: data.listingStatus, closedDate: day(data.closedDate),
    notes: str(data.notes), activities: [], createdAt: nowISO(), updatedAt: nowISO(),
  });
  // Money already collected. Either an explicit payments list (import) or a single down payment.
  if (Array.isArray(data.payments)) {
    data.payments.forEach(function (p) { r.payments.push(buildPayment(p, data.createdBy)); });
  } else {
    var down = money(data.downPayment);
    if (down != null && down > 0) r.payments.push(buildPayment({ amount: down, date: data.downPaymentDate, note: 'Down payment', createdBy: data.createdBy }));
  }
  var arr = allNormalized(); arr.push(r); writeAll(arr);
  logger.info('down client created', { id: r.id });
  return decorate(r);
}

/** A job sold on the $100 Down program: put it on the list (once), and keep its install date in step with the schedule.
 *  Safe to call again and again for the same job: it never makes a second entry. A client who already has an open entry from
 *  another $100 Down job gets this job added to it (one entry, one $100 deposit). An entry someone already typed in by hand
 *  for the same client (still open, not tied to a job) is adopted instead of duplicated. */
function ensureForJob(data) {
  data = data || {};
  var jobId = str(data.jobId);
  if (!jobId) throw fail('job_required', 'jobId is required.');
  var arr = allNormalized();
  var rec = arr.find(function (r) { return jobIdsOf(r).indexOf(jobId) >= 0; });
  var adopted = false, joined = false, changed = false;
  if (!rec) {   // the same client is already on the list from another $100 Down job: add this job to that entry
    rec = arr.find(function (r) { return r.jobId && !isPaidUp(r) && sameClient(r, data); });
    if (rec) {
      var t = money(data.contractTotal) || 0, sig = str(data.signToken);
      // its $100 was covered by the client's other quote, or it was signed together with a job already here: no second down payment
      var oneDeposit = data.depositCovered === true || (!!sig && jobsOf(rec).some(function (j) { return j.signToken === sig; }));
      rec.jobs = jobsOf(rec).concat([{ jobId: jobId, total: t, installDate: day(data.installDate) || null, signToken: sig, covered: data.depositCovered === true, addedAt: nowISO() }]);
      rec.contractTotal = cents(rec.contractTotal + t);
      var down = oneDeposit ? null : money(data.downPayment);
      if (down != null && down > 0) rec.payments.push(buildPayment({ amount: down, date: data.downPaymentDate, note: 'Down payment', createdBy: data.createdBy }));
      logActivity(rec, 'Note', 'Another job sold on the $100 Down program was added ($' + t.toFixed(2) + ').' + (oneDeposit ? ' One $100 deposit covers all of this client\u2019s jobs, so there is no second down payment.' : (down > 0 ? ' This job was asked its own $' + down.toFixed(2) + ' deposit, recorded as a down payment.' : '')), data.createdBy);
      syncPaidInFull(rec);
      joined = true; changed = true;
    }
  }
  if (!rec) {
    var nm = normName(data.name);
    rec = nm ? arr.find(function (r) { return !r.jobId && !isPaidUp(r) && normName(r.name) === nm; }) : null;
    if (rec) { rec.jobId = jobId; adopted = true; changed = true; }
  }
  if (!rec) {   // a new entry. A job whose $100 was covered by another quote records no down payment of its own.
    var made = create(Object.assign({}, data, { jobId: jobId }, data.depositCovered === true ? { downPayment: 0 } : {}));
    var arr2 = allNormalized(), r2 = arr2.find(function (r) { return r.id === made.id; });
    if (r2) { if (data.depositCovered === true) r2.depositCovered = true; logActivity(r2, 'Note', 'Added automatically when the job sold on the $100 Down program.' + (data.depositCovered === true ? ' Its $100 deposit was covered by the client\u2019s other quote, so no down payment is recorded.' : ''), data.createdBy); writeAll(arr2); return decorate(r2); }
    return made;
  }
  if (str(data.clientId) && !str(rec.clientId)) { rec.clientId = str(data.clientId); changed = true; }
  // a job whose $100 was covered by another quote, and that quote is gone now: this job was asked its own $100, so record it (once)
  if (!joined && data.depositCovered === false) {
    var je = Array.isArray(rec.jobs) ? rec.jobs.filter(function (j) { return j.jobId === jobId; })[0] : null;
    var was = je ? je.covered === true : (rec.jobId === jobId && rec.depositCovered === true);
    var dn = money(data.downPayment);
    if (was && dn != null && dn > 0) {
      if (je) je.covered = false; else rec.depositCovered = false;
      rec.payments.push(buildPayment({ amount: dn, date: data.downPaymentDate, note: 'Down payment', createdBy: data.createdBy }));
      logActivity(rec, 'Note', 'The quote that carried this client\u2019s $100 deposit is no longer signed, so this job was asked its own $' + dn.toFixed(2) + ' deposit: recorded as a down payment.', data.createdBy);
      syncPaidInFull(rec);
      changed = true;
    }
  }
  var inst = day(data.installDate);
  if (Array.isArray(rec.jobs) && rec.jobs.length) {   // several jobs: each keeps its own install date; the entry shows the earliest
    rec.jobs.forEach(function (j) { if (j.jobId === jobId && inst && j.installDate !== inst) { j.installDate = inst; changed = true; } });
    var first = earliest(rec.jobs.map(function (j) { return j.installDate; }));
    if (first && rec.installDate !== first) { rec.installDate = first; changed = true; }
  } else if (inst && rec.installDate !== inst) { rec.installDate = inst; changed = true; }
  if (adopted) {   // fill what the hand-typed entry was missing
    ['phone', 'email', 'address', 'salesperson'].forEach(function (k) { if (!str(rec[k]) && str(data[k])) { rec[k] = k === 'phone' ? formatPhone(str(data[k])) : str(data[k]); } });
    logActivity(rec, 'Note', 'Linked to the job that sold on the $100 Down program.', data.createdBy);
  }
  if (changed) { rec.updatedAt = nowISO(); var idx = arr.findIndex(function (r) { return r.id === rec.id; }); arr[idx] = rec; writeAll(arr); }
  var out = decorate(rec); if (joined) out.joined = true;
  return out;
}

/** An entry with no install date yet (the job was scheduled after it was listed, on another phone, or from the old system): fill it from the schedule.
 *  lookup(entry, jobId) -> 'YYYY-MM-DD' | ''. Only fills blanks; a date someone set or the app wrote is never changed. Returns how many entries changed. */
function fillMissingInstallDates(lookup) {
  var arr = allNormalized(), n = 0;
  arr.forEach(function (rec) {
    if (decorate(rec).isPaid) return;
    var changed = false;
    if (Array.isArray(rec.jobs) && rec.jobs.length) {
      rec.jobs.forEach(function (j) { if (!day(j.installDate)) { var d = ''; try { d = day(lookup(rec, j.jobId)); } catch (e) { /* skip */ } if (d) { j.installDate = d; changed = true; } } });
      var first = earliest(rec.jobs.map(function (j) { return j.installDate; }));
      if (first && !rec.installDate) { rec.installDate = first; changed = true; }
    } else if (!rec.installDate && rec.jobId) {
      var d2 = ''; try { d2 = day(lookup(rec, rec.jobId)); } catch (e) { /* skip */ }
      if (d2) { rec.installDate = d2; changed = true; }
    }
    if (changed) { rec.updatedAt = nowISO(); n++; }
  });
  if (n) writeAll(arr);
  return n;
}

/** Two open entries for the same client (made before entries were combined): one entry, the jobs and totals added together,
 *  and one $100 deposit. A second $100 down payment the app recorded by itself is dropped (said in the activity); anything typed
 *  in by hand is kept. */
function combine(keepId, otherId, by, opts) {
  opts = opts || {};
  if (!keepId || !otherId || keepId === otherId) throw fail('pick_two', 'Pick the other entry to combine with.');
  var arr = allNormalized();
  var keep = arr.find(function (r) { return r.id === keepId; }), other = arr.find(function (r) { return r.id === otherId; });
  if (!keep || !other) return null;
  if (isPaidUp(keep) || isPaidUp(other)) throw fail('paid_up', 'One of these is already paid in full, so it stays on its own.');
  if (!sameClient(other, keep)) throw fail('not_same_client', 'These are not the same client at the same home, so they stay separate.');
  var keepJobs = jobsOf(keep), otherJobs = jobsOf(other);
  var jobs = keepJobs.concat(otherJobs.filter(function (j) { return keepJobs.every(function (k) { return k.jobId !== j.jobId; }); }));
  var wasTotal = keep.contractTotal;
  keep.contractTotal = cents(keep.contractTotal + other.contractTotal);
  if (jobs.length > 1) keep.jobs = jobs.map(function (j) { return { jobId: j.jobId, total: cents(j.total), installDate: j.installDate || null, addedAt: j.addedAt || null }; });
  if (!keep.jobId && other.jobId) keep.jobId = other.jobId;
  if (!str(keep.clientId) && str(other.clientId)) keep.clientId = other.clientId;
  if (jobs.length < 2 && !keep.jobId) keep.jobs = null;
  // money: every payment is kept, unless the office says the client paid only one $100 (then the other entry's down payment goes)
  var dropped = null;
  var keepHasDown = keep.payments.some(isDownPay);
  other.payments.forEach(function (p) {
    if (opts.dropSecondDown === true && keepHasDown && !dropped && isDownPay(p)) { dropped = p; return; }
    keep.payments.push(p);
  });
  keep.installDate = earliest([keep.installDate, other.installDate].concat(jobs.map(function (j) { return j.installDate; })));
  ['phone', 'email', 'address', 'zillowUrl', 'salesperson'].forEach(function (k) { if (!str(keep[k]) && str(other[k])) keep[k] = other[k]; });
  if (str(other.notes)) keep.notes = str(keep.notes) ? keep.notes + '\n' + other.notes : other.notes;
  if (other.listingCheckedAt && (!keep.listingCheckedAt || Date.parse(other.listingCheckedAt) > Date.parse(keep.listingCheckedAt))) {
    keep.listingStatus = other.listingStatus; keep.listingCheckedAt = other.listingCheckedAt; keep.listingCheckedBy = other.listingCheckedBy; keep.closedDate = other.closedDate;
  }
  keep.activities = keep.activities.concat(other.activities).sort(function (a, b) { return String(a.createdAt).localeCompare(String(b.createdAt)); });
  logActivity(keep, 'Note', 'Combined with this client\u2019s other $100 Down entry: job total $' + wasTotal.toFixed(2) + ' + $' + other.contractTotal.toFixed(2) + ' = $' + keep.contractTotal.toFixed(2) + '. One $100 deposit covers both jobs.' +
    (dropped ? ' The client paid one $100 deposit, so the other entry\u2019s $' + Number(dropped.amount).toFixed(2) + ' down payment (' + (dropped.date ? niceDay(dropped.date) : 'no date') + ') was removed.' : ' Every payment from both entries was kept.'), by);
  syncPaidInFull(keep);
  keep.updatedAt = nowISO();
  var next = arr.filter(function (r) { return r.id !== otherId; }).map(function (r) { return r.id === keepId ? keep : r; });
  writeAll(next);
  logger.info('down clients combined', { keep: keepId, other: otherId, droppedDown: !!dropped });
  return decorate(keep);
}

/** A job opened in error comes off an entry that holds other jobs too (its total comes off; the entry stays for the others). */
function removeJob(id, jobId, by) {
  return mutate(id, function (r) {
    var jobs = jobsOf(r), gone = jobs.filter(function (j) { return j.jobId === jobId; })[0];
    if (!gone || jobs.length < 2) throw fail('not_one_of_several', 'That job is not one of several on this entry.');
    var left = jobs.filter(function (j) { return j.jobId !== jobId; });
    r.contractTotal = cents(Math.max(0, r.contractTotal - (Number(gone.total) || 0)));
    if (left.length > 1) { r.jobs = left; r.jobId = left[0].jobId; }
    else { r.jobs = null; r.jobId = left[0].jobId; r.signToken = left[0].signToken || ''; r.depositCovered = left[0].covered === true; }
    r.installDate = earliest(left.map(function (j) { return j.installDate; })) || r.installDate;
    logActivity(r, 'Note', 'A job opened in error was deleted and taken off this entry ($' + (Number(gone.total) || 0).toFixed(2) + ').', by);
    syncPaidInFull(r);
  });
}

function mutate(id, fn) {
  var arr = allNormalized();
  var idx = arr.findIndex(function (r) { return r.id === id; });
  if (idx < 0) return null;
  var r = arr[idx];
  fn(r);
  r.updatedAt = nowISO();
  arr[idx] = r; writeAll(arr);
  return decorate(r);
}

function update(id, patch) {
  patch = patch || {};
  if (patch.name !== undefined && !str(patch.name)) throw fail('name_required', 'Enter the client name.');
  var total = patch.contractTotal !== undefined ? money(patch.contractTotal) : undefined;
  if (total !== undefined && (total == null || total <= 0)) throw fail('total_required', 'Enter the job total.');
  return mutate(id, function (r) {
    ['name', 'phone', 'email', 'address', 'salesperson', 'notes'].forEach(function (k) { if (patch[k] !== undefined) r[k] = str(patch[k]); });
    if (patch.phone !== undefined) r.phone = formatPhone(r.phone);
    if (patch.zillowUrl !== undefined) { r.zillowUrl = cleanUrl(patch.zillowUrl); if (!r.address) r.address = addressFromZillow(r.zillowUrl); }
    autoZillow(r);
    if (patch.installDate !== undefined) r.installDate = day(patch.installDate);
    if (total !== undefined) r.contractTotal = total;
    syncPaidInFull(r); // raising the total reopens the balance
  });
}

function remove(id) {
  var arr = allNormalized();
  var next = arr.filter(function (r) { return r.id !== id; });
  if (next.length === arr.length) return false;
  writeAll(next);
  logger.info('down client deleted', { id: id });
  return true;
}

function logActivity(r, type, content, by) {
  r.activities.push({ id: rid('a'), type: type, content: content, createdAt: nowISO(), createdBy: str(by) || null });
}

function addPayment(id, p) {
  var pay = buildPayment(p); // validates before touching the file
  if (!pay.date) pay.date = today();
  return mutate(id, function (r) {
    r.payments.push(pay);
    logActivity(r, 'Payment', 'Recorded a payment of $' + pay.amount.toFixed(2) + (pay.note ? ' (' + pay.note + ')' : ''), pay.createdBy);
    // A payment that clears the balance finalizes the client, same as the Paid in Full button.
    if (syncPaidInFull(r, pay.date)) logActivity(r, 'Payment', 'Paid in full on ' + niceDay(pay.date) + daysAfterInstallText(r, pay.date), pay.createdBy);
  });
}

// The "Paid in Full" button: the final payment came in. Records whatever balance is left
// as the final payment, and stamps the paid-in-full date, which freezes the day count and
// puts the client into the average days to get paid. On a client who is already paid up
// it only sets (or corrects) the paid-in-full date.
function markPaidInFull(id, data) {
  data = data || {};
  var t = today();
  var date = str(data.date) ? day(data.date) : t;
  if (!date) throw fail('bad_date', 'Enter the date the final payment was received.');
  if (daysBetween(t, date) > 1) throw fail('future_date', 'The final payment date can’t be in the future.'); // 1 day of slack for time zones
  var by = str(data.createdBy) || null;
  return mutate(id, function (r) {
    if (!(r.contractTotal > 0)) throw fail('total_required', 'Enter the job total first (Edit details).');
    if (r.installDate && date < r.installDate) throw fail('before_install', 'That date is before the install date (' + niceDay(r.installDate) + '). Check the date, or fix the install date in Edit details.');
    var bal = balanceOf(r);
    if (bal <= 0 && r.paidInFullDate === date) return; // nothing to change (e.g. a double tap)
    if (bal > 0) {
      r.payments.push({ id: rid('p'), amount: bal, date: date, note: str(data.note) || 'Final payment', createdBy: by, createdAt: nowISO() });
      logActivity(r, 'Payment', 'Paid in full: final payment of $' + bal.toFixed(2) + ' received ' + niceDay(date) + daysAfterInstallText(r, date), by);
    } else {
      logActivity(r, 'Payment', 'Paid-in-full date set to ' + niceDay(date) + daysAfterInstallText(r, date), by);
    }
    r.paidInFullDate = date;
  });
}

function removePayment(id, paymentId, by) {
  return mutate(id, function (r) {
    var p = r.payments.filter(function (x) { return x.id === paymentId; })[0];
    if (!p) return;
    r.payments = r.payments.filter(function (x) { return x.id !== paymentId; });
    logActivity(r, 'Payment', 'Removed a payment of $' + Number(p.amount).toFixed(2), by);
    syncPaidInFull(r); // if this reopens the balance, the client is no longer finalized
  });
}

// Someone looked at the listing. Stamps who/when, and records the status they saw.
function recordListingCheck(id, data) {
  data = data || {};
  var status = data.listingStatus;
  if (status !== undefined && LISTING_STATUSES.indexOf(status) < 0) throw fail('bad_listing_status', 'Unknown listing status.');
  return mutate(id, function (r) {
    var before = r.listingStatus;
    if (status !== undefined) r.listingStatus = status;
    r.listingCheckedAt = nowISO();
    r.listingCheckedBy = str(data.checkedBy) || null;
    if (r.listingStatus === 'Sold') { if (data.closedDate !== undefined) r.closedDate = day(data.closedDate); if (!r.closedDate) r.closedDate = today(); }
    else r.closedDate = null;
    if (r.listingStatus !== before) logActivity(r, 'Listing', 'Listing changed from ' + before + ' to ' + r.listingStatus, data.checkedBy);
  });
}

function addNote(id, content, by) {
  content = str(content);
  if (!content) throw fail('note_required', 'Type a note first.');
  return mutate(id, function (r) { logActivity(r, 'Note', content, by); });
}

// One-time load of the old spreadsheet. Skips anyone already present (same name + install date).
function importMany(rows, by) {
  if (!Array.isArray(rows)) throw fail('bad_import', 'The import file is not a list of clients.');
  var existing = {};
  allNormalized().forEach(function (r) { existing[normLower(r.name) + '|' + (r.installDate || '')] = true; });
  var added = 0, skipped = 0, errors = [];
  rows.forEach(function (row, i) {
    row = row || {};
    var key = normLower(row.name) + '|' + (day(row.installDate) || '');
    if (existing[key]) { skipped++; return; }
    try { create(Object.assign({}, row, { createdBy: row.createdBy || by })); existing[key] = true; added++; }
    catch (e) { errors.push({ row: i + 1, name: str(row.name), message: e.friendly || 'Could not import this row.' }); }
  });
  logger.info('down clients imported', { added: added, skipped: skipped, errors: errors.length });
  return { added: added, skipped: skipped, errors: errors };
}

module.exports = {
  fillMissingInstallDates: fillMissingInstallDates,
  list: list, get: get, create: create, ensureForJob: ensureForJob, combine: combine, removeJob: removeJob, jobIdsOf: jobIdsOf, update: update, remove: remove,
  addPayment: addPayment, removePayment: removePayment, markPaidInFull: markPaidInFull,
  recordListingCheck: recordListingCheck, addNote: addNote, importMany: importMany,
  LISTING_STATUSES: LISTING_STATUSES, FILE: FILE,
  _internal: { zillowFromAddress: zillowFromAddress, isAutoZillow: isAutoZillow, day: day, money: money, daysBetween: daysBetween, addressFromZillow: addressFromZillow, cleanUrl: cleanUrl, today: today },
};
