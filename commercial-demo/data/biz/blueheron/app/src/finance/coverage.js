'use strict';
/**
 * Account-by-month coverage. Four different things are kept apart, because each proves something different:
 *   statement present   — a statement for the days was uploaded (it may still be awaiting review)
 *   balance validated   — an APPROVED statement whose rows add up exactly from its beginning to its ending balance
 *   review approved     — Marcus approved the rows after comparing them with the original
 *   reconciled          — tied out against the books (QuickBooks, Phase 2). Nothing in Phase 1 is reconciled.
 * A balanced statement does NOT prove every row is right (two misreads can cancel out) — which is why approval
 * also requires Marcus's review, and why "validated" is never called "reconciled".
 *
 * Month status, judged day by day (a month is only as good as its weakest day):
 *   validated              every day is covered by approved statements whose balances validated
 *   exception              an approved statement covering the month has an unresolved exception (written reason, never cleared automatically)
 *   statement_unvalidated  every day is covered by approved statements, but some have no balances to check
 *   transactions_only      every day has approved transactions, but not all from statements
 *   partial                some days covered
 *   missing                nothing approved for the month
 *   before_records         before the account's opening balance / first record
 * Flags: awaitingReview (a statement for the month is uploaded but not approved), overlap, discontinuities.
 */
const db = require('./db');
const dates = require('./parsers/dates');
const money = require('./money');

