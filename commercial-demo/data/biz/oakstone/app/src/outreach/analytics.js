'use strict';
/**
 * Realtor Outreach analytics + A/B test results. Everything is counted from real records:
 *   - activity: the realtor timelines (calls, texts, emails, meetings) and completed outreach tasks (with outcomes)
 *   - money: referred clients → their quotes and jobs (app + Imported), gross profit only where the margin was saved at signing
 * A number we can't know is returned as null (shown as "Not tracked"), never as 0.
 */
const realtors = require('../realtors/realtorStore');
const outreach = require('./outreachStore');
const dateSvc = require('../ai/tools/dateService');

const CONTACT = ['answered', 'interested', 'info_requested', 'meeting_scheduled', 'meeting_done', 'referral_received', 'not_interested'];
const IGNORE = ['before_tracking', 'skipped_step'];
const KIND = { 'Phone Call': 'call', 'Voicemail': 'call', 'Text': 'text', 'Email': 'email', 'In Person': 'meeting', 'Open House': 'meeting', 'Lunch & Learn': 'meeting' };
function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
function ymd(v) { try { return v ? dateSvc.toYMD(v) : ''; } catch (e) { return ''; } }
function rate(n, d) { return d ? { n: n, d: d, pct: Math.round(n / d * 1000) / 10 } : { n: n, d: 0, pct: null }; }
function money(n) { return Math.round((Number(n) || 0) * 100) / 100; }

function period(opts) {
  if (opts.period === 'custom') { let a = opts.from || null, b = opts.to || null; if (a && b && a > b) { const t = a; a = b; b = t; } return { start: a, end: b, label: 'custom range' }; }
  return dateSvc.resolvePeriod(opts.period || 'this_month');
}
function inP(pr, v) { const d = ymd(v); if (!d) return false; return (!pr.start || d >= pr.start) && (!pr.end || d <= pr.end); }

