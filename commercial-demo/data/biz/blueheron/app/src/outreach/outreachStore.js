'use strict';
/**
 * Realtor Outreach engine — strategies (playbooks), each realtor's place in one (enrollment), and the outreach
 * tasks consultants complete. Saved on the persistent disk in outreach.json next to realtors.json.
 *
 *   playbook   { id, name, kind, description, active, currentVersion, versions:[{ v, name, description, kind, afterLast, steps[], savedAt, savedBy, note }] }
 *   enrollment { id, realtorId, playbookId, version, startedVersion, status: active|paused|completed|stopped|moved, currentStepId,
 *                completed:[{ stepId, taskId, outcome, at, by }], startedAt, startedBy, pausedAt, resumeAt, endedAt, endReason, abTest?, history:[{ at, by, what }] }
 *   task       { id, realtorId, enrollmentId, playbookId, version, stepId (null = a one-off task), name, method, dueYmd, assignedTo,
 *                status: open|done|skipped|cancelled, outcome, notes, createdAt, createdBy, completedAt, completedBy, reschedules:[] }
 *
 * Rules that matter:
 *   - one active (or paused) strategy per realtor — never two sequences at once
 *   - Do Not Contact stops every strategy and closes every open task, and nothing new can start
 *   - nothing is ever sent from here; a person sends it and records what happened
 *   - every completed task is also written to the realtor's existing activity timeline
 *   - saving a strategy makes a new version; realtors already in it move to the new version and keep the steps they finished
 */
const path = require('path');
const fs = require('fs');
const config = require('../config');
const store = require('../ai/store');
const logger = require('../logger');
const dateSvc = require('../ai/tools/dateService');
const realtors = require('../realtors/realtorStore');
const defaults = require('./defaultPlaybooks');

const FILE = process.env.OUTREACH_DATA_FILE || path.join(path.dirname(config.realtors.dataFile), 'outreach.json');
const METHODS = ['call', 'text', 'email', 'meeting', 'task', 'custom'];
const THEN = ['next', 'step', 'repeat', 'playbook', 'pause', 'end'];
const DEFAULT_SETTINGS = { abTests: [], defaultPlaybookId: 'pb_yard', meetingPlaybookId: 'pb_meeting', partnerPlaybookId: 'pb_partner', maintainPlaybookId: 'pb_maintain', openHousePlaybookId: 'pb_openhouse', officeVisitPlaybookId: 'pb_office', lunchPlaybookId: 'pb_lunch', socialPlaybookId: 'pb_social', callAfterEmailDays: 3, dailyNewLimit: 5, autoEnroll: false, backfilledAt: null, reminders: { overdueAfterDays: 0, meetingHeadsUpDays: 1 } };

function nowISO() { return new Date().toISOString(); }
function rid(p) { return p + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); }
function today() { return dateSvc.todayYMD(); }
function addDays(ymd, n) { return dateSvc.addDays(ymd, n); }
function clone(x) { return JSON.parse(JSON.stringify(x)); }
function str(v, max) { return String(v == null ? '' : v).trim().slice(0, max || 4000); }
function fail(code, msg, status) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = status || 400; return e; }
function byName(me) { return (me && me.name) ? String(me.name) : String(me || ''); }
function isYmd(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }

// ---------- load / save ----------
function seedPlaybook(p, by) {
  const ver = { v: 1, name: p.name, description: p.description || '', kind: p.kind || 'prospecting', afterLast: p.afterLast || null, steps: clone(p.steps), savedAt: nowISO(), savedBy: by || 'Liberty OS', note: 'Starting version' };
  return { id: p.id, name: p.name, kind: ver.kind, description: ver.description, active: p.active !== false, currentVersion: 1, versions: [ver], createdAt: nowISO(), updatedAt: nowISO() };
}
function load() {
  let d = null; try { d = store.readJSON(FILE, null); } catch (e) { d = null; }
  if (!d || typeof d !== 'object') d = null;
  // A file that exists but can't be read is NEVER replaced: keep a copy and refuse, so nothing is lost.
  if (!d && fs.existsSync(FILE)) {
    let raw = ''; try { raw = fs.readFileSync(FILE, 'utf8'); } catch (e) { raw = null; }
    if (raw !== null && raw.trim()) {
      const bak = FILE.replace(/\.json$/, '') + '.unreadable-' + Date.now() + '.json';
      try { fs.copyFileSync(FILE, bak); } catch (e) { /* keep going */ }
      logger.error('outreach.json could not be read — not touching it', { copy: path.basename(bak) });
      throw fail('outreach_unreadable', 'Outreach data could not be read. Nothing was changed — tell Marcus.', 503);
    }
    if (raw === null) throw fail('outreach_unreadable', 'Outreach data could not be read right now. Try again in a moment.', 503);
  }
  if (!d) {
    d = { v: 1, playbooks: defaults.PLAYBOOKS.map(function (p) { return seedPlaybook(p); }), enrollments: [], tasks: [], settings: clone(DEFAULT_SETTINGS) };
    save(d);
  }
  if (!Array.isArray(d.playbooks)) d.playbooks = [];
  // Starting strategies added after this file was first made (e.g. Open House Follow-Up) are added once; existing ones are never touched.
  let added = false;
  defaults.PLAYBOOKS.forEach(function (p) { if (!d.playbooks.some(function (x) { return x.id === p.id; })) { d.playbooks.push(seedPlaybook(p)); added = true; } });
  if (!Array.isArray(d.enrollments)) d.enrollments = [];
  if (!Array.isArray(d.tasks)) d.tasks = [];
  d.settings = Object.assign(clone(DEFAULT_SETTINGS), d.settings || {});
  if (added) save(d);
  return d;
}
function save(d) { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); } catch (e) { /* exists */ } store.writeJSON(FILE, d); }

// ---------- playbooks ----------
function pbById(d, id) { return d.playbooks.filter(function (p) { return p.id === id; })[0] || null; }
function versionOf(pb, v) {
  if (!pb) return null;
  v = v || pb.currentVersion;
  return pb.versions.filter(function (x) { return x.v === v; })[0] || pb.versions[pb.versions.length - 1] || null;
}
function liveSteps(ver) { return ((ver && ver.steps) || []).filter(function (s) { return s && s.enabled !== false; }); }
function summaryOf(d, pb) {
  const ver = versionOf(pb);
  const enr = d.enrollments.filter(function (e) { return e.playbookId === pb.id && (e.status === 'active' || e.status === 'paused'); }).length;
  return { id: pb.id, name: ver.name, kind: ver.kind, description: ver.description, active: pb.active, currentVersion: pb.currentVersion, versions: pb.versions.length,
    steps: ver.steps, afterLast: ver.afterLast || null, inSequence: enr, updatedAt: pb.updatedAt, savedBy: ver.savedBy, savedAt: ver.savedAt };
}
function listPlaybooks() { const d = load(); return d.playbooks.map(function (p) { return summaryOf(d, p); }); }
function getPlaybook(id) {
  const d = load(), pb = pbById(d, id); if (!pb) return null;
  return Object.assign(summaryOf(d, pb), { history: pb.versions.map(function (v) { return { v: v.v, savedAt: v.savedAt, savedBy: v.savedBy, note: v.note || '', steps: v.steps.length, name: v.name }; }).reverse() });
}
function getVersion(id, v) { const d = load(), pb = pbById(d, id); const ver = versionOf(pb, Number(v)); return ver ? clone(ver) : null; }

function cleanOutcome(o) {
  o = o || {}; const key = str(o.key, 40).toLowerCase().replace(/[^a-z0-9_]/g, '_'); if (!key) return null;
  const out = { key: key, label: str(o.label, 80) || defaults.OUTCOME_LABEL[key] || key, then: THEN.indexOf(o.then) >= 0 ? o.then : 'next' };
  if (o.stepId) out.stepId = str(o.stepId, 40);
  if (o.playbookId) out.playbookId = str(o.playbookId, 60);
  if (o.days !== undefined && o.days !== null && o.days !== '' && isFinite(Number(o.days))) out.days = Math.max(0, Math.min(365, Math.round(Number(o.days))));
  if (o.status) out.status = str(o.status, 40);
  if (o.addTask && str(o.addTask.name)) out.addTask = { name: str(o.addTask.name, 120), method: METHODS.indexOf(o.addTask.method) >= 0 ? o.addTask.method : 'task', days: Math.max(0, Math.round(Number(o.addTask.days) || 0)) };
  return out;
}
function cleanStep(s, i) {
  s = s || {};
  const id = str(s.id, 40) || ('s' + Date.now().toString(36) + i);
  const outcomes = (Array.isArray(s.outcomes) ? s.outcomes : []).map(cleanOutcome).filter(Boolean);
  const seen = {};
  return {
    id: id, name: str(s.name, 120) || ('Step ' + (i + 1)), day: Math.max(1, Math.min(3650, Math.round(Number(s.day) || 1))),
    method: METHODS.indexOf(s.method) >= 0 ? s.method : 'task', methodLabel: s.method === 'custom' ? str(s.methodLabel, 40) : '',
    objective: str(s.objective, 1000), instructions: str(s.instructions, 3000), script: str(s.script, 5000), emailSubject: str(s.emailSubject, 200),
    record: str(s.record, 1000), nextAction: str(s.nextAction, 500), enabled: s.enabled !== false,
    outcomes: outcomes.filter(function (o) { if (seen[o.key]) return false; seen[o.key] = 1; return true; }),
  };
}
/**
 * Save a strategy (admin). New id → a new strategy. Existing → a new version; realtors already in it move to the
 * new version, keeping the steps they finished (their current step stays if it still exists, otherwise the next one that does).
 */
