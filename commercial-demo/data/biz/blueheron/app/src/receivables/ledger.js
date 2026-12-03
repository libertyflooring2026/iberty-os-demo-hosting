'use strict';
/**
 * Receivables ledger — invoices, the payments applied to them, and what is still owed.
 *
 * Why it exists: the first invoices (src/invoices.js) stored whatever payments the phone GUESSED belonged to the
 * customer (by name, email or phone) and froze the balance at the moment of sending, so the Pay button could ask for
 * the wrong amount and AR could not be aged. This ledger keeps the facts on the server, where every change is recorded.
 *
 * Rules it keeps:
 *  - Every invoice has a number (INV-1001, INV-1002 …) given once and never changed or reused, and an explicit due date.
 *  - Money is whole cents. Nothing financial is ever deleted: lines are voided, applications are reversed, invoices are
 *    voided (or replaced), each with who, when and why. Every change is appended to ar_events.jsonl (hash-chained).
 *  - A payment is applied to an invoice (or, before the invoice exists, held for a job as its deposit) by its stable id
 *    (the Payrilla transaction id, or the id of a payment recorded by hand). The ledger applies a payment by itself ONLY
 *    when the payment came through one of our own pay links, whose locked description carries "[ref XXXXXXX]".
 *    Anything else is applied by a person who confirms it. Nothing is matched by name, email or phone.
 *  - A payment can never be applied for more than it was. A payment the processor later voids, declines or returns
 *    stops counting by itself (and is listed for review).
 *  - Balances are computed, never stored: charges (signed contract + approved changes − credits) − payments collected.
 *  - Every record carries effectiveAt (the business date: when the payment was received, when the charge arose) and
 *    recordedAt (when it was entered here). Aging "as of" a past day can use either (basis 'transaction' or 'recorded').
 *  - Records carry a version; a change made from an out-of-date screen is refused (409) instead of overwriting.
 *
 * Files (next to the other shared data, e.g. /var/data):
 *   ar_ledger.json   { schema, rev, createdAt, seq, invoices, byToken, apps, intents, acks, lastHash }
 *   ar_events.jsonl  one line per change { rev, at, by, type, data, prev, hash }
 *   ar_views.json    how often customers opened each invoice (kept apart so a view never bumps an invoice's version)
 */
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const store = require('../ai/store');
const M = require('./money');
const sources = require('./sources');
const durable = require('./durable');
const logger = require('../logger');

const DIR = path.dirname(config.ai.dataDir);
const FILE = process.env.AR_LEDGER_FILE || path.join(DIR, 'ar_ledger.json');
const LOG = process.env.AR_EVENTS_FILE || path.join(DIR, 'ar_events.jsonl');
const VIEWS = process.env.AR_VIEWS_FILE || path.join(DIR, 'ar_views.json');
const LOCK = FILE + '.lock';
const START_NO = Math.max(1, parseInt(process.env.AR_INVOICE_START, 10) || 1001);
const TOKEN_RE = /^[a-f0-9]{32}$/;
const REF_RE = /\[ref ([A-HJ-NP-Z2-9]{7})\]/;
const APPROVAL_METHODS = { signed_change_order: 'Signed change order', email: 'Approved by email', text: 'Approved by text message', signed_in_person: 'Signed in person', other: 'Other written approval' };
const TERMS = { on_receipt: 'Due on receipt', net: 'Net days', fixed: 'Due on a set date', on_closing: 'Due when the home sells (Seller’s Solutions Program)' };
const BUCKETS = [['current', 'Current (not yet due)', -1e9, 0], ['d1_30', '1–30 days past due', 1, 30], ['d31_60', '31–60 days past due', 31, 60], ['d61_90', '61–90 days past due', 61, 90], ['d91', 'Over 90 days past due', 91, 1e9]];

// ---------------------------------------------------------------- basics
function fail(code, msg, status, extra) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = status || 400; if (extra) e.extra = extra; return e; }
function str(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
// keeps line breaks (a note to the customer, bank details for paying by transfer)
function note(v, max) { return String(v == null ? '' : v).replace(/\r/g, '').split('\n').map(function (l) { return l.replace(/[ \t]+/g, ' ').trim(); }).join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max || 700); }
function nowISO() { return new Date(M.now()).toISOString(); }
function rid(prefix) { return prefix + '_' + crypto.randomBytes(6).toString('hex'); }
function newToken() { return crypto.randomBytes(16).toString('hex'); }
function newRef() { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const b = crypto.randomBytes(7); let r = ''; for (let i = 0; i < 7; i++) r += A[b[i] % A.length]; return r; }
function sha(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }
function uniq(a) { const seen = {}; return (Array.isArray(a) ? a : []).map(function (x) { return str(x, 80); }).filter(function (x) { if (!x || seen[x]) return false; seen[x] = 1; return true; }); }
function who(me) { return me ? str(me.name, 60) : 'system'; }
function requireMe(me) { if (!me) throw fail('sign_in', 'Sign in on the Home page first, so the change is recorded under your name.', 401); }
function isAdmin(me) { return !!me && (me.role === 'admin' || me.id === 'emp_jimmy'); }
function requireAdmin(me, what) { requireMe(me); if (!isAdmin(me)) throw fail('admin_only', 'Only an admin can ' + (what || 'do that') + '.', 403); }
/** Corrections (credits, voids, reversals, due-date changes, replacing an invoice, verifying an old one): Marcus only for now.
 *  AR_CORRECTIONS_BY=admins widens it to every admin. */
function canCorrect(me) { return !!me && (me.id === 'emp_jimmy' || (String(process.env.AR_CORRECTIONS_BY || '').toLowerCase() === 'admins' && isAdmin(me))); }
function requireCorrector(me, what) { requireMe(me); if (!canCorrect(me)) throw fail('owner_only', 'Only Marcus can ' + (what || 'make corrections') + ' for now.', 403); }
function paymentsPaused() { return /^(1|true|yes|on)$/i.test(String(process.env.AR_PAYMENTS_PAUSED || '')); }
function oneTimeLinks() { return !/^(0|false|no|off)$/i.test(String(process.env.PAYRILLA_ONE_TIME_LINKS || '')); }

function empty() { return { schema: 1, rev: 0, createdAt: null, seq: { invoice: START_NO - 1 }, invoices: {}, byToken: {}, apps: {}, intents: {}, acks: {}, lastHash: '' }; }
/** The ledger as stored. Reading never writes (a missing file is an empty ledger). */
function load() {
  const d = store.readJSON(FILE, null);
  if (!d || typeof d !== 'object') {
    // a ledger file that exists but cannot be read must never be treated as empty (numbers would be reused, history lost)
    let exists = false; try { exists = require('fs').statSync(FILE).size > 0; } catch (e) { exists = false; }
    if (exists) throw fail('ledger_unreadable', 'The receivables ledger file could not be read. Nothing was changed. Restore it from the latest backup.', 500);
    return empty();
  }
  const e = empty();
  ['invoices', 'byToken', 'apps', 'intents', 'acks'].forEach(function (k) { if (!d[k] || typeof d[k] !== 'object') d[k] = e[k]; });
  if (!d.seq || typeof d.seq !== 'object') d.seq = e.seq;
  if (typeof d.rev !== 'number') d.rev = 0;
  return d;
}

/**
 * Bring the event log and the rollback copy up to date with the ledger after a crash. Runs under the lock, before every
 * change and once at start-up. The ledger file is the commit point: it carries the last change's log entry (lastEvent),
 * so a crash after the ledger was saved but before the log line was written is repaired by appending that entry once.
 * Anything it cannot repair safely stops changes (nothing is guessed or rebuilt from scratch).
 */
function recoverState(s) {
  const report = { tempsRemoved: durable.cleanTemps(FILE), logRepairedBytes: 0, logAppended: false, mirrorRebuilt: false };
  const tail = durable.repairTail(LOG); report.logRepairedBytes = tail.repaired;
  const lastRev = tail.last ? Number(tail.last.rev) || 0 : 0;
  if (lastRev > s.rev) {
    const missing = !require('fs').existsSync(FILE);
    throw fail(missing ? 'ledger_missing' : 'ledger_behind_log', missing ? 'The receivables ledger is missing but its change log exists. Nothing was changed. Restore the ledger from the latest backup.'
      : 'The receivables ledger is older than its change log (restored from an older copy?). Nothing was changed. Restore both files from the same backup.', 500);
  }
  if (s.rev > lastRev) {
    if (s.lastEvent && s.lastEvent.rev === s.rev && lastRev === s.rev - 1 && (s.lastEvent.prev || '') === (tail.last ? tail.last.hash : '')) {
      durable.appendLine(LOG, JSON.stringify(s.lastEvent)); report.logAppended = true;
    } else throw fail('log_gap', 'The receivables change log is missing entries (' + lastRev + ' of ' + s.rev + '). Nothing was changed. Restore it from the latest backup.', 500);
  } else if (s.rev && tail.last && tail.last.hash !== s.lastHash) throw fail('log_mismatch', 'The receivables change log does not match the ledger. Nothing was changed. Restore both from the same backup.', 500);
  try {
    const mrev = require('./mirror').revOf();
    if (s.rev && mrev < s.rev) { require('./mirror').rebuildAll(s); report.mirrorRebuilt = true; }
  } catch (e) { report.mirrorBehind = true; logger.warn('receivables mirror catch-up failed', { err: e && e.message }); }   // the ledger is fine; only the rollback copy is behind (retried next time)
  return report;
}
/** Is the ledger safe to take money against right now? (recover() succeeded within the last 20 seconds) */
let health = { ok: false, at: 0 };
let busyInside = 0;   // > 0 while this process is inside a ledger change or a recovery (no nested health checks)
function healthOk() { if (busyInside) return true; if (Date.now() - health.at > 20000) { const r = recover(); health = { ok: !!r.ok, at: Date.now() }; } return health.ok; }
/** Start-up / status check: repairs what a crash left behind. Never throws; returns what it found. */
function recover() {
  try { const r = Object.assign({ ok: true }, durable.withLock(LOCK, function () { busyInside++; try { return recoverState(load()); } finally { busyInside--; } })); health = { ok: r.ok, at: Date.now() }; return r; }
  catch (e) { logger.warn('receivables recovery', { code: e.code, err: e.message }); if (e.code !== 'busy') health = { ok: false, at: Date.now() }; return { ok: false, code: e.code || 'error', message: e.friendly || e.message }; }
}

/**
 * Every change goes through here, holding the lock: catch up after any earlier crash, let fn(state) change the state and
 * return { result, event, mirror }, then COMMIT by writing the ledger atomically (it carries the new log entry), append
 * the entry to the log, and refresh the rollback copy. A crash at any point leaves either the old state or the new one;
 * the log and the copy are caught up on the next change or at start-up.
 */
function mutate(by, type, fn) {
  return durable.withLock(LOCK, function () {
    busyInside++;
    try { return commit(); } finally { busyInside--; }
  });
  function commit() {
    const s = load();
    recoverState(s);
    const out = fn(s) || {};
    if (out.noop) return out.result;
    if (!s.createdAt) s.createdAt = nowISO();
    s.rev += 1;
    const ev = { rev: s.rev, at: nowISO(), by: by, type: type, data: out.event || {} };
    ev.prev = s.lastHash || '';
    ev.hash = sha(ev.prev + '|' + JSON.stringify({ rev: ev.rev, at: ev.at, by: ev.by, type: ev.type, data: ev.data }));
    s.lastHash = ev.hash; s.lastEvent = ev;
    durable.writeAtomic(FILE, JSON.stringify(s));            // the commit point
    durable.crashPoint('after_ledger');
    durable.appendLine(LOG, JSON.stringify(ev));
    durable.crashPoint('after_log');
    try { require('./mirror').write(s, out.mirror || []); } catch (e) { logger.warn('receivables mirror write failed', { err: e && e.message }); }
    durable.crashPoint('after_mirror');
    return out.result;
  }
}
function checkVersion(rec, expected, what) {
  if (expected === undefined || expected === null || expected === '') throw fail('version_required', 'This screen is out of date. Close it and open it again.', 409);
  if (Number(expected) !== rec.version) throw fail('conflict', 'Someone changed this ' + (what || 'record') + ' since you opened it. Close it and open it again to see the latest.', 409, { current: rec.version });
}

// ---------------------------------------------------------------- payments (read from Payrilla / hand-recorded)
/** +cents for money in, −cents for money out (refund, credit), 0 for a charge that was voided. */
function payCents(p) {
  if (!p) return 0;
  const c = M.cents(p.amount); if (!isFinite(c)) return 0;
  const k = String(p.kind || 'charge');
  if (k === 'refund' || k === 'credit') return -Math.abs(c);
  if (k === 'void') return 0;
  return Math.abs(c);
}
/** The payment's state on a day: today's state, or (basis 'recorded') what was known then. */
function stateOn(p, day, basis) {
  if (!p) return 'missing';
  if (basis !== 'recorded' || !Array.isArray(p.stateHistory) || !p.stateHistory.length) return p.kind === 'void' ? 'voided' : (p.state || 'paid');
  let st = p.stateHistory[0].state;
  p.stateHistory.forEach(function (h) { if (h && h.at && M.onOrBefore(h.at, day)) st = h.state; });
  return st;
}
function payLabel(p) {
  if (!p) return 'Payment (missing)';
  const k = String(p.kind || 'charge');
  return (k === 'refund' ? 'Refund' : k === 'credit' ? 'Credit' : 'Payment') + (p.method ? ' · ' + p.method : '');
}
function publicPay(p) {
  if (!p) return null;
  return { id: p.id, at: p.at, day: M.localDay(p.at), amount: M.dollars(payCents(p)), kind: p.kind || 'charge', state: p.state || 'paid', method: str(p.method, 60),
    manual: !!p.manual, name: str(p.name, 80), description: str(p.description, 160), refCode: (REF_RE.exec(String(p.description || '')) || [])[1] || '',
    checkNo: str(p.checkNo, 30), recordedBy: str(p.recordedBy, 60), voidedAt: p.voidedAt || null, voidReason: str(p.voidReason, 200) };
}

/** A webhook record with no gateway id ("ref…") that has a real gateway record for the same pay-link code and amount: the same payment twice. */
function twinOf(ctx, pid) {
  if (!/^ref/.test(pid)) return null;
  const p = ctx.payments[pid], m = REF_RE.exec(String(p && p.description || '')); if (!m) return null;
  const hit = Object.keys(ctx.payments).filter(function (k) { const q = ctx.payments[k]; return k !== pid && !/^ref/.test(k) && !q.manual && payCents(q) === payCents(p) && (REF_RE.exec(String(q.description || '')) || [])[1] === m[1]; })[0];
  return hit || null;
}