/** Per-realtor facts for the period (before filters are applied). */
function facts(pr) {
  const d = outreach._load();
  const pbName = {}; d.playbooks.forEach(function (p) { const v = p.versions[p.versions.length - 1]; pbName[p.id] = v ? v.name : p.name; p.versions.forEach(function (x) { (pbName['names_' + p.id] = pbName['names_' + p.id] || []).push(x.name); }); });
  const enrolled = {}; d.enrollments.forEach(function (e) { (enrolled[e.realtorId] = enrolled[e.realtorId] || []).push(e); });
  const outs = {}; d.tasks.forEach(function (t) { if (t.status !== 'done' || !t.outcome || IGNORE.indexOf(t.outcome) >= 0 || !inP(pr, t.completedAt)) return; (outs[t.realtorId] = outs[t.realtorId] || []).push(t); });
  // money for the period, per realtor (referrals, jobs, revenue) — the same numbers as the Realtor referral report
  let rep = { rows: [], jobberJobs: false };
  try { rep = realtors.referralReport({ period: 'custom', from: pr.start || '2000-01-01', to: pr.end || '2999-12-31' }); } catch (e) { rep = { rows: [], jobberJobs: false }; }
  const money0 = {}; (rep.rows || []).forEach(function (x) { money0[x.id] = x; });
  // every referred client per realtor (for quotes and gross profit)
  const sync = require('../data/syncStore');
  const all = realtors.all(), byId = {}, byName = {}; all.forEach(function (r) { byId[r.id] = r; const k = norm(r.name); if (k && !byName[k]) byName[k] = r; });
  const refClients = {}, jobberIdOf = {};
  sync.liveRecords('clients').forEach(function (c) {
    if (!c || c.referralType !== 'Realtor') return;
    const r = (c.referralRealtorId && byId[c.referralRealtorId]) || byName[norm(c.referralSourceName)]; if (!r) return;
    (refClients[r.id] = refClients[r.id] || []).push(c.clientId); if (c.jobberClientId) jobberIdOf[c.clientId] = c.jobberClientId;
  });
  const quotesBy = {}; sync.liveRecords('quotes').forEach(function (q) { if (q && q.clientId && inP(pr, q.createdAt)) quotesBy[q.clientId] = (quotesBy[q.clientId] || 0) + 1; });
  const jqBy = {}; try { require('../jobber/jobberStore').rawList('quotes').forEach(function (rec) { const q = (rec && rec.raw) || {}; const cid = q.client && q.client.id; if (cid && inP(pr, q.createdAt)) jqBy[cid] = (jqBy[cid] || 0) + 1; }); } catch (e) { /* no Imported */ }
  let deals = []; try { deals = require('../closedDeals').list().filter(function (x) { return x.clientId && inP(pr, x.closedAt); }); } catch (e) { deals = []; }
  const dealsBy = {}; deals.forEach(function (x) { (dealsBy[x.clientId] = dealsBy[x.clientId] || []).push(x); });
  let events = []; try { events = sync.liveRecords('events'); } catch (e) { events = []; }
  const meetEv = {}; events.forEach(function (e) { if (e && e.realtorId && e.status !== 'CANCELLED' && inP(pr, e.startDateTime)) meetEv[e.realtorId] = (meetEv[e.realtorId] || 0) + 1; });

  return all.map(function (r) {
    const acts = (r.activities || []).filter(function (a) { return a && KIND[a.type] && inP(pr, a.createdAt); }).map(function (a) { return { kind: KIND[a.type], type: a.type, by: a.createdBy || '', at: a.createdAt, text: a.content || '' }; });
    const os = (outs[r.id] || []).map(function (t) { return { outcome: t.outcome, method: t.method, by: t.completedBy || '', playbookId: t.playbookId || '' }; });
    const m = money0[r.id] || null, cl = refClients[r.id] || [];
    let quotes = 0; cl.forEach(function (cid) { quotes += (quotesBy[cid] || 0) + (jobberIdOf[cid] ? (jqBy[jobberIdOf[cid]] || 0) : 0); });
    let gp = 0, gpRev = 0, gpDeals = 0; cl.forEach(function (cid) { (dealsBy[cid] || []).forEach(function (x) { if (x.margin != null && x.marginBase != null) { gp += x.marginBase * x.margin / 100; gpRev += x.marginBase; gpDeals++; } }); });
    const firstE = (enrolled[r.id] || []).slice().sort(function (a, b) { return String(a.startedAt).localeCompare(String(b.startedAt)); })[0] || null;
    return { r: r, agency: r.agency || '', assigned: r.assignedTo || '', addedBy: r.addedBy || '', created: r.createdAt, acts: acts, outs: os,
      playbooks: (enrolled[r.id] || []).map(function (e) { return e.playbookId; }), firstPlaybook: firstE ? firstE.playbookId : '', abTests: (enrolled[r.id] || []).filter(function (e) { return e.abTest; }).map(function (e) { return { testId: e.abTest.testId, arm: e.abTest.arm, startedVersion: e.startedVersion, playbookId: e.playbookId }; }),
      referred: m ? m.referred : 0, sold: m ? m.sold : 0, jobs: m ? m.jobs : 0, revenue: m ? m.value : 0, quotes: quotes, gp: gp, gpRev: gpRev, gpDeals: gpDeals, calMeetings: meetEv[r.id] || 0, pbName: pbName };
  });
}