function savePlaybook(me, data, opts) {
  data = data || {}; opts = opts || {};
  const d = load(), by = byName(me);
  const name = str(data.name, 120); if (!name) throw fail('name_required', 'Give the strategy a name.');
  let steps = (Array.isArray(data.steps) ? data.steps : []).map(cleanStep);
  const ids = {}; steps.forEach(function (s, i) { if (ids[s.id]) s.id = s.id + '_' + i; ids[s.id] = 1; });
  if (!steps.length) throw fail('steps_required', 'A strategy needs at least one step.');
  let afterLast = null;
  if (data.afterLast && data.afterLast.loop) afterLast = { loop: true };
  else if (data.afterLast && data.afterLast.playbookId) afterLast = { playbookId: str(data.afterLast.playbookId, 60) };
  const ver = { name: name, description: str(data.description, 1000), kind: str(data.kind, 30) || 'prospecting', afterLast: afterLast, steps: steps, savedAt: nowISO(), savedBy: by, note: str(opts.note || data.note, 300) };
  let pb = data.id ? pbById(d, data.id) : null, moved = 0;
  if (!pb) {
    const id = 'pb_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    ver.v = 1; if (!ver.note) ver.note = 'Created';
    pb = { id: id, name: name, kind: ver.kind, description: ver.description, active: data.active !== false, currentVersion: 1, versions: [ver], createdAt: nowISO(), updatedAt: nowISO() };
    d.playbooks.push(pb);
  } else {
    const oldVer = versionOf(pb);
    ver.v = pb.versions.reduce(function (m, x) { return Math.max(m, x.v); }, 0) + 1;
    pb.versions.push(ver); pb.currentVersion = ver.v; pb.name = name; pb.kind = ver.kind; pb.description = ver.description; pb.updatedAt = nowISO();
    if (data.active !== undefined) pb.active = !!data.active;
    d.enrollments.forEach(function (e) {
      if (e.playbookId !== pb.id || (e.status !== 'active' && e.status !== 'paused')) return;
      moveToVersion(d, e, versionOf(pb, e.version) || oldVer, ver, by); moved++;
    });
  }
  save(d);
  if (moved) syncAllFollowUps(d);
  return { playbook: getPlaybook(pb.id), moved: moved };
}
function moveToVersion(d, e, oldVer, newVer, by) {
  const oldOrder = ((oldVer && oldVer.steps) || []).map(function (s) { return s.id; });
  const live = liveSteps(newVer), liveIds = live.map(function (s) { return s.id; });
  let target = null;
  if (liveIds.indexOf(e.currentStepId) >= 0) target = e.currentStepId;
  else {
    const from = Math.max(0, oldOrder.indexOf(e.currentStepId));
    for (let i = from; i < oldOrder.length && !target; i++) if (liveIds.indexOf(oldOrder[i]) >= 0) target = oldOrder[i];
    if (!target) { const done = (e.completed || []).map(function (c) { return c.stepId; }); target = (live.filter(function (s) { return done.indexOf(s.id) < 0 && oldOrder.indexOf(s.id) < 0; })[0] || {}).id || null; }
  }
  e.version = newVer.v; e.history = e.history || [];
  e.history.push({ at: nowISO(), by: by, what: 'Moved to version ' + newVer.v + ' of the strategy (finished steps kept)' });
  const task = openSeqTask(d, e);
  if (!target) {
    if (task) closeTask(task, 'cancelled', by, 'strategy changed');
    e.currentStepId = null; e.status = 'completed'; e.endedAt = nowISO(); e.endReason = 'No steps left after the strategy was changed';
    return;
  }
  const st = live.filter(function (s) { return s.id === target; })[0];
  e.currentStepId = target;
  if (task) { task.stepId = st.id; task.name = st.name; task.method = st.method; task.version = newVer.v; }
  else if (e.status === 'active') d.tasks.push(newTask(e, st, today(), by));
}
function duplicatePlaybook(me, id, name) {
  const d = load(), pb = pbById(d, id); if (!pb) throw fail('not_found', 'Strategy not found.', 404);
  const ver = clone(versionOf(pb));
  return savePlaybook(me, { name: str(name, 120) || (ver.name + ' (copy)'), description: ver.description, kind: ver.kind, afterLast: ver.afterLast, steps: ver.steps, active: false }, { note: 'Copied from ' + ver.name + ' v' + ver.v });
}
function restoreVersion(me, id, v) {
  const d = load(), pb = pbById(d, id); const ver = versionOf(pb, Number(v));
  if (!pb || !ver || ver.v !== Number(v)) throw fail('not_found', 'That version was not found.', 404);
  return savePlaybook(me, { id: id, name: ver.name, description: ver.description, kind: ver.kind, afterLast: ver.afterLast, steps: clone(ver.steps) }, { note: 'Restored version ' + ver.v });
}
function setActive(me, id, active) {
  const d = load(), pb = pbById(d, id); if (!pb) throw fail('not_found', 'Strategy not found.', 404);
  pb.active = !!active; pb.updatedAt = nowISO(); save(d); return summaryOf(d, pb);
}

// ---------- tasks & enrollments ----------
function newTask(e, st, dueYmd, by, extra) {
  const r = realtors.peek(e.realtorId) || {};
  return Object.assign({ id: rid('t'), realtorId: e.realtorId, enrollmentId: e.id, playbookId: e.playbookId, version: e.version, stepId: st ? st.id : null,
    name: st ? st.name : 'Task', method: st ? st.method : 'task', dueYmd: dueYmd, assignedTo: r.assignedTo || by || '', status: 'open', outcome: null, notes: '',
    createdAt: nowISO(), createdBy: by || '', completedAt: null, completedBy: null, reschedules: [] }, extra || {});
}
function openSeqTask(d, e) { return d.tasks.filter(function (t) { return t.enrollmentId === e.id && t.status === 'open' && t.stepId; })[0] || null; }
function closeTask(t, status, by, note) { t.status = status; t.completedAt = nowISO(); t.completedBy = by || null; if (note && !t.notes) t.notes = note; }
function isDnc(r) { return !!r && (realtors.roleOf(r.status) === 'dnc' || !!r.optOut); }
function activeEnrollment(d, realtorId) { return d.enrollments.filter(function (e) { return e.realtorId === realtorId && (e.status === 'active' || e.status === 'paused'); })[0] || null; }

