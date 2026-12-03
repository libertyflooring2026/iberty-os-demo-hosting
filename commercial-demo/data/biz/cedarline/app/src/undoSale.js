'use strict';
/**
 * A job (or a sold quote) opened in error: delete the job, set the quote back to not sold, and cancel the POs that were
 * made for it but never ordered — so it leaves Orders → Needs PO, Closed Deals, commission and Home.
 *
 * Admins only. Nothing with money or work behind it is ever undone here: the app refuses (and says what to do first)
 * when the job has an invoice or a payment in Receivables, was marked paid, had a deposit paid, has a PO already ordered
 * or with a vendor invoice, has an install or other visit on the calendar, or has commission / installer pay approved
 * on payroll.
 *
 * The quote keeps a record of the undone sale (saleUndone: who, when, why, and the signature it had), so a signature the
 * customer made is never put back by the sync; a NEW signature later marks it sold again as usual.
 * Every undo is also logged in <data root>/undone_sales.json.
 */
const path = require('path');
const config = require('./config');
const store = require('./ai/store');

const FILE = process.env.UNDONE_SALES_FILE || path.join(path.dirname(config.ai.dataDir), 'undone_sales.json');
function str(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function fail(code, msg, status) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = status || 400; return e; }
function isAdmin(me) { return !!me && (me.role === 'admin' || me.id === 'emp_jimmy'); }
function money(n) { return '$' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
const sync = function () { return require('./data/syncStore'); };

/** What undoing this sale would do, and anything that stops it. body: { quoteId, jobId } (either). */
function check(me, body) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  if (!isAdmin(me)) throw fail('admin_only', 'Only an admin can delete a job opened in error.', 403);
  body = body || {};
  const S = sync();
  const quotes = S.liveRecords('quotes'), jobs = S.liveRecords('jobs');
  let q = body.quoteId ? quotes.filter(function (x) { return x && x.quoteId === str(body.quoteId, 80); })[0] : null;
  let j = body.jobId ? jobs.filter(function (x) { return x && x.jobId === str(body.jobId, 80); })[0] : null;
  if (!j && q && q.convertedJobId) j = jobs.filter(function (x) { return x && x.jobId === q.convertedJobId; })[0] || null;
  if (!q && j && j.sourceQuoteId) q = quotes.filter(function (x) { return x && x.quoteId === j.sourceQuoteId; })[0] || null;
  if (!q && !j) throw fail('not_found', 'That job or quote was not found. Refresh and try again.', 404);
  // every job made from this quote (normally one)
  const allJobs = j ? [j] : [];
  if (q) jobs.forEach(function (x) { if (x && x.sourceQuoteId === q.quoteId && allJobs.every(function (y) { return y.jobId !== x.jobId; })) allJobs.push(x); });
  const jobIds = allJobs.map(function (x) { return x.jobId; });
  const blocks = [];

  allJobs.forEach(function (x) {
    const n = 'Job #' + x.jobNo;
    if (x.arInvoiceId || x.arInvoiceNo) blocks.push(n + ' has invoice ' + (x.arInvoiceNo || '') + ' in Receivables. Cancel the invoice first (Receivables → the invoice → Cancel).');
    if (x.invoiceToken || x.groupInvoiceToken) blocks.push(n + ' has an invoice from before Receivables. Cancel it first (the job’s Invoice button → Cancel invoice).');
    if (x.paidAt) blocks.push(n + ' is marked paid. A paid job can’t be deleted.');
    if (x.status === 'COMPLETED') blocks.push(n + ' is marked completed. Reopen it first if it really was opened in error.');
    const JQ = require('./jobQuotes'), on = JQ.quotesOf(x, quotes);
    if (on.length > 1) blocks.push(n + ' is one job made of Quotes ' + JQ.quoteNos(on) + '. Deleting it would undo every one of those sales, so it can’t be done from here.');
  });
  // Receivables: an invoice, or a payment applied or held for the job
  try {
    const L = require('./receivables/ledger'), s = L.load();
    Object.keys(s.invoices).forEach(function (id) {
      const inv = s.invoices[id]; if (inv.voidedAt) return;
      if ((inv.jobs || []).some(function (x) { return x && jobIds.indexOf(x.jobId) >= 0; })) blocks.push('Invoice ' + inv.number + ' in Receivables is for this job. Cancel it first.');
    });
    let held = 0;
    Object.keys(s.apps).forEach(function (k) { const a = s.apps[k]; if (!a.reversedAt && a.jobId && jobIds.indexOf(a.jobId) >= 0) held += a.amountCents || 0; });
    if (held > 0) blocks.push(money(held / 100) + ' of payments is applied or held for this job in Receivables. Move or undo those payments first.');
    // a deposit link for the quote that was paid
    if (q) Object.keys(s.intents || {}).forEach(function (k) { const it = s.intents[k]; if (it && (it.quoteIds || []).indexOf(q.quoteId) >= 0 && (it.paidBy || []).length) blocks.push('The deposit link for Quote #' + (q.rmQuoteNo || q.quoteNo) + ' was paid. Refund or move that payment first.'); });
  } catch (e) { /* Receivables not set up: nothing there */ }
  // payments recorded for the quote (a check for a quote not signed yet waits for it; a payment can name the quote)
  if (q) try {
    require('./payrilla').all().forEach(function (p) {
      if (!p || p.voidedAt || p.state === 'declined' || p.state === 'voided') return;
      const forQ = p.quoteId === q.quoteId || (Array.isArray(p.quotes) && p.quotes.some(function (t) { return t && t.quoteId === q.quoteId; }));
      if (forQ) blocks.push('A payment' + (p.amount ? ' of ' + money(p.amount) : '') + ' is recorded for Quote #' + (q.rmQuoteNo || q.quoteNo) + '. Refund it or move it to another quote first.');
    });
  } catch (e) { /* no payment file */ }
  // POs: ones never ordered are cancelled; anything ordered, received or billed stops it
  const POs = require('./purchaseOrders');
  const pos = POs.list().filter(function (p) { return !p.cancelled && ((q && p.quoteId === q.quoteId) || (p.jobId && jobIds.indexOf(p.jobId) >= 0)); });
  const cancel = [];
  pos.forEach(function (p) {
    const stock = String(p.vendor || '').toLowerCase() === 'stock';
    let pulled = false; if (stock) try { pulled = require('./stock').forPO(p.poId).some(function (r) { return r.status !== 'reserved' && r.status !== 'released'; }); } catch (e) { pulled = false; }
    if ((p.bills || []).some(function (b) { return !b.voidedAt; })) blocks.push(p.poNo + ' (' + p.vendor + ') has a vendor invoice on it. Void the invoice and cancel the PO first.');
    else if (stock && pulled) blocks.push(p.poNo + ' (from our stock) was already picked. Put the material back in stock and cancel the PO first.');
    else if (p.status === 'created' || stock) cancel.push({ poId: p.poId, poNo: p.poNo, vendor: p.vendor, stock: stock });
    else blocks.push(p.poNo + ' (' + p.vendor + ') was already ordered. Cancel the order with the vendor and cancel the PO first.');
  });
  // the calendar: an install or other visit booked for it
  const evs = S.liveRecords('events').filter(function (e) { return e && !e.deleted && e.status !== 'CANCELLED' && ((e.jobId && jobIds.indexOf(e.jobId) >= 0) || (q && e.quoteId === q.quoteId && e.eventType !== 'ESTIMATE' && e.eventType !== 'MEASURE')); });
  evs.forEach(function (e) { blocks.push('The calendar has ' + String(e.eventType || 'a visit').toLowerCase().replace(/_/g, ' ') + (e.startDateTime ? ' on ' + String(e.startDateTime).slice(0, 10) : '') + ' for this job. Delete or cancel it on the calendar first.'); });
  // payroll: commission or installer pay already approved
  try {
    // every install / paint visit ever booked for it (a cancelled or deleted one can still have approved pay)
    const E = require('./payroll').entries(), evIds = {};
    S.liveRecords('events').forEach(function (e) { if (e && ((e.jobId && jobIds.indexOf(e.jobId) >= 0) || (q && e.quoteId === q.quoteId))) evIds[e.eventId] = 1; });
    evs.forEach(function (e) { evIds[e.eventId] = 1; });
    if (q && E['sales:' + q.quoteId]) blocks.push('Commission for this sale is already approved on payroll. Take it off payroll first.');
    Object.keys(E).forEach(function (k) { const e = E[k]; if (e && e.kind === 'installer' && (evIds[e.ref] || allJobs.some(function (x) { return x.jobNo && new RegExp('Job #' + String(x.jobNo).replace(/[^0-9A-Za-z-]/g, '') + '(?![0-9])').test(e.label || ''); }))) blocks.push('Installer pay for this job is already approved on payroll.'); });
  } catch (e) { /* no payroll file */ }
  // $100 Down: the job is on the $100 Down list. An entry that also holds the client's other jobs just loses this one;
  // an entry that is only this sale has to be dealt with on that list first (it may carry payments).
  const downOff = [];
  try { require('./downClients/downClientStore').list({}).clients.forEach(function (d) {
    const ids = (d && (d.jobIds && d.jobIds.length ? d.jobIds : (d.jobId ? [d.jobId] : []))) || [];
    const mine = ids.filter(function (id) { return jobIds.indexOf(String(id)) >= 0; });
    if (!mine.length) return;
    const no = function (id) { return (allJobs.filter(function (x) { return x.jobId === String(id); })[0] || {}).jobNo; };
    if (mine.length < ids.length) mine.forEach(function (id) { downOff.push({ entryId: d.id, jobId: id, jobNo: no(id), name: d.name || '' }); });
    else blocks.push('Job #' + mine.map(no).join(', #') + ' is on the $100 Down list. Remove it from that list first.');
  }); } catch (e) { /* no list */ }

  const sigs = q ? signaturesFor(q) : [];
  const signed = sigs.length > 0;
  return {
    ok: !blocks.length, blocks: blocks.filter(function (b, i, a) { return a.indexOf(b) === i; }),
    quote: q ? { quoteId: q.quoteId, quoteNo: q.rmQuoteNo || q.quoteNo, status: q.status, signed: signed, signedBy: signed ? str(q.acceptedBy || sigs[0].by, 80) : '', signedAt: signed ? str(q.acceptedAt || sigs[0].at, 40) : '', signatures: sigs, sold: q.status === 'ACCEPTED' || q.status === 'CONVERTED_TO_JOB' } : null,
    jobs: allJobs.map(function (x) { return { jobId: x.jobId, jobNo: x.jobNo, total: Number(x.jobTotal) || 0, status: x.status }; }),
    cancelPOs: cancel,
    downOff: downOff,   // comes off a $100 Down entry that keeps the client's other jobs
  };
}

