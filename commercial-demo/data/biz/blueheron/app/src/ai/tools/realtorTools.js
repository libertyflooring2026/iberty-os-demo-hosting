'use strict';
/** Realtor Outreach tools (read-only) over the shared realtor store. */
const realtors = require('../../realtors/realtorStore');
const date = require('./dateService');

const CONTACT_TYPES = ['Phone Call', 'Voicemail', 'Email', 'Text', 'In Person', 'Open House', 'Lunch & Learn'];
function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
function ymd(v) { return v ? date.toYMD(v) : null; }
function contactedInRange(r, start, end) {
  return (r.activities || []).some(function (a) { return CONTACT_TYPES.indexOf(a.type) >= 0 && date.inRange(a.createdAt, start, end); });
}
function row(r) {
  return { name: r.name, id: r.id, assignedTo: r.assignedTo || null, added: ymd(r.createdAt), agency: r.agency || null, phone: r.phone || null, email: r.email || null, status: r.status,
    lastContacted: ymd(r.lastContactedAt), nextFollowUp: ymd(r.nextFollowUpAt), referrals: r.referralCount || 0, soldReferrals: r.soldReferrals || 0 };
}

function summary() {
  const all = realtors.list({});
  const t = date.todayYMD();
  const byStatus = {};
  let contacted = 0, never = 0, dueToday = 0, overdue = 0, referralPartners = 0;
  all.forEach(function (r) {
    byStatus[r.status] = (byStatus[r.status] || 0) + 1;
    if (r.lastContactedAt) contacted++; else never++;
    const nf = ymd(r.nextFollowUpAt);
    if (nf && nf === t) dueToday++;
    if (nf && nf < t) overdue++;
    if ((r.referralCount || 0) > 0) referralPartners++;
  });
  return { content: { total: all.length, contacted: contacted, neverContacted: never, byStatus: byStatus,
    followUpsDueToday: dueToday, overdueFollowUps: overdue, referralPartners: referralPartners } };
}

function search(input) {
  input = input || {};
  let list = realtors.list({ q: input.query || '', status: input.status || '', sort: input.sort || '' });
  const ag = norm(input.agency);
  if (ag) list = list.filter(function (r) { return norm(r.agency).indexOf(ag) >= 0; });
  const asg = norm(input.assigned_to);
  if (asg === 'unassigned' || asg === 'none') list = list.filter(function (r) { return !norm(r.assignedTo); });
  else if (asg) list = list.filter(function (r) { return norm(r.assignedTo) === asg || norm(r.assignedTo).split(' ')[0] === asg.split(' ')[0]; });
  if (input.never_contacted) list = list.filter(function (r) { return !r.lastContactedAt; });
  if (input.contacted_period) { const p = date.resolvePeriod(input.contacted_period); list = list.filter(function (r) { return contactedInRange(r, p.start, p.end); }); }
  if (input.referred_only) list = list.filter(function (r) { return (r.referralCount || 0) > 0; });
  if (input.follow_up) {
    const t = date.todayYMD();
    list = list.filter(function (r) { const nf = ymd(r.nextFollowUpAt); if (!nf) return false;
      if (input.follow_up === 'today') return nf === t;
      if (input.follow_up === 'overdue') return nf < t;
      if (input.follow_up === 'upcoming') return nf >= t;
      const p = date.resolvePeriod(input.follow_up); return date.inRange(nf, p.start, p.end); });
  }
  const limit = Math.min(Math.max(parseInt(input.limit, 10) || 25, 1), 100);
  return { content: { count: list.length, showing: Math.min(list.length, limit), realtors: list.slice(0, limit).map(row) } };
}

function get(input) {
  input = input || {};
  const all = realtors.list({});
  let r = null;
  if (input.id) r = all.filter(function (x) { return x.id === input.id; })[0];
  if (!r && input.name) {
    const n = norm(input.name);
    const exact = all.filter(function (x) { return norm(x.name) === n; });
    const partial = all.filter(function (x) { return norm(x.name).indexOf(n) >= 0; });
    if (exact.length === 1) r = exact[0];
    else if (exact.length > 1) return { content: { multiple: true, matches: exact.map(row) } };
    else if (partial.length === 1) r = partial[0];
    else if (partial.length > 1) return { content: { multiple: true, matches: partial.slice(0, 10).map(row) } };
  }
  if (!r) return { content: { found: false, note: 'No matching realtor found.' } };
  const full = realtors.get(r.id) || r;
  const acts = (full.activities || []).slice().sort(function (a, b) { return new Date(b.createdAt) - new Date(a.createdAt); }).slice(0, 10)
    .map(function (a) { return { type: a.type, date: date.toYMD(a.createdAt), by: a.createdBy || null, note: a.content || '' }; });
  return { content: {
    found: true, name: full.name, id: full.id, assignedTo: full.assignedTo || null, added: ymd(full.createdAt), agency: full.agency || null, phone: full.phone || null, email: full.email || null,
    status: full.status, lastContacted: ymd(full.lastContactedAt), nextFollowUp: ymd(full.nextFollowUpAt),
    listings: (full.listings || []).map(function (l) { return { street: l.street, observed: date.toYMD(l.observedAt) }; }),
    referrals: full.referralCount || 0, soldReferrals: full.soldReferrals || 0, jobsLanded: full.jobsLanded || 0,
    recentActivity: acts,
  } };
}

const SRC = 'REALTOR DATABASE';
exports.tools = [
  { name: 'realtors_summary', source: SRC,
    description: 'Counts and status breakdown of the Realtor Outreach list: total realtors, how many have been contacted vs never contacted, counts by status, follow-ups due today, overdue follow-ups, and how many are referral partners. Use for "how many realtors do we have / have we contacted / need follow-up".',
    input_schema: { type: 'object', properties: {} }, handler: function () { return summary(); } },
  { name: 'realtors_search', source: SRC,
    description: 'Find realtors with filters. query = name/agency/phone/email text. status = exact status (e.g. "New Prospect", "Relationship Developing", "Active Referral Partner", "Do Not Contact"). agency = brokerage contains (e.g. "Summit Realty Group"). never_contacted = true for realtors never contacted. contacted_period = when last contacted (today, yesterday, this_week, last_week, past_30_days, etc.). follow_up = "today" | "overdue" | "upcoming" or a period for next follow-up date. assigned_to = realtors assigned to that team member (or "unassigned"); sort "newest" = most recently ADDED to the list (use it for "the last 2 realtors I added"); each row shows who it is assigned to. referred_only = true for realtors who referred clients. sort = "referrals" | "sold" | "recent". Returns matching realtors.',
    input_schema: { type: 'object', properties: {
      query: { type: 'string' }, status: { type: 'string' }, agency: { type: 'string' },
      never_contacted: { type: 'boolean' }, contacted_period: { type: 'string' }, follow_up: { type: 'string' },
      referred_only: { type: 'boolean' }, assigned_to: { type: 'string', description: 'a team member (e.g. "Jordan") or "unassigned"' }, sort: { type: 'string', enum: ['referrals', 'sold', 'recent', 'newest'] }, limit: { type: 'integer' } } },
    handler: function (i) { return search(i); } },
  { name: 'realtor_get', source: SRC,
    description: 'Get one realtor\'s full details by name (or id): phone, email, agency, status, follow-up date, listing locations, referral counts, and their recent communication history (so you can answer "what was our last conversation with <name>" or "what is <name>\'s phone number"). If several realtors match the name, returns the matches to choose from.',
    input_schema: { type: 'object', properties: { name: { type: 'string' }, id: { type: 'string' } } },
    handler: function (i) { return get(i); } },
];
