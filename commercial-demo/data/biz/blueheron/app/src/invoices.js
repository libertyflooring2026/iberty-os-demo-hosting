'use strict';
/**
 * Invoices: the final bill for a job, sent to the customer as a link (/i/<token>).
 *
 * The page shows the quote they signed (exactly as signed, from the signed quote link), anything added to the job after
 * signing, what they have paid (the deposit) and the balance due, a thank-you with a button to review us on Google, and a
 * Pay button that makes a payment link for the balance.
 *
 * One invoice per job: sending it again updates the same link. Stored on the server in its own file.
 * A COMBINED invoice covers several jobs of one customer (a builder's lots, say): one link, every job's signed quote,
 * additions and payments, one balance and one Pay button. The same set of jobs keeps the same link.
 *   { invoices: { <token>: Invoice }, byJob: { <jobId>: token }, byGroup: { <sorted job ids>: token } }
 */
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./ai/store');

const FILE = process.env.INVOICES_FILE || path.join(path.dirname(config.ai.dataDir), 'invoices.json');
const TOKEN_RE = /^[a-f0-9]{32}$/;
// Blue Heron Flooring Group on Google (410 Ninth St, Durham): the "write a review" page. GOOGLE_REVIEW_URL overrides it.
const DEFAULT_REVIEW_URL = 'https://search.google.com/local/writereview?placeid=ChIJVd-AFHslVIgRNCg2XIsEkNw';
const THANKS = 'Thank you for trusting Blue Heron Flooring Group with your flooring project! It was truly a pleasure working with you, and we hope you love your new floors for many years to come.';
const REVIEW_ASK = 'If our team exceeded your expectations, would you take just 60 seconds to leave us a 5-star Google review? As a locally owned, family-run business, reviews from wonderful clients like you are the biggest reason new customers choose us. Your feedback truly makes a difference and helps us continue serving families throughout the Cape Fear area.';

// When an invoice has its online Pay button turned off, the customer sees this instead (Marcus can edit it per invoice).
const DEFAULT_PAY_NOTE = 'Please pay by check made payable to Blue Heron Flooring Group (drop it off or mail it to 75 Harbor Works Way, Wilmington, NC 28401), or by bank transfer. Call us at (555) 012-4000 and we will give you our bank details.';

