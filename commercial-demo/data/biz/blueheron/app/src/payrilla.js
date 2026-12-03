'use strict';
/**
 * Payrilla (our card / ACH processor) → payment history + live payments.
 *
 *  - The gateway key and PIN come ONLY from the server's settings (never from the app or the code):
 *      PAYRILLA_API_KEY        the source key made in the gateway (Control Panel > Source Management)
 *      PAYRILLA_PIN            that key's PIN (leave out if the key has none)
 *      PAYRILLA_WEBHOOK_SECRET the "signature key" of the webhook endpoint (lets us trust a payment notice the moment it arrives)
 *      PAYRILLA_ENV=sandbox    optional: use the gateway's sandbox instead of production
 *  - Payments are pulled from the gateway (GET /transactions) and also pushed to us by webhook. Both end up in one list,
 *    keyed by the gateway's transaction id, so a payment is never counted twice.
 *  - Read-only: nothing here charges, refunds or changes anything at the gateway.
 *
 *   { payments: { "<txn id>": Payment }, events: [event ids already handled], lastSyncAt, lastSyncOk, lastError, lastWebhookAt }
 *   Payment { id, ref, at, settled, amount, kind: charge|refund|credit|void, state: paid|declined|voided|returned|pending,
 *             rawStatus, method, last4, name, email, phone, invoice, description, po, order, custom[], key, firstSeenAt, via }
 */
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const path = require('path');
const config = require('./config');
const store = require('./ai/store');
const logger = require('./logger');

const FILE = process.env.PAYRILLA_DATA_FILE || path.join(path.dirname(config.ai.dataDir), 'payrilla_payments.json');
const MAX_EVENTS = 600;
const BACKFILL_DAYS = 120;

function env(k) { return String(process.env[k] || '').trim(); }
function configured() { return !!env('PAYRILLA_API_KEY'); }
function webhookSecretSet() { return !!env('PAYRILLA_WEBHOOK_SECRET'); }
function baseUrl() {
  const o = env('PAYRILLA_BASE_URL'); if (o) return o.replace(/\/+$/, '');
  return env('PAYRILLA_ENV').toLowerCase() === 'sandbox' ? 'https://api.sandbox.payrillagateway.com/api/v2' : 'https://api.payrillagateway.com/api/v2';
}
function environmentName() { return env('PAYRILLA_ENV').toLowerCase() === 'sandbox' ? 'sandbox' : 'live'; }

/**
 * The payments file. A file that exists but cannot be read is NEVER treated as empty (the next save would wipe every
 * payment): it throws, so nothing is written and the receivables ledger stops taking money until it is restored.
 */