// ---------------------------------------------------------------- the book: everything computed for one day
/**
 * Computes, for a calendar day and a basis, which lines and applications count, each invoice's balance, and each
 * payment's applied / unapplied amount. Nothing here writes.
 *   basis 'transaction' (default): today's records, dated by when things happened (a payment by the day it was received).
 *   basis 'recorded': only what had been entered in the ledger by the end of that day, as it stood then.
 */
function book(s, ctx, opts) {
  opts = opts || {};
  const day = M.isDay(opts.asOf) ? opts.asOf : M.today();
  const basis = opts.basis === 'recorded' ? 'recorded' : 'transaction';
  const B = { day: day, basis: basis, apps: {}, invoices: {}, openForJob: {}, payUse: {} };
  const recWhen = function (r) { return basis === 'recorded' ? r.recordedAt : r.effectiveAt; };
  const gone = function (at) { return !!at && (basis === 'transaction' || M.onOrBefore(at, day)); };
  // replacing an invoice is not a correction of the past: the old invoice (and the payments moved off it) count until that day
  const goneOn = function (at) { return !!at && M.onOrBefore(at, day); };

  // which invoices exist on that day, and which one is open for each job
  Object.keys(s.invoices).forEach(function (id) {
    const inv = s.invoices[id];
    const exists = M.onOrBefore(basis === 'recorded' ? inv.createdAt : inv.effectiveAt, day) && !(inv.supersededBy ? goneOn(inv.voidedAt) : gone(inv.voidedAt));
    B.invoices[id] = { exists: exists, charges: 0, collected: 0, pending: 0, lines: [], apps: [] };
    if (exists) (inv.jobs || []).forEach(function (j) { B.openForJob[j.jobId] = id; });
  });

  // applications: active on that day, capped so a payment is never used for more than it was
  const byPay = {};
  Object.keys(s.apps).forEach(function (id) { const a = s.apps[id]; (byPay[a.paymentId] = byPay[a.paymentId] || []).push(a); });
  Object.keys(byPay).forEach(function (pid) {
    const p = ctx.payments[pid], total = Math.abs(payCents(p));
    let left = total;
    byPay[pid].sort(function (a, b) { return String(a.recordedAt).localeCompare(String(b.recordedAt)) || String(a.id).localeCompare(String(b.id)); }).forEach(function (a) {
      const r = { id: a.id, active: false, collected: 0, pending: 0, state: '', reason: '' };
      B.apps[a.id] = r;
      if (!M.onOrBefore(recWhen(a), day) || (a.movedTo ? goneOn(a.reversedAt) : gone(a.reversedAt))) { r.reason = a.reversedAt ? 'reversed' : 'not_yet'; return; }
      if (a.how === 'moved' && !M.onOrBefore(a.recordedAt, day)) { r.reason = 'not_yet'; return; }
      if (!p) { r.reason = 'missing_payment'; return; }
      if (!M.onOrBefore(p.at, day)) { r.reason = 'not_received_yet'; return; }
      r.active = true; r.state = stateOn(p, day, basis);
      const want = Math.min(Math.abs(a.amountCents), left), signed = a.amountCents < 0 ? -want : want;
      left -= want;
      if (r.state === 'paid') r.collected = signed;
      else if (r.state === 'pending') r.pending = signed;
      else r.reason = r.state;   // voided / declined / returned: it no longer counts
    });
    B.payUse[pid] = { total: total, used: total - left };
  });

  // invoices: charges and what was collected against them
  Object.keys(s.invoices).forEach(function (id) {
    const inv = s.invoices[id], v = B.invoices[id];
    (inv.lines || []).forEach(function (l) {
      const active = M.onOrBefore(recWhen(l), day) && !gone(l.voidedAt);
      v.lines.push({ id: l.id, active: active });
      if (active && v.exists) v.charges += l.amountCents;
    });
  });
  Object.keys(s.apps).forEach(function (id) {
    const a = s.apps[id], r = B.apps[id]; if (!r || !r.active) return;
    let target = a.invoiceId && B.invoices[a.invoiceId] && B.invoices[a.invoiceId].exists ? a.invoiceId : null;
    if (!a.invoiceId && a.jobId && B.openForJob[a.jobId]) target = B.openForJob[a.jobId];
    r.target = target;
    if (!target) return;
    const v = B.invoices[target]; v.collected += r.collected; v.pending += r.pending; v.apps.push(id);
  });
  return B;
}

/** The due date of an invoice on a day (null = not due yet / unknown). */
function dueOn(inv, ctx, B) {
  if (inv.terms && inv.terms.type === 'on_closing') {
    const jid = (inv.jobs || [])[0] && inv.jobs[0].jobId, d = jid && ctx.downByJob[jid];
    const closed = d && M.isDay(d.closedDate) ? d.closedDate : '';
    return { dueDate: closed && closed <= B.day ? closed : null, basis: closed ? 'closing' : 'awaiting_closing', closedDate: closed || null, downClientId: d ? d.id : null };
  }
  const hist = Array.isArray(inv.dueHistory) ? inv.dueHistory : [];
  let cur = hist.length ? hist[hist.length - 1] : null;
  if (B.basis === 'recorded') { cur = hist[0] || null; hist.forEach(function (h) { if (M.onOrBefore(h.at, B.day)) cur = h; }); }
  return { dueDate: cur && M.isDay(cur.dueDate) ? cur.dueDate : null, basis: 'terms' };
}

/** Problems that keep an invoice out of verified aging until someone fixes them. */
function blockingIssues(inv, s, ctx, B) {
  const out = [];
  if (inv.verified === false) out.push({ code: 'unverified', message: 'Marked unverified' });
  (inv.lines || []).forEach(function (l) {
    if (l.kind !== 'contract' || l.voidedAt) return;
    const j = ctx.jobs[l.jobId];
    if (!j) { out.push({ code: 'job_missing', message: 'Job ' + (l.jobNo || l.jobId) + ' is no longer in the app' }); return; }
    const now = M.cents(j.jobTotal);
    if (isFinite(now) && now !== l.amountCents) out.push({ code: 'job_total_changed', message: 'Job #' + (j.jobNo || '') + ' total is now ' + M.dollars(now).toFixed(2) + ' but the invoice bills ' + M.dollars(l.amountCents).toFixed(2) });
  });
  // every live application on this invoice (or held for its jobs) must still have its payment record — a missing one
  // does not count, so it would never show among the counted payments; look at all of them
  const jobIds = (inv.jobs || []).map(function (j) { return j.jobId; });
  Object.keys(s.apps).forEach(function (k) {
    const a = s.apps[k]; if (a.reversedAt) return;
    const mine = a.invoiceId === inv.id || (!a.invoiceId && jobIds.indexOf(a.jobId) >= 0);
    if (mine && !ctx.payments[a.paymentId]) out.push({ code: 'missing_payment', message: 'Payment ' + a.paymentId + ' (' + M.dollars(a.amountCents).toFixed(2) + ') applied here is missing from the payment records' });
  });
  return out;
}

/** One invoice, computed for the book's day. */
function invoiceView(inv, s, ctx, B, opts) {
  opts = opts || {};
  const v = B.invoices[inv.id] || { exists: false, charges: 0, collected: 0, pending: 0, lines: [], apps: [] };
  const due = dueOn(inv, ctx, B);
  const balance = v.charges - v.collected;
  const days = due.dueDate ? M.daysBetween(due.dueDate, B.day) : null;
  const lineOn = {}; v.lines.forEach(function (x) { lineOn[x.id] = x.active; });
  const apps = Object.keys(s.apps).map(function (k) { return s.apps[k]; })
    .filter(function (a) { return a.invoiceId === inv.id || (!a.invoiceId && a.jobId && (inv.jobs || []).some(function (j) { return j.jobId === a.jobId; })); })
    .map(function (a) {
      const r = B.apps[a.id] || {}, p = ctx.payments[a.paymentId];
      return { id: a.id, version: a.version, paymentId: a.paymentId, jobId: a.jobId || null, invoiceId: a.invoiceId || null, held: !a.invoiceId, amount: M.dollars(a.amountCents),
        counted: v.apps.indexOf(a.id) >= 0, collected: M.dollars(r.collected || 0), pending: M.dollars(r.pending || 0), state: r.state || '', reason: r.reason || '',
        how: a.how, by: a.by, recordedAt: a.recordedAt, effectiveAt: a.effectiveAt, note: a.note || '', evidence: a.evidence || '', reversedAt: a.reversedAt || null, reversedBy: a.reversedBy || '', reverseReason: a.reverseReason || '',
        movedFrom: a.movedFrom || null, linkNote: a.linkNote || null, payment: publicPay(p) };
    });
  let status = inv.voidedAt ? (inv.supersededBy ? 'replaced' : 'void') : (!v.exists ? 'not_yet' : balance === 0 && v.charges > 0 ? 'paid' : balance < 0 ? 'overpaid' : v.collected !== 0 ? 'partly_paid' : 'open');
  if (status === 'paid' && v.pending) status = 'pending';
  const issues = opts.skipIssues ? [] : blockingIssues(inv, s, ctx, B);
  const sup = inv.supersededBy && s.invoices[inv.supersededBy];
  return {
    id: inv.id, number: inv.number, token: inv.token, tokens: inv.tokens || [inv.token], version: inv.version, status: status, verified: !issues.length,
    issues: issues, clientId: inv.clientId, customer: clone(inv.customer), jobs: clone(inv.jobs), program: inv.program || null,
    terms: clone(inv.terms), termsLabel: TERMS[(inv.terms || {}).type] || '', issueDate: inv.issueDate, dueDate: due.dueDate, dueBasis: due.basis, closedDate: due.closedDate || null,
    daysPastDue: days != null && days > 0 ? days : 0, dueHistory: clone(inv.dueHistory || []),
    lines: (inv.lines || []).map(function (l) { return Object.assign(clone(l), { amount: M.dollars(l.amountCents), counted: !!lineOn[l.id] && v.exists }); }),
    charges: M.dollars(v.charges), collected: M.dollars(v.collected), pending: M.dollars(v.pending), balance: M.dollars(balance),
    applications: apps, createdAt: inv.createdAt, createdBy: inv.createdBy, effectiveAt: inv.effectiveAt,
    voidedAt: inv.voidedAt || null, voidedBy: inv.voidedBy || '', voidReason: inv.voidReason || '', replaces: clone(inv.replaces || []),
    supersededBy: sup ? { id: sup.id, number: sup.number, token: sup.token } : null, adoptedFrom: inv.adoptedFrom ? { token: inv.adoptedFrom.token, legacy: clone(inv.adoptedFrom.legacy) } : null,
    pendingChanges: clone(inv.pendingChanges || []), details: clone(inv.details || {}), paidCopies: clone(inv.paidCopies || []), asOf: B.day, basis: B.basis,
  };
}

// ---------------------------------------------------------------- reading
function tokenOwner(s, token) { const id = s.byToken[String(token || '')]; return id ? s.invoices[id] : null; }
/** The invoice a customer link shows: follows "replaced by" to the invoice that replaced it. */
function liveFor(s, inv) { let x = inv, n = 0; while (x && x.supersededBy && s.invoices[x.supersededBy] && n++ < 20) x = s.invoices[x.supersededBy]; return x; }
function hasToken(token) { return TOKEN_RE.test(String(token || '')) && !!load().byToken[token]; }
function openInvoiceForJob(s, jobId) {
  const ids = Object.keys(s.invoices).filter(function (id) { const i = s.invoices[id]; return !i.voidedAt && (i.jobs || []).some(function (j) { return j.jobId === jobId; }); });
  return ids.length ? s.invoices[ids[0]] : null;
}
function getInvoice(q) {
  q = q || {};
  const s = load(), ctx = sources.snapshot();
  const inv = q.id ? s.invoices[str(q.id, 40)] : q.token ? tokenOwner(s, q.token) : q.jobId ? openInvoiceForJob(s, str(q.jobId, 80)) : null;
  if (!inv) return null;
  const B = book(s, ctx, { asOf: q.asOf, basis: q.basis });
  return invoiceView(inv, s, ctx, B);
}
/** The change history of one invoice and its applications, newest first. */
function history(invoiceId, limit) {
  const id = str(invoiceId, 40); if (!id) return [];
  const s = load(), appIds = {};
  Object.keys(s.apps).forEach(function (k) { if (s.apps[k].invoiceId === id) appIds[k] = 1; });
  return store.readJSONL(LOG).filter(function (e) {
    const d = e && e.data || {};
    return d.invoiceId === id || (Array.isArray(d.invoiceIds) && d.invoiceIds.indexOf(id) >= 0) || (d.appId && appIds[d.appId]);
  }).reverse().slice(0, Math.max(1, Math.min(500, parseInt(limit, 10) || 200))).map(function (e) { return { rev: e.rev, at: e.at, by: e.by, type: e.type, summary: e.data && e.data.summary || '' }; });
}
/** Does the event log agree with the ledger file? (rev of the last line, and every hash links to the one before.) */
function integrity() {
  const s = load(), evs = store.readJSONL(LOG);
  let prev = '', okChain = true, badAt = null;
  evs.forEach(function (e) {
    const want = sha((e.prev || '') + '|' + JSON.stringify({ rev: e.rev, at: e.at, by: e.by, type: e.type, data: e.data }));
    if (e.prev !== prev || e.hash !== want) { if (okChain) badAt = e.rev; okChain = false; }
    prev = e.hash;
  });
  const lastRev = evs.length ? evs[evs.length - 1].rev : 0;
  return { ok: okChain && lastRev === s.rev && (s.lastHash || '') === prev, rev: s.rev, logRev: lastRev, chainOk: okChain, firstBadRev: badAt, events: evs.length };
}

/** First-generation invoice links (invoices.json, not yet in the ledger) that bill only these jobs. Matched by job id, never by name. */
function legacyLinksFor(s, jobIds) {
  let d = null; try { d = store.readJSON(require('../invoices').FILE, null); } catch (e) { d = null; }
  const all = d && d.invoices && typeof d.invoices === 'object' ? d.invoices : {};
  return Object.keys(all).map(function (t) { return all[t]; }).filter(function (r) {
    if (!r || !r.token || r.ledger || s.byToken[r.token]) return false;
    const ids = r.group ? (r.jobIds || (r.jobs || []).map(function (j) { return j.jobId; })) : (r.jobId ? [r.jobId] : []);
    return ids.length > 0 && ids.every(function (j) { return jobIds.indexOf(j) >= 0; });
  });
}

// ---------------------------------------------------------------- planning an invoice (shared by preview and create)
function quoteOf(ctx, job) { return job && job.sourceQuoteId ? ctx.quotes[job.sourceQuoteId] || null : null; }
/** Every signed quote on a job (a job can be made of several: one job, one invoice). */
function quotesOfJob(ctx, job) { return require('../jobQuotes').quotesOf(job, ctx.quotes); }
/** Was this job sold on the Seller’s Solutions Program ($100 down, balance due when the home sells)? The job's own flag is not the
 *  only evidence: a job made another way (older quote, rebuilt from a signed copy) may lack it, so the quote the customer signed
 *  and the $100 Down list count too. Cash & Carry is never the program. */