/** Put a realtor into a strategy. Refuses Do Not Contact; refuses a second sequence unless opts.replace. */
function enroll(me, realtorId, playbookId, opts) {
  opts = opts || {};
  const d = load(), by = byName(me);
  const r = realtors.peek(realtorId); if (!r) throw fail('not_found', 'Realtor not found.', 404);
  if (isDnc(r)) throw fail('do_not_contact', (r.name || 'This realtor') + ' is marked Do Not Contact — outreach can’t start.');
  const pb = pbById(d, playbookId || d.settings.defaultPlaybookId); if (!pb) throw fail('not_found', 'Strategy not found.', 404);
  if (!pb.active && !opts.allowInactive) throw fail('inactive_strategy', 'That strategy is turned off.');
  const cur = activeEnrollment(d, realtorId);
  if (cur && !opts.replace) throw fail('already_enrolled', (r.name || 'This realtor') + ' is already in “' + (versionOf(pbById(d, cur.playbookId)) || {}).name + '”. Move them instead.');
  if (cur) endEnrollment(d, cur, 'moved', by, opts.reason || ('Moved to ' + versionOf(pb).name));
  const ver = versionOf(pb), live = liveSteps(ver);
  if (!live.length) throw fail('no_steps', 'That strategy has no steps turned on.');
  const first = (opts.startStepId && live.filter(function (s) { return s.id === opts.startStepId; })[0]) || live[0];
  const start = isYmd(opts.startYmd) ? opts.startYmd : today();
  let ab = opts.abTest || null;
  const test = activeTest(d);
  if (!ab && test && !cur && realtors.roleOf(r.status) === 'new' && (pb.id === test.armA || pb.id === test.armB) && !d.enrollments.some(function (x) { return x.realtorId === realtorId; })) ab = { testId: test.id, arm: pb.id === test.armA ? 'A' : 'B' };
  const e = { id: rid('e'), realtorId: realtorId, playbookId: pb.id, version: ver.v, startedVersion: ver.v, status: 'active', currentStepId: first.id, completed: [],
    startedAt: nowISO(), startedBy: by, startYmd: start, pausedAt: null, resumeAt: null, endedAt: null, endReason: '', abTest: ab,
    history: [{ at: nowISO(), by: by, what: 'Started “' + ver.name + '”' + (first.id !== live[0].id ? ' at “' + first.name + '”' : '') + (opts.reason ? ' — ' + opts.reason : '') }] };
  d.enrollments.push(e);
  const due = isYmd(opts.dueYmd) ? opts.dueYmd : addDays(start, Math.max(0, first.day - 1));
  d.tasks.push(newTask(e, first, due, by));
  save(d); syncFollowUp(d, realtorId);
  return forRealtor(realtorId);
}
function endEnrollment(d, e, status, by, reason) {
  e.status = status; e.endedAt = nowISO(); e.endReason = reason || '';
  e.history = e.history || []; e.history.push({ at: nowISO(), by: by || '', what: (status === 'moved' ? 'Left the strategy' : status === 'completed' ? 'Finished the strategy' : 'Stopped') + (reason ? ' — ' + reason : '') });
  d.tasks.forEach(function (t) { if (t.enrollmentId === e.id && t.status === 'open' && t.stepId) closeTask(t, 'cancelled', by, reason); });
}

const ACT_TYPE = { call: 'Phone Call', text: 'Text', email: 'Email', meeting: 'In Person', task: 'Note', custom: 'Note' };
function activityTypeFor(method, outcome) {
  if (outcome === 'voicemail') return 'Voicemail';
  if (outcome === 'text_sent') return 'Text';
  if (outcome === 'email_sent') return 'Email';
  return ACT_TYPE[method] || 'Note';
}
// Outcome rules that apply on every step unless the step sets its own.
function globalRule(key, settings) {
  if (key === 'dnc') return { key: key, then: 'end', status: 'dnc' };
  if (key === 'referral_received') return { key: key, then: 'playbook', playbookId: settings.partnerPlaybookId, status: 'partner' };
  if (key === 'meeting_scheduled') return { key: key, then: 'playbook', playbookId: settings.meetingPlaybookId, status: 'meeting' };
  if (key === 'not_interested') return { key: key, then: 'end', status: 'inactive' };
  if (key === 'info_requested') return { key: key, then: 'next', addTask: { name: "Send Seller's Solutions info", method: 'text', days: 0 } };
  return { key: key, then: 'next' };
}

/**
 * Complete a task with what happened. Writes it to the realtor's timeline, then (for a strategy step) follows the
 * step's rule for that outcome: next step / another step / repeat / another strategy / pause / end, plus a status and an extra task.
 * body: { outcome, notes, meetingAt (YYYY-MM-DD or ISO, for "meeting scheduled"), dueYmd (override when the next one is due) }
 */
function complete(me, taskId, body) {
  body = body || {};
  const d = load(), by = byName(me);
  const t = d.tasks.filter(function (x) { return x.id === taskId; })[0];
  if (!t) throw fail('not_found', 'That task was not found.', 404);
  if (t.status !== 'open') throw fail('not_open', 'That task is already ' + t.status + '.');
  const outcome = str(body.outcome, 40) || 'done', notes = str(body.notes, 3000);
  const e = t.enrollmentId ? d.enrollments.filter(function (x) { return x.id === t.enrollmentId; })[0] : null;
  const pb = e ? pbById(d, e.playbookId) : null, ver = e ? versionOf(pb, e.version) : null;
  const st = (ver && t.stepId) ? ver.steps.filter(function (s) { return s.id === t.stepId; })[0] : null;
  let rule = null;
  if (st) rule = (st.outcomes || []).filter(function (o) { return o.key === outcome; })[0] || null;
  if (!rule) rule = globalRule(outcome, d.settings);
  const label = (st && (st.outcomes || []).filter(function (o) { return o.key === outcome; }).map(function (o) { return o.label; })[0]) || defaults.OUTCOME_LABEL[outcome] || outcome;
  t.status = 'done'; t.outcome = outcome; t.notes = notes; t.completedAt = nowISO(); t.completedBy = by;
  // 1. the timeline
  const meetingYmd = body.meetingAt ? String(body.meetingAt).slice(0, 10) : '';
  const line = (ver ? '[' + ver.name + ' · ' + t.name + '] ' : '[' + t.name + '] ') + label + (meetingYmd && outcome === 'meeting_scheduled' ? ' for ' + dateSvc.niceDate(meetingYmd) : '') + (notes ? ' — ' + notes : '');
  try { realtors.addActivity(t.realtorId, { type: activityTypeFor(t.method, outcome), content: line, createdBy: by }); } catch (x) { logger.warn('outreach timeline write failed', { err: x.message }); }
  const result = { task: t, outcome: outcome, label: label, moved: null, status: null };
  // 2. the rule (strategy steps only — one-off tasks just close)
  if (e && st && (e.status === 'active' || e.status === 'paused')) {
    e.completed = e.completed || []; e.completed.push({ stepId: st.id, taskId: t.id, outcome: outcome, at: nowISO(), by: by });
    const live = liveSteps(ver);
    const dueFor = function (toStep) {
      if (isYmd(body.dueYmd)) return body.dueYmd;
      if (rule.days != null) return addDays(today(), rule.days);
      return addDays(today(), Math.max(0, ((toStep && toStep.day) || st.day) - st.day));
    };
    const goTo = function (toStep) {
      e.currentStepId = toStep.id; e.status = 'active';
      d.tasks.push(newTask(e, toStep, dueFor(toStep), by));
    };
    const afterLast = function () {
      const al = ver.afterLast || null;
      if (al && al.loop && live.length) { e.history.push({ at: nowISO(), by: by, what: 'Starting the strategy again' }); return goTo(live[0]); }
      if (al && al.playbookId && pbById(d, al.playbookId)) { result.moved = al.playbookId; return; }
      e.status = 'completed'; e.endedAt = nowISO(); e.endReason = 'All steps done'; e.currentStepId = null;
    };
    const idx = live.map(function (s) { return s.id; }).indexOf(st.id);
    if (rule.then === 'repeat') goTo(st);
    else if (rule.then === 'step') { const to = live.filter(function (s) { return s.id === rule.stepId; })[0]; if (to) goTo(to); else if (idx >= 0 && live[idx + 1]) goTo(live[idx + 1]); else afterLast(); }
    else if (rule.then === 'playbook') result.moved = rule.playbookId || null;
    else if (rule.then === 'pause') { e.status = 'paused'; e.pausedAt = nowISO(); e.resumeAt = rule.days != null ? addDays(today(), rule.days) : null; const nx = live[idx + 1]; if (nx) { e.currentStepId = nx.id; d.tasks.push(newTask(e, nx, e.resumeAt || today(), by)); } }
    else if (rule.then === 'end') { e.status = 'stopped'; e.endedAt = nowISO(); e.endReason = label; e.currentStepId = null; }
    else { if (idx >= 0 && live[idx + 1]) goTo(live[idx + 1]); else afterLast(); }
    if (rule.addTask) d.tasks.push(newTask(e, null, addDays(today(), rule.addTask.days || 0), by, { name: rule.addTask.name, method: rule.addTask.method || 'task', stepId: null }));
  }
  save(d);
  // 3. status (may fire the Do Not Contact hook, which stops everything)
  if (rule && rule.status) {
    const label2 = realtors.statusByRole(rule.status) || rule.status;
    const r = realtors.peek(t.realtorId);
    if (r && r.status !== label2 && !isStepBack(realtors.roleOf(r.status), rule.status)) {
      realtors.update(t.realtorId, { status: label2, optOutReason: outcome === 'dnc' ? (notes || 'Asked not to be contacted') : undefined }, by); result.status = label2;
    }
  }
  // 4. another strategy (meeting follow-up starts on the meeting day)
  if (result.moved) {
    const r = realtors.peek(t.realtorId);
    if (r && realtors.roleOf(r.status) !== 'dnc') {
      const target = pbById(load(), result.moved);
      const startYmd = (result.moved === d.settings.meetingPlaybookId && isYmd(meetingYmd)) ? meetingYmd : today();
      try { enroll(me, t.realtorId, result.moved, { replace: true, allowInactive: true, startYmd: startYmd, reason: label }); }
      catch (x) { logger.warn('outreach move failed', { err: x.message, to: target && target.id }); }
    }
  }
  const d2 = load(); syncFollowUp(d2, t.realtorId);
  result.outreach = forRealtor(t.realtorId);
  return result;
}