/** Every signature this quote has: its own (acceptedToken) and any signed quote page for it (a quote converted to a job by
 *  hand and signed later never gets acceptedToken). [{ token, at, by }] */
function signaturesFor(q) {
  const out = [], seen = {};
  const add = function (token, at, by) { if (!token || seen[token + '|' + at]) return; seen[token + '|' + at] = 1; out.push({ token: token, at: at || '', by: by || '' }); };
  if (q.acceptedToken && (q.status === 'ACCEPTED' || q.status === 'CONVERTED_TO_JOB')) add(q.acceptedToken, q.acceptedAt, q.acceptedBy);
  try {
    const qs = require('./quoteShare'), quotes = sync().liveRecords('quotes');
    qs.acceptedSince('').forEach(function (sn) {
      if (!sn || !sn.accepted) return;
      if (sn.token === q.shareToken || qs.appQuotesFor(sn, quotes).some(function (t) { return t.q && t.q.quoteId === q.quoteId; })) add(sn.token, sn.accepted.at, sn.accepted.name);
    });
  } catch (e) { /* no signed pages */ }
  return out;
}

/** Do it. body: { quoteId, jobId, reason } — the reason is required and kept. */
function run(me, body) {
  body = body || {};
  const reason = str(body.reason, 300);
  if (!reason) throw fail('reason', 'Say why it was opened in error (for example "converted the wrong quote").');
  const c = check(me, body);
  if (!c.ok) { const e = fail('blocked', c.blocks[0] || 'This sale can’t be undone.', 409); e.extra = { blocks: c.blocks }; throw e; }
  const S = sync(), POs = require('./purchaseOrders'), at = new Date().toISOString();
  let quoteOut = null;
  const cancelled = [];
  c.cancelPOs.forEach(function (p) { POs.remove(me, p.poId, 'Sale opened in error: ' + reason); cancelled.push(p.poNo); });
  if (c.quote && c.quote.sold) {   // the quote goes back to not sold, keeping what the sale was
    const q = S.liveRecords('quotes').filter(function (x) { return x && x.quoteId === c.quote.quoteId; })[0];
    if (q) {
      const kept = {}; ['status', 'closedAt', 'acceptedAt', 'acceptedBy', 'acceptedToken', 'acceptedTotal', 'acceptedOptionName', 'acceptedCommission', 'convertedJobId'].forEach(function (k) { if (q[k] != null) kept[k] = q[k]; });
      const rec = Object.assign({}, q, { status: q.shareToken ? 'SENT' : 'DRAFT', updatedAt: S.stampAfter(q.updatedAt),
        saleUndone: { at: at, by: me.name || '', reason: reason, jobNos: c.jobs.map(function (x) { return x.jobNo; }), was: kept, signatures: c.quote.signatures || [] } });
      ['closedAt', 'acceptedAt', 'acceptedBy', 'acceptedToken', 'acceptedTotal', 'acceptedOptionName', 'acceptedOptions', 'acceptedCommission', 'convertedJobId'].forEach(function (k) { delete rec[k]; });
      S.pushChanges('quotes', [rec], []);
      quoteOut = rec;
    }
  }
  if (c.jobs.length) {
    // the delete must be newer than any copy of the job (its time can come from a device whose clock runs ahead)
    const cur = {}; S.liveRecords('jobs').forEach(function (x) { if (x) cur[x.jobId] = x; });
    S.pushChanges('jobs', [], c.jobs.map(function (x) { const j = cur[x.jobId] || {}; return { id: x.jobId, deletedAt: S.stampAfter(String(j.updatedAt || '') > at ? j.updatedAt : at) }; }));
    const left = c.jobs.filter(function (x) { return !S.isDeleted('jobs', x.jobId); });
    if (left.length) throw fail('not_deleted', 'Job #' + left.map(function (x) { return x.jobNo; }).join(', #') + ' could not be deleted. Try again.', 409);
  }
  const offDown = [];
  (c.downOff || []).forEach(function (x) { try { require('./downClients/downClientStore').removeJob(x.entryId, x.jobId, me.name || ''); offDown.push(x.jobNo); } catch (e) { /* said in the result */ } });
  const rec = { at: at, by: me.name || '', reason: reason, downOff: offDown, quote: c.quote ? { quoteId: c.quote.quoteId, quoteNo: c.quote.quoteNo, wasSigned: c.quote.signed } : null, jobs: c.jobs, posCancelled: cancelled };
  try { const d = store.readJSON(FILE, null) || { list: [] }; d.list = (d.list || []).concat([rec]).slice(-500); store.writeJSON(FILE, d); } catch (e) { /* the quote and PO history still say it */ }
  return { ok: true, undone: rec, quote: quoteOut };   // the quote as it now is: the device saves this copy
}

/** The signature this quote had when its sale was undone: that signature must not mark it sold again (a new one does). */
function undoneSignature(q, token, at) {
  const su = q && q.saleUndone; if (!su || !token) return false;
  const list = (su.signatures || []).slice();
  if (su.was && su.was.acceptedToken) list.push({ token: su.was.acceptedToken, at: su.was.acceptedAt || '' });
  return list.some(function (x) { return x && x.token === token && (!at || !x.at || String(x.at) === String(at)); });
}

module.exports = { check, run, undoneSignature, FILE };