function load() {
  let raw = null;
  try { raw = require('fs').readFileSync(FILE, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw Object.assign(new Error('The payments file could not be read.'), { code: 'payments_unreadable' }); }
  let d = {};
  if (raw != null && raw.trim()) { try { d = JSON.parse(raw); } catch (e) { const err = new Error('The payments file is damaged. Nothing was changed. Restore payrilla_payments.json from the latest backup.'); err.code = 'payments_unreadable'; throw err; } }
  d = d || {};
  return { payments: (d.payments && typeof d.payments === 'object') ? d.payments : {}, events: Array.isArray(d.events) ? d.events : [],
    lastSyncAt: d.lastSyncAt || null, lastSyncOk: d.lastSyncOk !== false, lastError: d.lastError || '', lastWebhookAt: d.lastWebhookAt || null, authMode: d.authMode || '',
    bankIgnored: (d.bankIgnored && typeof d.bankIgnored === 'object') ? d.bankIgnored : {} };   // bank deposits marked "not a customer payment": { bankTxnId: { by, at, reason } }
}
function save(d) { require('./receivables/durable').writeAtomic(FILE, JSON.stringify(d, null, 2)); }   // fsynced temp file + rename

// ---------- turning the gateway's transaction into one tidy payment ----------
function str(v, n) { return (v == null ? '' : String(v)).trim().slice(0, n || 200); }
function money(v) { const n = Number(v); return isFinite(n) ? Math.round(n * 100) / 100 : 0; }
function stateOf(status, kind) {
  const s = String(status || '').toLowerCase();
  if (s === 'declined' || s === 'blocked' || s === 'error' || s === 'expired') return 'declined';
  if (s === 'voided' || s === 'cancelled') return 'voided';
  if (s === 'returned') return 'returned';
  if (s === 'pending' || s === 'queued' || s === 'reserve' || s === 'originated') return 'pending';
  return 'paid';   // captured, settled, approved, ...
}
/** txn = the gateway's transaction object; hint = what a webhook told us about it ({status, kind, last4, cardType, ref, error}). */
function normalize(txn, hint) {
  txn = txn || {}; hint = hint || {};
  const td = txn.transaction_details || {}, sd = txn.status_details || {}, am = txn.amount_details || {}, cu = txn.customer || {}, bi = txn.billing_info || {}, cd = txn.card_details || {}, ch = txn.check_details || {};
  const id = txn.id != null ? String(txn.id) : (hint.ref != null ? 'ref' + hint.ref : '');
  if (!id) return null;
  let kind = String(hint.kind || td.type || 'charge').toLowerCase();
  if (['charge', 'refund', 'credit', 'void'].indexOf(kind) < 0) kind = 'charge';
  const rawStatus = str(hint.status || sd.status || '', 30).toLowerCase();
  const isCard = !!(cd.last4 || cd.card_type || hint.last4);
  const last4 = str(cd.last4 || hint.last4 || ch.account_last4 || ch.last4 || '', 8);
  const cardType = str(cd.card_type || hint.cardType || '', 30);
  const name = str(((bi.first_name || '') + ' ' + (bi.last_name || '')).trim() || cd.name || ch.name || '', 120);
  const customerName = str(((cu.first_name || '') + ' ' + (cu.last_name || '')).trim() || cu.name || cu.customer_name || cu.company || '', 120);
  const custom = []; const cf = txn.custom_fields || {};
  Object.keys(cf).forEach(function (k) { if (cf[k] != null && String(cf[k]).trim()) custom.push({ k: k, v: str(cf[k], 200) }); });
  return {
    id: id, ref: td.reference_number != null ? td.reference_number : (hint.ref != null ? hint.ref : null),
    at: txn.created_at || hint.at || new Date().toISOString(), settled: txn.settled_date || null,
    amount: money(am.amount != null ? am.amount : hint.amount), kind: kind, state: kind === 'void' ? 'voided' : stateOf(rawStatus, kind), rawStatus: rawStatus,
    method: isCard ? ((cardType || 'Card') + (last4 ? ' ···' + last4 : '')) : ((Object.keys(ch).length || /check|ach/i.test(td.source || '')) ? 'ACH' : (cardType || 'Payment')),
    last4: last4, name: name, customerName: customerName, email: str(cu.email, 160), phone: str(bi.phone, 40),
    invoice: str(td.invoice_number, 80), description: str(td.description, 300), po: str(td.po_number, 80), order: str(td.order_number, 80), custom: custom, key: str(td.key, 80),
    error: str(sd.error_message || hint.error || '', 200),
  };
}
function upsert(d, p, via) {
  if (!p) return null;
  const old = d.payments[p.id];
  const next = Object.assign({}, old || {}, p);
  next.firstSeenAt = (old && old.firstSeenAt) || new Date().toISOString();
  next.via = (old && old.via) || via;
  // a payment hand-voided here stays voided whatever a later sync says about it
  if (old && old.manual && old.state === 'voided') { next.state = 'voided'; next.voidedAt = old.voidedAt; next.voidedBy = old.voidedBy; next.voidReason = old.voidReason; }
  // Webhook notices can arrive out of order (a "voided" notice before the "charge" it voids). A notice may only move a payment
  // forward (pending → paid → voided / returned / declined), never back. The gateway sync (via 'sync') is the truth and may.
  if (old && via === 'webhook') {
    const rank = function (x) { return x.kind === 'void' || x.state === 'voided' || x.state === 'returned' || x.state === 'declined' ? 2 : x.state === 'paid' ? 1 : 0; };
    if (rank(next) < rank(old)) { next.kind = old.kind; next.state = old.state; next.rawStatus = old.rawStatus; }
  }
  // the receivables ledger ages "as of" past days, so remember when the state changed (paid → voided, pending → paid …)
  const st = next.kind === 'void' ? 'voided' : next.state;
  if (!old) next.stateHistory = [{ state: st, at: next.firstSeenAt }];
  else {
    const hist = Array.isArray(old.stateHistory) && old.stateHistory.length ? old.stateHistory.slice() : [{ state: old.kind === 'void' ? 'voided' : old.state, at: old.firstSeenAt || old.at }];
    if (hist[hist.length - 1].state !== st) hist.push({ state: st, at: new Date().toISOString() });
    next.stateHistory = hist.slice(-20);
  }
  d.payments[p.id] = next;
  return { payment: next, isNew: !old };
}
/** Tell the receivables ledger that payments changed (it applies pay-link payments by their [ref] code). Never throws. */
function afterChange() {
  setImmediate(function () { try { require('./receivables/ledger').reconcile(); } catch (e) { logger.warn('receivables reconcile failed', { err: e && e.message }); } });
}

// ---------- checks (and other payments) the team records by hand ----------
// A paper check is recorded here so it shows next to the card payments: Payment { id: "chk_…", method: "Check #1234", manual: true, clientId, quoteId, quoteNo,
// checkNo, photoKey, photoIds[], recordedBy }. Its pictures live in the client photo store under photoKey ("check_<random>"). The gateway sync never touches it.
function cleanYmd(v) { v = str(v, 10); return /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v + 'T12:00:00Z').getTime()) ? v : ''; }
function checkPhotoKey(v) { v = str(v, 80); return /^check_[A-Za-z0-9_-]{4,60}$/.test(v) ? v : ''; }
function checkPhotoIds(a) { return (Array.isArray(a) ? a : []).map(function (x) { return str(x, 40); }).filter(function (x) { return /^[a-f0-9]{24}$/.test(x); }).slice(0, 8); }
function badInput(msg) { const e = new Error(msg); e.bad = true; return e; }
// Payments recorded by hand: a check (the original kind), cash, ACH, a bank transfer / wire (a title company at closing), or other.
const MANUAL_KINDS = { check: 'Check', cash: 'Cash', ach: 'ACH', wire: 'Bank transfer', other: 'Other payment' };
const PURPOSES = { deposit: 'Deposit', final: 'Final payment', other: 'Other' };
function addCheck(input, by) {
  input = input || {};
  const amount = money(input.amount);
  const type = MANUAL_KINDS[input.type] ? input.type : 'check';
  if (!(amount > 0)) throw badInput(type === 'check' ? 'Enter the amount of the check.' : 'Enter the amount received.');
  const no = str(input.checkNo, 40).replace(/^#/, '');
  if (type === 'other' && !str(input.note, 300)) throw badInput('Say what kind of payment it was.');
  const day = cleanYmd(input.date), today = new Date().toISOString().slice(0, 10);
  if (day && day > today) throw badInput('The date received cannot be in the future.');
  const at = (!day || day === today) ? new Date().toISOString() : new Date(day + 'T12:00:00Z').toISOString();
  const d = load();
  const id = 'chk_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
  const p = { id: id, ref: null, at: at, settled: null, amount: amount, kind: 'charge', state: 'paid', rawStatus: type, method: MANUAL_KINDS[type] + (no ? ' #' + no : ''), last4: '',
    name: str(input.payer, 120), email: '', phone: '', invoice: '', description: str(input.note, 300), po: '', order: '', custom: [], key: '', error: '',
    manual: true, manualType: type, checkNo: no, clientId: str(input.clientId, 80), quoteId: str(input.quoteId, 80), quoteNo: str(input.quoteNo, 20),
    // parts kept for quotes that were not signed yet (see ledger.recordSplit): [{ quoteId, quoteNo, amount }]
    quotes: (Array.isArray(input.quotes) ? input.quotes : []).slice(0, 20).map(function (q) { q = q || {}; return { quoteId: str(q.quoteId, 80), quoteNo: str(q.quoteNo, 20), amount: money(q.amount) }; }).filter(function (q) { return q.quoteId && q.amount > 0; }),
    // when the money was matched to a deposit in the bank feed (Payments -> Bank deposits): which one, and what it was for
    bankTxnId: str(input.bankTxnId, 80), purpose: PURPOSES[input.purpose] ? input.purpose : '',
    clientKey: str(input.clientKey, 80),   // the screen's own id for this entry: the same entry sent twice is recorded once (see ledger.recordPayment)
    photoKey: checkPhotoKey(input.photoKey), photoIds: checkPhotoIds(input.photoIds), recordedBy: str(by, 80) };
  upsert(d, p, 'manual'); save(d); afterChange();
  return d.payments[id];
}
/** { bankTxnId: payment } for every bank deposit already assigned to a payment that is not voided. */
function bankLinks() {
  const out = {}; const d = load();
  Object.keys(d.payments).forEach(function (k) { const p = d.payments[k]; if (p && p.bankTxnId && p.state !== 'voided') out[p.bankTxnId] = p; });
  return out;
}
/** { bankTxnId: [payments] } (a deposit can hold several checks that were deposited together). */
function bankLinkGroups() {
  const out = {}; const d = load();
  Object.keys(d.payments).forEach(function (k) { const p = d.payments[k]; if (p && p.bankTxnId && p.state !== 'voided') (out[p.bankTxnId] = out[p.bankTxnId] || []).push(p); });
  return out;
}
/**
 * Tie payments that were already recorded by hand (a check entered the day it came in) to the bank deposit they turned out to be,
 * so the same money is never counted twice. how = 'auto' (found by amount and date) or 'chosen' (someone picked it).
 * Only paid, hand-recorded payments that are not already tied to a deposit. Returns the payments that were linked.
 */
function linkBankTxn(paymentIds, txnId, by, how) {
  txnId = str(txnId, 80); if (!txnId) return [];
  const d = load(), done = [];
  (Array.isArray(paymentIds) ? paymentIds : [paymentIds]).forEach(function (id) {
    const p = d.payments[str(id, 80)];
    if (!p || !p.manual || p.state !== 'paid' || p.bankTxnId) return;
    p.bankTxnId = txnId; p.bankMatch = { by: str(by, 80), at: new Date().toISOString(), how: how === 'auto' ? 'auto' : 'chosen' };
    done.push(p);
  });
  if (done.length) { save(d); afterChange(); }
  return done;
}
/** Undo a link made by linkBankTxn ("not the same deposit"). A payment that was created FROM a bank deposit is voided instead, never unlinked. */
function unlinkBankTxn(paymentId) {
  const d = load(), p = d.payments[str(paymentId, 80)];
  if (!p || !p.manual || !p.bankTxnId || !p.bankMatch) return null;
  const was = p.bankTxnId; delete p.bankTxnId; delete p.bankMatch; save(d); afterChange();
  return { payment: p, was: was };
}
function bankIgnored() { return load().bankIgnored; }
/** Mark a bank deposit "not a customer payment" (a card batch already counted, a transfer between accounts, a loan...). Kept, with who and why. */
function ignoreBankTxn(id, by, reason) {
  id = str(id, 80); if (!id) return null; const d = load();
  d.bankIgnored[id] = { by: str(by, 80), at: new Date().toISOString(), reason: str(reason, 200) || 'Not a customer payment' };
  save(d); return d.bankIgnored[id];
}
function unignoreBankTxn(id) { id = str(id, 80); const d = load(); if (!d.bankIgnored[id]) return false; delete d.bankIgnored[id]; save(d); return true; }
function getPayment(id) { return load().payments[str(id, 80)] || null; }
/** Change the pictures (or the note) of a check recorded by hand. */
/** Fix client files: payments recorded for client `from` now belong to client `to` (the same customer). Returns how many. */
function reassignClient(from, to) {
  from = str(from, 80); to = str(to, 80); if (!from || !to || from === to) return 0;
  const d = load(); let n = 0;
  Object.keys(d.payments).forEach(function (k) { const p = d.payments[k]; if (p && p.clientId === from) { p.clientId = to; n++; } });
  if (n) save(d);
  return n;
}
function updateCheck(id, patch) {
  const d = load(), p = d.payments[str(id, 80)];
  if (!p || !p.manual) return null;
  patch = patch || {};
  if (patch.photoIds) p.photoIds = checkPhotoIds(patch.photoIds);
  if (patch.photoKey && !p.photoKey) p.photoKey = checkPhotoKey(patch.photoKey);
  if (patch.note != null) p.description = str(patch.note, 300);
  save(d); return p;
}
/**
 * Void a payment recorded by hand (a check entered by mistake, a check that bounced). It is never deleted: it stays on the
 * list as voided, with who, when and why, and its pictures are kept. A voided payment stops counting on any invoice.
 * Returns it, or null. Card payments from the gateway are never voided here (that happens at the processor).
 */
function voidCheck(id, by, reason) {
  const d = load(), p = d.payments[str(id, 80)];
  if (!p || !p.manual) return null;
  if (p.state === 'voided') return p;
  p.state = 'voided'; p.voidedAt = new Date().toISOString(); p.voidedBy = str(by, 80); p.voidReason = str(reason, 300) || 'Voided';
  const hist = Array.isArray(p.stateHistory) && p.stateHistory.length ? p.stateHistory : [{ state: 'paid', at: p.firstSeenAt || p.at }];
  hist.push({ state: 'voided', at: p.voidedAt }); p.stateHistory = hist.slice(-20);
  save(d); afterChange(); return p;
}
/** Every payment (no limit), for the receivables ledger. */
function all() { const d = load(); return Object.keys(d.payments).map(function (k) { return d.payments[k]; }); }

// ---------- talking to the gateway ----------
function request(pathAndQuery, authMode, method, payload) {
  return new Promise(function (resolve, reject) {
    const u = new URL(baseUrl() + pathAndQuery);
    const pin = env('PAYRILLA_PIN');
    const cred = env('PAYRILLA_API_KEY') + ':' + (authMode === 'keyonly' ? '' : pin);
    const lib = u.protocol === 'http:' ? http : https;
    const data = payload ? JSON.stringify(payload) : null;
    const headers = { Authorization: 'Basic ' + Buffer.from(cred).toString('base64'), Accept: 'application/json', 'User-Agent': 'LibertyOS/1.0 (Blue Heron Flooring Group)' };
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const req = lib.request(u, { method: method || 'GET', timeout: 20000, headers: headers }, function (res) {
      let buf = ''; res.setEncoding('utf8'); res.on('data', function (c) { buf += c; if (buf.length > 12e6) req.destroy(); });
      res.on('end', function () { let j = null; try { j = buf ? JSON.parse(buf) : null; } catch (e) { j = null; } resolve({ status: res.statusCode, body: j }); });
    });
    req.on('timeout', function () { req.destroy(new Error('timeout')); });
    req.on('error', function (e) { reject(e); });
    if (data) req.write(data);
    req.end();
  });
}
async function call(pathAndQuery, d, method, payload) {
  const pin = env('PAYRILLA_PIN');
  const first = (d && d.authMode) || 'keypin';
  let r = await request(pathAndQuery, first, method, payload);
  if (r.status === 401 && pin) { const alt = first === 'keypin' ? 'keyonly' : 'keypin'; const r2 = await request(pathAndQuery, alt, method, payload); if (r2.status !== 401) { r = r2; if (d) d.authMode = alt; } }
  else if (r.status !== 401 && d && !d.authMode) d.authMode = first;
  return r;
}
function get(pathAndQuery, d) { return call(pathAndQuery, d, 'GET'); }
function friendly(status) {
  if (status === 401) return 'Payrilla did not accept the API key or PIN. Check them in the server settings.';
  if (status === 403) return 'This API key is not allowed to read transactions. Ask Payrilla to give it permission to view transactions.';
  if (status === 429) return 'Payrilla asked us to slow down. It will retry shortly.';
  return 'Payrilla could not be reached right now (' + status + ').';
}

let syncing = null, lastTry = 0;
/** Pull recent transactions from the gateway into our list. Safe to call often (it shares one run and waits at least `minGapMs`). */
function sync(opts) {
  opts = opts || {};
  if (!configured()) return Promise.resolve({ ok: false, reason: 'not_configured' });
  if (syncing) return syncing;
  if (!opts.force && Date.now() - lastTry < (opts.minGapMs == null ? 20000 : opts.minGapMs)) return Promise.resolve({ ok: true, skipped: true });
  lastTry = Date.now();
  syncing = (async function () {
    await Promise.resolve();   // run after `syncing` is set, so every path below can clear it
    // Read what we need, talk to the gateway (slow), then re-read the file and merge into the FRESH copy before saving:
    // a check recorded or a webhook received while we waited must never be overwritten by the copy read at the start.
    let d0; try { d0 = load(); } catch (e) { logger.warn('payrilla sync skipped: payments file unreadable', { err: e.message }); syncing = null; return { ok: false, error: e.message }; }
    const added = []; const fetched = [];
    const auth = { authMode: d0.authMode };
    try {
      const since = d0.lastSyncAt && d0.lastSyncOk ? new Date(new Date(d0.lastSyncAt).getTime() - 3 * 86400000) : new Date(Date.now() - BACKFILL_DAYS * 86400000);
      const from = /^\d{4}-\d{2}-\d{2}$/.test(opts.from || '') ? opts.from : since.toISOString().slice(0, 10);   // opts.from: pull older history on request
      const maxPages = opts.from ? 120 : 30;
      for (let page = 0; page < maxPages; page++) {
        const r = await get('/transactions?order=desc&limit=100&offset=' + (page * 100) + '&date_from=' + from, auth);
        if (r.status !== 200 || !Array.isArray(r.body)) { const e = new Error('gateway_' + r.status); e.status = r.status; throw e; }
        r.body.forEach(function (t) { fetched.push(t); });
        if (r.body.length < 100) break;
      }
      const d = load();
      if (auth.authMode) d.authMode = auth.authMode;
      fetched.forEach(function (t) { const u = upsert(d, normalize(t), 'sync'); if (u && u.isNew) added.push(u.payment); });
      d.lastSyncAt = new Date().toISOString(); d.lastSyncOk = true; d.lastError = '';
      save(d); afterChange();
      return { ok: true, added: added.length, newPayments: added };
    } catch (e) {
      const msg = e && e.status ? friendly(e.status) : 'Could not reach Payrilla (' + ((e && e.message) || 'network') + ').';
      try { const d = load(); if (auth.authMode) d.authMode = auth.authMode; d.lastSyncOk = false; d.lastError = msg; save(d); } catch (e2) { /* the file is unreadable: never write over it */ }
      logger.warn('payrilla sync failed', { err: e && e.message });
      return { ok: false, error: msg };
    } finally { syncing = null; }
  })();
  return syncing;
}

// ---------- webhook ----------
function signatureOk(rawBody, header) {
  const secret = env('PAYRILLA_WEBHOOK_SECRET'); if (!secret || !header) return false;
  try {
    const want = crypto.createHmac('sha256', secret).update(rawBody || '').digest('hex');
    const a = Buffer.from(want), b = Buffer.from(String(header).trim().toLowerCase());
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) { return false; }
}
/** A signed "transaction" event: record it right away. Anything else is ignored (the next sync covers it). */
function ingestEvent(ev) {
  if (!ev || ev.event !== 'transaction' || !ev.data) return { handled: false };
  const d = load();
  if (ev.id && d.events.indexOf(ev.id) >= 0) return { handled: true, duplicate: true };
  const data = ev.data, txn = data.transaction || (data.amount_details ? data : null);
  if (!txn) return { handled: false };
  const sub = String(ev.subType || '').toLowerCase();
  const hint = { ref: data.reference_number, last4: data.last_4, cardType: data.card_type, error: data.error_message, at: ev.timestamp, amount: data.auth_amount };
  if (ev.type === 'declined' || ev.type === 'error') hint.status = ev.type;
  else if (ev.type === 'status') hint.status = sub;
  if (['charge', 'refund', 'credit', 'void'].indexOf(sub) >= 0) hint.kind = sub;
  else if (ev.type === 'updated' && sub === 'void') hint.kind = 'void';
  const u = upsert(d, normalize(txn, hint), 'webhook');
  if (ev.id) { d.events.push(ev.id); if (d.events.length > MAX_EVENTS) d.events = d.events.slice(-MAX_EVENTS); }
  d.lastWebhookAt = new Date().toISOString();
  save(d); afterChange();
  return { handled: true, payment: u && u.payment, isNew: !!(u && u.isNew) };
}

// ---------- reading ----------
function list(opts) {
  opts = opts || {}; const d = load();
  let arr = Object.keys(d.payments).map(function (k) { return d.payments[k]; });
  if (opts.since) { const t = new Date(opts.since).getTime(); if (isFinite(t)) arr = arr.filter(function (p) { return new Date(p.firstSeenAt || p.at).getTime() > t || new Date(p.at).getTime() > t; }); }
  arr.sort(function (a, b) { return new Date(b.at) - new Date(a.at); });
  const limit = Math.max(1, Math.min(2000, parseInt(opts.limit, 10) || 500));
  return { payments: arr.slice(0, limit), total: arr.length };
}
function status() { const d = load(); return { configured: configured(), environment: environmentName(), webhookSecretSet: webhookSecretSet(), lastSyncAt: d.lastSyncAt, lastSyncOk: d.lastSyncOk, lastError: d.lastError, lastWebhookAt: d.lastWebhookAt }; }


// ---------- a payment link made just for one quote (amount + quote number filled in) ----------
function pageSlug() {
  const o = env('PAYRILLA_PAGE_SLUG'); if (o) return o.replace(/[^A-Za-z0-9_-]/g, '');
  const m = /\/([A-Za-z0-9_-]+)\/?$/.exec(env('QUOTE_PAY_URL') || 'https://pay.example.com/oakandstone');
  return m ? m[1] : 'oakandstone';
}
let linkFailUntil = 0;
/** { ok:true, url } or { ok:false, error }. Never throws. Only fields that exist on our payment page may be sent (Payrilla refuses others). */
/** Splits "123 Main St, Wilmington, NC 28401" into street / city / state / zip (best effort; any part may be empty). */
function parseAddress(a) {
  a = String(a || '').replace(/\s+/g, ' ').trim(); if (!a) return {};
  let zip = '', state = '';
  let m = a.match(/[\s,]+(\d{5})(?:-\d{4})?$/); if (m) { zip = m[1]; a = a.slice(0, m.index); }
  m = a.match(/[\s,]+([A-Za-z]{2})$/); if (m && zip) { state = m[1].toUpperCase(); a = a.slice(0, m.index); }
  const parts = a.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  const street = parts[0] || '', city = parts.length > 1 ? parts[parts.length - 1] : '';
  return { street: street, city: city, state: state, zip: zip };
}

/** Pay-link request bodies, richest first. Payrilla answers 400 if a field is not on the payment page, so we step down until one is accepted, and remember which worked. */
function linkAttempts(o, amount) {   // o.oneTime: ask for a one-time-use link
  const base = { description: { value: str(o.description, 255), editable: false } };
  const em = str(o.email, 255); if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(em)) base.email = { value: em, editable: true };
  const ph = String(o.phone || '').replace(/\D/g, ''); if (ph.length === 10 || (ph.length === 11 && ph[0] === '1')) base.phone = { value: ph.slice(-10), editable: true };
  const mk = function (fmt, withName, withAddr) {
    const gf = Object.assign({}, base, { amount: { value: fmt === 'str' ? amount.toFixed(2) : amount, editable: false } });
    const name = str(o.name, 120); if (withName && name) gf.company = { value: name, editable: true };
    const body = { general_fields: gf, one_time_use: !!o.oneTime };   // one-time use: the link stops working after one successful payment (Payrilla / accept.blue)
    const ad = parseAddress(o.address);
    if (withAddr && (ad.street || ad.zip)) {
      const bf = {}; if (ad.street) bf.street = { value: ad.street, editable: true }; if (ad.city) bf.city = { value: ad.city, editable: true };
      if (ad.state) bf.state = { value: ad.state, editable: true }; if (ad.zip) bf.zip_code = { value: ad.zip, editable: true };
      body.billing_fields = bf;
    }
    return body;
  };
  return [mk('str', true, true), mk('str', false, true), mk('str', true, false), mk('str', false, false), mk('num', false, false)];
}