// The prospecting statuses only move forward on their own (a missed call never undoes "Relationship Developing").
const RANK = { new: 0, attempted: 1, established: 2, followup: 2, developing: 3, meeting: 3, partner: 4 };
function isStepBack(fromRole, toRole) {
  if (toRole === 'dnc' || toRole === 'inactive') return false;
  if (fromRole === 'dnc') return true;
  if (RANK[fromRole] == null || RANK[toRole] == null) return false;
  return RANK[toRole] < RANK[fromRole];
}

function reschedule(me, taskId, dueYmd) {
  if (!isYmd(dueYmd)) throw fail('bad_date', 'Pick a date.');
  const d = load(), t = d.tasks.filter(function (x) { return x.id === taskId; })[0];
  if (!t || t.status !== 'open') throw fail('not_found', 'That task was not found.', 404);
  t.reschedules = t.reschedules || []; t.reschedules.push({ from: t.dueYmd, to: dueYmd, by: byName(me), at: nowISO() });
  t.dueYmd = dueYmd; save(d); syncFollowUp(d, t.realtorId);
  return t;
}
/**
 * Someone emailed a realtor on their own (the Email button) while a call or text step was due. The email is the touch for today,
 * so that step moves a few days out (settings.callAfterEmailDays, default 3; never a Sunday) instead of staying due today.
 * An email step is left alone (it is the thing they just did), and a step already due later stays where it is.
 */
function afterEmail(me, realtorId) {
  const d = load(), e = activeEnrollment(d, realtorId);
  if (!e || e.status !== 'active') return null;
  const t = openSeqTask(d, e); if (!t || t.method === 'email' || t.method === 'meeting' || t.method === 'task') return null;
  const days = Math.max(1, Math.min(14, Math.round(Number(d.settings.callAfterEmailDays) || 3)));
  let day = addDays(today(), days); if (isSunday(day)) day = addDays(day, 1);
  if (t.dueYmd >= day) return null;
  t.reschedules = t.reschedules || []; t.reschedules.push({ from: t.dueYmd, to: day, by: byName(me), at: nowISO(), how: 'emailed them' });
  const from = t.dueYmd; t.dueYmd = day;
  e.history = e.history || []; e.history.push({ at: nowISO(), by: byName(me), what: 'Emailed them, so “' + t.name + '” moved from ' + from + ' to ' + day });
  save(d); syncFollowUp(d, realtorId);
  return { taskId: t.id, name: t.name, method: t.method, dueYmd: day, from: from };
}
function skip(me, taskId, notes) { return complete(me, taskId, { outcome: 'skipped_step', notes: notes || 'Skipped' }); }
function addTask(me, realtorId, body) {
  body = body || {};
  const r = realtors.peek(realtorId); if (!r) throw fail('not_found', 'Realtor not found.', 404);
  if (isDnc(r) && ['call', 'text', 'email', 'meeting'].indexOf(body.method) >= 0) throw fail('do_not_contact', (r.name || 'This realtor') + ' is marked Do Not Contact.');
  const d = load(), name = str(body.name, 120); if (!name) throw fail('name_required', 'What is the task?');
  const e = activeEnrollment(d, realtorId);
  const t = { id: rid('t'), realtorId: realtorId, enrollmentId: e ? e.id : null, playbookId: e ? e.playbookId : null, version: e ? e.version : null, stepId: null, name: name,
    method: METHODS.indexOf(body.method) >= 0 ? body.method : 'task', dueYmd: isYmd(body.dueYmd) ? body.dueYmd : today(), assignedTo: str(body.assignedTo, 60) || r.assignedTo || byName(me),
    status: 'open', outcome: null, notes: str(body.notes, 2000), createdAt: nowISO(), createdBy: byName(me), completedAt: null, completedBy: null, reschedules: [], source: body.source || 'manual' };
  d.tasks.push(t); save(d); syncFollowUp(d, realtorId);
  return t;
}
function pause(me, realtorId, resumeYmd) {
  const d = load(), e = activeEnrollment(d, realtorId); if (!e) throw fail('not_enrolled', 'This realtor is not in a strategy.');
  e.status = 'paused'; e.pausedAt = nowISO(); e.resumeAt = isYmd(resumeYmd) ? resumeYmd : null;
  e.history.push({ at: nowISO(), by: byName(me), what: 'Paused' + (e.resumeAt ? ' until ' + dateSvc.niceDate(e.resumeAt) : '') });
  save(d); syncFollowUp(d, realtorId); return forRealtor(realtorId);
}
function resume(me, realtorId) {
  const d = load(), e = activeEnrollment(d, realtorId); if (!e) throw fail('not_enrolled', 'This realtor is not in a strategy.');
  const r = realtors.peek(realtorId); if (r && realtors.roleOf(r.status) === 'dnc') throw fail('do_not_contact', 'This realtor is marked Do Not Contact.');
  e.status = 'active'; e.pausedAt = null; e.resumeAt = null; e.history.push({ at: nowISO(), by: byName(me), what: 'Resumed' });
  const t = openSeqTask(d, e); if (t && t.dueYmd < today()) t.dueYmd = today();
  if (!t && e.currentStepId) { const st = liveSteps(versionOf(pbById(d, e.playbookId), e.version)).filter(function (s) { return s.id === e.currentStepId; })[0]; if (st) d.tasks.push(newTask(e, st, today(), byName(me))); }
  save(d); syncFollowUp(d, realtorId); return forRealtor(realtorId);
}
function stop(me, realtorId, reason) {
  const d = load(), e = activeEnrollment(d, realtorId); if (!e) throw fail('not_enrolled', 'This realtor is not in a strategy.');
  endEnrollment(d, e, 'stopped', byName(me), str(reason, 200) || 'Stopped by ' + byName(me));
  save(d); syncFollowUp(d, realtorId); return forRealtor(realtorId);
}
/** Move to a different step in the same strategy (manual adjustment). */
function jumpTo(me, realtorId, stepId, dueYmd) {
  const d = load(), e = activeEnrollment(d, realtorId); if (!e) throw fail('not_enrolled', 'This realtor is not in a strategy.');
  const st = liveSteps(versionOf(pbById(d, e.playbookId), e.version)).filter(function (s) { return s.id === stepId; })[0];
  if (!st) throw fail('not_found', 'That step was not found.', 404);
  const t = openSeqTask(d, e); if (t) closeTask(t, 'cancelled', byName(me), 'moved to another step');
  e.currentStepId = st.id; e.history.push({ at: nowISO(), by: byName(me), what: 'Moved to “' + st.name + '”' });
  d.tasks.push(newTask(e, st, isYmd(dueYmd) ? dueYmd : today(), byName(me)));
  save(d); syncFollowUp(d, realtorId); return forRealtor(realtorId);
}

// Keep the realtor's "next follow-up" date in step with their earliest open outreach task (one reminder, not two).
function syncFollowUp(d, realtorId) {
  const has = d.enrollments.some(function (e) { return e.realtorId === realtorId; }) || d.tasks.some(function (t) { return t.realtorId === realtorId; });
  if (!has) return;
  const e = activeEnrollment(d, realtorId);
  const open = d.tasks.filter(function (t) { return t.realtorId === realtorId && t.status === 'open' && !(e && e.status === 'paused' && t.enrollmentId === e.id); })
    .sort(function (a, b) { return a.dueYmd.localeCompare(b.dueYmd); })[0];
  const want = open ? new Date(open.dueYmd + 'T16:00:00Z').toISOString() : null;
  const r = realtors.peek(realtorId); if (!r) return;
  const curYmd = r.nextFollowUpAt ? String(r.nextFollowUpAt).slice(0, 10) : null;
  if ((want ? want.slice(0, 10) : null) !== curYmd) realtors.update(realtorId, { nextFollowUpAt: want });
}
function syncAllFollowUps(d) { const ids = {}; d.enrollments.forEach(function (e) { ids[e.realtorId] = 1; }); Object.keys(ids).forEach(function (id) { try { syncFollowUp(d, id); } catch (e) { /* keep going */ } }); }

