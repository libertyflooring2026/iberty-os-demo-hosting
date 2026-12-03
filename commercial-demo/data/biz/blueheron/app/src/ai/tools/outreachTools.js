'use strict';
/**
 * Liberty AI ↔ Realtor Outreach Strategy.
 * READ tools answer from the real outreach records (strategies, steps, tasks, outcomes, notes) — never invented.
 * PROPOSE tools stage a change (a to-do, a strategy move, recording what happened, pause/resume/stop) and save
 * NOTHING until the user confirms and commit_action runs it. Nothing here ever sends a text, email or call.
 */
const realtors = require('../../realtors/realtorStore');
const outreach = require('../../outreach/outreachStore');
const date = require('./dateService');
const pending = require('./pendingStore');
const audit = require('./auditLog');

const SRC = 'REALTOR OUTREACH';
function str(s) { return String(s == null ? '' : s).trim(); }
function norm(s) { return str(s).toLowerCase(); }
function err(msg) { return { isError: true, content: { error: 'invalid', message: msg } }; }
function first(n) { return str(n).split(/\s+/)[0] || ''; }

function resolve(input) {
  const all = realtors.list({});
  if (input.id) { const r = all.filter(function (x) { return x.id === input.id; })[0]; return r ? { one: r } : { none: true }; }
  const n = norm(input.name || input.realtor); if (!n) return { none: true };
  const exact = all.filter(function (x) { return norm(x.name) === n; });
  const part = all.filter(function (x) { return norm(x.name).indexOf(n) >= 0; });
  if (exact.length === 1) return { one: exact[0] };
  if (exact.length > 1) return { multiple: exact };
  if (part.length === 1) return { one: part[0] };
  if (part.length > 1) return { multiple: part.slice(0, 10) };
  return { none: true };
}
function ambiguous(res) {
  if (res.multiple) return { content: { multiple: true, message: 'Several realtors match — ask which one.', matches: res.multiple.map(function (r) { return { id: r.id, name: r.name, agency: r.agency || null, status: r.status }; }) } };
  if (res.none) return { content: { found: false, message: 'No matching realtor found in Realtor Outreach.' } };
  return null;
}
function programLink() { const b = str(process.env.LINK_BASE_URL) || str(process.env.PUBLIC_BASE_URL) || 'http://127.0.0.1:4601'; return b.replace(/\/$/, '') + '/sellers-solutions'; }
function playbookByName(name) {
  const n = norm(name); const list = outreach.listPlaybooks();
  return list.filter(function (p) { return p.id === name || norm(p.name) === n; })[0] || list.filter(function (p) { return norm(p.name).indexOf(n) >= 0; })[0] || null;
}