/** Add up a set of realtor facts (optionally only one person's / one method's / one strategy's activity). */
function aggregate(F, f) {
  f = f || {};
  const by = f.consultant ? norm(f.consultant) : '', meth = f.method || '', pb = f.strategy || '';
  const pbNames = pb && F.length ? (F[0].pbName['names_' + pb] || []) : [];
  const A = { realtorsAdded: 0, callsAttempted: 0, callsAnswered: 0, textsSent: 0, emailsSent: 0, followUpsCompleted: 0, meetingsScheduled: 0, meetingsCompleted: 0,
    attempted: 0, contacted: 0, responded: 0, meetingRealtors: 0, referralRealtors: 0, referrals: 0, referredSold: 0, quotes: 0, jobs: 0, revenue: 0, gp: 0, gpRev: 0, gpDeals: 0 };
  F.forEach(function (x) {
    let acts = x.acts, outs = x.outs;
    if (by) { acts = acts.filter(function (a) { return norm(a.by) === by; }); outs = outs.filter(function (o) { return norm(o.by) === by; }); }
    if (meth) { acts = acts.filter(function (a) { return a.kind === meth; }); outs = outs.filter(function (o) { return o.method === meth; }); }
    if (pb) { outs = outs.filter(function (o) { return o.playbookId === pb; }); acts = acts.filter(function (a) { return pbNames.some(function (n) { return a.text.indexOf('[' + n + ' ·') === 0; }); }); }
    if (f.added) A.realtorsAdded++;
    A.callsAttempted += acts.filter(function (a) { return a.kind === 'call'; }).length;
    A.callsAnswered += outs.filter(function (o) { return o.method === 'call' && CONTACT.indexOf(o.outcome) >= 0; }).length;
    A.textsSent += acts.filter(function (a) { return a.kind === 'text'; }).length;
    A.emailsSent += acts.filter(function (a) { return a.kind === 'email'; }).length;
    A.followUpsCompleted += outs.length;
    const ms = outs.filter(function (o) { return o.outcome === 'meeting_scheduled'; }).length + acts.filter(function (a) { return a.type === 'Lunch & Learn'; }).length;
    A.meetingsScheduled += ms; A.meetingsCompleted += outs.filter(function (o) { return o.outcome === 'meeting_done'; }).length;
    const attempted = acts.length > 0 || outs.length > 0;
    const contacted = outs.some(function (o) { return CONTACT.indexOf(o.outcome) >= 0; }) || acts.some(function (a) { return a.type === 'In Person' || a.type === 'Lunch & Learn'; });
    const responded = contacted || outs.some(function (o) { return o.outcome === 'responded'; });
    if (attempted) A.attempted++; if (contacted) A.contacted++; if (responded) A.responded++; if (ms > 0) A.meetingRealtors++;
    if (!by && !meth) {   // money belongs to the realtor, not to one call or one person's activity
      if (x.referred > 0) A.referralRealtors++;
      A.referrals += x.referred; A.referredSold += x.sold; A.quotes += x.quotes; A.jobs += x.jobs; A.revenue += x.revenue; A.gp += x.gp; A.gpRev += x.gpRev; A.gpDeals += x.gpDeals;
    }
  });
  return A;
}
function present(A, opts) {
  opts = opts || {};
  const moneyKnown = !opts.noMoney;
  return {
    activity: { realtorsAdded: A.realtorsAdded, callsAttempted: A.callsAttempted, callsAnswered: A.callsAnswered, textsSent: A.textsSent, emailsSent: A.emailsSent, followUpsCompleted: A.followUpsCompleted, meetingsScheduled: A.meetingsScheduled, meetingsCompleted: A.meetingsCompleted },
    conversion: {
      realtorsReachedOut: A.attempted,
      contactRate: rate(A.contacted, A.attempted), responseRate: rate(A.responded, A.attempted), meetingConversion: rate(A.meetingRealtors, A.contacted),
      referralConversion: moneyKnown ? rate(A.referralRealtors, A.contacted) : null, realtorToReferral: moneyKnown ? rate(A.referralRealtors, A.attempted) : null,
      referralToSale: moneyKnown ? rate(A.referredSold, A.referrals) : null,
    },
    financial: moneyKnown ? {
      referrals: A.referrals, quotes: A.quotes, jobs: A.jobs, revenue: money(A.revenue),
      grossProfit: A.gpDeals ? money(A.gp) : (A.jobs ? null : 0), grossProfitJobs: A.gpDeals,
      averageJobValue: A.jobs ? money(A.revenue / A.jobs) : null, averageMargin: A.gpRev ? Math.round(A.gp / A.gpRev * 1000) / 10 : null,
    } : null,
  };
}