function str(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
// keeps line breaks (bank details are easier to read on separate lines)
function note(v, max) { return String(v == null ? '' : v).replace(/\r/g, '').split('\n').map(function (l) { return l.replace(/[ \t]+/g, ' ').trim(); }).join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max || 700); }
function money(v) { const n = Number(v); return isFinite(n) ? Math.round(n * 100) / 100 : 0; }
function fail(code, msg, status) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = status || 400; return e; }
function load() { const d = store.readJSON(FILE, null) || {}; return { invoices: (d.invoices && typeof d.invoices === 'object') ? d.invoices : {}, byJob: (d.byJob && typeof d.byJob === 'object') ? d.byJob : {}, byGroup: (d.byGroup && typeof d.byGroup === 'object') ? d.byGroup : {} }; }
function save(d) { store.writeJSON(FILE, d); }
function reviewUrl() { const u = String(process.env.GOOGLE_REVIEW_URL || '').trim(); return /^https:\/\//.test(u) ? u : DEFAULT_REVIEW_URL; }

/** Make (or update) the invoice for a job. body: { jobId, jobNo, quoteId, quoteNo, quoteToken, client, firstName, phone, email, address,
 *  signedTotal, additions: [{label, amount}], payments: [{at, amount, method}], payUrl } */
/* A line's label and amount. A line the owner approved as a DISCOUNT (see approveDiscounts) keeps its approval stamp: that stamp is only ever
 * written by the server, and lines typed by a person go through cleanLines, which drops it. */
function cleanAdditions(list) {
  return (Array.isArray(list) ? list : []).slice(0, 40).map(function (a) {
    const o = { label: str(a && a.label, 200), amount: money(a && a.amount) };
    if (a && a.discount === true && a.approvedBy && o.amount < 0) { o.discount = true; o.approvedBy = str(a.approvedBy, 60); o.approvedAt = str(a.approvedAt, 40); }
    return o;
  }).filter(function (a) { return a.label && a.amount !== 0; });
}
function cleanLines(list) { return cleanAdditions(list).map(function (a) { return { label: a.label, amount: a.amount }; }); }
/** Discounts need the owner's PIN. Any line below zero that is not already on the invoice (same words and amount) must come with Marcus's 4-digit PIN;
 *  it is then stamped as an approved discount. Lines already there keep their stamp, and removing a discount never needs a PIN. */
function approveDiscounts(prevLines, newLines, pin) {
  const prev = cleanAdditions(prevLines), used = {};
  let approver = null;
  return newLines.map(function (l) {
    if (!(l.amount < 0)) return l;
    for (let i = 0; i < prev.length; i++) { if (!used[i] && prev[i].label === l.label && prev[i].amount === l.amount) { used[i] = 1; return prev[i]; } }
    if (!approver) {
      if (pin == null || String(pin) === '') throw fail('pin_needed', 'A discount needs Marcus\u2019s PIN. Enter it to apply the discount.', 403);
      approver = require('./team/teamStore').approveWithOwnerPin(String(pin));
    }
    return { label: l.label, amount: l.amount, discount: true, approvedBy: approver.name || 'Marcus', approvedAt: new Date().toISOString() };
  });
}
function cleanPayments(list) { return (Array.isArray(list) ? list : []).slice(0, 40).map(function (p) { return { at: str(p && p.at, 40), amount: money(p && p.amount), method: str(p && p.method, 40) }; }).filter(function (p) { return p.amount !== 0; }); }

/** A quote from before the app (uploaded and checked by staff): kept on the invoice in the same shape the signed-quote view uses, so the page shows it
 *  like any other quote. body.legacy: { quoteNo, signedDate, signedBy, lines:[{name, detail, amount|null}], discount, tax, taxLabel, shipping, total } */
function cleanLegacy(x) {
  if (!x || typeof x !== 'object') return null;
  const lines = (Array.isArray(x.lines) ? x.lines : []).slice(0, 80).map(function (l) {
    l = l || {};
    const has = l.amount !== null && l.amount !== undefined && l.amount !== '' && isFinite(Number(l.amount));
    return { name: str(l.name, 120), detail: str(l.detail, 400), amount: has ? money(l.amount) : null };
  }).filter(function (l) { return l.name || l.detail; });
  if (!lines.length) return null;
  const total = money(x.total), disc = Math.abs(money(x.discount)), tax = Math.max(0, money(x.tax)), ship = Math.max(0, money(x.shipping));
  const allPriced = lines.every(function (l) { return l.amount !== null; });
  const opt = { name: '', total: total, disc: disc, tax: tax, taxLabel: str(x.taxLabel, 60) || 'Sales tax', ship: ship, extras: [] };
  if (allPriced) opt.rooms = lines.map(function (l) { return { name: l.name || 'Flooring', amount: l.amount, product: '', includes: l.detail }; });
  else opt.totalOnly = lines.map(function (l) { return { product: l.name || 'Flooring', includes: l.detail }; });
  const sd = /^\d{4}-\d{2}-\d{2}$/.test(String(x.signedDate || '')) ? x.signedDate : '';
  return { quoteNo: str(x.quoteNo, 30), quote: { options: [opt], signedAt: sd, signedBy: str(x.signedBy, 80) } };
}

/** One invoice for several jobs. body: { client, firstName, phone, email, address, payUrl,
 *  jobs: [{ jobId, jobNo, quoteId, quoteNo, quoteToken, signedTotal, additions, payments }] } */
function upsertGroup(me, body) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  body = body || {};
  const seen = {};
  const jobs = (Array.isArray(body.jobs) ? body.jobs : []).slice(0, 40).map(function (j) {
    j = j || {};
    const additions = cleanAdditions(j.additions), payments = cleanPayments(j.payments), signedTotal = money(j.signedTotal);
    const total = money(signedTotal + additions.reduce(function (s, a) { return s + a.amount; }, 0)), paid = money(payments.reduce(function (s, p) { return s + p.amount; }, 0));
    const qt = str(j.quoteToken, 40);
    return { jobId: str(j.jobId, 60), jobNo: str(j.jobNo, 30), quoteId: str(j.quoteId, 60), quoteNo: str(j.quoteNo, 30), quoteToken: /^[a-z0-9]{10,32}$/i.test(qt) ? qt : '',
      legacy: qt ? null : cleanLegacy(j.legacy),
      signedTotal: signedTotal, additions: additions, payments: payments, total: total, paid: paid, balance: money(Math.max(0, total - paid)) };
  }).filter(function (j) { if (!j.jobId || seen[j.jobId]) return false; seen[j.jobId] = 1; return true; });
  if (jobs.length < 2) throw fail('bad_request', 'Pick at least two jobs for a combined invoice.');
  if (jobs.some(function (j) { return !(j.total > 0); })) throw fail('no_total', 'One of the jobs has no total to bill yet.');
  const key = jobs.map(function (j) { return j.jobId; }).sort().join(',');
  const d = load();
  let token = d.byGroup[key];
  if (!token || !d.invoices[token]) { token = crypto.randomBytes(16).toString('hex'); d.byGroup[key] = token; }
  const prev = d.invoices[token] || {};
  const extraLines = cleanAdditions(prev.extraLines), extraPayments = cleanPayments(prev.extraPayments);
  const total = money(jobs.reduce(function (s, j) { return s + j.total; }, 0) + extraLines.reduce(function (s, a) { return s + a.amount; }, 0));
  const paid = money(jobs.reduce(function (s, j) { return s + j.paid; }, 0) + extraPayments.reduce(function (s, p) { return s + p.amount; }, 0));
  const balance = money(Math.max(0, total - paid));
  d.invoices[token] = {
    token: token, group: true, jobs: jobs, jobIds: jobs.map(function (j) { return j.jobId; }),
    jobNo: jobs.map(function (j) { return j.jobNo; }).filter(Boolean).join(', '), quoteNo: jobs.map(function (j) { return j.quoteNo; }).filter(Boolean).join(', '),
    client: prev.clientEdited ? prev.client : str(body.client, 120), firstName: str(body.firstName, 60), forClient: str(body.forClient, 240) || undefined, phone: str(body.phone, 40), email: str(body.email, 160), address: prev.addressEdited ? prev.address : str(body.address, 200),
    clientEdited: !!prev.clientEdited, addressEdited: !!prev.addressEdited, note: note(prev.note, 700), extraLines: extraLines, extraPayments: extraPayments,
    signedTotal: money(jobs.reduce(function (s, j) { return s + j.signedTotal; }, 0)), additions: [], payments: [].concat.apply([], jobs.map(function (j) { return j.payments; })).concat(extraPayments),
    total: total, paid: paid, balance: balance,
    payUrl: /^https:\/\//.test(String(body.payUrl || '')) ? str(body.payUrl, 400) : '',
    noOnlinePay: body.noOnlinePay === undefined ? !!prev.noOnlinePay : !!body.noOnlinePay, payNote: body.payNote === undefined ? note(prev.payNote, 700) : note(body.payNote, 700),
    createdAt: prev.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString(), by: me.name || '', views: prev.views || 0, viewedAt: prev.viewedAt || null,
    payLink: (prev.payLink && Math.abs(Number(prev.payLink.amount) - balance) < 0.005) ? prev.payLink : null,
  };
  save(d);
  return { token: token, invoice: d.invoices[token] };
}