// ---------- READ ----------
function today(input, ctx) {
  const who = str(input.person) || str(ctx.userId);
  const D = outreach.today({ who: input.everyone ? '' : who, all: !!input.everyone, owner: !!ctx.isOwner && !input.person, consultant: who, programLink: programLink() });
  return { content: {
    person: input.everyone ? 'Everyone' : who, date: D.today, counts: D.counts,
    due: D.items.slice(0, 40).map(function (i) { return { realtor: i.name, brokerage: i.brokerage || null, listing: i.address || null, phone: i.phone || null, action: i.action, how: i.method, strategy: i.strategy, due: i.dueYmd, overdue: i.overdue, daysLate: i.daysLate, assignedTo: i.assignedTo || null, lastInteraction: i.last }; }),
    meetingsComingUp: D.meetings, readyToResume: D.resume, needsAttention: D.attention,
    note: D.items.length > 40 ? 'Only the first 40 of ' + D.items.length + ' are listed.' : undefined,
  } };
}
function realtorOutreach(input, ctx) {
  const res = resolve(input); const a = ambiguous(res); if (a) return a;
  const r = res.one, O = outreach.forRealtor(r.id), full = realtors.get(r.id) || r;
  const e = O.enrollment, st = O.step;
  const acts = (full.activities || []).slice().sort(function (x, y) { return String(y.createdAt).localeCompare(String(x.createdAt)); }).slice(0, 12);
  return { content: {
    realtor: { id: r.id, name: r.name, firstName: first(r.name), brokerage: r.agency || null, phone: r.phone || null, email: r.email || null, status: r.status, assignedTo: r.assignedTo || null,
      doNotContact: realtors.roleOf(r.status) === 'dnc', optOut: full.optOut || null, preferences: full.commPrefs || {}, listings: (full.listings || []).map(function (l) { return l.street; }).filter(Boolean),
      lastContacted: full.lastContactedAt ? date.toYMD(full.lastContactedAt) : null },
    strategy: e ? { name: e.playbookName, status: e.status, startedOnVersion: e.startedVersion, version: e.version, resumeAt: e.resumeAt || null, endedReason: e.endReason || null } : null,
    progress: O.progress ? O.progress.map(function (p) { return (p.done ? '✓ ' : p.current ? '→ ' : '  ') + 'Day ' + p.day + ' ' + p.name; }) : null,
    currentStep: st ? { name: st.name, day: st.day, how: st.method, goal: st.objective, instructions: st.instructions,
      script: outreach.renderScript(st.script, { realtor: full, consultant: ctx.userId || r.assignedTo, programLink: programLink() }), whatToRecord: st.record,
      outcomes: (st.outcomes || []).map(function (o) { return o.label; }) } : null,
    openTasks: O.open.map(function (t) { return { task: t.name, how: t.method, due: t.dueYmd, assignedTo: t.assignedTo || null }; }),
    recentOutreach: O.recent.slice(0, 10).map(function (t) { return { task: t.name, outcome: t.outcome, notes: t.notes || null, when: t.completedAt, by: t.completedBy }; }),
    timeline: acts.map(function (x) { return { type: x.type, when: x.createdAt, by: x.createdBy || null, what: x.content }; }),
    referrals: { count: full.referralCount || 0, jobs: full.jobsLanded || 0, revenue: full.jobValue || 0 },
    program: { name: "Seller's Solutions Program", howItWorks: 'Sellers pay $100 down; next-day consultations; most projects done within two weeks; the balance is due at closing when the home sells.', flyer: programLink() },
  } };
}
const POSITIVE = ['answered', 'responded', 'interested', 'info_requested', 'meeting_scheduled', 'meeting_done', 'referral_received'];
function notResponded(input) {
  const d = outreach._load(), who = str(input.assigned_to);
  const byR = {};
  d.tasks.forEach(function (t) { if (t.status !== 'done' || !t.outcome) return; (byR[t.realtorId] = byR[t.realtorId] || []).push(t); });
  const out = [];
  realtors.all().forEach(function (r) {
    if (realtors.roleOf(r.status) === 'dnc') return;
    if (who && norm(r.assignedTo) !== norm(who)) return;
    const ts = byR[r.id] || []; if (!ts.length) return;
    if (ts.some(function (t) { return POSITIVE.indexOf(t.outcome) >= 0; })) return;
    const last = ts.sort(function (a, b) { return String(b.completedAt).localeCompare(String(a.completedAt)); })[0];
    out.push({ realtor: r.name, brokerage: r.agency || null, attempts: ts.length, lastAttempt: date.toYMD(last.completedAt), lastOutcome: last.outcome, assignedTo: r.assignedTo || null });
  });
  out.sort(function (a, b) { return b.attempts - a.attempts; });
  return { content: { count: out.length, realtors: out.slice(0, Math.min(50, Number(input.limit) || 25)), note: 'Realtors we reached out to through a strategy who have not answered, replied or shown interest yet.' } };
}

// ---------- PROPOSE (nothing saved until commit_action) ----------
function stage(ctx, action, args, summary, entityId) {
  pending.put(ctx.conversationId, { action: action, args: args, summary: summary, audit: { entityType: 'realtor', entityId: entityId } });
  return { content: { proposed: true, needsConfirmation: true, summary: summary, message: 'Show this summary and ask the user to confirm. Nothing has been saved yet.' } };
}
function proposeTask(input, ctx) {
  const res = resolve(input); const a = ambiguous(res); if (a) return a;
  const r = res.one; if (realtors.roleOf(r.status) === 'dnc' && /call|text|email|meeting/.test(norm(input.method))) return err(r.name + ' is marked Do Not Contact — no outreach tasks.');
  const what = str(input.task); if (!what) return err('What is the task?');
  const due = input.due ? date.resolveDate(input.due) : date.todayYMD();
  if (!due) return err('I could not understand that date — ask for a clearer one.');
  const method = ['call', 'text', 'email', 'meeting', 'task'].indexOf(norm(input.method)) >= 0 ? norm(input.method) : 'task';
  return stage(ctx, 'outreach_task', { realtorId: r.id, name: what, method: method, dueYmd: due, assignedTo: str(input.assigned_to) || '' }, 'Create a to-do for ' + r.name + ': “' + what + '” on ' + date.niceDate(due) + (input.assigned_to ? ' for ' + str(input.assigned_to) : '') + '.', r.id);
}
function proposeMove(input, ctx) {
  const res = resolve(input); const a = ambiguous(res); if (a) return a;
  const r = res.one; if (realtors.roleOf(r.status) === 'dnc') return err(r.name + ' is marked Do Not Contact — they can’t be put in a strategy.');
  const pb = playbookByName(input.strategy); if (!pb) return err('No strategy called "' + str(input.strategy) + '". Strategies: ' + outreach.listPlaybooks().map(function (p) { return p.name; }).join(', ') + '.');
  const cur = outreach.forRealtor(r.id).enrollment;
  let stepId = null, stepName = '';
  if (input.step) { const s = pb.steps.filter(function (x) { return norm(x.name).indexOf(norm(input.step)) >= 0 || x.id === input.step; })[0]; if (s) { stepId = s.id; stepName = s.name; } }
  const live = cur && (cur.status === 'active' || cur.status === 'paused');
  return stage(ctx, 'outreach_move', { realtorId: r.id, playbookId: pb.id, startStepId: stepId }, (live ? 'Move ' + r.name + ' from “' + cur.playbookName + '” to “' : 'Start ' + r.name + ' on “') + pb.name + '”' + (stepName ? ' at “' + stepName + '”' : '') + '. Their history stays.', r.id);
}
const OUTCOME_WORDS = { 'no answer': 'no_answer', 'voicemail': 'voicemail', 'left voicemail': 'voicemail', 'talked': 'answered', 'answered': 'answered', 'text sent': 'text_sent', 'texted': 'text_sent', 'email sent': 'email_sent', 'emailed': 'email_sent',
  'responded': 'responded', 'replied': 'responded', 'interested': 'interested', 'wants info': 'info_requested', 'info requested': 'info_requested', 'meeting scheduled': 'meeting_scheduled', 'meeting done': 'meeting_done', 'met': 'meeting_done',
  'referral': 'referral_received', 'referral received': 'referral_received', 'not interested': 'not_interested', 'do not contact': 'dnc', 'stop': 'dnc', 'done': 'done' };
