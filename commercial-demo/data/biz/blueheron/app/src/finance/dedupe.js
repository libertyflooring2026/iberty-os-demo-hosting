'use strict';
/**
 * Recognising the SAME real-world transaction when it arrives from more than one source, without ever
 * merging transactions that merely look alike.
 *
 * AUTOMATIC (strong source evidence only — all inside ONE Blue Heron account):
 *  A. Same bank transaction id (OFX FITID) from the same institution and the same bank account
 *     (external_scope = provider + institution id + protected account fingerprint). Ids from another
 *     institution, another account, or another file format are never compared.
 *  B. Same posting date, same amount AND the same running ledger balance after the transaction, as printed
 *     by both sources. Two sources that agree on the account's balance at that exact point describe the
 *     same ledger entry.
 *
 * REVIEW (Marcus decides "same" or "different"; nothing is merged until he does):
 *  - same date + amount (any description), or same amount + similar description 1–3 days apart.
 *  Date, amount and description are never enough on their own, because identical purchases happen.
 *
 * NEVER:
 *  - rows of the same file are never matched to each other;
 *  - each existing transaction can be claimed by at most one row of a file;
 *  - two OFX rows from the same scope with DIFFERENT bank ids are never the same transaction.
 * A wrong match can be undone later (transactions.js → unmatch); both source records and the history stay.
 */
const dates = require('./parsers/dates');

const STOP = new Set(['POS', 'PURCHASE', 'DEBIT', 'CREDIT', 'CARD', 'ACH', 'ONLINE', 'THE', 'AND', 'FOR', 'WITH', 'FROM', 'TO', 'OF', 'INC', 'LLC', 'CO', 'CORP', 'TRANSACTION', 'RECURRING', 'WWW', 'COM', 'HTTPS', 'HTTP', 'NC', 'SC', 'USA', 'US', 'DES', 'ID', 'INDN', 'PPD', 'WEB', 'CCD']);

function tokens(s) {
  const out = new Set();
  String(s || '').toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').split(/\s+/).forEach(function (t) {
    if (!t || STOP.has(t)) return;
    if (/^\d+$/.test(t)) { if (t.length >= 3 && t.length <= 6) out.add('#' + t); return; }
    if (t.length >= 2) out.add(t);
  });
  return out;
}
/** 0..1 — share of the shorter description's words found in the other. Used only to RANK proposals. */
function similarity(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let shared = 0; A.forEach(function (t) { if (B.has(t)) shared++; });
  return shared / Math.min(A.size, B.size);
}

const NEAR_SIM = 0.5;