/** Edit an invoice after it was made: the customer's name and address, extra lines (a charge, or a credit with a minus), payments received that the app
 *  does not know about, and a note to the customer. The job's own lines and payments still come from the job; what is typed here is kept through a re-send.
 *  body: { token, client, address, extraLines:[{label,amount}], extraPayments:[{at,amount,method}], note } (a field left out stays as it is) */
function edit(me, body) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  body = body || {};
  const token = String(body.token || ''), d = load(), inv = TOKEN_RE.test(token) ? d.invoices[token] : null;
  if (!inv) throw fail('not_found', 'That invoice was not found.', 404);
  notLedger(token, inv);
  if (body.client !== undefined) { const c = str(body.client, 120); if (c) { inv.client = c; inv.clientEdited = true; } }
  if (body.address !== undefined) { inv.address = str(body.address, 200); inv.addressEdited = true; }
  if (body.note !== undefined) inv.note = note(body.note, 700);
  if (body.extraLines !== undefined) inv.extraLines = approveDiscounts(inv.extraLines, cleanLines(body.extraLines), body.discountPin);
  if (body.extraPayments !== undefined) inv.extraPayments = cleanPayments(body.extraPayments);
  const exL = cleanAdditions(inv.extraLines), exP = cleanPayments(inv.extraPayments);
  inv.extraLines = exL; inv.extraPayments = exP;
  if (inv.group) {
    inv.total = money((inv.jobs || []).reduce(function (s, j) { return s + j.total; }, 0) + exL.reduce(function (s, a) { return s + a.amount; }, 0));
    inv.payments = [].concat.apply([], (inv.jobs || []).map(function (j) { return j.payments; })).concat(exP);
    inv.paid = money((inv.jobs || []).reduce(function (s, j) { return s + j.paid; }, 0) + exP.reduce(function (s, p) { return s + p.amount; }, 0));
  } else {
    if (!inv.autoAdditions) inv.autoAdditions = inv.additions || [];   // an invoice made before this existed: what it has now is the job's
    if (!inv.autoPayments) inv.autoPayments = inv.payments || [];
    inv.additions = inv.autoAdditions.concat(exL); inv.payments = inv.autoPayments.concat(exP);
    inv.total = money(inv.signedTotal + inv.additions.reduce(function (s, a) { return s + a.amount; }, 0));
    inv.paid = money(inv.payments.reduce(function (s, p) { return s + p.amount; }, 0));
  }
  if (!(inv.total > 0)) throw fail('no_total', 'With those changes the invoice total would be $0 or less.');
  inv.balance = money(Math.max(0, inv.total - inv.paid));
  if (inv.payLink && Math.abs(Number(inv.payLink.amount) - inv.balance) >= 0.005) inv.payLink = null;
  inv.updatedAt = new Date().toISOString(); inv.editedBy = me.name || '';
  save(d);
  return { token: token, invoice: inv };
}