/** The dashboard: totals for the filters + breakdowns by consultant, strategy, method, brokerage and realtor. */
function report(opts) {
  opts = opts || {};
  const pr = period(opts), F0 = facts(pr);
  const brokerage = norm(opts.brokerage), consultant = opts.consultant || '', method = opts.method || '', strategy = opts.strategy || '';
  let F = F0.filter(function (x) { return !brokerage || norm(x.agency).indexOf(brokerage) >= 0; });
  if (strategy) F = F.filter(function (x) { return x.playbooks.indexOf(strategy) >= 0; });
  if (consultant && !method) F = F.filter(function (x) { return norm(x.assigned) === norm(consultant) || x.acts.some(function (a) { return norm(a.by) === norm(consultant); }) || x.outs.some(function (o) { return norm(o.by) === norm(consultant); }); });
  F.forEach(function (x) { x._added = inP(pr, x.created) && (!consultant || norm(x.addedBy || x.assigned) === norm(consultant)) && (!strategy || x.firstPlaybook === strategy); });
  const agg = function (list, f) { const A = aggregate(list.filter(function (x) { return true; }), f); A.realtorsAdded = list.filter(function (x) { return x._added; }).length; return A; };
  // money for one consultant = the realtors assigned to them
  const moneyF = consultant ? F.filter(function (x) { return norm(x.assigned) === norm(consultant); }) : F;
  const tot = agg(F, { consultant: consultant, method: method, strategy: strategy });
  const mon = aggregate(moneyF, { strategy: '' });
  ['referralRealtors', 'referrals', 'referredSold', 'quotes', 'jobs', 'revenue', 'gp', 'gpRev', 'gpDeals'].forEach(function (k) { tot[k] = method ? 0 : mon[k]; });
  const out = present(tot, { noMoney: !!method });
  // breakdowns
  const team = {}; F0.forEach(function (x) { x.acts.forEach(function (a) { if (a.by) team[a.by] = 1; }); x.outs.forEach(function (o) { if (o.by) team[o.by] = 1; }); if (x.assigned) team[x.assigned] = 1; });
  const byConsultant = Object.keys(team).sort().map(function (n) {
    const sub = F.filter(function (x) { return norm(x.assigned) === norm(n) || x.acts.some(function (a) { return norm(a.by) === norm(n); }) || x.outs.some(function (o) { return norm(o.by) === norm(n); }); });
    const A = aggregate(sub, { consultant: n, method: method, strategy: strategy }); A.realtorsAdded = sub.filter(function (x) { return x._added && norm(x.addedBy || x.assigned) === norm(n); }).length;
    const M = aggregate(F.filter(function (x) { return norm(x.assigned) === norm(n); }), {});
    ['referralRealtors', 'referrals', 'referredSold', 'quotes', 'jobs', 'revenue', 'gp', 'gpRev', 'gpDeals'].forEach(function (k) { A[k] = M[k]; });
    return Object.assign({ name: n }, present(A, { noMoney: !!method }));
  }).filter(function (row) { return row.activity.callsAttempted || row.activity.textsSent || row.activity.emailsSent || row.activity.followUpsCompleted || (row.financial && row.financial.jobs); });
  const d = outreach._load();
  const byStrategy = d.playbooks.map(function (p) {
    const sub = F.filter(function (x) { return x.playbooks.indexOf(p.id) >= 0; });
    const A = aggregate(sub, { strategy: p.id, consultant: consultant, method: method }); A.realtorsAdded = sub.filter(function (x) { return x.firstPlaybook === p.id && x._added; }).length;
    return Object.assign({ id: p.id, name: p.versions[p.versions.length - 1].name, realtors: sub.length }, present(A, { noMoney: true }));
  }).filter(function (x) { return x.realtors; });
  const byMethod = ['call', 'text', 'email', 'meeting'].map(function (m) {
    const A = aggregate(F, { method: m, consultant: consultant, strategy: strategy });
    return { method: m, attempts: m === 'call' ? A.callsAttempted : m === 'text' ? A.textsSent : m === 'email' ? A.emailsSent : A.meetingsScheduled, completed: A.followUpsCompleted, realtors: A.attempted, responseRate: rate(A.responded, A.attempted) };
  });
  const brok = {}; F.forEach(function (x) { const k = (x.agency || '(no brokerage)').trim(); (brok[k] = brok[k] || []).push(x); });
  const byBrokerage = Object.keys(brok).map(function (k) { const A = aggregate(brok[k], {}); return Object.assign({ brokerage: k, realtors: brok[k].length }, present(A)); })
    .sort(function (a, b) { return (b.financial.revenue - a.financial.revenue) || (b.conversion.realtorsReachedOut - a.conversion.realtorsReachedOut) || (b.realtors - a.realtors); }).slice(0, 20);
  const byRealtor = F.map(function (x) { const A = aggregate([x], { consultant: consultant, method: method, strategy: strategy }); return Object.assign({ id: x.r.id, name: x.r.name, brokerage: x.agency, status: x.r.status, assignedTo: x.assigned }, present(A)); })
    .filter(function (x) { return x.conversion.realtorsReachedOut || x.financial.referrals || x.financial.jobs; })
    .sort(function (a, b) { return (b.financial.revenue - a.financial.revenue) || (b.financial.referrals - a.financial.referrals) || (b.activity.followUpsCompleted - a.activity.followUpsCompleted); }).slice(0, 25);
  return { period: { from: pr.start, to: pr.end, label: pr.label }, filters: { consultant: consultant, brokerage: opts.brokerage || '', strategy: strategy, method: method },
    totals: out, byConsultant: byConsultant, byStrategy: byStrategy, byMethod: byMethod, byBrokerage: byBrokerage, byRealtor: byRealtor,
    notes: { grossProfit: 'Gross profit is only known for jobs signed in Liberty OS (the margin is saved at signing). Imported-only jobs have revenue but no cost — those show as “Not tracked”, not $0.',
      jobber: rep0(pr) } };
}
function rep0(pr) { try { return realtors.referralReport({ period: 'custom', from: pr.start || '2000-01-01', to: pr.end || '2999-12-31' }).jobberJobs ? 'Includes Imported job history.' : 'Imported job history is not connected on this server — revenue counts Liberty OS jobs only.'; } catch (e) { return ''; } }

