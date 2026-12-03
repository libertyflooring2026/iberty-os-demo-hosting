'use strict';
/**
 * Bank, card, loan and credit-line accounts as they appear on statements. (QuickBooks remains the
 * official chart of accounts; each account here can later be mapped to its QuickBooks account.)
 * Only the last 4 digits of an account number are ever stored.
 * Opening balance: used when earlier history is unavailable — it stays "draft" until Marcus marks it
 * reviewed (ideally with the statement that shows it), and coverage shows months before it as "before records".
 */
const db = require('./db');
const money = require('./money');
const dates = require('./parsers/dates');
const audit = require('./audit');

const TYPES = ['checking', 'savings', 'credit_card', 'line_of_credit', 'loan', 'other'];
function fail(code, message, status) { const e = new Error(message || code); e.code = code; e.status = status || 400; e.friendly = message; return e; }
function isLiability(type) { return type === 'credit_card' || type === 'line_of_credit' || type === 'loan'; }
/** Loans and credit lines are shown from the business's cash view: borrowing is money IN, payments are money OUT (stored amounts stay in the lender's ledger view so payments still pair with the bank side). */
function cashFlipped(type) { return type === 'loan' || type === 'line_of_credit'; }

function pub(a) {
  if (!a) return null;
  return { id: a.id, name: a.name, institution: a.institution, type: a.type, liability: isLiability(a.type), last4: a.last4, currency: a.currency,
    openingBalanceCents: a.opening_balance_cents, openingBalanceDate: a.opening_balance_date, openingBalanceStatus: a.opening_balance_status,
    openingReviewedAt: a.opening_reviewed_at, openingEvidenceDoc: a.opening_evidence_doc, status: a.status, version: a.version, createdAt: a.created_at };
}
function list() { return db.all("SELECT * FROM accounts ORDER BY status, name").map(pub); }
function get(id) { return pub(db.one('SELECT * FROM accounts WHERE id = ?', [id])); }

function clean(body) {
  const out = {};
  if (body.name !== undefined) { out.name = String(body.name || '').trim().slice(0, 80); if (!out.name) throw fail('name_required', 'Give the account a name (e.g. "Operating checking").'); }
  if (body.institution !== undefined) out.institution = String(body.institution || '').trim().slice(0, 80) || null;
  if (body.type !== undefined) { if (TYPES.indexOf(body.type) < 0) throw fail('bad_type', 'Choose the account type.'); out.type = body.type; }
  if (body.last4 !== undefined) { const l = String(body.last4 || '').replace(/\D/g, ''); if (l && l.length !== 4) throw fail('bad_last4', 'Enter only the last 4 digits of the account number.'); out.last4 = l || null; }
  if (body.status !== undefined) { if (['active', 'closed'].indexOf(body.status) < 0) throw fail('bad_status', 'Bad status.'); out.status = body.status; }
  if (body.openingBalance !== undefined || body.openingBalanceDate !== undefined) {
    const c = body.openingBalance === '' || body.openingBalance == null ? null : money.parse(String(body.openingBalance));
    const d = body.openingBalanceDate ? String(body.openingBalanceDate) : null;
    if ((c == null) !== (d == null)) throw fail('opening_incomplete', 'An opening balance needs both an amount and the date it applies to.');
    if (d && !dates.valid(d)) throw fail('bad_date', 'Enter the opening balance date as YYYY-MM-DD.');
    out.opening_balance_cents = c; out.opening_balance_date = d;
    out.opening_balance_status = c == null ? 'none' : (body.openingReviewed === true ? 'reviewed' : 'draft');
    out.opening_reviewed_at = body.openingReviewed === true ? db.nowISO() : null;
    out.opening_evidence_doc = body.openingEvidenceDoc || null;
  }
  return out;
}

function create(actor, body) {
  body = body || {};
  if (!body.name) throw fail('name_required', 'Give the account a name.');
  if (!body.type) throw fail('bad_type', 'Choose the account type.');
  const v = clean(body);
  const id = db.id('acct'), ts = db.nowISO();
  return db.tx(function () {
    db.run('INSERT INTO accounts (id, name, institution, type, last4, currency, opening_balance_cents, opening_balance_date, opening_balance_status, opening_reviewed_at, opening_evidence_doc, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, v.name, v.institution || null, v.type, v.last4 || null, 'USD', v.opening_balance_cents == null ? null : v.opening_balance_cents, v.opening_balance_date || null, v.opening_balance_status || 'none', v.opening_reviewed_at || null, v.opening_evidence_doc || null, 'active', ts, ts]);
    const a = get(id);
    audit.record(actor, 'account_created', 'account', id, { after: a });
    return a;
  });
}

function update(actor, id, body) {
  body = body || {};
  return db.tx(function () {
    const before = db.one('SELECT * FROM accounts WHERE id = ?', [id]);
    if (!before) throw fail('not_found', 'Account not found.', 404);
    if (body.version != null && Number(body.version) !== before.version) throw fail('conflict', 'This account was changed elsewhere. Reload and try again.', 409);
    const v = clean(body);
    if (v.type && v.type !== before.type && db.one('SELECT 1 AS x FROM import_batches WHERE account_id = ? AND status = ? LIMIT 1', [id, 'approved'])) throw fail('type_locked', 'The account type cannot change after statements were approved for it (it decides how balances are checked).');
    const keys = Object.keys(v); if (!keys.length) return pub(before);
    db.run('UPDATE accounts SET ' + keys.map(function (k) { return k + ' = ?'; }).join(', ') + ', updated_at = ?, version = version + 1 WHERE id = ?', keys.map(function (k) { return v[k]; }).concat([db.nowISO(), id]));
    const after = get(id);
    audit.record(actor, 'account_updated', 'account', id, { before: pub(before), after: after, reason: body.reason || null });
    return after;
  });
}

module.exports = { list: list, get: get, create: create, update: update, isLiability: isLiability, cashFlipped: cashFlipped, TYPES: TYPES };