/** Turn the online Pay button off (or back on) for one invoice, and set what the customer is told instead. body: { token, noOnlinePay, payNote } */
function setOptions(me, body) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  body = body || {};
  const token = String(body.token || ''), d = load(), inv = TOKEN_RE.test(token) ? d.invoices[token] : null;
  if (!inv) throw fail('not_found', 'That invoice was not found.', 404);
  notLedger(token, inv);
  if (body.noOnlinePay !== undefined) inv.noOnlinePay = !!body.noOnlinePay;
  if (body.payNote !== undefined) inv.payNote = note(body.payNote, 700);
  inv.updatedAt = new Date().toISOString();
  save(d);
  return { token: token, invoice: inv };
}

/** A link the receivables ledger owns: its record here is only the rollback copy (rewritten from the ledger), so it is changed in Receivables. */
function notLedger(token, inv) {
  if (ledgerOwns(token) || (inv && inv.ledger)) throw fail('ledger_owned', 'This invoice has a number and is kept in Receivables now. Open it from the job (Invoice INV-…) to change it.', 409);
}
/** Cancel an invoice made wrong (it was "Delete invoice"): money records are never erased, so it is kept, marked void, with who and when.
 *  Its link shows it as cancelled (nothing owed, no Pay button) and the job (or jobs) can be invoiced fresh. Jobs and quotes are untouched.
 *  Only Marcus for now (same rule as voiding a numbered invoice). */
function remove(me, token, reason) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  token = String(token || '');
  const d = load(), inv = TOKEN_RE.test(token) ? d.invoices[token] : null;
  if (!inv) throw fail('not_found', 'That invoice was not found.', 404);
  notLedger(token, inv);
  let canCorrect = false; try { canCorrect = require('./receivables/ledger').canCorrect(me); } catch (e) { canCorrect = me.id === 'emp_jimmy'; }
  if (!canCorrect) throw fail('owner_only', 'Only Marcus can cancel an invoice for now.', 403);
  if (inv.void) return { token: token, group: !!inv.group, jobNo: inv.jobNo || '', already: true };
  inv.void = true; inv.voidedAt = new Date().toISOString(); inv.voidedBy = me.name || ''; inv.voidReason = str(reason, 300) || 'Cancelled from the app (made wrong)';
  inv.payLink = null; inv.updatedAt = inv.voidedAt;
  Object.keys(d.byJob).forEach(function (k) { if (d.byJob[k] === token) delete d.byJob[k]; });
  Object.keys(d.byGroup).forEach(function (k) { if (d.byGroup[k] === token) delete d.byGroup[k]; });
  save(d);
  return { token: token, group: !!inv.group, jobNo: inv.jobNo || '', voided: true };
}