/** A person set a new follow-up date by hand: move the open strategy step to that day (so it isn't reverted later). */
function followUpSetByHand(me, realtorId, iso) {
  if (!iso) return null;
  const day = dateSvc.toYMD(iso); if (!isYmd(day)) return null;
  const d = load(), e = activeEnrollment(d, realtorId); if (!e) return null;
  const t = openSeqTask(d, e) || d.tasks.filter(function (x) { return x.realtorId === realtorId && x.status === 'open'; }).sort(function (a, b) { return a.dueYmd.localeCompare(b.dueYmd); })[0];
  if (!t || t.dueYmd === day) return null;
  t.reschedules = t.reschedules || []; t.reschedules.push({ from: t.dueYmd, to: day, by: byName(me), at: nowISO(), how: 'follow-up date' });
  t.dueYmd = day; save(d); return t;
}
/**
 * One time, for servers where the first placement already ran: put back any follow-up date it replaced.
 * Source = the copy of realtors.json saved before the status rename. Only realtors whose task is still the untouched
 * automatic one are changed; anything a person did since is left alone.
 */
function repairBackfillDates() {
  const d = load();
  if (!d.settings.backfilledAt || d.settings.followUpRepairAt) return { skipped: true };
  const bakFile = config.realtors.dataFile.replace(/\.json$/, '') + '.backup-before-status-rename.json';
  let bak = null; try { bak = JSON.parse(fs.readFileSync(bakFile, 'utf8')); } catch (e) { bak = null; }
  const fixes = {}; let n = 0;
  if (Array.isArray(bak)) {
    const before = {}; bak.forEach(function (r) { if (r && r.id && r.nextFollowUpAt) before[r.id] = r.nextFollowUpAt; });
    const now = {}; realtors.all().forEach(function (r) { now[r.id] = r; });
    d.tasks.forEach(function (t) {
      if (t.status !== 'open' || t.source !== 'auto' || (t.reschedules || []).length) return;
      const old = before[t.realtorId], r = now[t.realtorId]; if (!old || !r) return;
      const oldDay = dateSvc.toYMD(old); if (!isYmd(oldDay) || oldDay === t.dueYmd) return;
      const curDay = r.nextFollowUpAt ? dateSvc.toYMD(r.nextFollowUpAt) : '';
      if (curDay !== t.dueYmd) return;   // someone changed it by hand since — leave it
      t.dueYmd = oldDay; fixes[t.realtorId] = old; n++;
    });
  }
  d.settings.followUpRepairAt = nowISO(); save(d);
  if (n) realtors.setFollowUps(fixes);
  logger.info('outreach follow-up dates restored', { restored: n, backup: !!bak });
  return { restored: n };
}
realtors.onRemove(function (id) {
  const d = load(); let changed = false;
  d.enrollments.forEach(function (e) { if (e.realtorId === id && (e.status === 'active' || e.status === 'paused')) { endEnrollment(d, e, 'stopped', 'Liberty OS', 'Realtor deleted or merged'); changed = true; } });
  d.tasks.forEach(function (t) { if (t.realtorId === id && t.status === 'open') { closeTask(t, 'cancelled', 'Liberty OS', 'Realtor deleted or merged'); changed = true; } });
  if (changed) save(d);
});

// ---------- Do Not Contact / referral hooks ----------
realtors.onStatusChange(function (r, from, by) {
  const role = realtors.roleOf(r.status);
  const d = load(); let changed = false;
  if (role === 'dnc') {
    d.enrollments.forEach(function (e) { if (e.realtorId === r.id && (e.status === 'active' || e.status === 'paused')) { endEnrollment(d, e, 'stopped', by, 'Do Not Contact'); changed = true; } });
    d.tasks.forEach(function (t) { if (t.realtorId === r.id && t.status === 'open') { closeTask(t, 'cancelled', by, 'Do Not Contact'); changed = true; } });
    if (changed) { save(d); try { realtors.update(r.id, { nextFollowUpAt: null }); } catch (e) { /* ignore */ } }
    return;
  }
  if (role === 'partner' && by === 'referral') {
    const e = activeEnrollment(d, r.id);
    const partnerId = d.settings.partnerPlaybookId;
    if (e && e.playbookId !== partnerId && pbById(d, partnerId)) { try { enroll('Liberty OS', r.id, partnerId, { replace: true, allowInactive: true, reason: 'Referral received' }); } catch (x) { /* ignore */ } }
  }
});

// ---------- what a realtor's Outreach card shows ----------
function forRealtor(realtorId) {
  const d = load();
  const e = activeEnrollment(d, realtorId) || d.enrollments.filter(function (x) { return x.realtorId === realtorId; }).sort(function (a, b) { return String(b.startedAt).localeCompare(String(a.startedAt)); })[0] || null;
  const pb = e ? pbById(d, e.playbookId) : null, ver = e ? versionOf(pb, e.version) : null;
  const tasks = d.tasks.filter(function (t) { return t.realtorId === realtorId; });
  const open = tasks.filter(function (t) { return t.status === 'open'; }).sort(function (a, b) { return a.dueYmd.localeCompare(b.dueYmd); });
  const done = tasks.filter(function (t) { return t.status !== 'open'; }).sort(function (a, b) { return String(b.completedAt).localeCompare(String(a.completedAt)); });
  let progress = null;
  if (e && ver) {
    const live = liveSteps(ver), doneIds = (e.completed || []).map(function (c) { return c.stepId; });
    progress = live.map(function (s) { return { id: s.id, name: s.name, day: s.day, method: s.method, done: doneIds.indexOf(s.id) >= 0, current: (e.status === 'active' || e.status === 'paused') && s.id === e.currentStepId }; });
  }
  const meetings = tasks.filter(function (t) { return t.outcome === 'meeting_done'; }).length;
  return {
    enrollment: e ? { id: e.id, status: e.status, playbookId: e.playbookId, playbookName: ver ? ver.name : '', version: e.version, startedVersion: e.startedVersion, currentStepId: e.currentStepId,
      startedAt: e.startedAt, startedBy: e.startedBy, resumeAt: e.resumeAt, endedAt: e.endedAt, endReason: e.endReason, history: (e.history || []).slice(-20) } : null,
    step: (e && ver && e.currentStepId) ? (ver.steps.filter(function (s) { return s.id === e.currentStepId; })[0] || null) : null,
    progress: progress, open: open, recent: done.slice(0, 15), meetingsCompleted: meetings,
    playbooks: d.playbooks.filter(function (p) { return p.active; }).map(function (p) { return { id: p.id, name: versionOf(p).name, kind: versionOf(p).kind }; }),
    outcomes: defaults.OUTCOMES.map(function (o) { return { key: o[0], label: o[1] }; }),
  };
}

/** Open outreach tasks, for My Day / the Outreach tab. who = a person's name ('' = everyone). */
function tasksFor(who, opts) {
  opts = opts || {};
  const d = load(), t0 = today(), until = isYmd(opts.until) ? opts.until : t0;
  const paused = {}; d.enrollments.forEach(function (e) { if (e.status === 'paused' && !(e.resumeAt && e.resumeAt <= t0)) paused[e.id] = 1; });
  const norm = function (s) { return String(s || '').trim().toLowerCase(); };
  const blocked = {}; realtors.all().forEach(function (r) { if (isDnc(r)) blocked[r.id] = 1; });
  return d.tasks.filter(function (t) { return t.status === 'open' && !blocked[t.realtorId] && t.dueYmd <= until && !paused[t.enrollmentId] && (!who || norm(t.assignedTo) === norm(who) || (!t.assignedTo && opts.includeUnassigned)); })
    .sort(function (a, b) { return a.dueYmd.localeCompare(b.dueYmd); });
}
function reassign(realtorId, name) {
  const d = load(); let n = 0;
  d.tasks.forEach(function (t) { if (t.realtorId === realtorId && t.status === 'open') { t.assignedTo = str(name, 60); n++; } });
  if (n) save(d); return n;
}
function settings() { return load().settings; }
function saveSettings(me, patch) {
  const d = load(); patch = patch || {};
  ['defaultPlaybookId', 'meetingPlaybookId', 'partnerPlaybookId', 'maintainPlaybookId'].forEach(function (k) { if (patch[k] && pbById(d, patch[k])) d.settings[k] = patch[k]; });
  if (patch.dailyNewLimit != null && isFinite(Number(patch.dailyNewLimit))) d.settings.dailyNewLimit = Math.max(1, Math.min(50, Math.round(Number(patch.dailyNewLimit))));
  if (patch.autoEnroll != null) d.settings.autoEnroll = !!patch.autoEnroll;
  if (patch.callAfterEmailDays != null && isFinite(Number(patch.callAfterEmailDays))) d.settings.callAfterEmailDays = Math.max(1, Math.min(14, Math.round(Number(patch.callAfterEmailDays))));
  if (patch.reminders && typeof patch.reminders === 'object') {
    const cur = d.settings.reminders || {}, pr = patch.reminders;
    d.settings.reminders = { overdueAfterDays: pr.overdueAfterDays != null ? Math.max(0, Math.min(30, Math.round(Number(pr.overdueAfterDays) || 0))) : (cur.overdueAfterDays || 0),
      meetingHeadsUpDays: pr.meetingHeadsUpDays != null ? Math.max(0, Math.min(14, Math.round(Number(pr.meetingHeadsUpDays) || 0))) : (cur.meetingHeadsUpDays == null ? 1 : cur.meetingHeadsUpDays) };
  }
  save(d); return d.settings;
}