function onSellersSol(ctx, job, q) {
  if (!job) return false;
  if (job.sellersSol === true) return true;
  if (ctx.downByJob && ctx.downByJob[job.jobId]) return true;
  if (q && q.snapshot && q.snapshot.sellersSol && !q.snapshot.cashCarry) return true;
  const tok = q && (q.acceptedToken || q.shareToken);
  let sn = null; try { sn = tok ? ctx.signedSnapshot(tok) : null; } catch (e) { sn = null; }
  return !!(sn && (sn.options || []).some(function (o) { return o && o.sellersSol === true; }));
}
/** How a Seller’s Solutions client pays the final balance: a check mailed to us or a wire. No card, so no Pay button. */
function sspPayNote(number) {
  return 'Seller’s Solutions Program: your remaining balance is due when the sale of your home closes, and no later than 160 calendar days after substantial completion of your installation.\n\n' +
    'To pay by check: make it payable to Blue Heron Flooring Group and mail it to 75 Harbor Works Way, Wilmington, NC 28401' + (number ? ' (please write ' + number + ' on the check)' : '') + '.\n\n' +
    'To pay by wire transfer: call us at (555) 012-4000 or email hello@blueheron.example and we will give you our wire instructions' + (number ? ' (please include ' + number + ' with the wire)' : '') + '. For your protection, only use bank details we give you directly by phone or email, never from a message you were not expecting.';
}
function customerOf(ctx, clientId, billTo) {
  const c = ctx.clients[clientId] || {};
  const own = { name: str(((c.firstName || '') + ' ' + (c.lastName || '')).trim() || c.company || c.name, 120), firstName: str(c.firstName, 60), phone: str(c.phone, 40), email: str(c.email, 160), address: str(c.propertyAddress || c.address, 200) };
  if (!billTo) return own;
  // Bill To / Paid By on the quote: the invoice is made out to, and sent to, the person paying. The job stays on the client's file.
  return { name: str(billTo.name, 120), firstName: str(String(billTo.name || '').trim().split(/\s+/)[0], 60), phone: str(billTo.phone, 40), email: str(billTo.email, 160),
    address: str(billTo.address, 200) || own.address, billTo: true, forClient: str([own.name, own.address].filter(Boolean).join(' \u00b7 '), 240) };
}
/** The person paying for these jobs (Bill To on their quotes): only when every job with a quote names the same person. */
function billToOf(ctx, jobIds) {
  let first = null, same = true, any = false;
  jobIds.forEach(function (jid) {
    const q = quoteOf(ctx, ctx.jobs[jid]); if (!q) return;
    any = true;
    const b = q.billTo && typeof q.billTo === 'object' && String(q.billTo.name || '').trim() ? q.billTo : null;
    if (!b) { same = false; return; }
    if (!first) first = b; else if (String(first.name).trim().toLowerCase() !== String(b.name).trim().toLowerCase()) same = false;
  });
  return any && same ? first : null;
}
/** Each add-on (a thing added to the job after signing): its net from qty × price, and the tax the app worked out for it. */
function addOnLine(job, a, given, listOnly) {
  const net = Math.round((Number(a.qty) || 0) * (M.cents(a.price) || 0));
  // The tax rule is the app's (unchanged): the job's rate on taxable items. The app works it out and shows it; the server
  // checks it against the rate saved on the job and REFUSES a mismatch (it never silently bills a different figure).
  const given0 = given && given.taxCents != null && given.taxCents !== '' ? Math.round(Number(given.taxCents)) : null;
  let tax = given0, taxSource = 'app';
  const t = job && job.tax && typeof job.tax === 'object' ? job.tax : null, rate = t && !t.exempt ? Number(t.rate) : NaN;
  if (!a.taxable || (t && t.exempt)) { tax = 0; taxSource = 'none'; if (given0 && !listOnly) throw fail('tax_mismatch', 'The tax on "' + str(a.desc, 60) + '" changed (it is not taxed now). Close the invoice and open it again.', 409); }
  else if (rate > 0) {
    const mine = Math.round(net * rate / 100);
    if (given0 == null || listOnly) { tax = mine; taxSource = 'job_rate'; }
    else if (Math.abs(given0 - mine) > 1) throw fail('tax_mismatch', 'The tax on "' + str(a.desc, 60) + '" (' + M.dollars(given0).toFixed(2) + ') does not match the job\u2019s saved rate (' + M.dollars(mine).toFixed(2) + '). Nothing was billed. Open the job to refresh its tax, then try again.', 409);
  } else if (given0 == null) { if (listOnly) { tax = 0; taxSource = 'not_included'; } else throw fail('tax_unknown', 'The tax for "' + str(a.desc, 60) + '" was not worked out. Close the invoice and open it again.'); }
  // (no rate saved on the job: the app's own figure is used, as the app bills it — including $0)
  if (!(tax >= 0) || tax > Math.ceil(Math.abs(net) * 0.1)) throw fail('bad_tax', 'The tax on "' + str(a.desc, 60) + '" does not look right. Close the invoice and open it again.');
  const kinds = { prep: 'Floor prep', flooring: 'Additional flooring', labor: 'Additional labor', other: 'Other materials / items' };
  const label = (kinds[a.kind] || 'Item') + (a.desc ? ': ' + str(a.desc, 160) : '') + ((Number(a.qty) > 1 || a.unit) ? ' (' + (Math.round((Number(a.qty) || 0) * 100) / 100) + (a.unit ? ' ' + str(a.unit, 10) : '') + ')' : '');
  return { netCents: net, taxCents: tax, amountCents: net + tax, label: label, taxSource: taxSource };
}
/**
 * A written approval of a change after signing. The customer must have accepted BOTH the work and the price in writing;
 * the person confirms that, says where the evidence is kept, and the date. The exact scope and price billed are stored
 * with it (line.approval.accepted), so what was approved can always be compared with what was billed.
 */
function cleanApproval(x, me, line) {
  x = x || {};
  // No written approval: billed only on Marcus's sign-off with his own PIN (checked here, with its own wrong-PIN lockout),
  // and the reason. Recorded as exactly that — never as a written approval.
  if (x.override === true) {
    const reason = str(x.reason, 300); if (!reason) throw fail('signoff_reason', 'Say why this is billed without written approval.');
    if (x.ownerPin == null || String(x.ownerPin) === '') throw fail('signoff_pin', 'Marcus’s PIN is needed to bill this without written approval.', 403);
    const ok = require('../team/teamStore').approveWithOwnerPin(String(x.ownerPin));
    const at = nowISO();
    return { method: 'owner_signoff', methodLabel: 'No written approval — billed on ' + str(ok.name, 60) + '’s sign-off (PIN)', ref: reason, approvedOn: M.today(),
      acceptsScopeAndPrice: false, writtenApproval: false, signedOffBy: str(ok.name, 60), signedOffAt: at, evidencePhotoIds: [],
      accepted: line ? { scope: line.label, amount: M.dollars(line.amountCents), net: M.dollars(line.netCents), tax: M.dollars(line.taxCents) } : null,
      confirmedBy: who(me), confirmedAt: at };
  }
  const method = str(x.method, 30);
  if (!APPROVAL_METHODS[method]) throw fail('approval_required', 'Say how the customer approved each change (signed change order, email, text …).');
  if (x.acceptsScopeAndPrice !== true) throw fail('approval_scope_price', 'Confirm the customer accepted both the work and the price in writing.');
  const ref = str(x.ref, 200); if (!ref) throw fail('approval_evidence', 'Say where the written approval is kept (e.g. CO-12 in the job folder, email of 11/2).');
  if (!M.isDay(x.approvedOn)) throw fail('approval_date', 'Pick the day the customer approved it.');
  if (x.approvedOn > M.today()) throw fail('approval_date', 'The approval date cannot be in the future.');
  const photos = (Array.isArray(x.evidencePhotoIds) ? x.evidencePhotoIds : []).map(function (v) { return str(v, 40); }).filter(function (v) { return /^[a-f0-9]{24}$/.test(v); }).slice(0, 8);
  return { method: method, methodLabel: APPROVAL_METHODS[method], ref: ref, approvedOn: x.approvedOn, acceptsScopeAndPrice: true, evidencePhotoIds: photos,
    accepted: line ? { scope: line.label, amount: M.dollars(line.amountCents), net: M.dollars(line.netCents), tax: M.dollars(line.taxCents) } : null,
    confirmedBy: who(me), confirmedAt: nowISO() };
}

/**
 * What an invoice for these jobs would contain. Returns { errors[], warnings[], jobs, lines, customer, program, terms, … }.
 * body: { jobIds, replaces: [{ id, version }], approvals: [{ jobId, addOnId, method, ref, approvedOn, taxCents }], dueDate, terms: { type, days } }
 */
function plan(s, ctx, body, me) {
  body = body || {};
  const out = { errors: [], warnings: [], jobs: [], lines: [], pendingChanges: [], held: [], customer: null, clientId: '', program: null, terms: null, dueDate: null, replaces: [] };
  const err = function (code, msg) { out.errors.push({ code: code, message: msg }); };
  const jobIds = uniq(body.jobIds);
  if (!jobIds.length) { err('no_jobs', 'Pick the job to invoice.'); return out; }
  if (jobIds.length > 40) { err('too_many', 'Too many jobs on one invoice.'); return out; }
  const replaces = (Array.isArray(body.replaces) ? body.replaces : []).map(function (r) { return { id: str(r && r.id, 40), version: r && r.version }; }).filter(function (r) { return r.id; });
  const replacing = {};
  replaces.forEach(function (r) {
    const inv = s.invoices[r.id];
    if (!inv || inv.voidedAt) { err('replace_missing', 'The invoice being replaced is no longer open.'); return; }
    if (Number(r.version) !== inv.version) { err('conflict', 'Invoice ' + inv.number + ' changed since you opened it. Close and open again.'); return; }
    (inv.jobs || []).forEach(function (j) { if (jobIds.indexOf(j.jobId) < 0) err('replace_drops_job', 'Invoice ' + inv.number + ' also bills Job #' + (j.jobNo || '') + '. Include that job, or leave that invoice as it is.'); });
    replacing[inv.id] = inv; out.replaces.push({ id: inv.id, number: inv.number, version: inv.version });
  });
  const progs = {};
  jobIds.forEach(function (jid) {
    const j = ctx.jobs[jid];
    if (!j) { err('job_missing', 'A job on this invoice is not in the app (it may have been deleted).'); return; }
    if (j.status === 'CANCELLED') err('job_cancelled', 'Job #' + (j.jobNo || '') + ' is cancelled.');
    if (!out.clientId) out.clientId = j.clientId || '';
    else if (j.clientId !== out.clientId) err('different_clients', 'Every job on one invoice must belong to the same client.');
    const open = openInvoiceForJob(s, jid);
    if (open && !replacing[open.id]) err('already_invoiced', 'Job #' + (j.jobNo || '') + ' is already on invoice ' + open.number + '. Open that invoice to change it, or replace it.');
    const q = quoteOf(ctx, j), total = M.cents(j.jobTotal), qs = quotesOfJob(ctx, j);
    if (!(total > 0)) err('no_total', 'Job #' + (j.jobNo || '') + ' has no total to bill yet.');
    if (qs.length > 1) {   // a job made of several signed quotes bills them together: its total is what they were signed for, added up
      const signed = qs.every(function (x) { return x.acceptedTotal != null && isFinite(M.cents(x.acceptedTotal)); }) ? qs.reduce(function (t, x) { return t + M.cents(x.acceptedTotal); }, 0) : null;
      if (signed != null && signed !== total) err('total_mismatch', 'Job #' + (j.jobNo || '') + ' total (' + M.dollars(total).toFixed(2) + ') is not what its signed quotes add up to (' + M.dollars(signed).toFixed(2) + '). Fix the job first.');
    } else if (q && q.acceptedTotal != null && isFinite(M.cents(q.acceptedTotal)) && M.cents(q.acceptedTotal) !== total) err('total_mismatch', 'Job #' + (j.jobNo || '') + ' total (' + M.dollars(total).toFixed(2) + ') is not the signed quote total (' + M.dollars(M.cents(q.acceptedTotal)).toFixed(2) + '). Fix the job first.');
    progs[onSellersSol(ctx, j, q) ? '100down' : 'regular'] = 1;
    const jrec = { jobId: jid, jobNo: str(j.jobNo, 20), quoteId: q ? q.quoteId : str(j.sourceQuoteId, 80), quoteNo: qs.length > 1 ? qs.map(function (x) { return str(x.rmQuoteNo || x.quoteNo, 20); }).filter(Boolean).join(' + #') : (q ? str(q.rmQuoteNo || q.quoteNo, 20) : ''), quoteToken: q ? str(q.acceptedToken || q.shareToken, 40) : '' };
    if (qs.length > 1) jrec.quoteIds = qs.map(function (x) { return x.quoteId; });
    out.jobs.push(jrec);
    out.lines.push({ kind: 'contract', jobId: jid, jobNo: jrec.jobNo, label: 'Signed contract' + (jrec.quoteNo ? ' — Quote #' + jrec.quoteNo : '') + (jrec.jobNo ? ' (Job #' + jrec.jobNo + ')' : ''),
      amountCents: total, source: q && q.acceptedToken ? 'signed_quote' : 'job_record' });
    if (qs.length > 1) out.lines[out.lines.length - 1].label = 'Signed contracts — Quotes #' + jrec.quoteNo + (jrec.jobNo ? ' (Job #' + jrec.jobNo + ')' : '');
    // changes after signing: carried from the invoice being replaced, or approved now; the rest wait for approval
    const carried = {};
    Object.keys(replacing).forEach(function (rid2) {
      (replacing[rid2].lines || []).forEach(function (l) { if (l.jobId === jid && l.kind !== 'contract' && !l.voidedAt) { out.lines.push(Object.assign(clone(l), { carriedFrom: replacing[rid2].number })); if (l.addOnId) carried[l.addOnId] = 1; } });
    });
    const approvals = {}; (Array.isArray(body.approvals) ? body.approvals : []).forEach(function (a) { if (a && str(a.jobId, 80) === jid && a.addOnId) approvals[str(a.addOnId, 60)] = a; });
    (Array.isArray(j.addOns) ? j.addOns : []).forEach(function (a) {
      if (!a || !a.id || carried[a.id] || a.costOnly) return;   // "our cost only": a cost to Blue Heron, never billed to the customer
      let l; try { l = addOnLine(j, a, approvals[a.id], !approvals[a.id]); } catch (e) { err(e.code, e.friendly); return; }
      if (approvals[a.id]) {
        let ap; try { ap = cleanApproval(approvals[a.id], me, l); } catch (e) { err(e.code, e.friendly); return; }
        out.lines.push({ kind: 'change', jobId: jid, jobNo: jrec.jobNo, label: l.label, amountCents: l.amountCents, netCents: l.netCents, taxCents: l.taxCents, addOnId: a.id, approval: ap, source: 'job_addon' });
      } else out.pendingChanges.push({ jobId: jid, jobNo: jrec.jobNo, addOnId: a.id, label: l.label, amount: M.dollars(l.amountCents), tax: M.dollars(l.taxCents), taxIncluded: l.taxSource !== 'not_included', taxable: !!a.taxable, addedBy: str(a.addedBy, 60), addedAt: a.addedAt || '' });
    });
    Object.keys(s.apps).forEach(function (k) { const a = s.apps[k]; if (!a.invoiceId && a.jobId === jid && !a.reversedAt) out.held.push({ id: a.id, paymentId: a.paymentId, amount: M.dollars(a.amountCents) }); });
  });
  Object.keys(replacing).forEach(function (rid2) {
    (replacing[rid2].lines || []).forEach(function (l) { if (!l.jobId && l.kind !== 'contract' && !l.voidedAt) out.lines.push(Object.assign(clone(l), { carriedFrom: replacing[rid2].number })); });
  });
  if (progs['100down'] && progs.regular) err('mixed_program', 'A $100 Down job cannot share an invoice with a regular job (their balances are due at different times).');
  out.program = progs['100down'] ? '100down' : null;
  const old = legacyLinksFor(s, jobIds);
  const showedPaid = old.filter(function (r) { return Number(r.paid) > 0; });
  if (showedPaid.length && !canCorrect(me)) out.warnings.push({ code: 'legacy_links_kept', message: 'An earlier invoice link for this job showed ' + showedPaid.map(function (r) { return '$' + Number(r.paid).toFixed(2); }).join(', ') + ' paid. It keeps saying the balance is being confirmed until Marcus verifies it (Receivables \u2192 Review).' });
  if (old.length) out.warnings.push({ code: 'legacy_links', message: 'This job already has ' + (old.length === 1 ? 'an invoice link' : old.length + ' invoice links') + ' from before. ' + (old.length === 1 ? 'It' : 'They') + ' will show this new invoice instead (its balance and payments are not copied over).' });
  out.customer = customerOf(ctx, out.clientId, billToOf(ctx, jobIds));
  const issue = M.today();
  if (out.program === '100down') {
    out.terms = { type: 'on_closing' };
    const d = out.jobs[0] && ctx.downByJob[out.jobs[0].jobId];
    if (!d) out.warnings.push({ code: 'down_no_record', message: 'This job is not on the $100 Down list yet, so the closing date of the home cannot be read. The balance stays "due when the home sells" until it is.' });
    if (body.dueDate) out.warnings.push({ code: 'due_ignored', message: 'A Seller’s Solutions balance is due when the home sells; the date typed was not used.' });
  } else if (M.isDay(body.dueDate) || (body.terms && body.terms.type && body.terms.type !== 'on_receipt')) {
    // every invoice is due on receipt; the only other term is the Seller’s Solutions balance, which is due when the home sells
    err('terms_fixed', 'Every invoice is due on receipt. The only exception is a Seller’s Solutions Program balance, which is due when the home sells.');
    out.terms = { type: 'on_receipt' }; out.dueDate = issue;
  } else { out.terms = { type: 'on_receipt' }; out.dueDate = issue; }
  out.issueDate = issue;
  out.total = M.dollars(out.lines.reduce(function (t, l) { return t + l.amountCents; }, 0));
  return out;
}