function upsert(me, body) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  body = body || {};
  if (Array.isArray(body.jobs)) return upsertGroup(me, body);
  const jobId = str(body.jobId, 60); if (!jobId) throw fail('bad_request', 'Which job?');
  const additions = (Array.isArray(body.additions) ? body.additions : []).slice(0, 40).map(function (a) { return { label: str(a && a.label, 200), amount: money(a && a.amount) }; }).filter(function (a) { return a.label && a.amount !== 0; });
  const payments = (Array.isArray(body.payments) ? body.payments : []).slice(0, 40).map(function (p) { return { at: str(p && p.at, 40), amount: money(p && p.amount), method: str(p && p.method, 40) }; }).filter(function (p) { return p.amount !== 0; });
  const signedTotal = money(body.signedTotal);
  const d = load();
  let token = d.byJob[jobId];
  if (!token || !d.invoices[token]) { token = crypto.randomBytes(16).toString('hex'); d.byJob[jobId] = token; }
  const prev = d.invoices[token] || {};
  // what was added by hand on the invoice itself (Edit invoice) stays through a re-send; the job's own lines and payments are refreshed
  const extraLines = cleanAdditions(prev.extraLines), extraPayments = cleanPayments(prev.extraPayments);
  const allAdd = additions.concat(extraLines), allPay = payments.concat(extraPayments);
  const addTotal = money(allAdd.reduce(function (s, a) { return s + a.amount; }, 0));
  const total = money(signedTotal + addTotal), paid = money(allPay.reduce(function (s, p) { return s + p.amount; }, 0));
  if (!(total > 0)) throw fail('no_total', 'This job has no total to bill yet.');
  const qt = str(body.quoteToken, 40), legacy = /^[a-z0-9]{10,32}$/i.test(qt) ? null : cleanLegacy(body.legacy);
  d.invoices[token] = {
    token: token, jobId: jobId, jobNo: str(body.jobNo, 30), quoteId: str(body.quoteId, 60), quoteNo: str(body.quoteNo, 30) || (legacy ? legacy.quoteNo : ''), quoteToken: /^[a-z0-9]{10,32}$/i.test(qt) ? qt : '',
    legacy: legacy,
    client: prev.clientEdited ? prev.client : str(body.client, 120), firstName: str(body.firstName, 60), forClient: str(body.forClient, 240) || undefined, phone: str(body.phone, 40), email: str(body.email, 160), address: prev.addressEdited ? prev.address : str(body.address, 200),
    clientEdited: !!prev.clientEdited, addressEdited: !!prev.addressEdited, note: note(prev.note, 700),
    signedTotal: signedTotal, additions: allAdd, payments: allPay, autoAdditions: additions, autoPayments: payments, extraLines: extraLines, extraPayments: extraPayments,
    total: total, paid: paid, balance: money(Math.max(0, total - paid)),
    payUrl: /^https:\/\//.test(String(body.payUrl || '')) ? str(body.payUrl, 400) : '',
    noOnlinePay: body.noOnlinePay === undefined ? !!prev.noOnlinePay : !!body.noOnlinePay, payNote: body.payNote === undefined ? note(prev.payNote, 700) : note(body.payNote, 700),
    createdAt: prev.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString(), by: me.name || '', views: prev.views || 0, viewedAt: prev.viewedAt || null,
    payLink: (prev.payLink && Math.abs(Number(prev.payLink.amount) - money(Math.max(0, total - paid))) < 0.005) ? prev.payLink : null,
  };
  save(d);
  return { token: token, invoice: d.invoices[token] };
}
function get(token) { return TOKEN_RE.test(String(token || '')) ? (load().invoices[token] || null) : null; }

/** True when the receivables ledger owns this link (its invoices have numbers, due dates and live balances). */
function ledgerOwns(token) { try { return require('./receivables/ledger').hasToken(token); } catch (e) { return false; } }
/** With the Pay button off, the customer is told how to pay instead (only while something is still owed). */
function offline(inv) { return inv.noOnlinePay && inv.balance > 0 && !inv.void ? { note: note(inv.payNote, 700) || DEFAULT_PAY_NOTE } : null; }
/** A first-generation invoice that was cancelled (Delete invoice) is kept, marked void: nothing is owed on it. */
/** A first-generation invoice with nothing left to pay: the day of its last payment (it then reads as the customer's paid-in-full copy). */
function paidBits(inv) {
  if (inv.void || !(Number(inv.total) > 0) || Number(inv.balance) > 0) return {};
  let last = ''; (inv.payments || []).forEach(function (p) { const d = String(p && p.at || '').slice(0, 10); if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d > last) last = d; });
  return { paidInFull: true, paidOn: last || String(inv.updatedAt || '').slice(0, 10) };
}
function voidBits(inv) { return inv.void ? { void: true, voidedAt: inv.voidedAt || null, balance: 0, verifying: false, payOffline: null } : {}; }