function proposeRecord(input, ctx) {
  const res = resolve(input); const a = ambiguous(res); if (a) return a;
  const r = res.one, O = outreach.forRealtor(r.id);
  const t = O.open.filter(function (x) { return x.stepId; })[0] || O.open[0];
  if (!t) return { content: { found: false, message: r.name + ' has no open outreach step. Offer to log it with realtor_propose_log_activity, or to start a strategy.' } };
  let k = norm(input.outcome).replace(/[^a-z_ ]/g, ''); k = OUTCOME_WORDS[k] || k.replace(/\s+/g, '_');
  const keys = outreach.OUTCOMES.map(function (o) { return o[0]; }); if (keys.indexOf(k) < 0) return err('Outcome not recognized. Use one of: ' + outreach.OUTCOMES.map(function (o) { return o[1]; }).join(', ') + '.');
  let meetingAt = null; if (k === 'meeting_scheduled') { meetingAt = input.meeting_date ? date.resolveDate(input.meeting_date) : null; if (!meetingAt) return err('When is the meeting? Ask for the date.'); }
  const label = outreach.OUTCOMES.filter(function (o) { return o[0] === k; })[0][1];
  return stage(ctx, 'outreach_complete', { taskId: t.id, outcome: k, notes: str(input.notes), meetingAt: meetingAt },
    'Record for ' + r.name + ' — “' + t.name + '”: ' + label + (meetingAt ? ' on ' + date.niceDate(meetingAt) : '') + (input.notes ? ' — "' + str(input.notes) + '"' : '') + '. The strategy then moves to its next step.' + (k === 'dnc' ? ' This stops ALL outreach to them.' : ''), r.id);
}
function proposeSequence(input, ctx) {
  const res = resolve(input); const a = ambiguous(res); if (a) return a;
  const r = res.one, act = norm(input.action);
  if (['pause', 'resume', 'stop'].indexOf(act) < 0) return err('action must be pause, resume or stop.');
  let until = null; if (act === 'pause' && input.until) { until = date.resolveDate(input.until); if (!until) return err('I could not understand that date.'); }
  return stage(ctx, 'outreach_sequence', { realtorId: r.id, action: act, until: until, reason: str(input.reason) }, (act === 'pause' ? 'Pause outreach for ' + r.name + (until ? ' until ' + date.niceDate(until) : '') : act === 'resume' ? 'Resume outreach for ' + r.name : 'Stop outreach for ' + r.name + ' (history stays)') + '.', r.id);
}

/** Runs a confirmed outreach proposal (called by commit_action). */
function execute(p, ctx) {
  const me = ctx.userId || 'Liberty AI', a = p.args;
  let out;
  if (p.action === 'outreach_task') out = { task: outreach.addTask(me, a.realtorId, { name: a.name, method: a.method, dueYmd: a.dueYmd, assignedTo: a.assignedTo, source: 'ai' }) };
  else if (p.action === 'outreach_move') out = outreach.enroll(me, a.realtorId, a.playbookId, { replace: true, startStepId: a.startStepId || undefined, reason: 'via Liberty AI' });
  else if (p.action === 'outreach_complete') out = outreach.complete(me, a.taskId, { outcome: a.outcome, notes: a.notes, meetingAt: a.meetingAt });
  else if (p.action === 'outreach_sequence') out = a.action === 'pause' ? outreach.pause(me, a.realtorId, a.until) : a.action === 'resume' ? outreach.resume(me, a.realtorId) : outreach.stop(me, a.realtorId, a.reason || 'via Liberty AI');
  else return null;
  audit.record({ user: ctx.userId || null, action: p.action, entityType: 'realtor', entityId: a.realtorId || null, proposalId: p.id, before: null, after: { summary: p.summary } });
  const rid = a.realtorId || (out && out.task && out.task.realtorId);
  const O = rid ? outreach.forRealtor(rid) : null;
  return { summary: p.summary, record: { done: p.summary, nextStep: O && O.step ? O.step.name : null, strategy: O && O.enrollment ? O.enrollment.playbookName : null } };
}