async function createPayLink(o) {
  o = o || {};
  if (!configured()) return { ok: false, error: 'not_configured' };
  if (Date.now() < linkFailUntil) return { ok: false, error: 'recent_failure' };
  const amount = money(o.amount); if (!(amount >= 0.01)) return { ok: false, error: 'no_amount' };
  const attempts = linkAttempts(o, amount);
  try {
    let d = load();
    const start = Math.min(Math.max(Number(d.linkLevel) || 0, 0), attempts.length - 1);
    let last = null;
    for (let i = start; i < attempts.length; i++) {
      const r = await call('/payment-pages/generate-pay-link/' + encodeURIComponent(pageSlug()), d, 'POST', attempts[i]);
      last = r;
      if ((r.status === 200 || r.status === 201) && r.body && /^https?:\/\//.test(String(r.body.payment_link || ''))) {
        const d2 = load(); if (d.authMode) d2.authMode = d.authMode; d2.linkLevel = i; save(d2);
        return { ok: true, url: String(r.body.payment_link) };
      }
      if (r.status !== 400) break;   // only "a field is not on the page" is worth retrying with less
    }
    linkFailUntil = Date.now() + 5 * 60000;
    logger.warn('payrilla pay link refused', { status: last && last.status, msgs: last && last.body && last.body.messages });
    return { ok: false, error: last && (last.status === 401 || last.status === 403) ? 'not_allowed' : 'refused' };
  } catch (e) { linkFailUntil = Date.now() + 2 * 60000; return { ok: false, error: 'unreachable' }; }
}