// Fill [tokens] in a script for one realtor and one consultant.
function renderScript(text, ctx) {
  ctx = ctx || {}; const r = ctx.realtor || {};
  const first = String(r.name || '').trim().split(/\s+/)[0] || 'there';
  const L = (r.listings || []).filter(function (l) { return l && String(l.street || '').trim(); }).sort(function (a, b) { return String(b.observedAt || '').localeCompare(String(a.observedAt || '')); });
  const refs = r.referredClients || [];
  const map = {
    'first name': first, 'realtor name': String(r.name || '').trim() || first, 'consultant name': String(ctx.consultant || '').trim().split(/\s+/)[0] || 'Blue Heron Flooring',
    'property address': L.length ? String(L[0].street).trim() : 'your listing', 'brokerage': String(r.agency || '').trim() || 'your brokerage',
    'program link': ctx.programLink || '', 'client name': refs.length ? String(refs[refs.length - 1].name || '').split(/\s+/)[0] : 'your client',
  };
  return String(text || '').replace(/\[([^\]]+)\]/g, function (m, k) { const v = map[String(k).trim().toLowerCase()]; return v == null ? m : v; });
}

// ---------- the daily outreach list (Outreach tab + My Day) ----------
function samePerson(a, b) { return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase() && String(a || '').trim() !== ''; }
function lastInteraction(r) {
  const acts = (r.activities || []).filter(function (a) { return a && a.type !== 'Note' || (a && /\]/.test(a.content || '')); }).slice().sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); });
  const a = acts[0]; return a ? { type: a.type, at: a.createdAt, by: a.createdBy || '', text: String(a.content || '').slice(0, 160) } : null;
}
/**
 * What needs doing. who = a person's name; all = everyone (admins). Unassigned work shows for whoever is flagged owner.
 * Returns items grouped as call | text | email | followup | meeting, plus meetings coming up, sequences ready to resume and
 * relationships that need attention, with counts. Nothing here sends anything.
 */
function dailyList(opts) {
  opts = opts || {};
  const d = load(), t0 = today_(), S = d.settings, grace = (S.reminders && S.reminders.overdueAfterDays) || 0;
  const who = opts.all ? '' : String(opts.who || ''), mine = function (name) { return opts.all || samePerson(name, who) || (!String(name || '').trim() && opts.owner); };
  const rmap = {}; realtors.all().forEach(function (r) { rmap[r.id] = r; });
  const paused = {}; d.enrollments.forEach(function (e) { if (e.status === 'paused') paused[e.id] = e; });
  const items = [];
  d.tasks.forEach(function (t) {
    if (t.status !== 'open' || t.dueYmd > t0 || !mine(t.assignedTo)) return;
    const pe = paused[t.enrollmentId]; if (pe && !(pe.resumeAt && pe.resumeAt <= t0)) return;
    const r = rmap[t.realtorId]; if (!r || isDnc(r)) return;
    const pb = t.playbookId ? pbById(d, t.playbookId) : null, ver = pb ? versionOf(pb, t.version) : null;
    const st = (ver && t.stepId) ? ver.steps.filter(function (x) { return x.id === t.stepId; })[0] : null;
    const L = (r.listings || []).filter(function (l) { return l && String(l.street || '').trim(); }).sort(function (a, b) { return String(b.observedAt || '').localeCompare(String(a.observedAt || '')); });
    const group = t.method === 'call' ? 'call' : t.method === 'text' ? 'text' : t.method === 'email' ? 'email' : t.method === 'meeting' ? 'meeting' : 'followup';
    items.push({ taskId: t.id, realtorId: r.id, name: r.name || '', brokerage: r.agency || '', address: L.length ? L[0].street : '', phone: r.phone || '', email: r.email || '',
      status: r.status, assignedTo: t.assignedTo || '', group: group, method: t.method, action: t.name, strategy: ver ? ver.name : '', stepId: t.stepId, dueYmd: t.dueYmd,
      overdue: t.dueYmd < dateSvc.addDays(t0, -grace), daysLate: Math.max(0, dateSvc.daysBetweenYMD(t.dueYmd, t0) || 0), commPrefs: r.commPrefs || {},
      script: st ? renderScript(st.script, { realtor: r, consultant: opts.consultant || t.assignedTo, programLink: opts.programLink }) : '',
      emailSubject: st && st.emailSubject ? renderScript(st.emailSubject, { realtor: r, consultant: opts.consultant || t.assignedTo, programLink: opts.programLink }) : '',
      objective: st ? st.objective : '', outcomes: st && st.outcomes && st.outcomes.length ? st.outcomes.map(function (o) { return { key: o.key, label: o.label }; }) : null,
      last: lastInteraction(r) });
  });
  items.sort(function (a, b) { return (b.overdue - a.overdue) || a.dueYmd.localeCompare(b.dueYmd) || a.name.localeCompare(b.name); });
  // meetings with realtors coming up (from the calendar)
  const ahead = dateSvc.addDays(t0, (S.reminders && S.reminders.meetingHeadsUpDays != null) ? S.reminders.meetingHeadsUpDays : 1);
  let events = []; try { events = require('../data/syncStore').liveRecords('events'); } catch (e) { events = []; }
  const meetings = events.filter(function (e) {
    if (!e || !e.realtorId || e.status === 'CANCELLED' || e.status === 'COMPLETED' || !e.startDateTime) return false;
    const y = dateSvc.toYMD(e.startDateTime); if (!y || y < t0 || y > ahead) return false;
    return opts.all || samePerson(e.assignedTo, who) || (e.alsoAttending || []).some(function (n) { return samePerson(n, who); });
  }).map(function (e) { const r = rmap[e.realtorId] || {}; return { eventId: e.eventId, realtorId: e.realtorId, name: r.name || e.realtorName || '', brokerage: r.agency || '', title: e.title, start: e.startDateTime, location: e.location || '', assignedTo: e.assignedTo || '' }; })
    .sort(function (a, b) { return String(a.start).localeCompare(String(b.start)); });
  // paused sequences whose pause is over
  const resume = d.enrollments.filter(function (e) { return e.status === 'paused' && e.resumeAt && e.resumeAt <= t0; }).map(function (e) {
    const r = rmap[e.realtorId]; if (!r || !mine(r.assignedTo)) return null;
    return { realtorId: r.id, name: r.name, brokerage: r.agency || '', since: e.pausedAt, resumeAt: e.resumeAt, strategy: (versionOf(pbById(d, e.playbookId), e.version) || {}).name || '' };
  }).filter(Boolean);
  // relationships going cold: partners / developing with nothing scheduled and no contact in 45 days
  const hasOpen = {}; d.tasks.forEach(function (t) { if (t.status === 'open') hasOpen[t.realtorId] = 1; });
  const cold = dateSvc.addDays(t0, -45);
  const attention = Object.keys(rmap).map(function (id) { return rmap[id]; }).filter(function (r) {
    const role = realtors.roleOf(r.status); if (role !== 'partner' && role !== 'developing') return false;
    if (hasOpen[r.id] || !mine(r.assignedTo)) return false;
    return !r.lastContactedAt || dateSvc.toYMD(r.lastContactedAt) < cold;
  }).slice(0, 15).map(function (r) { return { realtorId: r.id, name: r.name, brokerage: r.agency || '', status: r.status, lastContactedAt: r.lastContactedAt || null }; });
  const counts = { call: 0, text: 0, email: 0, followup: 0, meeting: 0, overdue: 0, total: items.length, meetingsAhead: meetings.length, resume: resume.length, attention: attention.length };
  items.forEach(function (i) { counts[i.group]++; if (i.overdue) counts.overdue++; });
  return { today: t0, who: opts.all ? 'Everyone' : who, items: items, meetings: meetings, resume: resume, attention: attention, counts: counts, outcomes: defaults.OUTCOMES.map(function (o) { return { key: o[0], label: o[1] }; }) };
}
function today_() { return dateSvc.todayYMD(); }
/** realtorIds with an active/paused strategy or an open outreach task (My Day uses this to avoid a second reminder). */
function coveredRealtors() {
  const d = load(), out = {};
  d.enrollments.forEach(function (e) { if (e.status === 'active' || e.status === 'paused') out[e.realtorId] = 1; });
  d.tasks.forEach(function (t) { if (t.status === 'open') out[t.realtorId] = 1; });
  return out;
}

