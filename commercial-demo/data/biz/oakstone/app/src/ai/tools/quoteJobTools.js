'use strict';
/** Quotes & Jobs tools (read-only) over the shared quotes/jobs collections. */
const sync = require('../../data/syncStore');
const date = require('./dateService');

const OPEN = ['DRAFT', 'SENT', 'OPEN', 'FOLLOW_UP'];
function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
function quotes() { return sync.liveRecords('quotes'); }
function jobs() { return sync.liveRecords('jobs'); }
function money(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function qClient(q) { var s = q.clientSnapshot || {}; return ((s.firstName || '') + ' ' + (s.lastName || '')).trim() || null; }
function qDate(q) { return date.toYMD(q.quoteDate || q.createdAt); }
function isConverted(q) { return q.status === 'CONVERTED_TO_JOB' || !!q.convertedJobId; }

function summary(input) {
  input = input || {};
  const all = quotes();
  const p = input.period ? date.resolvePeriod(input.period) : { start: null, end: null, label: 'all time' };
  const byStatus = {};
  let openCount = 0, followUp = 0, quotedTotal = 0, soldTotal = 0, openValue = 0;
  all.forEach(function (q) {
    byStatus[q.status] = (byStatus[q.status] || 0) + 1;
    if (OPEN.indexOf(q.status) >= 0) { openCount++; openValue += Number(q.quoteTotal) || 0; }
    if (q.status === 'FOLLOW_UP') followUp++;
    if (date.inRange(q.quoteDate || q.createdAt, p.start, p.end)) quotedTotal += Number(q.quoteTotal) || 0;
    if (isConverted(q) && date.inRange(q.updatedAt || q.quoteDate || q.createdAt, p.start, p.end)) soldTotal += Number(q.quoteTotal) || 0;
  });
  return { content: { period: p.label, totalQuotes: all.length, openQuotes: openCount, openQuoteValue: money(openValue),
    needFollowUp: followUp, quotedInPeriod: money(quotedTotal), soldInPeriod: money(soldTotal),
    jobsTotal: jobs().length, byStatus: byStatus } };
}

function search(input) {
  input = input || {};
  let list = quotes();
  if (input.open_only) list = list.filter(function (q) { return OPEN.indexOf(q.status) >= 0; });
  if (input.status) { const st = String(input.status).toUpperCase(); list = list.filter(function (q) { return (q.status || '').toUpperCase() === st; }); }
  if (input.need_follow_up) list = list.filter(function (q) { return q.status === 'FOLLOW_UP' || q.status === 'SENT'; });
  const minT = parseFloat(input.min_total); if (!isNaN(minT)) list = list.filter(function (q) { return (Number(q.quoteTotal) || 0) >= minT; });
  if (input.period) { const p = date.resolvePeriod(input.period); list = list.filter(function (q) { return date.inRange(q.quoteDate || q.createdAt, p.start, p.end); }); }
  if (input.sort === 'total') list.sort(function (a, b) { return (Number(b.quoteTotal) || 0) - (Number(a.quoteTotal) || 0); });
  else list.sort(function (a, b) { return new Date(b.quoteDate || b.createdAt) - new Date(a.quoteDate || a.createdAt); });
  const limit = Math.min(Math.max(parseInt(input.limit, 10) || 25, 1), 100);
  return { content: { count: list.length, showing: Math.min(list.length, limit), quotes: list.slice(0, limit).map(function (q) {
    return { quoteNo: q.quoteNo, client: qClient(q), total: money(q.quoteTotal), status: q.status, date: qDate(q), salesperson: q.salesperson || null, converted: isConverted(q) };
  }) } };
}

const SRC = 'QUOTE DATABASE';
exports.tools = [
  { name: 'quotes_summary', source: SRC,
    description: 'Sales/quote summary: total quotes, open quotes and their value, how many need follow-up, dollars quoted in a period, and dollars sold (converted to jobs) in a period. Pass period (this_month, last_month, etc.). Use for "how many quotes are open", "how much have we quoted/sold this month".',
    input_schema: { type: 'object', properties: { period: { type: 'string' } } }, handler: function (i) { return summary(i); } },
  { name: 'quotes_search', source: SRC,
    description: 'Find quotes. open_only = true for open quotes only. status = exact status (DRAFT, SENT, OPEN, FOLLOW_UP, ACCEPTED, DECLINED, CONVERTED_TO_JOB). need_follow_up = true for quotes awaiting follow-up. min_total = minimum dollar amount. period = created within. sort = "total" (largest first) or recent. Use for "show our largest open quotes", "which quotes need follow-up".',
    input_schema: { type: 'object', properties: { open_only: { type: 'boolean' }, status: { type: 'string' }, need_follow_up: { type: 'boolean' }, min_total: { type: 'number' }, period: { type: 'string' }, sort: { type: 'string', enum: ['total', 'recent'] }, limit: { type: 'integer' } } },
    handler: function (i) { return search(i); } },
];
