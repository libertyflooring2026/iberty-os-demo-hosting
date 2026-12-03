'use strict';
/**
 * Job site: the installer's "I've arrived / I'm leaving" buttons and job photos, plus the office's view of them and the
 * install-time estimate.
 *
 *   /api/jobsite/*   OPEN. The installer's own page (/wo/<token>). The work order's token is the credential, like the work order itself.
 *   /api/jobtimes/*  GATED by the Liberty access code (server.js). The office app: look at a job's times and photos, fix times, ask for an estimate.
 */
const jobTimes = require('./jobTimes');
const jobPhotos = require('./jobPhotos');
const workOrders = require('./workOrders');

function ok(body) { return Promise.resolve({ status: 200, body: body }); }
function bad(msg, status) { return Promise.resolve({ status: status || 400, body: { error: 'bad_request', message: msg } }); }
function run(fn) {
  let r;
  try { r = fn(); } catch (e) { if (e && e.bad) return bad(e.friendly || 'Check the details and try again.', e.status); throw e; }
  if (r === null || r === false) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'That isn’t there any more.' } });
  return ok(r);
}
function tokenOf(v) { v = String(v || '').toLowerCase(); if (!workOrders.TOKEN_RE.test(v)) { const e = new Error('bad_token'); e.bad = true; e.friendly = 'This job link isn’t valid.'; e.status = 404; throw e; } return v; }
function installerOf(token) { try { const r = workOrders.load(token); return (r && r.data && r.data.job && r.data.job.installer) || ''; } catch (e) { return ''; } }
function roomsOf(token) { try { const r = workOrders.load(token); return ((r && r.data && r.data.rooms) || []).map(function (x) { return x.name; }).filter(Boolean); } catch (e) { return []; } }

function snapshot(token) {
  return { job: jobTimes.state(token), photos: jobPhotos.grouped(token), rooms: roomsOf(token) };
}

const handlers = {
  // ---- the installer ----
  'GET /api/jobsite': function (q) { return run(function () { return snapshot(tokenOf(q.get('t'))); }); },
  'POST /api/jobsite/arrive': function (q, body) { body = body || {}; return run(function () { const t = tokenOf(body.t); jobTimes.arrive(t, { crew: body.crew }); jobPhotos.relabel(t); return snapshot(t); }); },
  'POST /api/jobsite/leave': function (q, body) { body = body || {}; return run(function () { const t = tokenOf(body.t); jobTimes.leave(t, { done: body.done === true }); jobPhotos.relabel(t); return snapshot(t); }); },
  'POST /api/jobsite/reopen': function (q, body) { body = body || {}; return run(function () { const t = tokenOf(body.t); jobTimes.reopen(t); jobPhotos.relabel(t); return snapshot(t); }); },
  'POST /api/jobsite/photo': function (q, body) {
    body = body || {};
    return run(function () { const t = tokenOf(body.t); jobTimes.state(t); const p = jobPhotos.add(t, body, installerOf(t)); return Object.assign(snapshot(t), { added: p.id }); });
  },
  'POST /api/jobsite/photo/update': function (q, body) {
    body = body || {};
    return run(function () { const t = tokenOf(body.t); const p = jobPhotos.update(t, body.id, body); return p && snapshot(t); });
  },
  'POST /api/jobsite/photo/delete': function (q, body) {
    body = body || {};
    return run(function () { const t = tokenOf(body.t); return jobPhotos.remove(t, body.id) && snapshot(t); });
  },

  // ---- the office ----
  'GET /api/jobtimes/job': function (q) {
    return run(function () {
      let t = q.get('token') || ''; if (!t) t = workOrders.tokenForEvent(q.get('eventId') || '');
      if (!t) return { none: true };
      return Object.assign({ token: t }, snapshot(tokenOf(t)));
    });
  },
  'POST /api/jobtimes/edit': function (q, body) { body = body || {}; return run(function () { const t = tokenOf(body.token); jobTimes.edit(t, body); jobPhotos.relabel(t); return Object.assign({ token: t }, snapshot(t)); }); },
  'POST /api/jobtimes/photo/update': function (q, body) { body = body || {}; return run(function () { const t = tokenOf(body.token); const p = jobPhotos.update(t, body.id, body); return p && Object.assign({ token: t }, snapshot(t)); }); },
  'POST /api/jobtimes/photo/delete': function (q, body) { body = body || {}; return run(function () { const t = tokenOf(body.token); return jobPhotos.remove(t, body.id) && Object.assign({ token: t }, snapshot(t)); }); },
  'POST /api/jobtimes/estimate': function (q, body) { body = body || {}; return ok({ estimate: jobTimes.estimate(body.features) }); },
  'GET /api/jobtimes/summary': function () { return ok({ status: jobTimes.status(), jobs: jobTimes.list().slice(0, 200) }); },
};
module.exports = { handlers };