/** What the customer's invoice page shows. staff: opened from a Blue Heron device (not counted as a view). */
function publicView(token, staff) {
  if (ledgerOwns(token)) return require('./receivables/ledger').publicView(token, staff, { review: { url: reviewUrl(), thanks: THANKS, ask: REVIEW_ASK } });
  const d = load(), inv = TOKEN_RE.test(String(token || '')) ? d.invoices[token] : null;
  if (!inv) return null;
  if (!staff) { inv.views = (inv.views || 0) + 1; inv.viewedAt = new Date().toISOString(); save(d); }
  const review = { url: reviewUrl(), thanks: THANKS, ask: REVIEW_ASK };
  if (inv.group) {
    const qs = require('./quoteShare');
    return Object.assign({
      company: 'Blue Heron Flooring Group', group: true, client: inv.client, firstName: inv.firstName, address: inv.address, forClient: inv.forClient || '', jobNo: inv.jobNo, quoteNo: inv.quoteNo, date: inv.updatedAt,
      jobs: (inv.jobs || []).map(function (j) {
        let quote = null; if (j.quoteToken) { try { quote = qs.signedOptions(j.quoteToken); } catch (e) { quote = null; } }
        if (!quote && j.legacy) quote = j.legacy.quote;
        return { jobNo: j.jobNo, quoteNo: j.quoteNo, quote: quote, quoteLink: j.quoteToken ? '/q/' + j.quoteToken : '', signedTotal: j.signedTotal, additions: j.additions, payments: j.payments, total: j.total, paid: j.paid, balance: j.balance };
      }),
      signedTotal: inv.signedTotal, extras: inv.extraLines || [], note: note(inv.note, 700), payments: inv.payments, total: inv.total, paid: inv.paid, balance: inv.balance,
      payHref: '', verifying: inv.balance > 0 && !inv.noOnlinePay, payOffline: offline(inv), review: review, legacy: true, balanceAsOf: inv.updatedAt,
    }, paidBits(inv), voidBits(inv));
  }
  let quote = null;
  if (inv.quoteToken) { try { quote = require('./quoteShare').signedOptions(inv.quoteToken); } catch (e) { quote = null; } }
  if (!quote && inv.legacy) quote = inv.legacy.quote;
  return Object.assign({
    company: 'Blue Heron Flooring Group', client: inv.client, firstName: inv.firstName, address: inv.address, forClient: inv.forClient || '', jobNo: inv.jobNo, quoteNo: inv.quoteNo, date: inv.updatedAt,
    quote: quote, quoteLink: inv.quoteToken ? '/q/' + inv.quoteToken : '',
    signedTotal: inv.signedTotal, additions: inv.additions, note: note(inv.note, 700), payments: inv.payments, total: inv.total, paid: inv.paid, balance: inv.balance,
    payHref: '', verifying: inv.balance > 0 && !inv.noOnlinePay, payOffline: offline(inv), review: { url: reviewUrl(), thanks: THANKS, ask: REVIEW_ASK }, legacy: true, balanceAsOf: inv.updatedAt,
  }, paidBits(inv), voidBits(inv));
}

/** Where the Pay button goes. A ledger invoice: a payment link for exactly the balance owed right now (or back to the invoice page when
 *  nothing is owed, a payment is still processing, or the link could not be made). A first-generation invoice (not yet verified):
 *  as before, a link for the balance it showed when sent, else the company payment page. */