function forAccount(a, today) {
  today = today || dates.today();
  const periods = db.all("SELECT * FROM statement_periods WHERE account_id = ? AND status = 'active' ORDER BY period_start, period_end", [a.id]);
  // Approved imports without a statement period still contribute transaction coverage (their date range).
  const loose = db.all("SELECT b.id, MIN(s.posted_date) AS s, MAX(s.posted_date) AS e FROM import_batches b JOIN source_transactions s ON s.batch_id = b.id WHERE b.account_id = ? AND b.status = 'approved' AND s.reversed_at IS NULL AND NOT EXISTS (SELECT 1 FROM statement_periods p WHERE p.batch_id = b.id AND p.status = 'active') GROUP BY b.id", [a.id]);
  const waiting = db.all("SELECT period_start AS s, period_end AS e FROM import_batches WHERE account_id = ? AND status IN ('preview','needs_ocr','queued','extracting') AND period_start IS NOT NULL AND period_end IS NOT NULL", [a.id]);
  const ranges = periods.map(function (p) { return { start: p.period_start, end: p.period_end, statement: true, validation: p.validation, doc: p.document_id, period: p }; })
    .concat(loose.filter(function (l) { return l.s && l.e; }).map(function (l) { return { start: l.s, end: l.e, statement: false, validation: 'transactions', doc: 'batch:' + l.id }; }));
  const starts = ranges.map(function (r) { return r.start; }).concat(a.opening_balance_date ? [a.opening_balance_date] : []).sort();
  if (!starts.length) return { accountId: a.id, months: [], discontinuities: [], exceptions: [], firstRecord: null, note: waiting.length ? 'Statements are uploaded but none is approved yet.' : 'No statements approved yet.' };
  const first = starts[0];
  const lastEnd = ranges.map(function (r) { return r.end; }).sort().pop() || first;
  const endMonth = a.status === 'closed' ? dates.monthOf(lastEnd) : dates.monthOf(today > lastEnd ? today : lastEnd);
  const months = [];
  for (let m = dates.monthOf(first); m <= endMonth; m = dates.nextMonth(m)) {
    const ms = dates.monthStart(m), me0 = dates.monthEnd(m), me = me0 > today && ms <= today ? today : me0;
    const days = dates.diffDays(ms, me) + 1;
    let any = 0, stmt = 0, valid = 0, overlap = 0, exc = false, awaiting = false; const docs = new Set();
    for (let i = 0; i < days; i++) {
      const day = dates.addDays(ms, i);
      const hit = ranges.filter(function (r) { return r.start <= day && r.end >= day; });
      if (hit.length) any++;
      if (hit.some(function (r) { return r.statement; })) stmt++;
      if (hit.some(function (r) { return r.validation === 'validated'; })) valid++;
      if (hit.some(function (r) { return r.validation === 'exception'; })) exc = true;
      if (new Set(hit.filter(function (r) { return r.statement; }).map(function (r) { return r.doc; })).size > 1) overlap++;
      if (waiting.some(function (w) { return w.s <= day && w.e >= day; })) awaiting = true;
      hit.forEach(function (r) { docs.add(r.doc); });
    }
    const before = a.opening_balance_date && me < a.opening_balance_date;
    let status = before && !any ? 'before_records'
      : exc ? 'exception'
      : valid === days ? 'validated'
      : stmt === days ? 'statement_unvalidated'
      : any === days ? 'transactions_only'
      : any ? 'partial' : 'missing';
    if (ms > today) status = 'future';
    months.push({ month: m, status: status, days: days, daysCovered: any, daysWithStatement: stmt, daysValidated: valid, overlapDays: overlap, awaitingReview: awaiting, sources: docs.size, reconciled: false });
  }
  const disc = [];
  const liability = a.type === 'credit_card' || a.type === 'line_of_credit' || a.type === 'loan';
  const covered = function (day) { return ranges.some(function (r) { return r.start <= day && r.end >= day; }); };
  // Gaps: days between the first and last record that NOTHING covers.
  if (ranges.length) {
    const lo = ranges.map(function (r) { return r.start; }).sort()[0], hi = ranges.map(function (r) { return r.end; }).sort().pop();
    let gs = null;
    for (let day = lo; day <= hi; day = dates.addDays(day, 1)) {
      if (!covered(day)) { if (!gs) gs = day; }
      else if (gs) { const ge = dates.addDays(day, -1); disc.push({ type: 'gap', from: gs, to: ge, days: dates.diffDays(gs, ge) + 1, message: 'Nothing is imported for ' + gs + (ge !== gs ? ' to ' + ge : '') + '.' }); gs = null; }
    }
  }
  // Overlaps between statements (different documents).
  for (let i = 1; i < periods.length; i++) {
    const p = periods[i - 1], n = periods[i];
    if (n.period_start <= p.period_end && n.document_id !== p.document_id) {
      const to = p.period_end < n.period_end ? p.period_end : n.period_end;
      disc.push({ type: 'overlap', from: n.period_start, to: to, days: dates.diffDays(n.period_start, to) + 1, message: 'Two statements overlap from ' + n.period_start + ' to ' + to + '. Duplicates were checked during import.' });
    }
  }
  // Balance continuity: each statement's beginning balance must equal the last known ending balance carried
  // forward through any transactions imported in between (e.g. from a CSV that covers the days in between).
  let last = null;
  periods.forEach(function (n) {
    if (last && n.opening_cents != null && n.period_start > last.period_end) {
      const between = db.one("SELECT COALESCE(SUM(amount_cents), 0) AS s FROM transactions WHERE account_id = ? AND status <> 'voided' AND state = 'actual' AND posted_date > ? AND posted_date < ?", [a.id, last.period_end, n.period_start]).s;
      const expected = liability ? last.closing_cents - between : last.closing_cents + between;
      if (expected !== n.opening_cents) {
        disc.push({ type: 'balance', at: n.period_start, previousClosingCents: last.closing_cents, activityBetweenCents: between, expectedOpeningCents: expected, nextOpeningCents: n.opening_cents, differenceCents: n.opening_cents - expected,
          message: 'Statement starting ' + n.period_start + ' begins at ' + money.format(n.opening_cents) + ', but the previous ending balance ' + money.format(last.closing_cents) + ' (on ' + last.period_end + ')' + (between ? ' plus ' + money.format(between) + ' of activity in between' : '') + ' gives ' + money.format(expected) + ' — a difference of ' + money.format(n.opening_cents - expected) + '.' });
      }
    }
    if (n.closing_cents != null && (!last || n.period_end >= last.period_end)) last = n;
  });
  if (a.opening_balance_cents != null && periods.length && periods[0].opening_cents != null && a.opening_balance_date === periods[0].period_start && a.opening_balance_cents !== periods[0].opening_cents) {
    disc.push({ type: 'opening', at: a.opening_balance_date, differenceCents: periods[0].opening_cents - a.opening_balance_cents, message: 'The account’s opening balance does not match the first statement’s beginning balance.' });
  }
  const counts = {}; months.forEach(function (m) { counts[m.status] = (counts[m.status] || 0) + 1; });
  const exceptions = periods.filter(function (p) { return p.validation === 'exception'; }).map(function (p) { return { periodStart: p.period_start, periodEnd: p.period_end, batchId: p.batch_id, differenceCents: p.difference_cents, reason: p.exception_reason, resolved: false }; });
  return { accountId: a.id, firstRecord: first, months: months, discontinuities: disc, exceptions: exceptions, counts: counts,
    openingBalance: a.opening_balance_cents == null ? null : { cents: a.opening_balance_cents, date: a.opening_balance_date, status: a.opening_balance_status } };
}

function all(today) {
  return db.all('SELECT * FROM accounts ORDER BY status, name').map(function (a) { return Object.assign({ name: a.name, type: a.type, accountStatus: a.status }, forAccount(a, today)); });
}

module.exports = { forAccount: forAccount, all: all };
