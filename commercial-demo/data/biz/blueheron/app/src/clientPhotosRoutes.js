'use strict';
/** Client photos — API routes (behind the shared Liberty access code, see server.js). The open /photo/<id> picture route is in server.js. */
const photos = require('./clientPhotos');
const team = require('./team/teamStore');

function ok(body) { return Promise.resolve({ status: 200, body: body }); }
function bad(msg, status) { return Promise.resolve({ status: status || 400, body: { error: 'bad_request', message: msg } }); }
function who(req) { try { return team.verify(req && req.headers && req.headers['x-liberty-user']); } catch (e) { return null; } }
function run(fn) {
  let r;
  try { r = fn(); } catch (e) { if (e && e.bad) return bad(e.friendly || 'Check the details and try again.', e.status); throw e; }
  if (r === null || r === false) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'That photo isn’t there any more.' } });
  return ok(r);
}

const handlers = {
  'GET /api/client-photos': function (q) { return run(function () { return { photos: photos.list(q.get('clientId') || '') }; }); },
  // A picture (already shrunk by the app) as data: URLs, with its preview.
  'POST /api/client-photos': function (q, body, req) {
    body = body || {}; const w = who(req);
    return run(function () { return { photo: photos.add(body.clientId, body, w ? w.name : '') }; });
  },
  'POST /api/client-photos/caption': function (q, body) { body = body || {}; return run(function () { const p = photos.setCaption(body.clientId, body.id, body.caption); return p && { photo: p }; }); },
  'POST /api/client-photos/delete': function (q, body) { body = body || {}; return run(function () { return photos.remove(body.clientId, body.id) && { ok: true }; }); },
  'POST /api/client-photos/purge': function (q, body) { body = body || {}; return run(function () { return { deleted: photos.purge(body.clientId) }; }); },
  'POST /api/client-photos/move': function (q, body) { body = body || {}; return run(function () { return { moved: photos.move(body.from, body.to) }; }); },
};
module.exports = { handlers };