function evaluateBatch(d, batchId) {
  const b = d.prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId);
  if (!b) return;
  const rows = d.prepare('SELECT * FROM staged_rows WHERE batch_id = ? ORDER BY line_no').all(batchId);
  const set = d.prepare('UPDATE staged_rows SET dup_status = ?, dup_target_id = ?, dup_evidence = ?, dup_decision = ? WHERE id = ?');
  if (!b.account_id) { rows.forEach(function (r) { set.run('new', null, null, null, r.id); }); return; }
  const claimed = new Set();
  const extSeen = {};
  const live = "s.reversed_at IS NULL";
  const candStmt = d.prepare(
    "SELECT t.id, t.posted_date, t.description, t.amount_cents FROM transactions t " +
    "WHERE t.account_id = ? AND t.amount_cents = ? AND t.status <> 'voided' AND t.posted_date BETWEEN ? AND ? " +
    "AND NOT EXISTS (SELECT 1 FROM transaction_sources ts JOIN source_transactions s ON s.id = ts.source_id WHERE ts.transaction_id = t.id AND s.document_id = ? AND " + live + ") " +
    "ORDER BY t.posted_date, t.id");
  const sourcesOf = d.prepare("SELECT s.external_id, s.external_scope, s.running_balance_cents, s.posted_date FROM transaction_sources ts JOIN source_transactions s ON s.id = ts.source_id WHERE ts.transaction_id = ? AND " + live);
  const byExt = d.prepare("SELECT ts.transaction_id AS tid FROM source_transactions s JOIN transaction_sources ts ON ts.source_id = s.id JOIN transactions t ON t.id = ts.transaction_id " +
    "WHERE s.account_id = ? AND s.external_scope = ? AND s.external_id = ? AND " + live + " AND t.status <> 'voided' AND s.document_id <> ? LIMIT 1");
  const scoped = !!(b.external_scope);

  const state = rows.map(function (r) { return { r: r, status: 'new', target: null, evidence: null }; });
  const usable = function (r) { return !r.excluded && !r.pending && r.amount_cents != null && r.posted_date; };

  // A. Bank ids, scoped to provider + institution + account.
  state.forEach(function (s) {
    const r = s.r; if (!usable(r) || !r.external_id || !scoped) return;
    const k = r.external_id;
    if (extSeen[k]) { s.status = 'possible'; s.evidence = 'The bank id ' + k + ' appears twice in this file (line ' + extSeen[k] + '). Same entry listed twice, or two entries?'; return; }
    extSeen[k] = r.line_no;
    const hit = byExt.get(b.account_id, b.external_scope, k, b.document_id);
    if (hit && !claimed.has(hit.tid)) { s.status = 'duplicate'; s.target = hit.tid; s.evidence = 'Same bank transaction id (' + k + ') from the same bank and account as an earlier import.'; claimed.add(hit.tid); }
  });

  function candidates(r, from, to) {
    return candStmt.all(b.account_id, r.amount_cents, from, to, b.document_id).filter(function (c) {
      if (claimed.has(c.id)) return false;
      if (r.external_id && scoped) {
        const differentId = sourcesOf.all(c.id).some(function (x) { return x.external_scope === b.external_scope && x.external_id && x.external_id !== r.external_id; });
        if (differentId) return false;   // the bank itself says these are different transactions
      }
      return true;
    });
  }

  // B. Same running ledger balance after the transaction (same date + amount).
  state.forEach(function (s) {
    const r = s.r; if (s.status !== 'new' || !usable(r) || r.running_balance_cents == null) return;
    const c = candidates(r, r.posted_date, r.posted_date).filter(function (x) {
      return sourcesOf.all(x.id).some(function (src) { return src.running_balance_cents != null && src.running_balance_cents === r.running_balance_cents && src.posted_date === r.posted_date; });
    })[0];
    if (c) { s.status = 'duplicate'; s.target = c.id; s.evidence = 'Same date and amount, and both sources show the same account balance after it.'; claimed.add(c.id); }
  });

  // Review: same date + amount, or same amount + similar description within 3 days.
  state.forEach(function (s) {
    const r = s.r; if (s.status !== 'new' || !usable(r)) return;
    const c = candidates(r, dates.addDays(r.posted_date, -3), dates.addDays(r.posted_date, 3))
      .map(function (x) { return { x: x, sim: similarity(r.description, x.description), gap: Math.abs(dates.diffDays(x.posted_date, r.posted_date)) }; })
      .filter(function (x) { return x.gap === 0 || x.sim >= NEAR_SIM; })
      .sort(function (a, b2) { return (a.gap - b2.gap) || (b2.sim - a.sim); })[0];
    if (c) {
      s.status = 'possible'; s.target = c.x.id; claimed.add(c.x.id);
      s.evidence = c.gap === 0
        ? (c.sim >= NEAR_SIM ? 'Same date, amount and a similar description as a transaction already imported from another file.' : 'Same date and amount as an existing transaction, but a different description.')
        : 'Same amount and a similar description as an existing transaction ' + c.gap + ' day' + (c.gap > 1 ? 's' : '') + ' apart (pending and posted dates can differ).';
    }
  });

  state.forEach(function (s) {
    const r = s.r;
    const keep = r.dup_decision && s.status === 'possible' && r.dup_target_id === s.target ? r.dup_decision : null;
    set.run(s.status, s.target, s.evidence, keep, r.id);
  });
}

module.exports = { evaluateBatch: evaluateBatch, similarity: similarity, tokens: tokens };
