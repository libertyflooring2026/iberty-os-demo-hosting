'use strict';
/**
 * Sample Checkout tools (read-only) for Liberty AI, over the shared
 * `sampleCheckouts` collection. One record per physical sample that left our
 * possession. The backend derives "overdue" and "days out" — they are never
 * stored (a due date in the past with no return = overdue).
 *
 *   checkout = { checkoutId, clientId, clientName, manufacturer, collection,
 *                color, sampleType, source, checkedOutAt, expectedReturnAt,
 *                returnedAt, status, notes, checkedOutBy, sampleId,
 *                createdAt, updatedAt }
 *   status (stored) = 'checked_out' | 'returned' | 'lost'
 *   status (derived view) = 'overdue' = checked_out past its due date
 */
const sync = require('../../data/syncStore');
const date = require('./dateService');

function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
function rows() { return sync.liveRecords('sampleCheckouts'); }
function sampleLabel(s) { return [s.manufacturer, s.collection, s.color].filter(Boolean).join(' ').trim() || '(sample)'; }

function isActive(s) { return (s.status || 'checked_out') === 'checked_out'; }
function isOverdue(s) {
  if (!isActive(s) || s.returnedAt) return false;
  var due = s.expectedReturnAt ? date.toYMD(s.expectedReturnAt) : null;
  return !!(due && due < date.todayYMD());
}
function daysOut(s) {
  var start = date.toYMD(s.checkedOutAt); if (!start) return null;
  var end = isActive(s) ? date.todayYMD() : (date.toYMD(s.returnedAt) || date.todayYMD());
  return date.daysBetweenYMD(start, end);
}
// Human-facing status for one sample.
function viewStatus(s) {
  var st = s.status || 'checked_out';
  if (st === 'returned') return 'Returned';
  if (st === 'lost') return 'Lost / Not Returned';
  return isOverdue(s) ? 'Overdue' : 'Checked Out';
}
function srow(s) {
  return {
    client: s.clientName || null,
    sample: sampleLabel(s),
    manufacturer: s.manufacturer || null,
    collection: s.collection || null,
    color: s.color || null,
    type: s.sampleType || null,
    source: s.source || null,
    checkedOut: date.toYMD(s.checkedOutAt),
    expectedReturn: s.expectedReturnAt ? date.toYMD(s.expectedReturnAt) : null,
    returned: s.returnedAt ? date.toYMD(s.returnedAt) : null,
    daysOut: daysOut(s),
    status: viewStatus(s),
  };
}

function summary() {
  var all = rows();
  var out = all.filter(isActive);
  var overdue = out.filter(isOverdue);
  var thisMonth = date.resolvePeriod('this_month');
  var returnedThisMonth = all.filter(function (s) { return s.returnedAt && date.inRange(s.returnedAt, thisMonth.start, thisMonth.end); }).length;
  // oldest sample still out (largest daysOut)
  var oldest = null;
  out.forEach(function (s) { var d = daysOut(s); if (d != null && (!oldest || d > oldest.days)) oldest = { client: s.clientName || null, sample: sampleLabel(s), days: d }; });
  return { content: {
    currentlyCheckedOut: out.length,
    overdue: overdue.length,
    returnedThisMonth: returnedThisMonth,
    totalOutstanding: out.length,
    oldestOutstanding: oldest,
  } };
}

function search(input) {
  input = input || {};
  var list = rows();
  var filter = norm(input.status || input.filter);
  if (filter === 'checked_out' || filter === 'out' || filter === 'active') list = list.filter(isActive);
  else if (filter === 'overdue') list = list.filter(isOverdue);
  else if (filter === 'returned') list = list.filter(function (s) { return (s.status || '') === 'returned'; });
  else if (filter === 'lost') list = list.filter(function (s) { return (s.status || '') === 'lost'; });
  else list = list.filter(isActive); // default view = still out

  var q = norm(input.query);
  if (q) list = list.filter(function (s) { return [s.clientName, s.manufacturer, s.collection, s.color].map(norm).join(' ').indexOf(q) >= 0; });
  if (input.client) { var cn = norm(input.client); list = list.filter(function (s) { return norm(s.clientName).indexOf(cn) >= 0; }); }
  if (input.source) { var sc = norm(input.source); list = list.filter(function (s) { return norm(s.source).indexOf(sc) >= 0; }); }
  if (input.min_days_out != null && input.min_days_out !== '') { var md = parseInt(input.min_days_out, 10) || 0; list = list.filter(function (s) { var d = daysOut(s); return d != null && d >= md; }); }
  // due within a named period (e.g. this_week) — only meaningful for samples still out with a due date
  if (input.due_period) { var p = date.resolvePeriod(input.due_period); list = list.filter(function (s) { return isActive(s) && s.expectedReturnAt && date.inRange(s.expectedReturnAt, p.start, p.end); }); }

  list.sort(function (a, b) { return (daysOut(b) || 0) - (daysOut(a) || 0); });
  var limit = Math.min(Math.max(parseInt(input.limit, 10) || 50, 1), 200);
  return { content: { count: list.length, showing: Math.min(list.length, limit), samples: list.slice(0, limit).map(srow) } };
}

function get(input) {
  input = input || {};
  var n = norm(input.client || input.name);
  if (!n) return { content: { found: false, note: 'Provide a client name.' } };
  var mine = rows().filter(function (s) { return norm(s.clientName).indexOf(n) >= 0; });
  if (!mine.length) return { content: { found: false, client: input.client || input.name, note: 'No sample checkouts found for that client.' } };
  var active = mine.filter(isActive);
  var returned = mine.filter(function (s) { return !isActive(s); });
  return { content: {
    found: true,
    activeCount: active.length,
    active: active.map(srow),
    returnedCount: returned.length,
    returned: returned.slice(0, 20).map(srow),
  } };
}

var SRC = 'SAMPLE CHECKOUT';
exports.tools = [
  { name: 'samples_summary', source: SRC,
    description: 'Totals for sample checkouts: how many samples are currently checked out, how many are overdue (past their expected return date and not returned), how many were returned this month, and the oldest sample still out. Use for "how many samples are out", "what\'s overdue".',
    input_schema: { type: 'object', properties: {} }, handler: function () { return summary(); } },
  { name: 'samples_search', source: SRC,
    description: 'Find sample checkouts. status = checked_out (default, still out), overdue, returned, or lost. query = client/manufacturer/collection/color text. client = a client name. source = where it came from (Showroom, etc.). min_days_out = only samples out at least this many days (e.g. 14 for "more than two weeks"). due_period = samples due back in a period (this_week, next_week). Use for "what samples are overdue", "who has had a sample more than two weeks", "which samples need to be returned this week".',
    input_schema: { type: 'object', properties: { status: { type: 'string' }, query: { type: 'string' }, client: { type: 'string' }, source: { type: 'string' }, min_days_out: { type: 'integer' }, due_period: { type: 'string' }, limit: { type: 'integer' } } },
    handler: function (i) { return search(i); } },
  { name: 'samples_get', source: SRC,
    description: 'List the samples a specific client currently has out (and recently returned), by client name. Use for "does Sarah Johnson have any samples", "what sample does John Smith have".',
    input_schema: { type: 'object', properties: { client: { type: 'string' } }, required: ['client'] },
    handler: function (i) { return get(i); } },
];