function startBackground() {
  if (!configured()) return;
  const t = setInterval(function () { sync({ minGapMs: 45000 }); }, 60000); if (t.unref) t.unref();
  setTimeout(function () { sync({ force: true }); }, 4000).unref();
}

function _resetBackoff() { linkFailUntil = 0; }

// ---- COMMERCIAL DEMO: card / ACH payments are SIMULATED locally; no processor is ever called ----
if (process.env.COMMERCIAL_DEMO === '1') {
  configured = function () { return true; };
  startBackground = function () {};
  sync = function () { return Promise.resolve({ ok: true, simulated: true, added: 0 }); };
  createPayLink = async function (o) {
    o = o || {}; const amount = money(o.amount); if (!(amount >= 0.01)) return { ok: false, error: "no_amount" };
    const q = Buffer.from(JSON.stringify({ a: amount, d: str(o.description, 255), n: str(o.name, 120), e: str(o.email, 160) })).toString('base64url');
    return { ok: true, url: (process.env.PUBLIC_BASE_URL || '') + '/demo-pay?p=' + q, simulated: true };
  };
}
/** COMMERCIAL DEMO: record a simulated card payment (what the processor would report after a successful charge). */
function simulatePayment(o) {
  if (process.env.COMMERCIAL_DEMO !== '1') throw new Error('not available');
  o = o || {}; const amount = money(o.amount); if (!(amount >= 0.01)) throw badInput("Enter an amount.");
  const id = 'sim_' + Date.now().toString(36) + require('crypto').randomBytes(3).toString('hex');
  const p = { id: id, ref: null, at: o.at || new Date().toISOString(), settled: null, amount: amount, kind: 'charge', state: 'paid', rawStatus: 'approved (simulated)', method: 'Visa ···4242 (simulated)', last4: '4242',
    name: str(o.name, 120), customerName: str(o.name, 120), email: str(o.email, 160), phone: '', invoice: '', description: str(o.description, 300), po: '', order: '', custom: [], key: '', error: '', simulated: true };
  const d = load(); upsert(d, p, 'simulated'); save(d); afterChange();
  return d.payments[id];
}

module.exports = { simulatePayment, reassignClient, addCheck, bankLinks, bankLinkGroups, linkBankTxn, unlinkBankTxn, bankIgnored, ignoreBankTxn, unignoreBankTxn, PURPOSES, getPayment, updateCheck, voidCheck, all, MANUAL_KINDS, _resetBackoff, configured, createPayLink, parseAddress, pageSlug, status, sync, list, normalize, ingestEvent, signatureOk, startBackground, FILE };
