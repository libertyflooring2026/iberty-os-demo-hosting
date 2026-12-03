'use strict';
/**
 * Money moved between Oak & Stone's own accounts (checking → savings, checking → credit card payment) is not
 * income or spending. Matching pairs are SUGGESTED (same amount in opposite directions, two different
 * Oak & Stone accounts, within 3 days, exactly one candidate on each side); nothing changes until Dana
 * confirms. A one-sided payment (to a card whose statements aren't imported yet) can be marked by hand.
 * Confirmed transfers and card payments are left out of money-in / money-out totals.
 */
const db = require('./db');
const dates = require('./parsers/dates');
const audit = require('./audit');

const KINDS = { transfer: 'Transfer between own accounts', card_payment: 'Credit card / credit line payment', unclassified: 'Not classified' };
const EXCLUDED_FROM_ACTIVITY = ['transfer', 'card_payment'];
function fail(code, message, status) { const e = new Error(message || code); e.code = code; e.status = status || 400; e.friendly = message; return e; }

function busy(d, tid) { return !!d.prepare("SELECT 1 AS x FROM classifications WHERE transaction_id = ? AND status IN ('suggested','approved') LIMIT 1").get(tid); }

/** Create suggestions for unmatched pairs. Runs inside the caller's transaction (or its own). */
function suggest(d) {
  d = d || db.get();
  return db.tx(function () {
    const outs = d.prepare("SELECT t.*, a.type AS atype FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.status <> 'voided' AND t.kind = 'unclassified' AND t.amount_cents < 0 AND t.state = 'actual'").all();
    const findIn = d.prepare("SELECT t.*, a.type AS atype FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.status <> 'voided' AND t.kind = 'unclassified' AND t.state = 'actual' AND t.account_id <> ? AND t.amount_cents = ? AND t.posted_date BETWEEN ? AND ?");
    const ins = d.prepare("INSERT INTO classifications (id, transaction_id, kind, group_id, status, basis, created_at) VALUES (?, ?, ?, ?, 'suggested', ?, ?)");
    let n = 0;
    outs.forEach(function (o) {
      if (busy(d, o.id)) return;
      const c = findIn.all(o.account_id, -o.amount_cents, dates.addDays(o.posted_date, -3), dates.addDays(o.posted_date, 3)).filter(function (x) { return !busy(d, x.id); });
      if (c.length !== 1) return;
      const i = c[0];
      // ...and the other side must have only this one match too.
      const back = d.prepare("SELECT COUNT(*) AS n FROM transactions WHERE status <> 'voided' AND kind = 'unclassified' AND account_id <> ? AND amount_cents = ? AND posted_date BETWEEN ? AND ?").get(i.account_id, o.amount_cents, dates.addDays(i.posted_date, -3), dates.addDays(i.posted_date, 3)).n;
      if (back !== 1) return;
      const kind = ['credit_card', 'line_of_credit', 'loan'].indexOf(i.atype) >= 0 ? 'card_payment' : 'transfer';
      const g = db.id('grp'), ts = db.nowISO();
      const basis = 'Same amount leaving one account and arriving in another ' + (o.posted_date === i.posted_date ? 'on the same day' : 'within ' + Math.abs(dates.diffDays(o.posted_date, i.posted_date)) + ' day(s)') + '.';
      ins.run(db.id('cls'), o.id, kind, g, basis, ts); ins.run(db.id('cls'), i.id, kind, g, basis, ts);
      n++;
    });
    return n;
  });
}

function suggestions() {
  const rows = db.all("SELECT c.group_id, c.kind, c.basis, t.id AS tid, t.account_id, t.posted_date, t.description, t.amount_cents, a.name AS account_name FROM classifications c JOIN transactions t ON t.id = c.transaction_id JOIN accounts a ON a.id = t.account_id WHERE c.status = 'suggested' ORDER BY c.group_id, t.amount_cents");
  const g = {};
  rows.forEach(function (r) { (g[r.group_id] = g[r.group_id] || { groupId: r.group_id, kind: r.kind, label: KINDS[r.kind], basis: r.basis, sides: [] }).sides.push({ transactionId: r.tid, accountId: r.account_id, accountName: r.account_name, postedDate: r.posted_date, description: r.description, amountCents: r.amount_cents }); });
  return Object.keys(g).map(function (k) { return g[k]; });
}

function decideGroup(actor, groupId, accept) {
  return db.tx(function (d) {
    const cs = d.prepare("SELECT * FROM classifications WHERE group_id = ? AND status = 'suggested'").all(groupId);
    if (!cs.length) throw fail('not_found', 'That suggestion was already decided or no longer exists.', 404);
    const ts = db.nowISO();
    cs.forEach(function (c) {
      d.prepare('UPDATE classifications SET status = ?, decided_at = ?, decided_by = ? WHERE id = ?').run(accept ? 'approved' : 'rejected', ts, actor, c.id);
      if (accept) d.prepare('UPDATE transactions SET kind = ?, transfer_group = ?, status = CASE WHEN status = \'imported\' THEN \'reviewed\' ELSE status END, version = version + 1, updated_at = ? WHERE id = ?').run(c.kind, groupId, ts, c.transaction_id);
    });
    audit.record(actor, accept ? 'transfer_confirmed' : 'transfer_rejected', 'transfer_group', groupId, { kind: cs[0].kind, transactions: cs.map(function (c) { return c.transaction_id; }) });
    return { ok: true };
  });
}

/** Mark ONE transaction by hand (e.g. a card payment whose card statements aren't imported). */
function classify(actor, tid, kind, reason) {
  if (!KINDS[kind]) throw fail('bad_kind', 'Unknown classification.');
  return db.tx(function (d) {
    const t = d.prepare('SELECT * FROM transactions WHERE id = ?').get(tid);
    if (!t) throw fail('not_found', 'Transaction not found.', 404);
    if (t.status === 'voided') throw fail('voided', 'This transaction was voided.', 409);
    const ts = db.nowISO();
    d.prepare("UPDATE classifications SET status = 'superseded', decided_at = ?, decided_by = ? WHERE transaction_id = ? AND status IN ('suggested','approved')").run(ts, actor, tid);
    if (kind !== 'unclassified') d.prepare("INSERT INTO classifications (id, transaction_id, kind, status, basis, created_at, decided_at, decided_by) VALUES (?, ?, ?, 'approved', ?, ?, ?, ?)").run(db.id('cls'), tid, kind, 'Marked by hand' + (reason ? ': ' + String(reason).slice(0, 200) : ''), ts, ts, actor);
    d.prepare('UPDATE transactions SET kind = ?, transfer_group = CASE WHEN ? = \'unclassified\' THEN NULL ELSE transfer_group END, version = version + 1, updated_at = ? WHERE id = ?').run(kind, kind, ts, tid);
    audit.record(actor, 'transaction_classified', 'transaction', tid, { before: t.kind, after: kind, reason: reason || null });
    return { ok: true };
  });
}

module.exports = { suggest: suggest, suggestions: suggestions, decideGroup: decideGroup, classify: classify, KINDS: KINDS, EXCLUDED_FROM_ACTIVITY: EXCLUDED_FROM_ACTIVITY };