// ---------------------------------------------------------------- invoices: create, replace, change, void
function newInvoiceFrom(s, p, me, extra) {
  extra = extra || {};
  s.seq.invoice = (Number(s.seq.invoice) || START_NO - 1) + 1;
  const at = nowISO(), id = rid('inv'), token = extra.token || newToken();
  if (s.byToken[token]) throw fail('token_taken', 'That invoice link is already in use.', 409);
  const inv = {
    id: id, number: 'INV-' + s.seq.invoice, token: token, tokens: [token], version: 1, clientId: p.clientId, customer: p.customer, jobs: p.jobs, program: p.program,
    terms: p.terms, issueDate: extra.issueDate || p.issueDate, dueHistory: [{ dueDate: p.dueDate || null, at: at, by: who(me), reason: extra.dueReason || (p.terms && p.terms.reason ? 'issued: ' + p.terms.reason : 'issued: due on receipt') }],
    lines: p.lines.map(function (l) {
      return Object.assign({}, l, { id: rid('ln'), effectiveAt: extra.effectiveAt || l.effectiveAt || at, recordedAt: at, by: l.by || who(me), carriedFrom: l.carriedFrom || undefined });
    }),
    pendingChanges: p.pendingChanges, createdAt: at, createdBy: who(me), effectiveAt: extra.effectiveAt || at, replaces: (p.replaces || []).map(function (r) { return r.id; }),
    supersededBy: null, voidedAt: null, voidedBy: '', voidReason: '', verified: extra.verified !== false, adoptedFrom: extra.adoptedFrom || null,
  };
  // a carried line keeps its own id history: give it a fresh id but remember where it came from
  inv.lines.forEach(function (l) { if (l.carriedFrom) l.carriedLine = l.carriedLine || null; });
  s.invoices[id] = inv; s.byToken[token] = id;
  return inv;
}
/** What an old (first-generation) invoice said besides money, in the shape of ledger invoice details. */
function legacyDetails(r) {
  const d = {}; if (!r) return d;
  if (r.clientEdited && r.client) d.client = str(r.client, 120);
  if (r.addressEdited && r.address) d.address = str(r.address, 200);
  if (r.note) d.note = note(r.note, 700);
  if (r.noOnlinePay) d.noOnlinePay = true;
  if (r.payNote) d.payNote = note(r.payNote, 700);
  return d;
}
/** A new invoice that takes over other invoices or old links keeps what they said: the Pay button stays off if any had it off
 *  (with its how-to-pay note), and a note / printed name is kept when the new invoice has none of its own. */
function carryDetails(inv, list) {
  const d = clone(inv.details || {});
  (list || []).forEach(function (x) {
    if (!x) return;
    if (x.noOnlinePay) { d.noOnlinePay = true; if (x.payNote && !d.payNote) d.payNote = x.payNote; }
    ['note', 'client', 'address'].forEach(function (k) { if (x[k] && !d[k]) d[k] = x[k]; });
  });
  if (Object.keys(d).length) inv.details = d;
}
/** Replaced invoices: void them, point their links at the new invoice, and move their payments across (reverse + re-apply, both recorded). */
function supersede(s, inv, me, reasonNo) {
  const moved = [];
  (inv.replaces || []).forEach(function (oldId) {
    const old = s.invoices[oldId];
    old.voidedAt = nowISO(); old.voidedBy = who(me); old.voidReason = 'Replaced by ' + reasonNo; old.supersededBy = inv.id; old.version += 1;
    (old.tokens || [old.token]).forEach(function (t) { s.byToken[t] = inv.id; if (inv.tokens.indexOf(t) < 0) inv.tokens.push(t); });
    Object.keys(s.apps).forEach(function (k) {
      const a = s.apps[k]; if (a.invoiceId !== oldId || a.reversedAt) return;
      a.reversedAt = nowISO(); a.reversedBy = who(me); a.reverseReason = 'Moved to ' + reasonNo + ' (replaced ' + old.number + ')'; a.version += 1;
      const n = Object.assign({}, clone(a), { id: rid('app'), invoiceId: inv.id, how: 'moved', movedFrom: { appId: a.id, invoiceId: oldId, number: old.number }, recordedAt: nowISO(), by: who(me), version: 1, reversedAt: null, reversedBy: '', reverseReason: '' });
      a.movedTo = n.id; s.apps[n.id] = n; moved.push({ from: a.id, to: n.id });
    });
  });
  return moved;
}

function preview(me, body) {
  requireMe(me);
  const s = load(), ctx = sources.snapshot(), p = plan(s, ctx, body, me);
  const B = book(s, ctx, {});
  const cands = candidates(s, ctx, B, p.clientId, p.jobs);
  return { plan: publicPlan(p), candidates: cands };
}
function publicPlan(p) {
  return { errors: p.errors, warnings: p.warnings, clientId: p.clientId, customer: p.customer, jobs: p.jobs, program: p.program, terms: p.terms, termsLabel: p.terms ? TERMS[p.terms.type] : '', payNote: p.program === '100down' ? sspPayNote('') : '',
    issueDate: p.issueDate, dueDate: p.dueDate, total: p.total, replaces: p.replaces, held: p.held,
    lines: p.lines.map(function (l) { return Object.assign(clone(l), { amount: M.dollars(l.amountCents) }); }), pendingChanges: p.pendingChanges };
}

/** Make an invoice (or replace open ones). body: plan body + applyPayments: [{ paymentId, amount }] the person confirmed. */
function createInvoice(me, body) {
  requireMe(me);
  body = body || {};
  const ctx = sources.snapshot();
  return mutate(who(me), 'invoice.create', function (s) {
    const p = plan(s, ctx, body, me);
    if (p.errors.length) throw fail(p.errors[0].code, p.errors[0].message, p.errors[0].code === 'conflict' || p.errors[0].code === 'already_invoiced' ? 409 : 400, { errors: p.errors });
    if (p.replaces.length && !canCorrect(me)) throw fail('owner_only', 'Only Marcus can replace an invoice for now (its payments move to the new one).', 403);
    const inv = newInvoiceFrom(s, p, me);
    carryDetails(inv, (inv.replaces || []).map(function (rid2) { return (s.invoices[rid2] || {}).details; }));
    if (p.program === '100down') {   // the final payment is a mailed check or a wire: no Pay button, and the invoice says how (anything already typed on a replaced invoice stays)
      const d0 = clone(inv.details || {}); d0.noOnlinePay = true; if (!d0.payNote) d0.payNote = sspPayNote(inv.number); inv.details = d0;
    }
    const moved = supersede(s, inv, me, inv.number);
    // older (first-generation) links for these same jobs now open this invoice; their own records stay untouched
    // An old link that showed no payments simply shows the new invoice. One that showed payments (matched on the phone)
    // could now ask the customer for more than they were shown: only Marcus points it at the new invoice (Verify it).
    const linked = legacyLinksFor(s, inv.jobs.map(function (j) { return j.jobId; })).filter(function (r) { return !(Number(r.paid) > 0) || canCorrect(me); }).map(function (r) {
      s.byToken[r.token] = inv.id; inv.tokens.push(r.token); inv.legacyOriginals = inv.legacyOriginals || {}; inv.legacyOriginals[r.token] = clone(r); carryDetails(inv, [legacyDetails(r)]); return r.token; });
    const B = book(s, ctx, {});
    const applied = applyMany(s, ctx, B, me, inv, body.applyPayments, 'staff');
    return { result: { id: inv.id, token: inv.token, number: inv.number },
      event: { invoiceId: inv.id, invoiceIds: [inv.id].concat(inv.replaces), summary: 'Created ' + inv.number + ' for job' + (inv.jobs.length > 1 ? 's #' : ' #') + inv.jobs.map(function (j) { return j.jobNo; }).join(', #') +
        (inv.replaces.length ? ' (replaces ' + inv.replaces.map(function (r) { return s.invoices[r].number; }).join(', ') + ')' : '') + (linked.length ? '; ' + linked.length + ' earlier link(s) now show it' : ''), after: clone(inv), moved: moved, applied: applied, legacyLinked: linked },
      mirror: [inv.id].concat(inv.replaces) };
  });
}

/** Add an approved change (or a credit) after the invoice was made. */
function addLine(me, body) {
  requireMe(me); body = body || {};
  const ctx = sources.snapshot();
  return mutate(who(me), 'invoice.line.add', function (s) {
    const inv = s.invoices[str(body.invoiceId, 40)];
    if (!inv) throw fail('not_found', 'That invoice was not found.', 404);
    if (inv.voidedAt) throw fail('void', 'Invoice ' + inv.number + ' is void.', 409);
    checkVersion(inv, body.version, 'invoice');
    const kind = body.kind === 'credit' ? 'credit' : body.kind === 'charge' ? 'charge' : 'change';
    let line;
    if (kind === 'charge') {
      // a charge typed on the invoice (not an item added to the job): like any change after signing, it needs the customer's written approval
      const amt = M.cents(body.amount), label = str(body.label, 160);
      if (!(amt > 0)) throw fail('bad_amount', 'Type the amount of the charge.');
      if (!label) throw fail('label_required', 'Say what the charge is for.');
      if (amt > 5000000) throw fail('bad_amount', 'That charge is too large to add here.');
      const jid = str(body.jobId, 80) || ((inv.jobs || []).length === 1 ? inv.jobs[0].jobId : '');
      if (jid && !(inv.jobs || []).some(function (x) { return x.jobId === jid; })) throw fail('job_missing', 'That job is not on this invoice.');
      const l0 = { label: label, amountCents: amt, netCents: amt, taxCents: 0 };
      line = { kind: 'charge', jobId: jid || null, jobNo: jid ? str(((inv.jobs || []).filter(function (x) { return x.jobId === jid; })[0] || {}).jobNo, 20) : '', label: label, amountCents: amt, netCents: amt, taxCents: 0,
        approval: cleanApproval(body.approval, me, l0), source: 'typed' };
    } else if (kind === 'change') {
      const jid = str(body.jobId, 80), j = ctx.jobs[jid];
      if (!j || !(inv.jobs || []).some(function (x) { return x.jobId === jid; })) throw fail('job_missing', 'That job is not on this invoice.');
      const a = (j.addOns || []).filter(function (x) { return x && x.id === str(body.addOnId, 60); })[0];
      if (!a) throw fail('addon_missing', 'That added item is no longer on the job.');
      if (a.costOnly) throw fail('not_billable', 'That item is marked \u201Cour cost only\u201D on the job, so it is not billed to the customer.');
      if ((inv.lines || []).some(function (l) { return l.addOnId === a.id && !l.voidedAt; })) throw fail('already_billed', 'That item is already on the invoice.', 409);
      const l = addOnLine(j, a, body);
      line = { kind: 'change', jobId: jid, jobNo: str(j.jobNo, 20), label: l.label, amountCents: l.amountCents, netCents: l.netCents, taxCents: l.taxCents, addOnId: a.id, approval: cleanApproval(body.approval, me, l), source: 'job_addon' };
      inv.pendingChanges = (inv.pendingChanges || []).filter(function (x) { return x.addOnId !== a.id; });
    } else {
      const amt = M.cents(body.amount), reason = str(body.reason, 300);
      if (!(amt > 0)) throw fail('bad_amount', 'Type the credit amount.');
      if (!reason) throw fail('reason_required', 'Say why the credit is given.');
      // a credit (a discount) is Marcus's: signed in as Marcus, or someone else's screen with Marcus's own PIN typed in (checked, with its own lockout)
      let approval;
      if (canCorrect(me)) approval = { method: 'admin', methodLabel: 'Approved by ' + who(me), confirmedBy: who(me), confirmedAt: nowISO() };
      else if (body.ownerPin != null && String(body.ownerPin) !== '') {
        const ok = require('../team/teamStore').approveWithOwnerPin(String(body.ownerPin));
        approval = { method: 'owner_pin', methodLabel: 'Approved by ' + str(ok.name, 60) + ' (PIN)', approvedBy: str(ok.name, 60), confirmedBy: who(me), confirmedAt: nowISO() };
      } else throw fail('owner_only', 'A credit or discount needs Marcus: sign in as Marcus, or have him type his PIN.', 403);
      line = { kind: 'credit', jobId: str(body.jobId, 80) || null, label: 'Credit: ' + reason, amountCents: -amt, reason: reason, approval: approval, source: approval.method === 'owner_pin' ? 'owner_pin' : 'admin' };
    }
    const at = nowISO();
    Object.assign(line, { id: rid('ln'), effectiveAt: at, recordedAt: at, by: who(me) });
    inv.lines.push(line); inv.version += 1;
    return { result: { id: inv.id, version: inv.version, lineId: line.id },
      event: { invoiceId: inv.id, summary: (kind === 'credit' ? 'Credit ' : kind === 'charge' ? 'Charge ' : 'Change ') + M.dollars(line.amountCents).toFixed(2) + ' on ' + inv.number + ': ' + line.label, line: clone(line) }, mirror: [inv.id] };
  });
}
/**
 * What the invoice says that is not money: the customer's name and address as printed (when different from the client record), a note
 * to the customer, and whether the online Pay button is shown (off: the customer is told how to pay by check or bank transfer instead).
 * body: { invoiceId, version, client?, address?, note?, noOnlinePay?, payNote? } — a field left out stays as it is; an empty name or
 * address goes back to the client record. Every change is in the history with what it was before.
 */
