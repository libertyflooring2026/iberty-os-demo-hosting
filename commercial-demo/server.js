'use strict';
/**
 * Liberty OS — Commercial Demonstration Platform (fictional data only).
 * Zero dependencies. Completely separate from the Liberty Flooring Solutions application:
 * own process, own port, own data folder; it never reads the production disk or credentials.
 *
 *   node server.js            → http://127.0.0.1:4600
 *   PORT=4700 node server.js
 *   HOST=0.0.0.0 node server.js   (only if you deliberately want other devices on your network to reach it)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const api = require('./src/api');
const store = require('./src/store');

const PORT = Number(process.env.PORT || 4600);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const VALID_ACTOR = /^(dlr_[a-z0-9]+|hq|public)$/;

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'");
}

function readCookie(req, name) {
  const h = req.headers.cookie || '';
  const m = h.split(/;\s*/).map(function (kv) { return kv.split('='); }).find(function (kv) { return kv[0] === name; });
  return m ? decodeURIComponent(m.slice(1).join('=')) : null;
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store, private', 'Vary': 'Cookie' });
  res.end(body);
}

const rate = new Map(); // simple per-IP limit for the public application form
function rateLimited(ip) {
  const now = Date.now(), win = 3600000, max = 10;
  const arr = (rate.get(ip) || []).filter(function (t) { return now - t < win; });
  arr.push(now); rate.set(ip, arr);
  return arr.length > max;
}

// The savings calculator has one implementation, on the website (commercial-site/public/calc.js); the packaged demo carries a copy.
const CALC = [path.join(__dirname, '..', 'commercial-site', 'public', 'calc.js'), path.join(__dirname, 'public', 'vendor', 'calc.js')].filter(function (f) { return fs.existsSync(f); })[0];
function serveStatic(req, res, urlPath) {
  if (urlPath === '/calc.js' && CALC) {
    return fs.readFile(CALC, function (err, buf) { if (err) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-cache' }); res.end(buf); });
  }
  let rel = urlPath === '/' || urlPath === '/join' || urlPath === '/app' ? '/index.html' : urlPath;
  const file = path.normalize(path.join(PUBLIC, rel));
  if (file.indexOf(PUBLIC) !== 0) { res.writeHead(403); return res.end(); }
  fs.readFile(file, function (err, buf) {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

function handler(req, res) {
  securityHeaders(res);
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === '/health') return sendJSON(res, 200, { ok: true, service: 'liberty-os-commercial-demo', demo: true, builtAt: store.get().builtAt });
  if (u.pathname.indexOf('/api/') !== 0) return serveStatic(req, res, u.pathname);

  const query = Object.fromEntries(u.searchParams.entries());
  let actorId = readCookie(req, 'demo_actor');
  if (!actorId || !VALID_ACTOR.test(actorId)) actorId = 'public';

  // Account switcher (demo only; strictly separate from any real authentication).
  if (req.method === 'POST' && u.pathname === '/api/demo/actor') {
    return readBody(req, res, function (body) {
      const want = String(body.actor || '');
      const ok = want === 'hq' || want === 'public' || store.get().retailers.some(function (d) { return d.id === want; });
      if (!ok) return sendJSON(res, 400, { error: 'unknown_actor' });
      res.setHeader('Set-Cookie', 'demo_actor=' + encodeURIComponent(want) + '; Path=/; HttpOnly; SameSite=Strict');
      sendJSON(res, 200, { ok: true, actor: want });
    });
  }
  if (req.method === 'POST' && u.pathname === '/api/demo/reset') {
    const ra = req.socket.remoteAddress || '';
    if (!/^(127\.|::1$|::ffff:127\.)/.test(ra)) return sendJSON(res, 403, { error: 'local_only', message: 'Demo reset only works on the demo computer itself.' });
  }
  if (req.method === 'POST' && u.pathname === '/api/applications') {
    const ip = req.socket.remoteAddress || 'unknown';
    if (rateLimited(ip)) return sendJSON(res, 429, { error: 'rate_limited', message: 'Too many submissions. Try again later.' });
  }

  const run = function (body) {
    try {
      const out = api.route(req.method, u.pathname, query, body || {}, actorId, { osPreview: osPreviewUp });
      if (out && out.__svg) { res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store, private' }); return res.end(out.__svg); }
      sendJSON(res, 200, out);
    } catch (e) {
      if (e instanceof api.HttpError) return sendJSON(res, e.status, { error: e.code, message: e.message });
      console.error('[demo] error', e && e.stack);
      sendJSON(res, 500, { error: 'server_error', message: 'Something went wrong. The demo data was not changed.' });
    }
  };
  if (req.method === 'GET' || req.method === 'HEAD') return run({});
  readBody(req, res, run);
}

function readBody(req, res, cb) {
  let size = 0; const chunks = [];
  req.on('data', function (c) { size += c.length; if (size > 64 * 1024) { sendJSON(res, 413, { error: 'too_large' }); req.destroy(); } else chunks.push(c); });
  req.on('end', function () {
    if (res.writableEnded) return;
    if (!chunks.length) return cb({});
    try { cb(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { sendJSON(res, 400, { error: 'bad_json' }); }
  });
}

// Is the real Liberty OS preview (os/run.js) running on this computer? Checked every 15 s, local only.
let osPreviewUp = false;
function checkOsPreview() {
  const url = (process.env.DEMO_OS_URL || 'http://127.0.0.1:4601') + '/api/health';
  if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) { osPreviewUp = false; return; }
  fetch(url, { signal: AbortSignal.timeout(800) }).then(function (r) { osPreviewUp = r.ok; }).catch(function () { osPreviewUp = false; });
}

function start(port, host) {
  store.load();
  checkOsPreview(); setInterval(checkOsPreview, 15000).unref();
  const server = http.createServer(handler);
  return new Promise(function (resolve) { server.listen(port, host, function () { resolve(server); }); });
}

if (require.main === module) {
  start(PORT, HOST).then(function (s) {
    const a = s.address();
    console.log('Liberty OS commercial demo (FICTIONAL DATA) → http://' + (a.address === '0.0.0.0' ? 'localhost' : a.address) + ':' + a.port);
  }).catch(function (e) { console.error(e.message); process.exit(1); });
}

module.exports = { start, handler };
