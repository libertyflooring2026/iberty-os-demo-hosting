'use strict';
/**
 * Reading the normalized transactions: search/list, one transaction with all of its evidence, a
 * month-by-month money-in / money-out summary, and the CSV export.
 *
 * IMPORTANT LABEL: these are BANK AND CARD ACTIVITY figures from imported statements, not income and
 * expenses. They leave out confirmed transfers and card payments; deposits, loan proceeds, owner money,
 * refunds and sales tax are NOT yet separated (that needs QuickBooks categories — Phase 2), so they are
 * never presented as revenue, profit or a financial statement.
 */
const db = require('./db');
const money = require('./money');
const transfers = require('./transfers');
const accounts = require('./accounts');

const EXCL = transfers.EXCLUDED_FROM_ACTIVITY.map(function (k) { return "'" + k + "'"; }).join(',');

function list(f) {
  f = f || {};
  const where = ["t.status <> 'voided'"], p = [];
  if (f.includeVoided) where.shift();
  if (f.accountId) { where.push('t.account_id = ?'); p.push(f.accountId); }
  if (f.from) { where.push('t.posted_date >= ?'); p.push(f.from); }
  if (f.to) { where.push('t.posted_date <= ?'); p.push(f.to); }
  if (f.kind) { where.push('t.kind = ?'); p.push(f.kind); }
  if (f.q) { where.push('t.description LIKE ?'); p.push('%' + String(f.q).replace(/[%_]/g, '') + '%'); }
  if (f.amount) { const c = money.tryParse(String(f.amount)); if (c.cents != null) { where.push('ABS(t.amount_cents) = ?'); p.push(Math.abs(c.cents)); } }
  const limit = Math.min(Number(f.limit) || 200, 2000);
  const rows = db.all('SELECT t.*, a.name AS account_name, a.type AS account_type, (SELECT COUNT(*) FROM transaction_sources ts JOIN source_transactions s ON s.id = ts.source_id WHERE ts.transaction_id = t.id AND s.reversed_at IS NULL) AS sources FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE ' + where.join(' AND ') + ' ORDER BY t.posted_date DESC, t.id LIMIT ?', p.concat([limit + 1]));
  return { rows: rows.slice(0, limit).map(pub), more: rows.length > limit };
}
function pub(t) {
  const flip = accounts.cashFlipped(t.account_type);
  return { id: t.id, accountId: t.account_id, accountName: t.account_name, accountType: t.account_type || null, postedDate: t.posted_date, description: t.description, amountCents: t.amount_cents,
    displayCents: flip ? -t.amount_cents : t.amount_cents,   // what is shown: loans from the cash view (payment = out, borrowing = in)
    state: t.state, status: t.status, kind: t.kind, kindLabel: transfers.KINDS[t.kind] || t.kind, transferGroup: t.transfer_group, sources: t.sources, version: t.version };
}

function get(id) {
  const t = db.one('SELECT t.*, a.name AS account_name, a.type AS account_type FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.id = ?', [id]);
  if (!t) { const e = new Error('Transaction not found.'); e.code = 'not_found'; e.status = 404; e.friendly = e.message; throw e; }
  const ev = db.all('SELECT s.*, ts.match_type, ts.evidence, d.original_name, d.detected_format FROM transaction_sources ts JOIN source_transactions s ON s.id = ts.source_id JOIN documents d ON d.id = s.document_id WHERE ts.transaction_id = ? ORDER BY s.created_at', [id]);
  const cls = db.all('SELECT kind, status, basis, created_at, decided_at, decided_by FROM classifications WHERE transaction_id = ? ORDER BY created_at', [id]);
  return Object.assign(pub(t), {
    evidence: ev.map(function (s) { return { sourceId: s.id, documentId: s.document_id, documentName: s.original_name, format: s.detected_format, batchId: s.batch_id, line: s.line_no, page: s.page,
      postedDate: s.posted_date, description: s.description, amountCents: s.amount_cents, externalId: s.external_id, rawText: s.raw_text, matchType: s.match_type, matchEvidence: s.evidence, reversed: !!s.reversed_at }; }),
    classifications: cls, matchHistory: require('./matches').history(id) });
}

/** Money in / out per account per month (bank activity, transfers and card payments left out). */
function monthly(f) {
  f = f || {};
  const where = ["t.status <> 'voided'", "t.state = 'actual'"], p = [];
  if (f.accountId) { where.push('t.account_id = ?'); p.push(f.accountId); }
  if (f.from) { where.push('t.posted_date >= ?'); p.push(f.from); }
  if (f.to) { where.push('t.posted_date <= ?'); p.push(f.to); }
  // Loans and credit lines are counted from the cash view (borrowing in, payments out); everything else as stored.
  const SG = "(CASE WHEN a.type IN ('loan','line_of_credit') THEN -1 ELSE 1 END)";
  const rows = db.all("SELECT t.account_id, substr(t.posted_date, 1, 7) AS month, " +
    "SUM(CASE WHEN t.kind NOT IN (" + EXCL + ") AND t.amount_cents * " + SG + " > 0 THEN t.amount_cents * " + SG + " ELSE 0 END) AS money_in, " +
    "SUM(CASE WHEN t.kind NOT IN (" + EXCL + ") AND t.amount_cents * " + SG + " < 0 THEN t.amount_cents * " + SG + " ELSE 0 END) AS money_out, " +
    "SUM(CASE WHEN t.kind IN (" + EXCL + ") THEN t.amount_cents ELSE 0 END) AS transfers_net, " +
    "SUM(CASE WHEN t.kind IN (" + EXCL + ") THEN 1 ELSE 0 END) AS transfers_count, " +
    "SUM(CASE WHEN EXISTS (SELECT 1 FROM classifications c WHERE c.transaction_id = t.id AND c.status = 'suggested') THEN ABS(t.amount_cents) ELSE 0 END) AS unconfirmed_transfer_cents, " +
    "COUNT(*) AS n FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE " + where.join(' AND ') + " GROUP BY t.account_id, month ORDER BY month DESC, t.account_id", p);
  return {
    basis: 'Bank and card activity from approved statement imports. Transfers between your own accounts and card payments you confirmed are left out. This is NOT income/expense: deposits, refunds, loan proceeds, owner money and sales tax are not separated yet. Loans are shown from your cash view: money borrowed is In, payments are Out.',
    rows: rows.map(function (r) { return { accountId: r.account_id, month: r.month, moneyInCents: r.money_in, moneyOutCents: r.money_out, transfersNetCents: r.transfers_net, transfersCount: r.transfers_count, unconfirmedTransferCents: r.unconfirmed_transfer_cents, transactions: r.n }; }),
  };
}

function csvCell(v) { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? '"' + (/^[=+\-@]/.test(s) && !/^-?\d/.test(s) ? "'" : '') + s.replace(/"/g, '""') + '"' : s; }

/** CSV of normalized transactions with their evidence count (spreadsheet-formula-safe). */
function exportCsv(f) {
  const r = list(Object.assign({}, f, { limit: 2000000 }));
  const lines = [['Date', 'Account', 'Description', 'Amount', 'Kind', 'Status', 'Evidence records', 'Transaction ID'].join(',')];
  r.rows.slice().reverse().forEach(function (t) { lines.push([t.postedDate, t.accountName, t.description, money.toText(t.amountCents).replace(/,/g, ''), t.kindLabel, t.status, t.sources, t.id].map(csvCell).join(',')); });
  return { csv: lines.join('\r\n') + '\r\n', count: r.rows.length };
}

module.exports = { list: list, get: get, monthly: monthly, exportCsv: exportCsv, csvCell: csvCell };