function setDetails(me, body) {
  requireMe(me); body = body || {};
  return mutate(who(me), 'invoice.details', function (s) {
    const inv = s.invoices[str(body.invoiceId, 40)];
    if (!inv) throw fail('not_found', 'That invoice was not found.', 404);
    if (inv.voidedAt) throw fail('void', 'Invoice ' + inv.number + ' is void.', 409);
    checkVersion(inv, body.version, 'invoice');
    // Marcus's rule (Nov 3): any salesperson or admin may turn the Pay button off and change how the customer is told to pay.
    // (Every team member is one or the other; signing in is required above.) Each change is in the history with who and what it was before.
    const before = clone(inv.details || {}), d = clone(inv.details || {});
    if (body.client !== undefined) d.client = str(body.client, 120);
    if (body.address !== undefined) d.address = str(body.address, 200);
    if (body.note !== undefined) d.note = note(body.note, 700);
    if (body.noOnlinePay !== undefined) d.noOnlinePay = !!body.noOnlinePay;
    if (body.payNote !== undefined) d.payNote = note(body.payNote, 700);
    Object.keys(d).forEach(function (k) { if (d[k] === '' || d[k] === false || d[k] == null) delete d[k]; });
    const changed = ['client', 'address', 'note', 'noOnlinePay', 'payNote'].filter(function (k) { return JSON.stringify(before[k]) !== JSON.stringify(d[k]); });
    if (!changed.length) return { noop: true, result: { id: inv.id, version: inv.version, changed: [] } };
    inv.details = d; inv.version += 1;
    const names = { client: 'name', address: 'address', note: 'note to the customer', noOnlinePay: 'online Pay button', payNote: 'how-to-pay note' };
    return { result: { id: inv.id, version: inv.version, changed: changed },
      event: { invoiceId: inv.id, summary: inv.number + ': changed ' + changed.map(function (k) { return k === 'noOnlinePay' ? 'online Pay button ' + (d.noOnlinePay ? 'off' : 'on') : names[k]; }).join(', '), before: before, after: clone(d) }, mirror: [inv.id] };
  });
}
/**
 * Record a payment received by hand (check, cash, bank transfer, other) and apply it, in one step: to an invoice, or to a job (its open
 * invoice, else held for the job as a deposit). The payment is recorded first; if it cannot be applied (the invoice changed meanwhile, …)
 * it stays recorded with all of it left to apply, and the answer says so. body: { invoiceId | jobId, version?, key?, payment: { type, checkNo, date, amount, payer, note } }
 * key: the screen's own id for this entry. Sent again (a double tap, a lost answer, two devices moving the same entry) it is
 * recorded once: the payment already recorded under that key is returned (and applied if it is not yet).
 */
function recordPayment(me, body) {
  requireMe(me); body = body || {};
  const pay = body.payment || {}, invId = str(body.invoiceId, 40), jobId = str(body.jobId, 80);
  const s0 = load(), ctx0 = sources.snapshot();
  let clientId = '', quoteId = '', quoteNo = '';
  if (invId) { const inv = s0.invoices[invId]; if (!inv) throw fail('not_found', 'That invoice was not found.', 404); if (inv.voidedAt) throw fail('void', 'Invoice ' + inv.number + ' is void.', 409); clientId = inv.clientId || ''; checkVersion(inv, body.version, 'invoice'); }
  else if (jobId) { const j = ctx0.jobs[jobId]; if (!j) throw fail('job_missing', 'That job was not found (it may not have reached the server yet — wait a moment and try again).', 404); clientId = j.clientId || ''; quoteId = str(j.sourceQuoteId, 80); const q = quoteId ? ctx0.quotes[quoteId] : null; quoteNo = q ? str(q.rmQuoteNo || q.quoteNo, 20) : ''; }
  else throw fail('bad_request', 'Pick the invoice or job the payment is for.');
  const key = str(body.key, 80);
  if (key) {
    const prev = Object.keys(ctx0.payments).map(function (k) { return ctx0.payments[k]; }).filter(function (x) { return x.manual && x.clientKey === key && x.state !== 'voided'; })[0];
    if (prev) {
      const live = liveAppsOf(s0, prev.id)[0];
      if (live) return { payment: publicPay(prev), applied: true, already: true, appId: live.id, invoiceId: live.invoiceId || null };
      try { const r0 = applyPayment(me, { paymentId: prev.id, invoiceId: invId || null, jobId: invId ? null : jobId, version: invId ? body.version : undefined, note: str(body.note, 300) }); return Object.assign({ payment: publicPay(prev), applied: true, already: true }, r0); }
      catch (e) { return { payment: publicPay(prev), applied: false, already: true, applyError: (e && e.friendly) || 'It could not be applied.', message: 'That payment was already recorded, but it could not be applied: ' + ((e && e.friendly) || 'unknown reason') + ' Open the invoice and apply it from there.' }; }
    }
  }
  let p;
  try { p = require('../payrilla').addCheck({ amount: pay.amount, type: pay.type, checkNo: pay.checkNo, date: pay.date, payer: pay.payer, note: pay.note, clientId: clientId, quoteId: quoteId, quoteNo: quoteNo, clientKey: key }, who(me)); }
  catch (e) { if (e && e.bad) throw fail('bad_payment', e.message); throw e; }
  try {
    const r = applyPayment(me, { paymentId: p.id, invoiceId: invId || null, jobId: invId ? null : jobId, version: invId ? body.version : undefined, note: str(body.note, 300) });
    return Object.assign({ payment: publicPay(p), applied: true }, r);
  } catch (e) {
    return { payment: publicPay(p), applied: false, applyError: (e && e.friendly) || 'It could not be applied.', message: 'The payment is recorded, but it could not be applied: ' + ((e && e.friendly) || 'unknown reason') + ' Open the invoice and apply it from there.' };
  }
}
/**
 * Record ONE payment (check, cash, wire …) and split it over several of a client's invoices / signed jobs, in one step.
 * body { key, clientId, payment:{amount,type,checkNo,date,payer,note,photoKey,photoIds},
 *        apply:[{ invoiceId, version, amount } | { jobId, amount }], quotes:[{ quoteId, quoteNo, amount }] }
 * - Everything is checked BEFORE anything is saved: each invoice/job is this client's, not void, the screen is up to date,
 *   no amount is more than what is owed, and the parts add up to no more than the payment.
 * - All parts are applied together (one ledger change): either every part goes on, or none does.
 * - quotes: parts for quotes that are not signed yet. A quote has no invoice, so nothing is applied: the part is kept on the
 *   payment ("for Quote #…") and the money waits in Payments not applied until the quote is signed and it can be applied.
 * - Whatever is not split out stays on the payment as not applied (never refunded or spent automatically).
 * - The same entry sent twice (same key) is recorded once.
 */
function recordSplit(me, body) {
  requireMe(me); body = body || {};
  const pay = body.payment || {}, clientId = str(body.clientId, 80), key = str(body.key, 80);
  if (!clientId) throw fail('bad_request', 'Pick the client this payment is from.');
  const total = M.cents(pay.amount);
  if (!(total > 0)) throw fail('bad_payment', 'Enter the amount received.');
  const parts = (Array.isArray(body.apply) ? body.apply : []).slice(0, 40).map(function (x) {
    x = x || {}; return { invoiceId: str(x.invoiceId, 40) || null, jobId: str(x.jobId, 80) || null, version: x.version, cents: M.cents(x.amount) };
  }).filter(function (x) { return (x.invoiceId || x.jobId) && x.cents > 0; });
  const quotes = (Array.isArray(body.quotes) ? body.quotes : []).slice(0, 20).map(function (x) {
    x = x || {}; return { quoteId: str(x.quoteId, 80), quoteNo: str(x.quoteNo, 20), cents: M.cents(x.amount) };
  }).filter(function (x) { return x.quoteId && x.cents > 0; });
  const s0 = load(), ctx0 = sources.snapshot(), B0 = book(s0, ctx0, {});
  // The same entry sent again (a double tap, a retry after a dropped connection): recorded once.
  let p = null;
  if (key) p = Object.keys(ctx0.payments).map(function (k) { return ctx0.payments[k]; }).filter(function (x) { return x.manual && x.clientKey === key && x.state !== 'voided'; })[0] || null;
  if (p && liveAppsOf(s0, p.id).length) return { payment: publicPay(p), applied: true, already: true };
  if (p && !parts.length) return { payment: publicPay(p), applied: false, already: true, apps: [], unapplied: M.dollars(total) };
  // ---- check it all first ----
  const seen = {};
  parts.forEach(function (x) {
    if (x.jobId && !x.invoiceId) {
      const j = ctx0.jobs[x.jobId];
      if (!j) throw fail('job_missing', 'A job in the list was not found (it may not have reached the server yet — wait a moment and try again).', 404);
      if (j.clientId && j.clientId !== clientId) throw fail('other_client', 'Job ' + (j.jobNo || '') + ' belongs to a different client.', 409);
      const open = openInvoiceForJob(s0, x.jobId);
      if (open) { x.invoiceId = open.id; x.version = open.version; x.jobId = null; }   // the job has an invoice now: the money goes on it
    }
    if (x.invoiceId) {
      const inv = s0.invoices[x.invoiceId];
      if (!inv) throw fail('not_found', 'An invoice in the list was not found.', 404);
      if (inv.voidedAt) throw fail('void', 'Invoice ' + inv.number + ' is void.', 409);
      if (inv.clientId && inv.clientId !== clientId) throw fail('other_client', 'Invoice ' + inv.number + ' belongs to a different client.', 409);
      if (x.version !== undefined) checkVersion(inv, x.version, 'invoice');
      const bal = M.cents(invoiceView(inv, s0, ctx0, B0, { skipIssues: true }).balance);
      if (x.cents > bal) throw fail('over_balance', 'That is more than ' + inv.number + ' still owes (' + M.dollars(bal).toFixed(2) + ').', 409);
    }
    const k = x.invoiceId || ('job:' + x.jobId);
    if (seen[k]) throw fail('twice', 'The same invoice or job is in the list twice.'); seen[k] = 1;
  });
  const used = parts.reduce(function (t, x) { return t + x.cents; }, 0) + quotes.reduce(function (t, x) { return t + x.cents; }, 0);
  if (used > total) throw fail('over_apply', 'The amounts add up to ' + M.dollars(used).toFixed(2) + ', more than the payment (' + M.dollars(total).toFixed(2) + ').');
  // ---- the payment (once) ----
  if (!p) {
    try {
      p = require('../payrilla').addCheck({ amount: M.dollars(total), type: pay.type, checkNo: pay.checkNo, date: pay.date, payer: pay.payer, note: pay.note, clientId: clientId, clientKey: key,
        photoKey: pay.photoKey, photoIds: pay.photoIds, bankTxnId: pay.bankTxnId, purpose: pay.purpose,
        quoteId: quotes.length === 1 && !parts.length ? quotes[0].quoteId : '', quoteNo: quotes.length === 1 && !parts.length ? quotes[0].quoteNo : '',
        quotes: quotes.map(function (q) { return { quoteId: q.quoteId, quoteNo: q.quoteNo, amount: M.dollars(q.cents) }; }) }, who(me));
    } catch (e) { if (e && e.bad) throw fail('bad_payment', e.message); throw e; }
  }
  if (!parts.length) return { payment: publicPay(p), applied: false, apps: [], unapplied: M.dollars(total) };
  // ---- every part, together ----
  try {
    const ctx = sources.snapshot();
    const r = mutate(who(me), 'payment.apply', function (s) {
      const apps = [], invIds = [], lines = [];
      parts.forEach(function (x) {
        if (x.invoiceId) { const inv = s.invoices[x.invoiceId]; if (x.version !== undefined) checkVersion(inv, x.version, 'invoice'); inv.version += 1; }
        const a = applyOne(s, ctx, me, { invoiceId: x.invoiceId, jobId: x.invoiceId ? null : x.jobId }, p.id, x.cents, 'staff', { note: str(pay.note, 300) });
        if (!x.invoiceId && a.invoiceId) s.invoices[a.invoiceId].version += 1;
        apps.push(a.id); if (a.invoiceId && invIds.indexOf(a.invoiceId) < 0) invIds.push(a.invoiceId);
        lines.push(M.dollars(a.amountCents).toFixed(2) + ' to ' + (a.invoiceId ? s.invoices[a.invoiceId].number : 'Job ' + ((ctx.jobs[a.jobId] || {}).jobNo || a.jobId) + ' (deposit held until invoiced)'));
      });
      return { result: { appIds: apps, invoiceIds: invIds },
        event: { paymentId: p.id, appIds: apps, invoiceIds: invIds, summary: 'Split payment ' + p.id + ' (' + M.dollars(total).toFixed(2) + '): ' + lines.join('; ') }, mirror: invIds };
    });
    return { payment: publicPay(p), applied: true, apps: r.appIds, invoiceIds: r.invoiceIds, unapplied: M.dollars(total - parts.reduce(function (t, x) { return t + x.cents; }, 0)) };
  } catch (e) {
    return { payment: publicPay(p), applied: false, applyError: (e && e.friendly) || 'It could not be applied.',
      message: 'The payment is recorded, but it could not be split: ' + ((e && e.friendly) || 'unknown reason') + ' Nothing was applied. Open Receivables → Payments not applied to apply it.' };
  }
}
/** Fix client files: invoices of client `from` now belong to client `to` (the same customer, combined). One ledger change. */
function reassignClient(me, from, to) {
  requireMe(me); from = str(from, 80); to = str(to, 80);
  if (!from || !to || from === to) return 0;
  const ids = Object.keys(load().invoices).filter(function (k) { const v = load().invoices[k]; return v && v.clientId === from; });
  if (!ids.length) return 0;
  return mutate(who(me), 'invoice.client', function (s) {
    const done = [];
    Object.keys(s.invoices).forEach(function (k) { const v = s.invoices[k]; if (v && v.clientId === from) { v.clientId = to; v.version += 1; done.push(v.id); } });
    return { result: done.length, event: { invoiceIds: done, summary: 'Client file combined: ' + done.length + ' invoice' + (done.length > 1 ? 's' : '') + ' moved from client ' + from + ' to ' + to }, mirror: done };
  });
}
function voidLine(me, body) {
  requireCorrector(me, 'void an invoice line'); body = body || {};
  return mutate(who(me), 'invoice.line.void', function (s) {
    const inv = s.invoices[str(body.invoiceId, 40)];
    if (!inv) throw fail('not_found', 'That invoice was not found.', 404);
    if (inv.voidedAt) throw fail('void', 'Invoice ' + inv.number + ' is void.', 409);
    checkVersion(inv, body.version, 'invoice');
    const l = (inv.lines || []).filter(function (x) { return x.id === str(body.lineId, 40); })[0];
    if (!l) throw fail('not_found', 'That line was not found.', 404);
    if (l.voidedAt) throw fail('already_void', 'That line is already void.', 409);
    if (l.kind === 'contract') throw fail('contract_line', 'The signed contract cannot be voided by itself. Void or replace the whole invoice.', 400);
    const reason = str(body.reason, 300); if (!reason) throw fail('reason_required', 'Say why the line is voided.');
    l.voidedAt = nowISO(); l.voidedBy = who(me); l.voidReason = reason; inv.version += 1;
    return { result: { id: inv.id, version: inv.version }, event: { invoiceId: inv.id, summary: 'Voided line on ' + inv.number + ': ' + l.label + ' (' + reason + ')', lineId: l.id }, mirror: [inv.id] };
  });
}
function setDueDate(me, body) {
  requireCorrector(me, 'change a due date'); body = body || {};
  return mutate(who(me), 'invoice.due', function (s) {
    const inv = s.invoices[str(body.invoiceId, 40)];
    if (!inv) throw fail('not_found', 'That invoice was not found.', 404);
    if (inv.voidedAt) throw fail('void', 'Invoice ' + inv.number + ' is void.', 409);
    checkVersion(inv, body.version, 'invoice');
    if (inv.terms && inv.terms.type === 'on_closing') throw fail('on_closing', 'A $100 Down balance is due at closing. Record the closing date on the $100 Down list.');
    if (!M.isDay(body.dueDate)) throw fail('bad_date', 'Pick the new due date.');
    const reason = str(body.reason, 300); if (!reason) throw fail('reason_required', 'Say why the due date changes.');
    inv.dueHistory.push({ dueDate: body.dueDate, at: nowISO(), by: who(me), reason: reason }); inv.terms = { type: 'fixed' }; inv.version += 1;
    return { result: { id: inv.id, version: inv.version }, event: { invoiceId: inv.id, summary: inv.number + ' now due ' + body.dueDate + ' (' + reason + ')' }, mirror: [inv.id] };
  });
}
/** Marcus: this invoice is (or is not) a Seller’s Solutions Program balance. On: due when the home sells (no due date, never past due
 *  until the closing date is on the $100 Down list), Pay button off with the check / wire note. Off: back to a due date he types. */