// ---------- A/B tests: new prospects are split between two strategies ----------
function activeTest(d) { return (d.settings.abTests || []).filter(function (t) { return t.active; })[0] || null; }
function pickArm(d, t) {
  if (t.random) return Math.random() < 0.5 ? 'A' : 'B';
  const n = { A: 0, B: 0 }; d.enrollments.forEach(function (e) { if (e.abTest && e.abTest.testId === t.id) n[e.abTest.arm]++; });
  return n.A <= n.B ? 'A' : 'B';   // alternate so the two sides stay even
}
function startAbTest(me, body) {
  body = body || {};
  const d = load();
  if (!pbById(d, body.armA) || !pbById(d, body.armB) || body.armA === body.armB) throw fail('two_strategies', 'Pick two different strategies to compare.');
  (d.settings.abTests || []).forEach(function (t) { if (t.active) { t.active = false; t.endedAt = nowISO(); t.endedBy = byName(me); } });
  const t = { id: rid('ab'), name: str(body.name, 120) || (versionOf(pbById(d, body.armA)).name + ' vs ' + versionOf(pbById(d, body.armB)).name), armA: body.armA, armB: body.armB,
    random: body.random !== false, minPerArm: Math.max(5, Math.min(500, Math.round(Number(body.minPerArm) || 30))), active: true, startedAt: nowISO(), startedBy: byName(me), endedAt: null };
  d.settings.abTests = (d.settings.abTests || []).concat([t]); save(d); return t;
}
function endAbTest(me, id) {
  const d = load(), t = (d.settings.abTests || []).filter(function (x) { return x.id === id; })[0];
  if (!t) throw fail('not_found', 'Test not found.', 404);
  t.active = false; t.endedAt = nowISO(); t.endedBy = byName(me); save(d); return t;
}
function abTests() { return (load().settings.abTests || []).slice().reverse(); }

// ---------- one time: the flyer link in the starting templates that get EMAILED shows as words ----------
// Only a template still worded exactly as it started is changed (saved as a new version, so the old one can be restored);
// anything someone already edited is left alone. Each change runs once (settings.linkUpgrades remembers it).
// Sent as a text, the same link reads "View Our Seller’s Solutions Program: https://…".
const LINK_WORDS = 'View Our Seller’s Solutions Program';
const LINK_UPGRADES = [
  { key: 'openhouse', playbookId: 'pb_openhouse', from: 'Seller’s Solutions Program:\n[Program Link]', to: '[' + LINK_WORDS + ']([Program Link])' },
  { key: 'brokerage', playbookId: 'pb_brokerage', from: "Here's our flyer: [Program Link]", to: "Here's our flyer: [" + LINK_WORDS + ']([Program Link])' },
  // Yard Sign Day 10 "Value-Based Follow-Up": a text step that is often sent as an email (it has an email subject)
  { key: 'yard_value', playbookId: 'pb_yard', stepId: 'y4', from: 'flyer so you have it for your next listing: [Program Link]', to: 'flyer so you have it for your next listing:\n[' + LINK_WORDS + ']([Program Link])' },
];
// ---------- one time: the first written message of every starting strategy carries the Seller's Solutions flyer ----------
// Adds the flyer line to the end of the step (nothing already written is removed) when it has no program link yet; saved as a new version so the old one can be restored.
const FIRST_LINK_STEPS = { pb_yard: 'y2', pb_listing: 'n1', pb_reengage: 'r1', pb_office: 'of1', pb_social: 'so1' };
function addFirstLinks() {
  const d0 = load(); if (d0.settings.firstLinksAt) return { skipped: true };
  const link = require('./defaultPlaybooks').FIRST_LINK, done = [];
  Object.keys(FIRST_LINK_STEPS).forEach(function (pid) {
    const d1 = load(), pb = pbById(d1, pid); if (!pb) return;
    const ver = versionOf(pb); let changed = false;
    const steps = clone(ver.steps).map(function (st) {
      if (st.id === FIRST_LINK_STEPS[pid] && typeof st.script === 'string' && st.script.indexOf('[Program Link]') < 0) { st.script = st.script.replace(/\s+$/, '') + link; changed = true; }
      return st;
    });
    if (changed) { savePlaybook('Liberty OS', { id: pb.id, name: ver.name, description: ver.description, kind: ver.kind, afterLast: ver.afterLast, steps: steps }, { note: 'First message now includes the Seller’s Solutions flyer' }); done.push(pid); }
  });
  const d2 = load(); d2.settings.firstLinksAt = nowISO(); save(d2);
  if (done.length) logger.info('outreach templates: first message now carries the program flyer', { strategies: done });
  return { upgraded: done };
}
function upgradeLinkWords() {
  const d = load(); const doneKeys = Object.assign({}, d.settings.linkUpgrades || {});
  if (d.settings.linkWordsAt) { doneKeys.openhouse = doneKeys.openhouse || d.settings.linkWordsAt; doneKeys.brokerage = doneKeys.brokerage || d.settings.linkWordsAt; }
  const todo = LINK_UPGRADES.filter(function (u) { return !doneKeys[u.key]; });
  if (!todo.length) return { skipped: true };
  const done = [];
  todo.forEach(function (u) {
    const d1 = load(), pb = pbById(d1, u.playbookId);
    if (pb) {
      const ver = versionOf(pb); let changed = false;
      const steps = clone(ver.steps).map(function (st) {
        const emailed = st.method === 'email' || !!st.emailSubject;
        if (emailed && (!u.stepId || st.id === u.stepId) && typeof st.script === 'string' && st.script.indexOf(u.from) >= 0 && st.script.indexOf('](') < 0) { st.script = st.script.replace(u.from, u.to); changed = true; }
        return st;
      });
      if (changed) {
        savePlaybook('Liberty OS', { id: pb.id, name: ver.name, description: ver.description, kind: ver.kind, afterLast: ver.afterLast, steps: steps }, { note: 'Flyer link shows as “' + LINK_WORDS + '”' });
        done.push(pb.id);
      }
    }
    doneKeys[u.key] = nowISO();
  });
  const d2 = load(); d2.settings.linkUpgrades = doneKeys; d2.settings.linkWordsAt = d2.settings.linkWordsAt || nowISO(); save(d2);
  if (done.length) logger.info('outreach templates: flyer link now shows as words', { strategies: done });
  return { upgraded: done };
}

