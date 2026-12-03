'use strict';
/** Client database tools (read-only) over the shared clients collection. */
const sync = require('../../data/syncStore');
const date = require('./dateService');

function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
function fullName(c) { return ((c.firstName || '') + ' ' + (c.lastName || '')).trim() || '(no name)'; }
function clients() { return sync.liveRecords('clients'); }
function crow(c) {
  return { name: fullName(c), phone: c.phone || null, email: c.email || null, address: c.propertyAddress || null,
    salesperson: c.assignedSalesperson || null, added: date.toYMD(c.createdAt),
    referralType: c.referralType || null, referredBy: c.referralSourceName || null };
}

function summary(input) {
  input = input || {};
  const all = clients();
  let addedCount = null, label = null;
  if (input.added_period) { const p = date.resolvePeriod(input.added_period); label = p.label; addedCount = all.filter(function (c) { return date.inRange(c.createdAt, p.start, p.end); }).length; }
  let newest = null;
  all.forEach(function (c) { if (!newest || new Date(c.createdAt) > new Date(newest.createdAt)) newest = c; });
  return { content: { total: all.length, addedInPeriod: addedCount, period: label,
    lastNewClient: newest ? { name: fullName(newest), added: date.toYMD(newest.createdAt) } : null } };
}

function search(input) {
  input = input || {};
  let list = clients();
  const q = norm(input.query);
  if (q) list = list.filter(function (c) { return [fullName(c), c.phone, c.email, c.propertyAddress, c.assignedSalesperson].map(norm).join(' ').indexOf(q) >= 0; });
  if (input.salesperson) { const sp = norm(input.salesperson); list = list.filter(function (c) { return norm(c.assignedSalesperson).indexOf(sp) >= 0; }); }
  if (input.referred_by) { const rb = norm(input.referred_by); list = list.filter(function (c) { return norm(c.referralSourceName).indexOf(rb) >= 0; }); }
  if (input.added_period) { const p = date.resolvePeriod(input.added_period); list = list.filter(function (c) { return date.inRange(c.createdAt, p.start, p.end); }); }
  list.sort(function (a, b) { return new Date(b.createdAt) - new Date(a.createdAt); });
  const limit = Math.min(Math.max(parseInt(input.limit, 10) || 25, 1), 100);
  return { content: { count: list.length, showing: Math.min(list.length, limit), clients: list.slice(0, limit).map(crow) } };
}

function get(input) {
  input = input || {};
  const n = norm(input.name);
  if (!n) return { content: { found: false, note: 'Provide a client name.' } };
  const all = clients();
  const exact = all.filter(function (c) { return norm(fullName(c)) === n; });
  const partial = all.filter(function (c) { return norm(fullName(c)).indexOf(n) >= 0; });
  const pick = exact.length === 1 ? exact[0] : (partial.length === 1 ? partial[0] : null);
  if (!pick) { const ms = (exact.length ? exact : partial).slice(0, 10).map(crow); if (ms.length) return { content: { multiple: true, matches: ms } }; return { content: { found: false, note: 'No matching client found.' } }; }
  const out = Object.assign({ found: true }, crow(pick), {
    properties: (pick.properties || []).map(function (p) { return p.address; }).filter(Boolean),
    jobberClientId: pick.jobberClientId || null,
  });
  if (pick.jobberStats) {
    const s = pick.jobberStats;
    out.financials = {
      customerValue: s.customerValue || 0, totalQuoted: s.quotedTotal || 0, totalWon: s.wonTotal || 0,
      openQuotes: s.openQuoteCount || 0, openQuoteValue: s.openQuoteTotal || 0,
      jobCount: s.jobCount || 0, invoiced: s.invoicedTotal || 0, lastJobAt: date.toYMD(s.lastJobAt) || null,
      source: 'Imported',
    };
    if (Array.isArray(pick.jobberJobs)) out.jobs = pick.jobberJobs.map(function (j) { return { number: j.number, title: j.title, status: j.status, total: j.total, start: date.toYMD(j.start), end: date.toYMD(j.end) }; });
    if (Array.isArray(pick.jobberQuotes)) out.quotes = pick.jobberQuotes.map(function (q) { return { number: q.number, status: q.status, total: q.total, date: date.toYMD(q.date) }; });
  }
  return { content: out };
}

const SRC = 'CLIENT DATABASE';
exports.tools = [
  { name: 'clients_summary', source: SRC,
    description: 'Counts for the homeowner client database: total clients, how many added in a period (pass added_period like this_month), and the most recently added client. Use for "how many clients do we have", "who was our last new client", "how many clients added this month".',
    input_schema: { type: 'object', properties: { added_period: { type: 'string' } } }, handler: function (i) { return summary(i); } },
  { name: 'clients_search', source: SRC,
    description: 'Find homeowner clients. query = name/phone/email/address text. salesperson = assigned salesperson. referred_by = referral source name. added_period = when added (this_month, last_week, etc.). Use for "find John Smith", "clients added this month", "clients from <realtor>".',
    input_schema: { type: 'object', properties: { query: { type: 'string' }, salesperson: { type: 'string' }, referred_by: { type: 'string' }, added_period: { type: 'string' }, limit: { type: 'integer' } } },
    handler: function (i) { return search(i); } },
  { name: 'client_get', source: SRC,
    description: 'Get one homeowner client\'s details by name: phone, email, address, salesperson, how they were referred, and their properties. Use for "what is <name>\'s phone number".',
    input_schema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }, handler: function (i) { return get(i); } },
];