function setSellersSol(me, body) {
  requireCorrector(me, 'change an invoice’s terms'); body = body || {};
  const on = body.on !== false;
  return mutate(who(me), 'invoice.ssp', function (s) {
    const inv = s.invoices[str(body.invoiceId, 40)];
    if (!inv) throw fail('not_found', 'That invoice was not found.', 404);
    if (inv.voidedAt) throw fail('void', 'Invoice ' + inv.number + ' is void.', 409);
    checkVersion(inv, body.version, 'invoice');
    const reason = str(body.reason, 300) || (on ? 'Seller’s Solutions Program client' : '');
    const was = inv.program === '100down';
    if (on) {
      if (was) throw fail('already', inv.number + ' is already a Seller’s Solutions balance (due when the home sells).', 409);
      inv.program = '100down'; inv.terms = { type: 'on_closing' };
      inv.dueHistory.push({ dueDate: null, at: nowISO(), by: who(me), reason: 'Due when the home sells: ' + reason });
      const d = clone(inv.details || {}); d.noOnlinePay = true; if (!d.payNote) d.payNote = sspPayNote(inv.number); inv.details = d;
    } else {
      if (!was) throw fail('not_ssp', inv.number + ' is not a Seller’s Solutions balance.', 409);
      if (!M.isDay(body.dueDate)) throw fail('bad_date', 'Pick the due date it goes back to.');
      if (!reason) throw fail('reason_required', 'Say why it is not a Seller’s Solutions balance.');
      inv.program = null; inv.terms = { type: 'fixed' };
      inv.dueHistory.push({ dueDate: body.dueDate, at: nowISO(), by: who(me), reason: 'Not Seller’s Solutions: ' + reason });
    }
    inv.version += 1;
    return { result: { id: inv.id, version: inv.version }, event: { invoiceId: inv.id, summary: inv.number + (on ? ' is a Seller’s Solutions balance: due when the home sells (' + reason + ')' : ' is no longer a Seller’s Solutions balance; due ' + body.dueDate + ' (' + reason + ')') }, mirror: [inv.id] };
  });
}
function voidInvoice(me, body) {
  requireCorrector(me, 'void an invoice'); body = body || {};
  const ctx = sources.snapshot();
  return mutate(who(me), 'invoice.void', function (s) {
    const inv = s.invoices[str(body.invoiceId, 40)];
    if (!inv) throw fail('not_found', 'That invoice was not found.', 404);
    if (inv.voidedAt) throw fail('already_void', 'Invoice ' + inv.number + ' is already void.', 409);
    checkVersion(inv, body.version, 'invoice');
    const reason = str(body.reason, 300); if (!reason) throw fail('reason_required', 'Say why the invoice is voided.');
    const B = book(s, ctx, {});
    const direct = Object.keys(s.apps).filter(function (k) { const a = s.apps[k]; return a.invoiceId === inv.id && !a.reversedAt; });
    if (direct.length) throw fail('has_payments', 'Payments are applied to ' + inv.number + '. Reverse them first, or replace the invoice instead (the payments move to the new one).', 409);
    inv.voidedAt = nowISO(); inv.voidedBy = who(me); inv.voidReason = reason; inv.version += 1;
    void B;
    return { result: { id: inv.id, version: inv.version }, event: { invoiceId: inv.id, summary: 'Voided ' + inv.number + ' (' + reason + ')' }, mirror: [inv.id] };
  });
}

// ---------------------------------------------------------------- applying payments
function unappliedOf(B, ctx, pid) {
  const p = ctx.payments[pid]; if (!p) return 0;
  const total = Math.abs(payCents(p)), use = B.payUse[pid];
  return total - (use ? use.used : 0);
}
/** Live (not reversed) applications of a payment, whatever the day. */
function liveAppsOf(s, pid) { return Object.keys(s.apps).map(function (k) { return s.apps[k]; }).filter(function (a) { return a.paymentId === pid && !a.reversedAt; }); }
function applyOne(s, ctx, me, target, pid, amountCents, how, extra) {
  extra = extra || {};
  const p = ctx.payments[pid];
  if (!p) throw fail('payment_missing', 'That payment was not found.', 404);
  const sign = payCents(p) < 0 ? -1 : 1, total = Math.abs(payCents(p));
  if (['declined', 'voided', 'returned'].indexOf(p.state) >= 0 || p.kind === 'void') throw fail('payment_failed', 'That payment did not go through (' + (p.kind === 'void' ? 'voided' : p.state) + ').', 409);
  if (!total) throw fail('payment_zero', 'That payment has no amount to apply.', 409);
  const used = liveAppsOf(s, pid).reduce(function (t, a) { return t + Math.abs(a.amountCents); }, 0);
  const want = amountCents == null || amountCents === '' ? total - used : Math.abs(Math.round(Number(amountCents)));
  if (!(want > 0)) throw fail('nothing_left', 'All of that payment is already applied.', 409);
  if (used + want > total) throw fail('over_apply', 'Only ' + M.dollars(total - used).toFixed(2) + ' of that payment is left to apply.', 409);
  if (target.invoiceId) {
    const inv = s.invoices[target.invoiceId];
    if (!inv) throw fail('not_found', 'That invoice was not found.', 404);
    if (inv.voidedAt) throw fail('void', 'Invoice ' + inv.number + ' is void.', 409);
    if (inv.clientId && extra.clientCheck !== false && p.manual && p.clientId && p.clientId !== inv.clientId) throw fail('other_client', 'That check was recorded for a different client.', 409);
  } else if (target.jobId) {
    const j = ctx.jobs[target.jobId]; if (!j) throw fail('job_missing', 'That job was not found.', 404);
    const open = openInvoiceForJob(s, target.jobId);
    if (open) { target = { invoiceId: open.id }; }   // the job has an invoice: the payment goes on it
  } else throw fail('bad_request', 'Pick the invoice the payment goes to.');
  const a = { id: rid('app'), paymentId: pid, invoiceId: target.invoiceId || null, jobId: target.invoiceId ? null : target.jobId, amountCents: sign * want,
    effectiveAt: p.at, recordedAt: nowISO(), by: who(me), how: how, intentId: extra.intentId || null, evidence: str(extra.evidence, 300), note: str(extra.note, 300), version: 1,
    reversedAt: null, reversedBy: '', reverseReason: '' };
  s.apps[a.id] = a;
  return a;
}
function applyMany(s, ctx, B, me, inv, list, how) {
  const done = [];
  (Array.isArray(list) ? list : []).slice(0, 40).forEach(function (x) {
    if (!x || !x.paymentId) return;
    const a = applyOne(s, ctx, me, { invoiceId: inv.id }, str(x.paymentId, 80), x.amount == null || x.amount === '' ? null : M.cents(x.amount), how, { evidence: x.evidence, note: x.note });
    done.push(a.id);
  });
  return done;
}
/** Apply a payment the person confirmed: body { paymentId, invoiceId | jobId, amount?, note, version (of the invoice) } */
function applyPayment(me, body) {
  requireMe(me); body = body || {};
  const ctx = sources.snapshot();
  return mutate(who(me), 'payment.apply', function (s) {
    const invId = str(body.invoiceId, 40);
    if (invId) { const inv = s.invoices[invId]; if (!inv) throw fail('not_found', 'That invoice was not found.', 404); checkVersion(inv, body.version, 'invoice'); inv.version += 1; }
    const a = applyOne(s, ctx, me, { invoiceId: invId || null, jobId: str(body.jobId, 80) || null }, str(body.paymentId, 80), body.amount == null || body.amount === '' ? null : M.cents(body.amount), 'staff', { note: body.note, evidence: body.evidence });
    if (!invId && a.invoiceId) s.invoices[a.invoiceId].version += 1;
    const target = a.invoiceId ? s.invoices[a.invoiceId].number : 'Job ' + ((ctx.jobs[a.jobId] || {}).jobNo || a.jobId) + ' (deposit held until invoiced)';
    return { result: { appId: a.id, invoiceId: a.invoiceId, version: a.invoiceId ? s.invoices[a.invoiceId].version : null },
      event: { appId: a.id, invoiceId: a.invoiceId, paymentId: a.paymentId, summary: 'Applied ' + M.dollars(a.amountCents).toFixed(2) + ' of payment ' + a.paymentId + ' to ' + target, after: clone(a) }, mirror: a.invoiceId ? [a.invoiceId] : [] };
  });
}
function reverseApplication(me, body) {
  requireCorrector(me, 'take a payment off an invoice'); body = body || {};
  return mutate(who(me), 'payment.reverse', function (s) {
    const a = s.apps[str(body.appId, 40)];
    if (!a) throw fail('not_found', 'That payment application was not found.', 404);
    if (a.reversedAt) throw fail('already_reversed', 'That payment was already taken off.', 409);
    checkVersion(a, body.version, 'payment');
    const reason = str(body.reason, 300); if (!reason) throw fail('reason_required', 'Say why the payment comes off.');
    a.reversedAt = nowISO(); a.reversedBy = who(me); a.reverseReason = reason; a.version += 1;
    if (a.invoiceId && s.invoices[a.invoiceId]) s.invoices[a.invoiceId].version += 1;
    return { result: { appId: a.id }, event: { appId: a.id, invoiceId: a.invoiceId, paymentId: a.paymentId, summary: 'Took ' + M.dollars(a.amountCents).toFixed(2) + ' of payment ' + a.paymentId + ' off (' + reason + ')' }, mirror: a.invoiceId ? [a.invoiceId] : [] };
  });
}

/**
 * Payments that came through our own pay links carry "[ref XXXXXXX]" in their locked description: apply each one to the
 * invoice (or job deposit) its link was made for. Safe to run any number of times: a payment already applied is left alone.
 */
