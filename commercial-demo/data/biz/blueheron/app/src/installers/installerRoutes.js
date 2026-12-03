'use strict';
/**
 * Installers — API routes, merged into src/routes.js with one line.
 * Everything under /api/installers sits behind the shared Liberty access code (see server.js).
 * Deleting an installer is for Marcus only (judged by the verified sign-in, x-liberty-user).
 */
const installers = require('./installerStore');
const calendarFeed = require('../calendarFeed');
const installerBusy = require('../installerBusy');
const sync = require('../data/syncStore');
const team = require('../team/teamStore');
const quoteShare = require('../quoteShare');

function ok(body) { return Promise.resolve({ status: 200, body: body }); }
function bad(msg, status) { return Promise.resolve({ status: status || 400, body: { error: 'bad_request', message: msg } }); }
function notFound() { return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'That installer isn’t on the list any more.' } }); }
function who(req) { try { return team.verify(req && req.headers && req.headers['x-liberty-user']); } catch (e) { return null; } }
function byName(req) { const w = who(req); return w ? w.name : ''; }
function run(fn) {
  let r;
  try { r = fn(); } catch (e) { if (e && e.bad) return bad(e.friendly || 'Check the details and try again.', e.status); throw e; }
  if (r === null) return notFound();
  return ok({ ok: true, installer: r });
}

/** Everything the screen shows for each installer: record + their page link + calendar-sharing status. */
function withLinks(list, req) {
  let L = { installers: [] };
  try { L = calendarFeed.links(quoteShare.baseUrl(req), list.filter(function (x) { return x.active; }).map(function (x) { return x.name; })); } catch (e) { /* links are extra */ }
  const bySlug = {};
  (L.installers || []).forEach(function (i) { bySlug[installers.slug(i.name)] = i; });
  return list.map(function (x) {
    const l = bySlug[installers.slug(x.name)];
    return Object.assign({}, x, { pageLink: l ? l.page : '', calendar: installerBusy.status(x.name) });
  });
}

/** A rename reaches the calendar: events, the installer's link and their booked days follow the new name. */
function carryRename(oldName, newName) {
  const s = installers.slug(oldName), at = new Date().toISOString();
  const moved = sync.liveRecords('events').filter(function (e) { return e && e.crewId && installers.slug(e.crewId) === s; })
    .map(function (e) {
      return Object.assign({}, e, { crewId: newName, assignedInstallerName: newName, assignedCrewName: newName, assignedInstallerId: 'crew_' + installers.slug(newName), assignedCrewId: 'crew_' + installers.slug(newName), updatedAt: at });
    });
  if (moved.length) sync.pushChanges('events', moved, []);
  try { calendarFeed.renameCrew(oldName, newName); } catch (e) { /* ignore */ }
  try { installerBusy.rename(oldName, newName); } catch (e) { /* ignore */ }
  return moved.length;
}

const handlers = {
  'GET /api/installers': function (q, body, req) {
    return ok({ installers: withLinks(installers.list(), req), trades: installers.TRADES, docTypes: installers.DOC_TYPES, canDelete: team.can(who(req), 'deleteRecords'), maxFileBytes: installers.MAX_FILE });
  },
  'POST /api/installers': function (q, body, req) {
    return run(function () { return installers.create(body || {}, byName(req)); });
  },
  'POST /api/installers/update': function (q, body, req) {
    body = body || {};
    if (!body.id) return bad('id is required.');
    let r;
    try { r = installers.update(body.id, body, byName(req)); } catch (e) { if (e && e.bad) return bad(e.friendly, e.status); throw e; }
    if (!r) return notFound();
    const moved = r.renamedFrom ? carryRename(r.renamedFrom, r.installer.name) : 0;
    return ok({ ok: true, installer: r.installer, renamedFrom: r.renamedFrom, eventsMoved: moved });
  },
  'POST /api/installers/delete': function (q, body, req) {
    body = body || {};
    if (!team.can(who(req), 'deleteRecords')) return Promise.resolve({ status: 403, body: { error: 'owner_only', message: 'Deleting an installer needs permission from Marcus. You can mark them inactive instead.' } });
    if (!body.id) return bad('id is required.');
    const name = installers.remove(body.id);
    if (name === null) return notFound();
    try { calendarFeed.removeCrew(name); } catch (e) { /* ignore */ }
    try { installerBusy.remove(name); } catch (e) { /* ignore */ }
    return ok({ ok: true, deleted: name });
  },
  // Raw file body (PDF or photo), details in the query string.
  'POST /api/installers/doc': function (q, body, req) {
    if (body && body.tooLarge) return bad('That file is too large (15 MB max).', 413);
    const buf = body && body.__raw;
    return run(function () { return installers.addDoc(q.get('id') || '', buf, { type: q.get('type') || '', expires: q.get('expires') || '', name: q.get('name') || '' }, byName(req)); });
  },
  'POST /api/installers/doc/update': function (q, body, req) {
    body = body || {};
    return run(function () { return installers.updateDoc(body.id, body.docId, { type: body.type, expires: body.expires }, byName(req)); });
  },
  'POST /api/installers/doc/delete': function (q, body) {
    body = body || {};
    return run(function () { return installers.removeDoc(body.id, body.docId); });
  },
  'POST /api/installers/doc/link': function (q, body, req) {
    body = body || {};
    const p = installers.docLink(body.id, body.docId);
    if (!p) return notFound();
    return ok({ url: quoteShare.baseUrl(req) + p });
  },
  // For the calendar: insurance standing of an installer on the job's day.
  'GET /api/installers/insurance': function (q) {
    return ok({ insurance: installers.insuranceOn(q.get('name') || '', q.get('day') || '') });
  },
};

module.exports = { handlers };