exports.execute = execute;
exports.tools = [
  { name: 'outreach_today', source: SRC,
    description: "Today's realtor outreach for a person (default: the person asking): calls, texts, emails and follow-ups due or overdue, each with the realtor, brokerage, listing, the action, the strategy and the last interaction; plus realtor meetings coming up, paused sequences ready to resume, and relationships needing attention. Use for \"who should I follow up with today\", \"what outreach is due\". person = a team member's name; everyone = true for the whole team.",
    input_schema: { type: 'object', properties: { person: { type: 'string' }, everyone: { type: 'boolean' } } }, handler: today },
  { name: 'outreach_realtor', source: SRC,
    description: "One realtor's outreach picture: strategy, progress, the current step (goal, instructions, the filled-in script/template), open tasks, recent outreach outcomes with notes, the communication timeline, preferences, Do Not Contact, referrals, plus the Seller's Solutions Program facts. Use to \"prepare me for my call with Sarah\", \"what did we discuss with Sarah last time\", or before writing a personalized text/email (base it on the step's template and real details only).",
    input_schema: { type: 'object', properties: { name: { type: 'string' }, id: { type: 'string' } } }, handler: realtorOutreach },
  { name: 'outreach_not_responded', source: SRC,
    description: 'Realtors we have reached out to through a strategy who have NOT answered, replied or shown interest yet (with attempt counts and the last attempt). Optional assigned_to = a team member. Use for "which realtors haven\'t responded".',
    input_schema: { type: 'object', properties: { assigned_to: { type: 'string' }, limit: { type: 'integer' } } }, handler: notResponded },
  { name: 'outreach_propose_task', source: SRC, write: true,
    description: 'PROPOSE an outreach to-do for a realtor (does NOT save yet), e.g. "create a follow-up task for Sarah next Thursday". task = what to do, method = call|text|email|meeting|task, due = natural date, optional assigned_to. After the user approves, call commit_action.',
    input_schema: { type: 'object', properties: { name: { type: 'string' }, id: { type: 'string' }, task: { type: 'string' }, method: { type: 'string' }, due: { type: 'string' }, assigned_to: { type: 'string' } }, required: ['name', 'task'] },
    handler: proposeTask },
  { name: 'outreach_propose_move', source: SRC, write: true,
    description: 'PROPOSE moving a realtor into an outreach strategy (does NOT save yet), e.g. "move Sarah into our active referral partner strategy". strategy = the strategy name; optional step = a step name to start at. Their history is kept. After approval, call commit_action.',
    input_schema: { type: 'object', properties: { name: { type: 'string' }, id: { type: 'string' }, strategy: { type: 'string' }, step: { type: 'string' } }, required: ['name', 'strategy'] },
    handler: proposeMove },
  { name: 'outreach_propose_record', source: SRC, write: true,
    description: 'PROPOSE recording what happened on a realtor\'s current outreach step (does NOT save yet), e.g. "I called Sarah, no answer" or "Tom wants the Seller\'s Solutions info". outcome = no answer | left voicemail | answered | text sent | email sent | responded | interested | info requested | meeting scheduled (needs meeting_date) | meeting done | referral received | not interested | do not contact. notes = what was said. The strategy rule then sets up the next step. Only mark a text/email "sent" when the user says they actually sent it. After approval, call commit_action.',
    input_schema: { type: 'object', properties: { name: { type: 'string' }, id: { type: 'string' }, outcome: { type: 'string' }, notes: { type: 'string' }, meeting_date: { type: 'string' } }, required: ['name', 'outcome'] },
    handler: proposeRecord },
  { name: 'outreach_propose_sequence', source: SRC, write: true,
    description: 'PROPOSE pausing (optionally until a date), resuming or stopping a realtor\'s outreach strategy (does NOT save yet). action = pause | resume | stop. After approval, call commit_action.',
    input_schema: { type: 'object', properties: { name: { type: 'string' }, id: { type: 'string' }, action: { type: 'string' }, until: { type: 'string' }, reason: { type: 'string' } }, required: ['name', 'action'] },
    handler: proposeSequence },
];