function reconcile() {
  const ctx = sources.snapshot();
  const s0 = load();
  const todo = [];
  const usedRefs = {};
  Object.keys(s0.apps).forEach(function (k) { const p = ctx.payments[s0.apps[k].paymentId]; if (p && !p.manual && p.ref != null && p.ref !== '') usedRefs[String(p.ref)] = 1; });
  Object.keys(ctx.payments).forEach(function (pid) {
    const p = ctx.payments[pid];
    if (p.manual) return;   // a payment typed in by hand never applies itself, whatever its note says: a person applies it
    if (/^ref/.test(pid)) return;   // a webhook notice that had no gateway transaction id: provisional; the synced record (with its id) is the one applied
    const m = REF_RE.exec(String(p.description || '')); if (!m) return;
    if (p.ref != null && p.ref !== '' && usedRefs[String(p.ref)]) return;   // the same gateway transaction stored twice (webhook + sync): applied once
    if (p.ref != null && p.ref !== '') usedRefs[String(p.ref)] = 1;
    const intent = Object.keys(s0.intents).map(function (k) { return s0.intents[k]; }).filter(function (x) { return x.ref === m[1]; })[0];
    if (!intent) return;
    if (Object.keys(s0.apps).some(function (k) { return s0.apps[k].paymentId === pid; })) return;   // applied before (even if later reversed: a person decided)
    if (!payCents(p) || ['declined', 'voided', 'returned'].indexOf(p.state) >= 0) return;
    todo.push({ pid: pid, intentId: intent.id });
  });
  if (!todo.length) return { applied: 0 };
  return mutate('system', 'payment.auto_apply', function (s) {
    const done = [], skipped = [];
    todo.forEach(function (t) {
      if (Object.keys(s.apps).some(function (k) { return s.apps[k].paymentId === t.pid; })) return;
      const intent = s.intents[t.intentId];
      let target = null;
      if (intent.invoiceId) {
        const inv = liveFor(s, s.invoices[intent.invoiceId]);
        if (inv && !inv.voidedAt) target = { invoiceId: inv.id };
      } else if (intent.quoteIds && intent.quoteIds.length) {
        const jobs = {};
        intent.quoteIds.forEach(function (qid) {
          const q = ctx.quotes[qid]; if (q && q.convertedJobId && ctx.jobs[q.convertedJobId]) jobs[q.convertedJobId] = 1;
          Object.keys(ctx.jobs).forEach(function (jid) { if (ctx.jobs[jid].sourceQuoteId === qid) jobs[jid] = 1; });
        });
        const ids = Object.keys(jobs);
        if (ids.length === 1) target = { jobId: ids[0] };
      }
      if (!target) { skipped.push(t.pid); return; }
      try {
        // Was the link still right when it was paid? (made for a different balance, or already paid once)
        let note = null;
        if ((intent.paidBy || []).length) note = { reason: 'link_paid_again', intentAmount: M.dollars(intent.amountCents) };
        else if (target.invoiceId) {
          const Bx = book(s, ctx, {}), bx = Bx.invoices[target.invoiceId], before = bx ? bx.charges - bx.collected : 0;
          if (before !== intent.amountCents || target.invoiceId !== intent.invoiceId) note = { reason: 'balance_changed', intentAmount: M.dollars(intent.amountCents), balanceBefore: M.dollars(before) };
        }
        const a = applyOne(s, ctx, null, target, t.pid, null, 'pay_link', { intentId: intent.id, evidence: 'Paid through our pay link [ref ' + intent.ref + ']', clientCheck: false });
        if (note) a.linkNote = note;
        a.by = 'system';
        if (a.invoiceId) s.invoices[a.invoiceId].version += 1;
        intent.paidBy = (intent.paidBy || []).concat(t.pid);
        done.push(a);
      } catch (e) { skipped.push(t.pid); }
    });
    if (!done.length) return { noop: true, result: { applied: 0, skipped: skipped.length } };
    return { result: { applied: done.length, skipped: skipped.length },
      event: { invoiceIds: done.map(function (a) { return a.invoiceId; }).filter(Boolean), summary: 'Applied ' + done.length + ' pay-link payment' + (done.length === 1 ? '' : 's') + ' automatically', apps: clone(done) },
      mirror: done.map(function (a) { return a.invoiceId; }).filter(Boolean) };
  });
}

// ---------------------------------------------------------------- pay links: always the balance owed right now
const inflight = {};
/**
 * Where /ipay/<token> sends the customer: a Payrilla link for exactly the current balance, made for this invoice.
 * { url } to pay, or { page } back to the invoice (nothing owed, a payment still processing, or the link could not be made).
 */
async function payTarget(token) {
  const page0 = '/i/' + String(token || '').replace(/[^a-f0-9]/g, '');
  // the ledger must be healthy (log caught up, nothing unreadable) before any money is asked for
  if (!healthOk()) return { page: page0 + '?pay=unavailable' };
  let s; try { s = load(); } catch (e) { return { page: page0 + '?pay=unavailable' }; }
  const first = tokenOwner(s, token);
  if (!first) return null;
  const inv = liveFor(s, first);
  const page = '/i/' + token;
  if (!inv || inv.voidedAt) return { page: page };
  if (inv.details && inv.details.noOnlinePay) return { page: page };   // online payment is turned off for this invoice
  if (paymentsPaused()) return { page: page + '?pay=paused' };
  const ctx = sources.snapshot(); const B = book(s, ctx, {}); const v = invoiceView(inv, s, ctx, B);
  // an invoice the ledger cannot vouch for (a payment record missing, the job total changed, marked unverified …) is
  // never collected online: its balance may be wrong. It goes back to the page, which says the balance is being confirmed.
  if (v.issues.length) return { page: page + '?pay=verifying' };
  const bal = M.cents(v.balance);
  if (M.cents(v.pending) !== 0) return { page: page + '?pay=pending' };
  if (!(bal > 0)) return { page: page };
  const existing = Object.keys(s.intents).map(function (k) { return s.intents[k]; }).filter(function (x) {
    return x.invoiceId === inv.id && x.amountCents === bal && x.invoiceVersion === inv.version && x.url && !x.discarded && !(x.paidBy || []).length && M.now() - Date.parse(x.createdAt) < 7 * 86400000;
  })[0];
  if (existing) return { url: existing.url, intentId: existing.id };
  if (inflight[inv.id]) return inflight[inv.id];
  inflight[inv.id] = (async function () {
    const ref = newRef();
    const desc = 'Invoice ' + inv.number + ' balance' + (inv.customer && inv.customer.name ? ' - ' + inv.customer.name : '');
    const description = desc.slice(0, 255 - 14) + ' [ref ' + ref + ']';
    let r = { ok: false };
    const oneTime = oneTimeLinks();
    try { r = await require('../payrilla').createPayLink({ amount: M.dollars(bal), email: inv.customer && inv.customer.email, phone: inv.customer && inv.customer.phone, description: description, name: inv.customer && inv.customer.name, address: inv.customer && inv.customer.address, oneTime: oneTime }); } catch (e) { r = { ok: false }; }
    if (!r.ok) return { page: page + '?pay=unavailable' };
    // the balance may have changed while the link was being made: only hand it out if nothing moved. Either way the link
    // is recorded (it exists at Payrilla), so a payment through it can still only ever be applied with its [ref].
    return mutate('system', 'paylink.create', function (s2) {
      const inv2 = s2.invoices[inv.id];
      const B2 = book(s2, sources.snapshot(), {}); const bal2 = B2.invoices[inv.id] ? B2.invoices[inv.id].charges - B2.invoices[inv.id].collected : 0;
      const stale = !inv2 || inv2.voidedAt || inv2.version !== inv.version || bal2 !== bal || paymentsPaused();
      const it = { id: rid('pi'), ref: ref, invoiceId: inv.id, quoteIds: null, amountCents: bal, invoiceVersion: inv.version, url: r.url, oneTime: oneTime, createdAt: nowISO(), paidBy: [], discarded: stale ? nowISO() : null };
      s2.intents[it.id] = it;
      return { result: stale ? { page: page } : { url: r.url, intentId: it.id },
        event: { invoiceId: inv.id, summary: (stale ? 'Pay link made but not handed out (the balance changed meanwhile) for ' : 'Pay link made for ') + inv.number + ': ' + M.dollars(bal).toFixed(2) + (oneTime ? ' (one-time use)' : ' (reusable)') + ' [ref ' + ref + ']', intent: clone(it) } };
    });
  })().finally(function () { delete inflight[inv.id]; });
  return inflight[inv.id];
}
/** A deposit pay link (made by the quote's Pay button) is recorded so its payment can be applied to the job it becomes. */
function recordDepositIntent(quoteIds, amount, url, ref, oneTime) {
  const ids = uniq(quoteIds); if (!ids.length || !url || !ref) return null;
  return mutate('system', 'paylink.deposit', function (s) {
    const it = { id: rid('pi'), ref: ref, invoiceId: null, quoteIds: ids, amountCents: M.cents(amount), invoiceVersion: null, url: url, oneTime: !!oneTime, createdAt: nowISO(), paidBy: [] };
    s.intents[it.id] = it;
    return { result: it.id, event: { summary: 'Deposit pay link made for quote ' + ids.join(', ') + ': ' + Number(amount).toFixed(2) + ' [ref ' + ref + ']', intent: clone(it) } };
  });
}

/**
 * Every entry in the ledger, one row each, for the CFO: charge lines (contract, approved change, credit) and payment
 * applications (applied, moved, reversed), with BOTH dates kept apart — effectiveAt (when it happened: the payment was
 * received, the change was approved) and recordedAt (when it was entered here) — plus who, and any void or reversal.
 */
function exportRows() {
  const s = load(), ctx = sources.snapshot(), rows = [];
  Object.keys(s.invoices).forEach(function (id) {
    const inv = s.invoices[id], base = { invoice: inv.number, invoiceId: id, client: inv.customer && inv.customer.name || '', jobs: (inv.jobs || []).map(function (j) { return j.jobNo; }).join(', '), program: inv.program || '', invoiceStatus: inv.voidedAt ? (inv.supersededBy ? 'replaced' : 'void') : 'open', issueDate: inv.issueDate, terms: inv.terms && inv.terms.type || '', termsReason: inv.terms && inv.terms.reason || '' };
    (inv.lines || []).forEach(function (l) {
      const ap = l.approval || {};
      rows.push(Object.assign({}, base, { entry: 'charge', kind: l.kind, description: l.label, amount: M.dollars(l.amountCents), net: l.netCents != null ? M.dollars(l.netCents) : '', tax: l.taxCents != null ? M.dollars(l.taxCents) : '',
        effectiveAt: l.effectiveAt, recordedAt: l.recordedAt, by: l.by || '', approvalMethod: ap.methodLabel || '', approvalRef: ap.ref || '', approvedOn: ap.approvedOn || '', reason: l.reason || '',
        status: l.voidedAt ? 'voided' : 'active', voidedAt: l.voidedAt || '', voidedBy: l.voidedBy || '', voidReason: l.voidReason || '', paymentId: '', paymentReceivedAt: '', method: '', how: '' }));
    });
  });
  Object.keys(s.apps).forEach(function (k) {
    const a = s.apps[k], inv = a.invoiceId ? s.invoices[a.invoiceId] : null, p = ctx.payments[a.paymentId], j = a.jobId ? ctx.jobs[a.jobId] : null;
    rows.push({ invoice: inv ? inv.number : '', invoiceId: a.invoiceId || '', client: inv ? (inv.customer && inv.customer.name || '') : '', jobs: inv ? (inv.jobs || []).map(function (x) { return x.jobNo; }).join(', ') : (j ? String(j.jobNo || '') + ' (deposit held)' : ''),
      program: inv ? inv.program || '' : '', invoiceStatus: inv ? (inv.voidedAt ? (inv.supersededBy ? 'replaced' : 'void') : 'open') : '', issueDate: inv ? inv.issueDate : '', terms: '', termsReason: '',
      entry: 'payment', kind: a.amountCents < 0 ? 'refund' : 'payment', description: (p ? (p.method || '') : 'payment record missing') + (a.linkNote ? ' — ' + a.linkNote.reason : ''), amount: M.dollars(a.amountCents), net: '', tax: '',
      effectiveAt: a.effectiveAt, recordedAt: a.recordedAt, by: a.by || '', approvalMethod: '', approvalRef: '', approvedOn: '', reason: a.note || a.evidence || '',
      status: a.reversedAt ? 'reversed' : (p && ['voided', 'declined', 'returned'].indexOf(p.state) >= 0 ? 'payment ' + p.state : (p && p.state === 'pending' ? 'payment pending' : 'active')),
      voidedAt: a.reversedAt || '', voidedBy: a.reversedBy || '', voidReason: a.reverseReason || '', paymentId: a.paymentId, paymentReceivedAt: p ? p.at : '', method: p ? p.method || '' : '', how: a.how || '' });
  });
  rows.sort(function (x, y) { return String(x.effectiveAt).localeCompare(String(y.effectiveAt)) || String(x.recordedAt).localeCompare(String(y.recordedAt)); });
  return { generatedAt: nowISO(), rev: s.rev, rows: rows };
}

/**
 * For the quote's deposit Pay button. paid: a gateway payment carrying this [ref] exists (whether or not it has been
 * applied yet — the quote may not be a job yet). invoiceToken: a job from these quotes is on an open invoice, whose page
 * is where the customer pays from now on (never the deposit link again). Read only.
 */
function depositLinkStatus(ref, quoteIds) {
  const out = { paid: false, invoiceToken: null };
  try {
    const ctx = sources.snapshot();
    if (ref) out.paid = Object.keys(ctx.payments).some(function (k) { const p = ctx.payments[k]; return !p.manual && payCents(p) > 0 && ['declined', 'voided', 'returned'].indexOf(p.state) < 0 && (REF_RE.exec(String(p.description || '')) || [])[1] === ref; });
    const ids = uniq(quoteIds); if (!ids.length) return out;
    const s = load(), jobs = {};
    ids.forEach(function (qid) { const q = ctx.quotes[qid]; if (q && q.convertedJobId) jobs[q.convertedJobId] = 1; Object.keys(ctx.jobs).forEach(function (jid) { if (ctx.jobs[jid].sourceQuoteId === qid) jobs[jid] = 1; }); });
    Object.keys(jobs).some(function (jid) { const inv = openInvoiceForJob(s, jid); if (inv) out.invoiceToken = inv.token; return !!inv; });
  } catch (e) { out.paid = true; }   // cannot tell: do not hand out a deposit link
  return out;
}
/** Has the deposit link with this [ref] been paid? (so the quote's Pay button stops offering it). Read only. */
function depositLinkPaid(ref) {
  if (!ref) return false;
  try { const s = load(); return Object.keys(s.intents).some(function (k) { const x = s.intents[k]; return x.ref === ref && (x.paidBy || []).length > 0; }); } catch (e) { return false; }
}