async function payTarget(token) {
  if (ledgerOwns(token)) { const r = await require('./receivables/ledger').payTarget(token); if (r) return r.url || r.page; }
  // A first-generation invoice that has not been verified: its balance was frozen when it was sent and its payments were
  // matched on the phone, so it is never collected online. The customer goes back to the invoice page, which says the
  // balance is being confirmed. (Its page and link keep working; verifying it in Receivables makes it payable again.)
  // AR_LEGACY_PAY=on restores the old behaviour (a link for the frozen balance) and must only be used on Marcus's say-so.
  if (TOKEN_RE.test(String(token || '')) && !/^(1|true|yes|on)$/i.test(String(process.env.AR_LEGACY_PAY || ''))) return '/i/' + token + '?pay=verifying';
  const d = load(), inv = TOKEN_RE.test(String(token || '')) ? d.invoices[token] : null;
  const plain = (inv && inv.payUrl) || String(process.env.QUOTE_PAY_URL || 'https://pay.example.com/oakandstone');
  if (inv && inv.noOnlinePay) return '';   // online payment is turned off for this invoice
  if (inv && inv.void) return '';   // cancelled: nothing is owed
  if (!inv) return '';   // deleted or unknown invoice: never send the customer to a payment page for it
  if (!(inv.balance > 0)) return plain;
  if (inv.payLink && inv.payLink.url && Math.abs(Number(inv.payLink.amount) - inv.balance) < 0.005) return inv.payLink.url;
  let r = { ok: false };
  try {
    const desc = inv.group ? ('Balance for jobs #' + String(inv.jobNo || '').split(', ').join(', #') + (inv.client ? ' - ' + inv.client : ''))
      : (inv.quoteNo ? 'Quote #' + inv.quoteNo + ' ' : '') + 'balance' + (inv.jobNo ? ' (Job #' + inv.jobNo + ')' : '') + (inv.client ? ' - ' + inv.client : '');
    r = await require('./payrilla').createPayLink({ amount: inv.balance, email: inv.email, phone: inv.phone, description: desc, name: inv.client, address: inv.address });
  } catch (e) { r = { ok: false }; }
  if (!r.ok) return plain;
  const d2 = load(); if (d2.invoices[token]) { d2.invoices[token].payLink = { url: r.url, amount: inv.balance, at: new Date().toISOString() }; save(d2); }
  return r.url;
}
function forJob(jobId) { const d = load(), t = d.byJob[str(jobId, 60)]; return t && d.invoices[t] ? d.invoices[t] : null; }


/* ---- short links for texts ------------------------------------------------------------------------------------------------
 * The invoice's own address (/i/<32 hex>) is long. For texts we hand out /i/<10 letters-and-digits> instead: a RANDOM code (crypto, ~49 bits,
 * no look-alike characters), never built from an invoice number, job number or date, so it can't be guessed or counted up to. It only points
 * at the invoice's secure token; the page that opens is the same one. A code for a deleted invoice stops working. */
const SHORT_RE = /^[a-hj-km-np-z2-9]{10}$/;
const SHORT_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
const SHORT_FILE = process.env.INVOICE_LINKS_FILE || path.join(path.dirname(FILE), 'invoice-links.json');
function loadShort() { const d = store.readJSON(SHORT_FILE, null) || {}; return { toShort: (d.toShort && typeof d.toShort === 'object') ? d.toShort : {}, toLong: (d.toLong && typeof d.toLong === 'object') ? d.toLong : {} }; }
function newShort() { let s = ''; for (let i = 0; i < 10; i++) s += SHORT_CHARS[crypto.randomInt(SHORT_CHARS.length)]; return s; }
/** The short code for an invoice token (made once, then reused). Null if the token is not a real invoice. */
function shortFor(token) {
  token = String(token || '');
  if (!TOKEN_RE.test(token) || !(load().invoices[token] || ledgerOwns(token))) return null;   // an old invoice, or one in Receivables
  const a = loadShort();
  if (a.toShort[token]) return a.toShort[token];
  let sh = newShort(); while (a.toLong[sh]) sh = newShort();
  a.toShort[token] = sh; a.toLong[sh] = token; store.writeJSON(SHORT_FILE, a);
  return sh;
}
/** The invoice token behind a short code (null if unknown, or if that invoice was deleted). */
function fromShort(code) {
  code = String(code || '');
  if (!SHORT_RE.test(code)) return null;
  const long = loadShort().toLong[code];
  return (long && (load().invoices[long] || ledgerOwns(long))) ? long : null;
}

module.exports = { shortFor, fromShort, SHORT_RE, ledgerOwns, edit, remove, setOptions, DEFAULT_PAY_NOTE, cleanLegacy, upsert, upsertGroup, get, publicView, payTarget, forJob, reviewUrl, TOKEN_RE, THANKS, REVIEW_ASK, FILE };
