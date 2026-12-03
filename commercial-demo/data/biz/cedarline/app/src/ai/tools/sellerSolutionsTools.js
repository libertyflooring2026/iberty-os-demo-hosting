'use strict';
/** $100 Down / Seller Solutions tools (read-only). The store already computes
 *  balances, totals, aging, averages and the receivables forecast — we just expose them. */
const down = require('../../downClients/downClientStore');
const date = require('./dateService');

function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }

function summary() {
  const d = down.list({});
  const s = d.summary || {};
  const f = d.forecast || {};
  return { content: {
    clients: s.clients, open: s.open, paid: s.paid,
    totalOutstanding: s.outstanding, totalCollected: s.collected, potentialTotal: s.potential,
    collectNowCount: s.collectNow, collectNowAmount: s.collectNowAmount,
    averageDaysToGetPaid: s.avgDaysToPay, averageDaysSample: s.avgDaysSample,
    listingsNeedingCheck: s.needsCheck,
    forecast: f.buckets ? { outstanding: f.outstanding, dueNow: (f.buckets[0] || {}).amount, next30: (f.buckets[1] || {}).amount, days31to60: (f.buckets[2] || {}).amount, days61to90: (f.buckets[3] || {}).amount, after90: (f.buckets[4] || {}).amount } : null,
  } };
}

function crow(c) {
  return { name: c.name, address: c.address || null, salesperson: c.salesperson || null,
    jobTotal: c.contractTotal, paid: c.paid, balance: c.balance, status: c.status,
    listingStatus: c.listingStatus, installDate: c.installDate,
    daysOutstanding: c.isPaid ? null : c.daysElapsed, paidInFull: c.isPaid ? c.paidInFullDate : null, daysToGetPaid: c.isPaid ? c.daysElapsed : null };
}

function search(input) {
  input = input || {};
  let list = down.list({ q: input.query || '', filter: input.filter || '' }).clients;
  const minD = parseInt(input.min_days_outstanding, 10);
  if (!isNaN(minD)) list = list.filter(function (c) { return !c.isPaid && (c.daysOutstanding != null ? c.daysOutstanding >= minD : (c.daysElapsed || 0) >= minD); });
  if (input.paid_period) { const p = date.resolvePeriod(input.paid_period); list = list.filter(function (c) { return c.isPaid && date.inRange(c.paidInFullDate, p.start, p.end); }); }
  if (input.sort === 'balance') list.sort(function (a, b) { return b.balance - a.balance; });
  else if (input.sort === 'days') list.sort(function (a, b) { return (b.daysElapsed || 0) - (a.daysElapsed || 0); });
  const limit = Math.min(Math.max(parseInt(input.limit, 10) || 25, 1), 100);
  return { content: { count: list.length, showing: Math.min(list.length, limit), clients: list.slice(0, limit).map(crow) } };
}

function get(input) {
  input = input || {};
  const all = down.list({}).clients;
  const n = norm(input.name);
  if (!n) return { content: { found: false, note: 'Provide a client name.' } };
  const exact = all.filter(function (c) { return norm(c.name) === n; });
  const partial = all.filter(function (c) { return norm(c.name).indexOf(n) >= 0; });
  const pick = (exact.length === 1 ? exact : (partial.length === 1 ? partial : null));
  if (!pick) {
    const ms = (exact.length ? exact : partial).slice(0, 10).map(crow);
    if (ms.length) return { content: { multiple: true, matches: ms } };
    return { content: { found: false, note: 'No matching $100 Down client found.' } };
  }
  const c = pick[0];
  return { content: Object.assign({ found: true }, crow(c), {
    phone: c.phone || null, email: c.email || null,
    payments: (c.payments || []).map(function (p) { return { amount: p.amount, date: date.toYMD(p.date), note: p.note || null }; }),
    recentActivity: (c.activities || []).slice(-10).reverse().map(function (a) { return { type: a.type, date: date.toYMD(a.createdAt), by: a.createdBy || null, note: a.content || '' }; }),
  }) };
}

const SRC = 'SELLER SOLUTIONS';
exports.tools = [
  { name: 'seller_solutions_summary', source: SRC,
    description: 'Financial summary of the $100 Down / Seller Solutions program: total outstanding (money owed), total collected, potential total, how many clients, open vs paid, "Collect Now" count/amount (homes already sold), average days to get paid, and a receivables forecast (due now / next 30 / 31-60 / 61-90 / after 90 days). Use for "how much is outstanding", "how much have we collected", "average time to get paid".',
    input_schema: { type: 'object', properties: {} }, handler: function () { return summary(); } },
  { name: 'seller_solutions_search', source: SRC,
    description: 'Find $100 Down clients. query = name/address/phone/salesperson text. filter = "open" (still owe), "paid", "collect" (home sold, collect now), "check" (listing needs checking). min_days_outstanding = only clients outstanding at least N days (e.g. 30/60/90). paid_period = clients paid in a period (this_month, last_month, etc.). sort = "balance" (largest owed first) or "days" (longest outstanding first). Use for "who owes the most", "who is over 60 days", "which clients still owe", "who was paid this month".',
    input_schema: { type: 'object', properties: {
      query: { type: 'string' }, filter: { type: 'string', enum: ['open', 'paid', 'collect', 'check'] },
      min_days_outstanding: { type: 'integer' }, paid_period: { type: 'string' },
      sort: { type: 'string', enum: ['balance', 'days'] }, limit: { type: 'integer' } } },
    handler: function (i) { return search(i); } },
  { name: 'seller_solutions_get', source: SRC,
    description: 'Get one $100 Down client\'s details by name: job total, paid, balance, status, install date, days outstanding (or days it took to get paid), listing status, payment history and notes.',
    input_schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    handler: function (i) { return get(i); } },
];