// ---------- automatic enrollment (new realtors, and the one-time move of everyone already on the list) ----------
// Where a realtor starts, by status role. Earlier steps show as done "before tracking" so the progress bar is honest.
function placementFor(d, role, r) {
  const S = d.settings;
  if (role === 'new' && r && r.source === 'Open house') { const oh = pbById(d, S.openHousePlaybookId); if (oh && oh.active) return { playbookId: oh.id, stepId: null, openHouse: true }; }   // met at their open house: the open-house email first
  if (role === 'new' && r && r.source === 'Office visit') { const ov = pbById(d, S.officeVisitPlaybookId); if (ov && ov.active) return { playbookId: ov.id, stepId: null, openHouse: true }; }   // met when we stopped in at their office
  if (role === 'new' && r && r.source === 'Networking / event') { const so = pbById(d, S.socialPlaybookId); if (so && so.active) return { playbookId: so.id, stepId: null, openHouse: true }; }   // met socially: build the relationship first
  if (role === 'new' && r && r.source === 'Lunch & Learn') { const lu = pbById(d, S.lunchPlaybookId); if (lu && lu.active) return { playbookId: lu.id, stepId: null, openHouse: true }; }   // met at one of our Lunch & Learns: the thank-you email first
  if (role === 'new') return { playbookId: S.defaultPlaybookId, stepId: null };
  if (role === 'attempted') return { playbookId: 'pb_yard', stepId: 'y3' };
  if (role === 'established' || role === 'followup') return { playbookId: 'pb_yard', stepId: 'y4' };
  if (role === 'developing') return { playbookId: 'pb_yard', stepId: 'y5' };
  if (role === 'meeting') return { playbookId: S.meetingPlaybookId, stepId: 'm3' };
  if (role === 'partner') return { playbookId: S.partnerPlaybookId, stepId: 'p3' };
  return null;   // inactive, do not contact, or a custom status: left alone
}
function isSunday(ymd) { return new Date(ymd + 'T12:00:00Z').getUTCDay() === 0; }
// Spread automatic first tasks so nobody gets 40 calls on one day: at most dailyNewLimit per person per day, no Sundays.
function staggerDay(d, who, fromYmd, load) {
  const limit = d.settings.dailyNewLimit || 5, key = String(who || '').toLowerCase();
  let day = fromYmd; if (isSunday(day)) day = addDays(day, 1);
  for (let i = 0; i < 400; i++) {
    const k = key + '|' + day;
    if (load[k] == null) load[k] = d.tasks.filter(function (t) { return t.status === 'open' && t.source === 'auto' && String(t.assignedTo || '').toLowerCase() === key && t.dueYmd === day; }).length;
    if (load[k] < limit) { load[k]++; return day; }
    day = addDays(day, 1); if (isSunday(day)) day = addDays(day, 1);
  }
  return day;
}
// Put one realtor into the right strategy in memory (no save). Returns the enrollment or null.
// The person adding a realtor can pick the strategy (or "none yet") instead of letting the app choose from how we found them.
let forcedStart = null;
function withStart(playbookId, fn) { forcedStart = playbookId || null; try { return fn(); } finally { forcedStart = null; } }
function placeInMemory(d, r, opts) {
  opts = opts || {};
  if (!r || activeEnrollment(d, r.id)) return null;
  const role = realtors.roleOf(r.status);
  if (isDnc(r)) return null;
  if (forcedStart === 'none') return null;
  const picked = forcedStart && forcedStart !== 'auto' ? pbById(d, forcedStart) : null;
  const where = picked ? { playbookId: picked.id, stepId: null, openHouse: true } : placementFor(d, role, r); if (!where) return null;
  let ab = null;
  const test = role === 'new' && !opts.noTest && !where.openHouse && !picked ? activeTest(d) : null;
  if (test && pbById(d, test.armA) && pbById(d, test.armB)) { const arm = pickArm(d, test); ab = { testId: test.id, arm: arm }; where.playbookId = arm === 'A' ? test.armA : test.armB; where.stepId = null; }
  let pb = pbById(d, where.playbookId); if (!pb || (!pb.active && !ab)) pb = pbById(d, d.settings.defaultPlaybookId);
  if (!pb) return null;
  const ver = versionOf(pb), live = liveSteps(ver); if (!live.length) return null;
  const first = (where.stepId && live.filter(function (x) { return x.id === where.stepId; })[0]) || live[0];
  const by = 'Liberty OS', idx = live.indexOf(first);
  const prior = live.slice(0, idx).map(function (x) { return { stepId: x.id, taskId: null, outcome: 'before_tracking', at: nowISO(), by: by }; });
  const e = { id: rid('e'), realtorId: r.id, playbookId: pb.id, version: ver.v, startedVersion: ver.v, status: 'active', currentStepId: first.id, completed: prior,
    startedAt: nowISO(), startedBy: by, startYmd: today(), pausedAt: null, resumeAt: null, endedAt: null, endReason: '', abTest: ab,
    history: [{ at: nowISO(), by: by, what: 'Added to “' + ver.name + '”' + (ab ? ' (A/B test, side ' + ab.arm + ')' : '') + (idx > 0 ? ' at “' + first.name + '” (based on their status: ' + r.status + ')' : '') + (opts.why ? ' — ' + opts.why : '') }] };
  d.enrollments.push(e);
  // due: their existing follow-up date if it's still ahead; otherwise today (added by a person) or spread out (bulk)
  const fu = r.nextFollowUpAt ? dateSvc.toYMD(r.nextFollowUpAt) : '';
  let due = fu ? fu : (opts.person ? today() : staggerDay(d, r.assignedTo || '', today(), opts.load || {}));   // their own date is kept, even if it's overdue
  const t = { id: rid('t'), realtorId: r.id, enrollmentId: e.id, playbookId: pb.id, version: ver.v, stepId: first.id, name: first.name, method: first.method, dueYmd: due,
    assignedTo: r.assignedTo || '', status: 'open', outcome: null, notes: '', createdAt: nowISO(), createdBy: by, completedAt: null, completedBy: null, reschedules: [], source: 'auto' };
  d.tasks.push(t);
  return e;
}
/** A realtor met at an office stop-in starts their sequence on the day of the visit: Day 1 = the visit, so a visit logged late has its
 *  first step due today rather than in the past, and the later steps keep their gaps. Only touches a brand-new Office Drop-In enrollment. */
function alignToVisit(realtorId, visitYmd) {
  if (!isYmd(visitYmd)) return false;
  const d = load();
  const e = d.enrollments.filter(function (x) { return x.realtorId === realtorId && x.status === 'active' && x.playbookId === d.settings.officeVisitPlaybookId && !(x.completed || []).some(function (c) { return c.outcome !== 'before_tracking'; }); })[0];
  if (!e) return false;
  const t = d.tasks.filter(function (x) { return x.enrollmentId === e.id && x.status === 'open'; })[0];
  const pb = pbById(d, e.playbookId), ver = pb && versionOf(pb, e.version), live = ver ? liveSteps(ver) : [];
  const first = live.filter(function (x) { return x.id === e.currentStepId; })[0];
  if (!t || !first) return false;
  e.startYmd = visitYmd;
  const due = addDays(visitYmd, Math.max(0, first.day - 1));
  t.dueYmd = due < today() ? today() : due;
  e.history.push({ at: nowISO(), by: 'Liberty OS', what: 'Day 1 set to the office visit (' + visitYmd + ')' });
  save(d);
  try { realtors.setFollowUps(Object.fromEntries([[realtorId, new Date(t.dueYmd + 'T16:00:00Z').toISOString()]])); } catch (err) { /* the task is what matters */ }
  return true;
}
/** One time: put every realtor already on the list into a strategy. Notes, history and statuses are untouched. */
function backfill() {
  const d = load();
  if (d.settings.backfilledAt) return { already: d.settings.backfilledAt };
  const all = realtors.all(), load2 = {}, follow = {}, counts = {};
  // earliest-found first, so the oldest prospects get the earliest slots
  all.slice().sort(function (a, b) { return String(a.createdAt || '').localeCompare(String(b.createdAt || '')); }).forEach(function (r) {
    const e = placeInMemory(d, r, { load: load2, noTest: true, why: 'moved in automatically when outreach strategies started' });
    if (!e) { counts.skipped = (counts.skipped || 0) + 1; return; }
    counts[e.playbookId] = (counts[e.playbookId] || 0) + 1;
    const t = d.tasks.filter(function (x) { return x.enrollmentId === e.id && x.status === 'open'; })[0];
    if (t && !r.nextFollowUpAt) follow[r.id] = new Date(t.dueYmd + 'T16:00:00Z').toISOString();   // never overwrite a date someone set
  });
  d.settings.backfilledAt = nowISO(); d.settings.autoEnroll = true; d.settings.followUpRepairAt = nowISO();
  save(d);
  realtors.setFollowUps(follow);
  logger.info('outreach backfill', counts);
  return { counts: counts, at: d.settings.backfilledAt };
}
// New realtors (from a sign, an import, Imported referrals or Liberty AI) join automatically once auto-enroll is on.
realtors.onCreate(function (list, how) {
  const d = load(); if (!d.settings.autoEnroll) return;
  const ld = {}, follow = {};
  list.forEach(function (r) {
    const e = placeInMemory(d, r, { person: how === 'person', load: ld });
    const t = e && d.tasks.filter(function (x) { return x.enrollmentId === e.id && x.status === 'open'; })[0];
    if (t) follow[r.id] = new Date(t.dueYmd + 'T16:00:00Z').toISOString();
  });
  save(d); if (Object.keys(follow).length) realtors.setFollowUps(follow);
});

module.exports = {
  FILE: FILE, METHODS: METHODS, THEN: THEN, OUTCOMES: defaults.OUTCOMES,
  listPlaybooks: listPlaybooks, getPlaybook: getPlaybook, getVersion: getVersion, savePlaybook: savePlaybook, duplicatePlaybook: duplicatePlaybook, restoreVersion: restoreVersion, setActive: setActive,
  enroll: enroll, complete: complete, reschedule: reschedule, skip: skip, addTask: addTask, pause: pause, resume: resume, stop: stop, jumpTo: jumpTo,
  alignToVisit: alignToVisit, afterEmail: afterEmail, withStart: withStart, forRealtor: forRealtor, tasksFor: tasksFor, backfill: backfill, repairBackfillDates: repairBackfillDates, upgradeLinkWords: upgradeLinkWords, addFirstLinks: addFirstLinks, followUpSetByHand: followUpSetByHand, today: dailyList, startAbTest: startAbTest, endAbTest: endAbTest, abTests: abTests, coveredRealtors: coveredRealtors, reassign: reassign, settings: settings, saveSettings: saveSettings, renderScript: renderScript,
  _load: load,
};
