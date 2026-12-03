'use strict';
/**
 * Undoing a wrong match. When two source records were linked to one transaction but are really two
 * different transactions, Marcus splits one source record off: it becomes its own transaction again.
 * Nothing is deleted — both source records stay exactly as imported, and match_events keeps the full
 * history (created → matched → split off), visible on the transaction's evidence list.
 */
const db = require('./db');
const audit = require('./audit');

function fail(code, message, status) { const e = new Error(message); e.code = code; e.status = status || 400; e.friendly = message; return e; }

function unmatch(actor, sourceId, reason) {
  reason = String(reason || '').trim();
  if (reason.length < 5) throw fail('reason_required', 'Say why these are different transactions.');
  return db.tx(function (d) {
    const s = d.prepare('SELECT s.*, ts.transaction_id, ts.match_type FROM source_transactions s JOIN transaction_sources ts ON ts.source_id = s.id WHERE s.id = ?').get(String(sourceId));
    if (!s) throw fail('not_found', 'That source record was not found.', 404);
    if (s.reversed_at) throw fail('reversed', 'That record’s import was reversed.', 409);
    const t = d.prepare('SELECT * FROM transactions WHERE id = ?').get(s.transaction_id);
    if (t.status === 'reconciled') throw fail('reconciled', 'This transaction is reconciled. Reopen the reconciliation first.', 409);
    const live = d.prepare('SELECT COUNT(*) AS n FROM transaction_sources ts JOIN source_transactions x ON x.id = ts.source_id WHERE ts.transaction_id = ? AND x.reversed_at IS NULL').get(t.id).n;
    if (live < 2) throw fail('only_source', 'This is the only record for the transaction, so there is nothing to separate.', 409);
    const ts = db.nowISO(), nid = db.id('txn');
    d.prepare("INSERT INTO transactions (id, account_id, posted_date, description, amount_cents, state, status, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'actual', 'reviewed', 'unclassified', ?, ?)")
      .run(nid, s.account_id, s.posted_date, s.description, s.amount_cents, ts, ts);
    d.prepare("UPDATE transaction_sources SET transaction_id = ?, match_type = 'created', evidence = ? WHERE source_id = ?").run(nid, 'Separated by ' + actor + ': ' + reason.slice(0, 300), s.id);
    d.prepare('INSERT INTO match_events (id, source_id, from_transaction_id, to_transaction_id, action, reason, at, actor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(db.id('mev'), s.id, t.id, nid, 'unmatched', reason.slice(0, 300), ts, actor);
    d.prepare('UPDATE transactions SET version = version + 1, updated_at = ? WHERE id = ?').run(ts, t.id);
    // The remaining transaction keeps its own evidence; its description is left as it was.
    audit.record(actor, 'match_undone', 'transaction', t.id, { sourceRecord: s.id, previousMatch: s.match_type, newTransaction: nid, reason: reason });
    return { transactionId: t.id, newTransactionId: nid };
  });
}

function history(transactionId) {
  return db.all('SELECT e.* FROM match_events e WHERE e.from_transaction_id = ? OR e.to_transaction_id = ? ORDER BY e.at, e.id', [transactionId, transactionId])
    .map(function (e) { return { sourceId: e.source_id, from: e.from_transaction_id, to: e.to_transaction_id, action: e.action, reason: e.reason, at: e.at, actor: e.actor }; });
}

module.exports = { unmatch: unmatch, history: history };
