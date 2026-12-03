'use strict';
/**
 * Billing follow-through (CFO plan #9): which finished jobs still need their final invoice, and which invoices are due a
 * payment reminder. Nothing here sends anything to a customer: the app shows the list and a person taps Text / Email.
 *
 *  - readyToInvoice(): finished jobs (on or after AR_BILLING_SINCE, default 2026-11-01, when Receivables went live) (marked completed, or their installation marked complete on the calendar) with no open
 *    invoice in Receivables, no invoice from before Receivables, not marked paid outside the app, and a total to bill.
 *  - remindersDue(): open invoices with a balance that are 7, 14 or 30+ days past due and have not had that reminder yet.
 *    $100 Down balances are due at closing and are never reminded here.
 *  - logReminder(): a reminder the person sent (text or email), kept on the invoice and in the change log.
 *  - paidCopiesDue() / logPaidCopy(): invoices just paid in full whose paid-in-full copy (thank you + review ask) has not been sent yet.
 */
const L = require('./ledger');
const sources = require('./sources');
const M = require('./money');

const STAGES = [7, 14, 30];
/** Jobs finished before Receivables went live were billed in the catalog / Imported (or are on "Installs done, not paid"): not listed. */
function since() { const v = String(process.env.AR_BILLING_SINCE || '').trim(); return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '2026-11-01'; }
function str(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function ymd(v) { const s = String(v || ''); return /^\d{4}-\d{2}-\d{2}/.test(s) ? M.localDay(s) : ''; }

function legacyTokens(s) {
  try {
    const set = {};
    require('./aging').legacyInvoices(s).forEach(function (r) {
      const ids = r.group ? (r.jobIds || (r.jobs || []).map(function (j) { return j && j.jobId; })) : [r.jobId];
      (ids || []).forEach(function (j) { if (j) set[j] = r.token; });
    });
    return set;
  } catch (e) { return {}; }
}
/** One read of the ledger and the job data, shared by both lists (Home builds both on every load). */
function state() { const s = L.load(), ctx = sources.snapshot(); return { s: s, ctx: ctx, B: null, events: null }; }

function readyToInvoice(st) {
  st = st || state();
  const s = st.s, ctx = st.ctx;
  const old = legacyTokens(s), floor = since();
  const open = {}, voided = {};
  Object.keys(s.invoices).forEach(function (id) {
    const inv = s.invoices[id];
    (inv.jobs || []).forEach(function (x) { if (!x || !x.jobId) return; if (!inv.voidedAt) open[x.jobId] = inv; else if (!inv.supersededBy) voided[x.jobId] = inv; });
  });
  const doneAt = {};
  (st.events || (st.events = sources.events())).forEach(function (e) { if (e && !e.deleted && e.eventType === 'INSTALLATION' && e.status === 'COMPLETED' && e.jobId) { const d = ymd(e.completedAt || e.endDateTime || e.startDateTime); if (d && (!doneAt[e.jobId] || d > doneAt[e.jobId])) doneAt[e.jobId] = d; } });
  const held = {};
  Object.keys(s.apps).forEach(function (k) { const a = s.apps[k]; if (!a.invoiceId && a.jobId && !a.reversedAt) held[a.jobId] = (held[a.jobId] || 0) + a.amountCents; });
  const out = [];
  Object.keys(ctx.jobs).forEach(function (id) {
    const j = ctx.jobs[id];
    if (!j || j.deleted || j.status === 'CANCELLED') return;
    // finished = marked completed (with the day it was), or its install marked complete — unless the job was reopened after that
    let done = j.status === 'COMPLETED' ? (ymd(j.completedAt) || doneAt[id] || '') : (doneAt[id] || '');
    if (done && j.status !== 'COMPLETED' && j.reopenedAt && ymd(j.reopenedAt) >= done) done = '';
    if (!done || done < floor) return;
    if (open[id]) return;   // already has its invoice
    if (old[id] || j.invoiceToken || j.groupInvoiceToken) return;   // an invoice from before Receivables: it is verified, not made again
    if (!voided[id] && (j.invoicedAt || j.invoiceSentAt || j.arInvoiceId)) return;   // the job was marked invoiced (by hand on the job, or the invoice was sent from it): it is billed, unless that invoice was cancelled
    if (j.paidAt && j.paidVia !== 'receivables') return;   // marked paid outside the app (Catalog / Imported)
    if (!(M.cents(j.jobTotal) > 0)) return;
    const c = ctx.clients[j.clientId] || {}, v = voided[id];
    out.push({ jobId: id, jobNo: str(j.jobNo, 20), clientId: j.clientId || '', client: str(((c.firstName || '') + ' ' + (c.lastName || '')).trim() || c.company, 120), salesperson: str(j.salesperson || c.assignedSalesperson, 60),
      doneDay: done, daysSince: Math.max(0, M.daysBetween(done, M.today())), total: M.dollars(M.cents(j.jobTotal)), depositsHeld: M.dollars(held[id] || 0), down: !!j.sellersSol,
      cancelledInvoice: v ? { number: v.number, reason: str(v.voidReason, 200) } : null });
  });
  out.sort(function (a, b) { return String(a.doneDay).localeCompare(String(b.doneDay)); });
  return { jobs: out, count: out.length, total: M.dollars(out.reduce(function (t, x) { return t + M.cents(x.total); }, 0)) };
}

function remindersDue(opts, st) {
  opts = opts || {};
  st = st || state();
  const s = st.s, ctx = st.ctx, B = st.B || (st.B = L.book(s, ctx, {}));
  const out = [];
  const filtered = Object.prototype.hasOwnProperty.call(opts, 'invoiceId') && opts.invoiceId != null && opts.invoiceId !== '';
  const only = str(opts.invoiceId, 40);
  if (filtered && !only) return { reminders: [], count: 0, total: 0, stages: STAGES };
  const paused = (function () { try { return L.paymentsPaused(); } catch (e) { return false; } })();
  Object.keys(s.invoices).forEach(function (id) {
    if (only && id !== only) return;
    const inv = s.invoices[id];
    if (inv.voidedAt || inv.supersededBy) return;
    const b = B.invoices[id];   // cheap check first: most invoices are paid
    if (!b || !b.exists || !(b.charges - b.collected - b.pending > 0)) return;
    const v = L.invoiceView(inv, s, ctx, B, { skipIssues: true });
    const owed = M.cents(v.balance) - M.cents(v.pending);   // a payment on its way is not asked for again
    if (!(owed > 0) || !v.dueDate || !(v.daysPastDue > 0)) return;
    if (inv.program === '100down' && !v.closedDate) return;   // due at closing: not past due until the home sells
    const reached = STAGES.filter(function (n) { return v.daysPastDue >= n; }).pop();
    if (!reached) return;
    // reminders count for the due date they were sent against: a new due date starts the schedule again
    const sent = (inv.reminders || []).filter(function (r) { return !r.dueDate || r.dueDate === v.dueDate; }).reduce(function (m, r) { return Math.max(m, Number(r.stage) || 0); }, 0);
    if (sent >= reached) return;
    const last = (inv.reminders || []).slice(-1)[0] || null;
    const cu = v.customer || {}, now = ctx.clients[inv.clientId] || {};   // today's phone and email on the client, else what the invoice was made with
    const sp = (inv.jobs || []).map(function (x) { const j = ctx.jobs[x.jobId]; return j && str(j.salesperson, 60); }).filter(Boolean)[0] || str(now.assignedSalesperson, 60);
    out.push({ invoiceId: id, number: inv.number, token: inv.token, version: inv.version, clientId: inv.clientId, client: cu.name, firstName: cu.billTo ? (cu.firstName || '') : (str(now.firstName, 60) || cu.firstName || ''),
      phone: cu.billTo ? (cu.phone || '') : (str(now.phone, 40) || cu.phone || ''), email: cu.billTo ? (cu.email || '') : (str(now.email, 160) || cu.email || ''),   // Bill To: reminders go to the person paying jobNos: (inv.jobs || []).map(function (j) { return j.jobNo; }).join(', '),
      balance: M.dollars(owed), pending: v.pending, dueDate: v.dueDate, daysPastDue: v.daysPastDue, stage: reached, lastReminder: last ? { at: last.at, by: last.by, stage: last.stage } : null,
      salesperson: sp, noOnlinePay: !!(inv.details && inv.details.noOnlinePay) || paused });
  });
  out.sort(function (a, b) { return b.daysPastDue - a.daysPastDue; });
  return { reminders: out, count: out.length, total: M.dollars(out.reduce(function (t, x) { return t + M.cents(x.balance); }, 0)), stages: STAGES };
}

/**
 * Invoices paid in full in the last PAID_COPY_DAYS days (and on or after AR_BILLING_SINCE) whose paid-in-full copy has not been
 * sent yet: Home asks the salesperson to text / email the customer their paid-in-full invoice (it thanks them and asks for a review).
 */
const PAID_COPY_DAYS = 14;
function paidCopiesDue(st) {
  st = st || state();
  const s = st.s, ctx = st.ctx, B = st.B || (st.B = L.book(s, ctx, {}));
  const floor = since(), today = M.today(), out = [];
  Object.keys(s.invoices).forEach(function (id) {
    const inv = s.invoices[id];
    if (inv.voidedAt || inv.supersededBy || (inv.paidCopies || []).length) return;
    const b = B.invoices[id];
    if (!b || !b.exists || !(b.charges > 0) || b.charges - b.collected > 0 || b.pending) return;   // cheap check first
    const v = L.invoiceView(inv, s, ctx, B, { skipIssues: true });
    if (!(v.status === 'paid' || v.status === 'overpaid')) return;
    let last = '';
    v.applications.forEach(function (a) { if (a.counted && a.collected && !a.reversedAt) { const d = M.localDay(a.effectiveAt); if (d > last) last = d; } });
    const paidOn = last || v.issueDate || '';
    if (!paidOn || paidOn < floor) return;
    const ago = Math.max(0, M.daysBetween(paidOn, today));
    if (ago > PAID_COPY_DAYS) return;
    const cu = v.customer || {}, now = ctx.clients[inv.clientId] || {};
    const sp = (inv.jobs || []).map(function (x) { const j = ctx.jobs[x.jobId]; return j && str(j.salesperson, 60); }).filter(Boolean)[0] || str(now.assignedSalesperson, 60);
    out.push({ invoiceId: id, number: inv.number, clientId: inv.clientId, client: cu.name, total: v.charges, paidOn: paidOn, daysSince: ago, salesperson: sp });
  });
  out.sort(function (a, b) { return String(a.paidOn).localeCompare(String(b.paidOn)); });
  return { invoices: out, count: out.length, days: PAID_COPY_DAYS };
}

/** The paid-in-full copy was sent (text or email): kept on the invoice so Home stops asking. body: { invoiceId, channel } */
function logPaidCopy(me, body) {
  if (!me) throw L.fail('sign_in', 'Sign in on the Home page first.', 401);
  body = body || {};
  const channel = ['text', 'email', 'other'].indexOf(body.channel) >= 0 ? body.channel : 'other';
  return L.mutate(me.name, 'invoice.paid_copy', function (s) {
    const inv = s.invoices[str(body.invoiceId, 40)];
    if (!inv) throw L.fail('not_found', 'That invoice was not found.', 404);
    if (inv.voidedAt) throw L.fail('void', 'Invoice ' + inv.number + ' is void.', 409);
    const r = { at: new Date(M.now()).toISOString(), by: me.name || '', channel: channel };
    inv.paidCopies = (inv.paidCopies || []).concat([r]).slice(-20);   // not a money change: the invoice's version is not bumped
    return { result: { invoiceId: inv.id, paidCopy: r }, event: { invoiceId: inv.id, summary: 'Paid-in-full invoice sent by ' + channel + ' for ' + inv.number, paidCopy: r } };
  });
}

/** The lists for Home, from one read. */
function forHome() { const st = state(); return { ready: readyToInvoice(st), reminders: remindersDue({}, st), paid: paidCopiesDue(st) }; }

/** A reminder the person sent. body: { invoiceId, stage, channel: 'text' | 'email' | 'call' | 'other', note } */
function logReminder(me, body) {
  if (!me) throw L.fail('sign_in', 'Sign in on the Home page first.', 401);
  body = body || {};
  const stage = parseInt(body.stage, 10); if (STAGES.indexOf(stage) < 0) throw L.fail('bad_request', 'Which reminder was it (7, 14 or 30 days)?');
  const channel = ['text', 'email', 'call', 'other'].indexOf(body.channel) >= 0 ? body.channel : 'other';
  return L.mutate(me.name, 'invoice.reminder', function (s) {
    const inv = s.invoices[str(body.invoiceId, 40)];
    if (!inv) throw L.fail('not_found', 'That invoice was not found.', 404);
    if (inv.voidedAt) throw L.fail('void', 'Invoice ' + inv.number + ' is void.', 409);
    let due = ''; try { const ctx = sources.snapshot(); due = L.invoiceView(inv, s, ctx, L.book(s, ctx, {}), { skipIssues: true }).dueDate || ''; } catch (e) { due = ''; }
    const r = { at: new Date(M.now()).toISOString(), by: me.name || '', stage: stage, channel: channel, note: str(body.note, 300), dueDate: due };
    inv.reminders = (inv.reminders || []).concat([r]).slice(-40);   // not a money change: the invoice's version is not bumped
    return { result: { invoiceId: inv.id, reminder: r }, event: { invoiceId: inv.id, summary: 'Payment reminder (' + stage + ' days past due) sent by ' + channel + ' for ' + inv.number, reminder: r } };
  });
}

module.exports = { readyToInvoice, remindersDue, paidCopiesDue, forHome, logReminder, logPaidCopy, STAGES, PAID_COPY_DAYS, since };