// ---------------------------------------------------------------- customer page
function bumpViews(id) {
  try { const v = store.readJSON(VIEWS, null) || {}; const r = v[id] || { views: 0 }; r.views += 1; r.viewedAt = nowISO(); v[id] = r; store.writeJSON(VIEWS, v); } catch (e) { /* counting views is best effort */ }
}
function viewsOf(id) { try { return (store.readJSON(VIEWS, null) || {})[id] || { views: 0, viewedAt: null }; } catch (e) { return { views: 0, viewedAt: null }; } }
/** What the customer's invoice page (/i/<token>) shows, in the same shape as the first invoices plus number, due date and status. */
function publicView(token, staff, extras) {
  const s = load(); const first = tokenOwner(s, token);
  if (!first) return null;
  const inv = liveFor(s, first) || first;
  // the invoice this link was first made for (a replaced invoice hands its link on to the one that replaced it)
  const orig = Object.keys(s.invoices).map(function (k) { return s.invoices[k]; }).filter(function (i) { return i.token === token; })[0] || first;
  const ctx = sources.snapshot(); const B = book(s, ctx, {}); const v = invoiceView(inv, s, ctx, B);
  if (!staff) bumpViews(inv.id);
  const confirm = v.issues.length > 0 || !healthOk();   // balance not vouched for: no Pay button, say it is being confirmed
  extras = extras || {};
  const payRows = function (apps) {
    return apps.filter(function (a) { return a.counted && (a.collected || a.pending); }).map(function (a) {
      return { at: a.effectiveAt, amount: a.collected || a.pending, method: a.payment ? a.payment.method : '', pending: !!a.pending && !a.collected, refund: (a.collected || a.pending) < 0 };
    }).sort(function (x, y) { return String(x.at).localeCompare(String(y.at)); });
  };
  const jobRows = (inv.jobs || []).map(function (j) {
    const lines = v.lines.filter(function (l) { return l.counted && l.jobId === j.jobId; });
    const contract = lines.filter(function (l) { return l.kind === 'contract'; }).reduce(function (t, l) { return t + l.amount; }, 0);
    // each added item with its price before tax and its tax, so the invoice can show the item's real price and put the tax with the tax
    const adds = lines.filter(function (l) { return l.kind !== 'contract'; }).map(function (l) {
      const a = { label: l.kind === 'credit' ? 'Credit' : l.label, amount: l.amount, kind: l.kind };
      if (l.netCents != null && l.taxCents != null && l.kind !== 'credit') { a.net = M.dollars(l.netCents); a.tax = M.dollars(l.taxCents); }
      return a;
    });
    const held = payRows(v.applications.filter(function (a) { return a.held && a.jobId === j.jobId; }));
    const total = Math.round((contract + adds.reduce(function (t, a) { return t + a.amount; }, 0)) * 100) / 100, paid = Math.round(held.reduce(function (t, p) { return t + (p.pending ? 0 : p.amount); }, 0) * 100) / 100;
    let quote = null; if (j.quoteToken) quote = ctx.signedSnapshot(j.quoteToken);
    // an older (pre-app) quote that was read in and checked when the job was made: shown the same way as a signed quote
    if (!quote) { const job = ctx.jobs[j.jobId]; if (job && job.legacyInvoice) { try { const L = require('../invoices').cleanLegacy(job.legacyInvoice); quote = L ? L.quote : null; } catch (e) { quote = null; } } }
    return { jobNo: j.jobNo, quoteNo: j.quoteNo, quote: quote, quoteLink: j.quoteToken ? '/q/' + j.quoteToken : '', signedTotal: contract, additions: adds, payments: held, total: total, paid: paid, balance: Math.round((total - paid) * 100) / 100 };
  });
  const invoiceLevel = (inv.lines || []).filter(function (l) { return !l.jobId; });
  const allPays = payRows(v.applications);
  const D = inv.details || {};
  const offline = !!D.noOnlinePay && v.balance > 0 && !inv.voidedAt && !confirm;
  let payNote = D.payNote || ''; if (offline && !payNote) { try { payNote = require('../invoices').DEFAULT_PAY_NOTE; } catch (e) { payNote = 'Please call us at (555) 012-4000 for how to pay.'; } }
  // paid in full: the day the payment that finished it was received (the invoice then reads as the customer's paid-in-full copy)
  let paidOn = '';
  if ((v.status === 'paid' || v.status === 'overpaid') && !inv.voidedAt && !(v.pending > 0)) {
    v.applications.forEach(function (a) { if (a.counted && a.collected && !a.reversedAt) { const d = M.localDay(a.effectiveAt); if (d > paidOn) paidOn = d; } });
    paidOn = paidOn || v.issueDate || '';
  }
  const base = {
    company: 'Blue Heron Flooring Group', ledger: true, paidInFull: !!paidOn, paidOn: paidOn, number: inv.number, status: v.status, issueDate: v.issueDate, dueDate: v.dueDate, dueBasis: v.dueBasis, termsLabel: v.termsLabel, program: v.program,
    client: D.client || inv.customer.name, firstName: inv.customer.firstName, address: D.address || inv.customer.address, forClient: inv.customer.forClient || '', note: D.note || '', jobNo: (inv.jobs || []).map(function (j) { return j.jobNo; }).filter(Boolean).join(', '),
    quoteNo: (inv.jobs || []).map(function (j) { return j.quoteNo; }).filter(Boolean).join(', '), date: v.issueDate,
    total: v.charges, paid: v.collected, pending: v.pending, balance: v.balance, overpaid: v.balance < 0 ? -v.balance : 0,
    payHref: v.balance > 0 && !v.pending && !inv.voidedAt && !paymentsPaused() && !confirm && !D.noOnlinePay ? '/ipay/' + token : '', paused: v.balance > 0 && paymentsPaused() && !D.noOnlinePay, verifying: v.balance > 0 && confirm, review: extras.review || null,
    payOffline: offline ? { note: payNote } : null,
    replaced: orig.id !== inv.id ? { from: orig.number, number: inv.number } : null, void: !!inv.voidedAt,
    credits: invoiceLevel.filter(function (l) { return !l.voidedAt; }).map(function (l) { return { label: l.kind === 'credit' ? 'Credit' : l.label, amount: M.dollars(l.amountCents) }; }),
  };
  if ((inv.jobs || []).length > 1) {
    return Object.assign(base, { group: true, jobs: jobRows, signedTotal: jobRows.reduce(function (t, j) { return t + j.signedTotal; }, 0),
      payments: payRows(v.applications.filter(function (a) { return !a.held; })) });
  }
  const J = jobRows[0] || { additions: [], signedTotal: 0 };
  return Object.assign(base, { quote: J.quote, quoteLink: J.quoteLink, signedTotal: J.signedTotal, additions: J.additions.concat(base.credits), payments: allPays });
}

/**
 * Which jobs are paid in full in Receivables, and when: for every open (not void) invoice, its status and the day the payment that
 * finished it was received. The app stamps the job's "paid" date from this, so the sales tax report (and every screen that reads the
 * job) agrees with Receivables without anyone marking it by hand. A payment still processing does not count.
 */
function jobsPaid() {
  const s = load(), ctx = sources.snapshot(), B = book(s, ctx, {});
  return Object.keys(s.invoices).map(function (k) { return s.invoices[k]; }).filter(function (inv) { return !inv.voidedAt; }).map(function (inv) {
    const v = invoiceView(inv, s, ctx, B, { skipIssues: true });
    let last = '';
    v.applications.forEach(function (a) { if (a.counted && a.collected && !a.reversedAt) { const d = M.localDay(a.effectiveAt); if (d > last) last = d; } });
    const paid = v.status === 'paid' || v.status === 'overpaid';
    return { invoiceId: inv.id, number: inv.number, jobIds: (inv.jobs || []).map(function (j) { return j.jobId; }), issueDate: inv.issueDate, status: v.status, paidOn: paid ? (last || inv.issueDate) : null };
  });
}

// ---------------------------------------------------------------- candidates a person may confirm (never applied by themselves)
/**
 * Payments with money left to apply that may belong to these jobs, with the evidence for each. A person ticks the ones that are right.
 * Strong evidence: our own pay link for this quote, or a check recorded against this quote. Weak: same client (recorded), same email / phone / name.
 */
function candidates(s, ctx, B, clientId, jobs) {
  const c = ctx.clients[clientId] || {};
  const qIds = {}, qNos = {};
  (jobs || []).forEach(function (j) {
    (j.quoteIds && j.quoteIds.length ? j.quoteIds : [j.quoteId]).forEach(function (qid) {   // every signed quote on the job
      if (qid) qIds[qid] = j.jobNo;
      const q = ctx.quotes[qid];
      if (q) { [q.quoteNo, q.rmQuoteNo, q.renumberedFrom].forEach(function (n) { if (n != null && String(n)) qNos[String(n)] = j.jobNo; }); }
    });
  });
  const digits = function (x) { return String(x || '').replace(/\D/g, '').slice(-10); };
  const em = String(c.email || '').toLowerCase().trim(), ph = digits(c.phone), nm = ((c.firstName || '') + ' ' + (c.lastName || '')).toLowerCase().replace(/\s+/g, ' ').trim();
  const out = [];
  Object.keys(ctx.payments).forEach(function (pid) {
    const p = ctx.payments[pid];
    if (!p || p.kind === 'void' || ['declined', 'voided', 'returned'].indexOf(p.state) >= 0) return;
    if (twinOf(ctx, pid)) return;   // the same payment is on file under its real id
    const left = unappliedOf(B, ctx, pid); if (!(left > 0)) return;
    const ev = [];
    if (p.manual && p.quoteId && qIds[p.quoteId] !== undefined) ev.push({ strength: 'strong', text: 'Recorded against this quote' });
    (p.manual && Array.isArray(p.quotes) ? p.quotes : []).forEach(function (t) { if (t && t.quoteId !== p.quoteId && qIds[t.quoteId] !== undefined) ev.push({ strength: 'strong', text: 'Part of it (' + Number(t.amount || 0).toFixed(2) + ') recorded for Quote #' + (t.quoteNo || qIds[t.quoteId]) }); });
    const dm = /quote\s*((?:#\s*\d{3,6}[\s,]*)+)/i.exec(String(p.description || ''));
    (dm ? (dm[1].match(/\d{3,6}/g) || []) : []).forEach(function (n) { if (qNos[n] !== undefined) ev.push({ strength: 'strong', text: 'Our pay link for Quote #' + n }); });
    if (p.manual && p.clientId && p.clientId === clientId && !ev.length) ev.push({ strength: 'medium', text: 'Recorded for this client' });
    if (!ev.length) {
      if (em && String(p.email || '').toLowerCase().trim() === em) ev.push({ strength: 'weak', text: 'Same email as the client' });
      else if (ph.length === 10 && digits(p.phone) === ph) ev.push({ strength: 'weak', text: 'Same phone as the client' });
      else if (nm && String(p.name || '').toLowerCase().replace(/\s+/g, ' ').trim() === nm) ev.push({ strength: 'weak', text: 'Same name as the client' });
    }
    if (!ev.length) return;
    out.push({ payment: publicPay(p), unapplied: M.dollars(left), evidence: ev, strength: ev[0].strength });
  });
  const rank = { strong: 0, medium: 1, weak: 2 };
  out.sort(function (a, b) { return rank[a.strength] - rank[b.strength] || String(a.payment.at).localeCompare(String(b.payment.at)); });
  return out;
}

// ---------------------------------------------------------------- lists for the app
function clientSummary(clientId) {
  const cid = str(clientId, 80);
  const s = load(), ctx = sources.snapshot(), B = book(s, ctx, {});
  const invs = Object.keys(s.invoices).map(function (k) { return s.invoices[k]; }).filter(function (i) { return i.clientId === cid; })
    .sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); }).map(function (i) { return invoiceView(i, s, ctx, B); });
  const jobs = Object.keys(ctx.jobs).map(function (k) { return ctx.jobs[k]; }).filter(function (j) { return j.clientId === cid; }).map(function (j) {
    const open = openInvoiceForJob(s, j.jobId);
    const held = Object.keys(s.apps).map(function (k) { return s.apps[k]; }).filter(function (a) { return !a.invoiceId && a.jobId === j.jobId; })
      .map(function (a) { const r = B.apps[a.id] || {}; return { id: a.id, version: a.version, paymentId: a.paymentId, amount: M.dollars(a.amountCents), collected: M.dollars(r.collected || 0), pending: M.dollars(r.pending || 0), state: r.state || '', reason: r.reason || '', reversedAt: a.reversedAt || null, payment: publicPay(ctx.payments[a.paymentId]) }; });
    const view = open ? invoiceView(open, s, ctx, B, { skipIssues: true }) : null;
    return { jobId: j.jobId, jobNo: j.jobNo, invoiceId: open ? open.id : null, number: open ? open.number : null, balance: view ? view.balance : null, dueDate: view ? view.dueDate : null, status: view ? view.status : null,
      markedPaidAt: j.paidAt || null, markedPaidUnsupported: !!j.paidAt && (!view || view.balance > 0), held: held };
  });
  const cands = candidates(s, ctx, B, cid, jobs.map(function (j) { const job = ctx.jobs[j.jobId]; return { jobId: j.jobId, jobNo: j.jobNo, quoteId: job && job.sourceQuoteId, quoteIds: job ? quotesOfJob(ctx, job).map(function (x) { return x.quoteId; }) : [] }; }));
  return { invoices: invs, jobs: jobs, candidates: cands };
}
/** Every payment with what is applied and what is left (filter 'unapplied' for those with money left). */
function paymentsList(opts) {
  opts = opts || {};
  const s = load(), ctx = sources.snapshot(), B = book(s, ctx, {});
  let arr = Object.keys(ctx.payments).map(function (pid) {
    const p = ctx.payments[pid], apps = Object.keys(s.apps).map(function (k) { return s.apps[k]; }).filter(function (a) { return a.paymentId === pid; });
    return { payment: publicPay(p), applied: M.dollars(apps.filter(function (a) { return !a.reversedAt; }).reduce(function (t, a) { return t + a.amountCents; }, 0)), unapplied: M.dollars(unappliedOf(B, ctx, pid)),
      apps: apps.map(function (a) { return { id: a.id, version: a.version, invoiceId: a.invoiceId, number: a.invoiceId && s.invoices[a.invoiceId] ? s.invoices[a.invoiceId].number : null, jobId: a.jobId, amount: M.dollars(a.amountCents), how: a.how, by: a.by, recordedAt: a.recordedAt, reversedAt: a.reversedAt || null, reverseReason: a.reverseReason || '' }; }) };
  });
  if (opts.filter === 'unapplied') arr = arr.filter(function (x) { return !twinOf(ctx, x.payment.id); }).filter(function (x) { return x.unapplied > 0 && x.payment.state !== 'declined' && x.payment.state !== 'voided' && x.payment.state !== 'returned' && x.payment.kind !== 'void'; });
  if (opts.since && M.isDay(opts.since)) arr = arr.filter(function (x) { return x.payment.day >= opts.since; });
  arr.sort(function (a, b) { return String(b.payment.at).localeCompare(String(a.payment.at)); });
  return { payments: arr.slice(0, Math.max(1, Math.min(3000, parseInt(opts.limit, 10) || 1000))), total: arr.length };
}

module.exports = { sspPayNote, onSellersSol, reassignClient, recordSplit,
  FILE, LOG, VIEWS, TOKEN_RE, REF_RE, APPROVAL_METHODS, TERMS, BUCKETS,
  load, book, invoiceView, dueOn, blockingIssues, payCents, publicPay, stateOn, liveFor, tokenOwner, openInvoiceForJob, candidates, plan, newRef,
  hasToken, getInvoice, history, integrity, recover, healthOk, exportRows, depositLinkStatus, depositLinkPaid, canCorrect, paymentsPaused, oneTimeLinks, preview, createInvoice, addLine, voidLine, setDueDate, setSellersSol, voidInvoice, setDetails, recordPayment,
  applyPayment, reverseApplication, reconcile, jobsPaid, payTarget, recordDepositIntent, publicView, viewsOf, clientSummary, paymentsList,
  mutate, newInvoiceFrom, applyOne, isAdmin, fail, twinOf, legacyDetails, carryDetails, _inflight: inflight,
};