/** A/B test results: realtors keep the arm (and strategy version) they started on. No winner until both arms are big enough. */
function abResults(test) {
  if (!test) return null;
  const pr = { start: ymd(test.startedAt) || null, end: test.endedAt ? ymd(test.endedAt) : null };
  const F = facts(pr);
  const arms = ['A', 'B'].map(function (arm) {
    const sub = F.filter(function (x) { return x.abTests.some(function (t) { return t.testId === test.id && t.arm === arm; }); });
    const A = aggregate(sub, {});
    const p = present(A);
    const versions = {}; sub.forEach(function (x) { x.abTests.forEach(function (t) { if (t.testId === test.id && t.arm === arm) versions['v' + t.startedVersion] = (versions['v' + t.startedVersion] || 0) + 1; }); });
    return { arm: arm, playbookId: arm === 'A' ? test.armA : test.armB, realtors: sub.length, startedOnVersions: versions,
      contactRate: p.conversion.contactRate, responseRate: p.conversion.responseRate, meetings: A.meetingsScheduled, referrals: p.financial.referrals, jobs: p.financial.jobs, revenue: p.financial.revenue, grossProfit: p.financial.grossProfit };
  });
  const min = test.minPerArm || 30, enough = arms.every(function (a) { return a.realtors >= min; });
  let leading = null;
  if (enough) {
    leading = {};
    [['contactRate', 'pct'], ['responseRate', 'pct']].forEach(function (k) { const a = arms[0][k[0]].pct, b = arms[1][k[0]].pct; if (a != null && b != null && a !== b) leading[k[0]] = a > b ? 'A' : 'B'; });
    ['meetings', 'referrals', 'jobs', 'revenue'].forEach(function (k) { const a = arms[0][k] / Math.max(1, arms[0].realtors), b = arms[1][k] / Math.max(1, arms[1].realtors); if (a !== b) leading[k] = a > b ? 'A' : 'B'; });
  }
  return { test: test, arms: arms, enough: enough, minPerArm: min,
    verdict: enough ? 'Both strategies have at least ' + min + ' realtors. These are differences so far, not proof — keep watching before switching everyone.' : 'Too early to call: each strategy needs at least ' + min + ' realtors (A has ' + arms[0].realtors + ', B has ' + arms[1].realtors + ').',
    leading: leading };
}

module.exports = { report: report, abResults: abResults, facts: facts };
