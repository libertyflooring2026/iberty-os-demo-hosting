'use strict';
/**
 * Blue Heron Flooring backend — Phase 1 (READ-ONLY Catalog integration).
 * Zero external dependencies: uses only Node's built-in http module.
 *
 *   Browser (Liberty OS app)  ->  THIS backend  ->  Catalog API
 *
 * The browser talks only to this service. Catalog credentials live in
 * environment variables on the server and are never sent to the browser.
 *
 * Start:  node server.js      (runs in mock mode by default — see .env.example)
 */
const http = require('http');
const fs = require('fs');
const zlib = require('zlib');
const pathMod = require('path');
const { URL } = require('url');
const config = require('./src/config');
const logger = require('./src/logger');
const { handlers } = require('./src/routes');

// The built Liberty OS app is served from here so ONE https URL hosts both the app and
// its API (same origin => no CORS, mic works over https, nothing to configure).
const APP_HTML = pathMod.join(__dirname, 'public', 'index.html');
// Speed: the app page is ~1.2 MB of text. It is read from disk once per change (not per visit) and sent
// compressed (about 4x smaller) to browsers that accept it — the compressed copy is also made once per change.
const fileCache = new Map(); // file -> { mtimeMs, buf, gz }
function cachedFile(file, cb) {
  fs.stat(file, function (err, st) {
    if (err) return cb(err);
    const hit = fileCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs) return cb(null, hit);
    fs.readFile(file, function (err2, buf) {
      if (err2) return cb(err2);
      const entry = { mtimeMs: st.mtimeMs, buf: buf, gz: null };
      zlib.gzip(buf, { level: 9 }, function (e3, gz) { if (!e3) entry.gz = gz; fileCache.set(file, entry); cb(null, entry); });
    });
  });
}
function sendStatic(req, res, file, type, cors, missing) {
  cachedFile(file, function (err, entry) {
    if (err) { res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, cors)); return res.end(missing); }
    const h = Object.assign({ 'Content-Type': type, 'Cache-Control': 'no-store', 'Vary': 'Accept-Encoding' }, cors);
    if (entry.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      h['Content-Encoding'] = 'gzip'; h['Content-Length'] = entry.gz.length;
      res.writeHead(200, h); return res.end(entry.gz);
    }
    res.writeHead(200, h); res.end(entry.buf);
  });
}
function serveApp(req, res, cors) {
  // Link-preview fetchers get the Blue Heron card; people get the cached app file exactly as before.
  let bot = false; try { bot = require('./src/quoteShare').isBot(req.headers['user-agent']); } catch (e) { bot = false; }
  if (bot) return servePreviewed(req, res, APP_HTML, cors, { title: 'Liberty OS', desc: 'Blue Heron Flooring Group \u2014 sign in to Liberty OS.', path: '/' });
  sendStatic(req, res, APP_HTML, 'text/html; charset=utf-8', cors, 'Liberty OS app not installed. Build it to public/index.html.');
}
function serveFile(req, res, file, type, cors) { sendStatic(req, res, file, type, cors, 'Not found.'); }
// A page whose link gets texted or emailed: served with Blue Heron's branded link preview (picture, title, white logo tile). See src/linkPreview.js.
function servePreviewed(req, res, file, headers, opts) {
  cachedFile(file, function (err, entry) {
    if (err) { res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, headers)); return res.end('Not found.'); }
    let html = entry.buf.toString('utf8');
    try { html = require('./src/linkPreview').apply(html, req, opts); } catch (e) { /* the page still works without the preview tags */ }
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, headers)); res.end(html);
  });
}
// Liberty OS brand files served from public/brand (see the /brand/ route below).
const BRAND_FILES = {
  'liberty-logo.svg': 'image/svg+xml', 'liberty-logo-white.svg': 'image/svg+xml',
  'liberty-mark.svg': 'image/svg+xml', 'liberty-mark-white.svg': 'image/svg+xml',
  'favicon.ico': 'image/x-icon', 'favicon-32.png': 'image/png', 'apple-touch-icon.png': 'image/png',
  'icon-192.png': 'image/png', 'icon-512.png': 'image/png', 'icon-maskable-512.png': 'image/png',
  'manifest.webmanifest': 'application/manifest+json', 'sw.js': 'text/javascript; charset=utf-8',
  'pdfjs-3.11.174.js': 'text/javascript; charset=utf-8', 'pdfjs-worker-3.11.174.js': 'text/javascript; charset=utf-8',   // Mozilla PDF.js (Apache-2.0, LICENSE-pdfjs.txt): reads the Catalog customer report PDF in the browser
  'link-preview.png': 'image/png',   // the branded picture a text or email shows above every Blue Heron link (og:image; src/linkPreview.js)
  'sellers-solutions.pdf': 'application/pdf',   // Seller's Solutions Program flyer (shared with realtors: /sellers-solutions)
};

// Compress API replies (JSON, HTML, text) for browsers that accept gzip. The sync pull/push can be several MB.
// Every route writes its reply with writeHead + end, so the reply is held for that one moment and compressed.
function enableGzip(req, res) {
  if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return;
  const origWriteHead = res.writeHead.bind(res), origEnd = res.end.bind(res);
  let pending = null;
  res.writeHead = function (status, headers) { pending = { status: status, headers: Object.assign({}, headers || {}) }; return res; };
  res.end = function (body) {
    if (!pending) return origEnd.apply(res, arguments);
    const p = pending; pending = null;
    const ctKey = Object.keys(p.headers).find(function (k) { return k.toLowerCase() === 'content-type'; });
    const ct = String(ctKey ? p.headers[ctKey] : '');
    const already = Object.keys(p.headers).some(function (k) { return k.toLowerCase() === 'content-encoding'; });
    const buf = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    if (already || !buf || buf.length < 1024 || !/json|html|text|javascript|css|xml/i.test(ct)) {
      origWriteHead(p.status, p.headers); return origEnd(buf == null ? undefined : buf);
    }
    zlib.gzip(buf, { level: 5 }, function (err, gz) {
      if (err) { origWriteHead(p.status, p.headers); return origEnd(buf); }
      p.headers['Content-Encoding'] = 'gzip'; p.headers['Vary'] = 'Accept-Encoding'; p.headers['Content-Length'] = gz.length;
      origWriteHead(p.status, p.headers); origEnd(gz);
    });
  };
}

// --- very small per-IP rate limiter ---
const hits = new Map(); // ip -> { count, resetAt }
function rateLimited(ip) {
  const now = Date.now();
  let e = hits.get(ip);
  if (!e || now > e.resetAt) { e = { count: 0, resetAt: now + config.rateLimit.windowMs }; hits.set(ip, e); }
  e.count++;
  return e.count > config.rateLimit.max;
}

function corsHeaders(origin) {
  const allow = config.corsOrigins;
  let allowOrigin = '*';
  if (allow !== '*') {
    const list = allow.split(',').map(function (s) { return s.trim(); });
    allowOrigin = (origin && list.indexOf(origin) >= 0) ? origin : list[0];
  }
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-liberty-token, x-liberty-user',
    'Access-Control-Max-Age': '600',
  };
}

function send(res, status, body, extraHeaders) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }, extraHeaders || {}));
  res.end(payload);
}


// ---- COMMERCIAL DEMO (standalone): integration endpoints are not part of this copy ----
const __DEMO_BLOCK = new RegExp('^\/(jobber(\.html)?(\/|$)|api\/jobber\/|api\/rollmaster\/(write|quote-import|quote-read|order-read|order-refs|customer-|catalog\/sync|catalog-get|test-connection|token-test|probe|price-probe|shiptocodes|customer-tax|tax-info|labor\/discover|labor\/styles|health|diagnostics|cache)|api\/clients\/import|api\/ar\/legacy)');
function __demoBlocked(req, res) {
  if (process.env.COMMERCIAL_DEMO !== '1') return false;
  const p = String(req.url || '').split('?')[0];
  if (!__DEMO_BLOCK.test(p)) return false;
  if (p === '/api/jobber/report' && /[?&]source=app(&|$)/.test(String(req.url))) return false;
  res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: 'not_in_demo', message: 'Not part of the standalone Liberty OS demo: this business keeps these records in Liberty OS itself.' }));
  return true;
}

// ---- COMMERCIAL DEMO: simulated payment page + local outbox (labelled SIMULATED) ----
function __demoSim(req, res) {
  if (process.env.COMMERCIAL_DEMO !== '1') return false;
  const u = new URL(req.url, 'http://local');
  const send = function (code, obj) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  if (req.method === 'GET' && u.pathname === '/demo-pay') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(require('fs').readFileSync(require('path').join(__dirname, 'public', 'demo-pay.html'))); return true; }
  if (req.method === 'POST' && u.pathname === '/api/demo/pay') {
    let b = ''; req.on('data', function (c) { b += c; if (b.length > 20000) req.destroy(); });
    req.on('end', function () { try { const j = JSON.parse(b || '{}'); const p = JSON.parse(Buffer.from(String(j.p || ''), 'base64url').toString('utf8')); const amt = j.amount != null ? Number(j.amount) : p.a;
      const pay = require('./src/payrilla').simulatePayment({ amount: amt, description: p.d, name: p.n, email: p.e }); send(200, { ok: true, payment: { id: pay.id, amount: pay.amount, method: pay.method, at: pay.at }, simulated: true }); } catch (e) { send(400, { error: 'bad_request', message: e.message }); } });
    return true;
  }
  if (req.method === 'GET' && u.pathname === '/api/demo/outbox') {
    if (String(req.headers['x-liberty-token'] || '') !== String(process.env.LIBERTY_ACCESS_TOKEN || '')) { send(401, { error: 'access_code' }); return true; }
    let lines = []; try { lines = require('fs').readFileSync(require('path').join(require('path').dirname(require('./src/config').ai.dataDir), 'demo_outbox.jsonl'), 'utf8').split('\n').filter(Boolean).slice(-300).map(function (l) { return JSON.parse(l); }).reverse(); } catch (e) { lines = []; }
    send(200, { simulated: true, messages: lines }); return true;
  }
  if (req.method === 'GET' && u.pathname === '/api/demo/epoch') {
    let ep = ''; try { ep = require('fs').readFileSync(require('path').join(require('path').dirname(require('./src/config').ai.dataDir), 'demo_epoch.txt'), 'utf8').trim(); } catch (e) { ep = ''; }
    send(200, { epoch: ep, business: process.env.DEMO_BUSINESS || '' }); return true;
  }
  if (req.method === 'GET' && (u.pathname === '/demo-standalone.js' || u.pathname === '/demo-outbox.html')) { const js = u.pathname.slice(-3) === '.js'; res.writeHead(200, { 'Content-Type': js ? 'application/javascript; charset=utf-8' : 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(require('fs').readFileSync(require('path').join(__dirname, 'public', u.pathname.slice(1)))); return true; }
  if (req.method === 'GET' && u.pathname === '/demo-login') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(require('fs').readFileSync(require('path').join(__dirname, 'public', 'demo-login.html'))); return true; }
  return false;
}
const server = http.createServer(function (req, res) {
  if (__demoSim(req, res)) return;
  if (__demoBlocked(req, res)) return;
  // FINANCE HOST (its own origin, src/finance/origin.js): handled before ANY other route, with no CORS and its own
  // strict headers. That host serves only the Finance page and API — never the main app, quotes, photos or backups.
  if (require('./src/finance/origin').isFinanceHost(req)) {
    const fip = require('./src/finance/origin').clientIp(req);   // rightmost X-Forwarded-For (the proxy's), not the client-chosen leftmost
    if (rateLimited(fip)) { req.resume(); res.writeHead(429, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, require('./src/finance/origin').baseHeaders())); return res.end(JSON.stringify({ error: 'rate_limited', message: 'Too many requests.' })); }
    logger.info('request', { method: req.method, path: String(req.url || '').split('?')[0], host: 'finance' });
    return require('./src/finance/routes').handleHost(req, res, fip);
  }
  const origin = req.headers.origin || '';
  const cors = corsHeaders(origin);
  // Full backup download (Marcus only): streamed as a .tar.gz, so it skips the reply compression below.
  if (req.method === 'GET' && String(req.url || '').split('?')[0] === '/api/backup') {
    const u = new URL(req.url, 'http://x');
    if (config.ai.accessToken && (req.headers['x-liberty-token'] || u.searchParams.get('token') || '') !== config.ai.accessToken) return send(res, 401, { error: 'unauthorized', message: 'A valid Liberty access code is required.' }, cors);
    let me = null; try { me = require('./src/team/teamStore').verify(req.headers['x-liberty-user'] || u.searchParams.get('user') || ''); } catch (e) { me = null; }
    if (!me || !require('./src/team/teamStore').isOwner(me)) return send(res, 403, { error: 'owner_only', message: 'Backups are for Marcus only. Sign in as Marcus on the Home page.' }, cors);
    // ?forTest=1 → a TEST copy: the same backup with the saved sign-in secrets left out (safe to hand over for a restore test)
    const forTest = u.searchParams.get('forTest') === '1';
    // Full downloads are encrypted with BACKUP_ENCRYPTION_KEY whenever it is set, and MUST be when Finance data is on the server
    // (src/backup.js refuses otherwise with 'encryption_required'). Test copies hold no Finance data and stay as before.
    const bkKey = forTest ? null : require('./src/backupCrypt').keyFrom(process.env.BACKUP_ENCRYPTION_KEY);
    // A key that is set but malformed is an error, never a silent plaintext download (the off-site backup fails the same way).
    if (!forTest && !bkKey && String(process.env.BACKUP_ENCRYPTION_KEY || '').trim()) return send(res, 409, { error: 'bad_backup_key', message: 'BACKUP_ENCRYPTION_KEY is set but is not 64 hex characters (0–9, a–f), so the backup was not made. Fix it in Render → Environment, then try again.' }, cors);
    try {
      require('./src/backup').stream(res, { dataRoot: pathMod.dirname(config.ai.dataDir), appRoot: __dirname, by: me.name, reason: forTest ? 'test copy download' : 'download', redact: forTest, encryptKey: bkKey, headers: cors })
        .then(function (r) { logger.info('backup downloaded', { by: me.name, testCopy: forTest, encrypted: !!bkKey, files: r.manifest.dataFiles + r.manifest.appFiles, mb: Math.round(r.manifest.bytes / 1048576), sha256: r.archive.sha256, pausedMs: r.manifest.consistency.pausedMs, warnings: r.manifest.warnings.length }); })
        .catch(function (e) {
          logger.warn('backup download failed', { msg: e && e.message, code: e && e.code });
          if (!res.headersSent) send(res, e && e.code === 'no_space' ? 507 : e && e.code === 'busy' ? 429 : e && e.code === 'encryption_required' ? 409 : 500, { error: (e && e.code) || 'backup_failed', message: (e && e.message) || 'The backup could not be made.' }, cors);
        });
    } catch (e) { logger.warn('backup failed', { msg: e.message }); if (!res.headersSent) send(res, 500, { error: 'backup_failed', message: 'The backup could not be made.' }, cors); else res.destroy(); }
    return;
  }
  enableGzip(req, res);

  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }

  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  if (rateLimited(ip)) { return send(res, 429, { error: 'rate_limited', message: 'Too many requests.' }, cors); }

  let parsed;
  try { parsed = new URL(req.url, 'http://localhost'); }
  catch (e) { return send(res, 400, { error: 'bad_request' }, cors); }

  // Serve the Liberty OS app itself at the site root.
  if (req.method === 'GET' && (parsed.pathname === '/' || parsed.pathname === '/app' || parsed.pathname === '/index.html')) {
    return serveApp(req, res, cors);
  }
  // The offline Recovery Tool (public/recovery.html): opens an encrypted backup on the viewer's own computer. No secrets in
  // it; the security policy forbids it from making ANY network request, so a key typed into it can't leave the device.
  if (req.method === 'GET' && parsed.pathname === '/recovery.html') {
    let html; try { html = fs.readFileSync(pathMod.join(__dirname, 'public', 'recovery.html')); } catch (e) { return send(res, 404, { error: 'not_found' }, cors); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'" });
    return res.end(html);
  }
  // Data Health page (public/data-health.html): a static page; it shows the owner-only /api/integrity/report using the
  // sign-in already saved in this browser. The page holds no data itself; the report endpoint does the access check.
  if (req.method === 'GET' && parsed.pathname === '/data-health') {
    let html; try { html = fs.readFileSync(pathMod.join(__dirname, 'public', 'data-health.html')); } catch (e) { return send(res, 404, { error: 'not_found' }, cors); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'" });
    return res.end(html);
  }
  // Brand files: logo, icons and the home-screen manifest (Liberty OS). Fixed list only — nothing else in public/ is exposed.
  // The address links should carry (LINK_BASE_URL), so links the app copies or texts itself match the server's. Open: it is not a secret.
  if (req.method === 'GET' && parsed.pathname === '/api/link-base') {
    return send(res, 200, { base: String(process.env.LINK_BASE_URL || '').trim().replace(/\/+$/, '') }, Object.assign({ 'Cache-Control': 'no-cache' }, cors));
  }
  // The Seller's Solutions flyer is a PDF; link-preview fetchers get a small page with the Blue Heron card so the text/email shows it too.
  if (req.method === 'GET' && parsed.pathname === '/sellers-solutions') {
    let sbot = false; try { sbot = require('./src/quoteShare').isBot(req.headers['user-agent']); } catch (e) { sbot = false; }
    if (sbot) {
      res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }, cors));
      return res.end(require('./src/linkPreview').stubPage(req, { title: 'Seller\u2019s Solutions Program \u2014 Blue Heron Flooring Group', desc: 'Sellers put just $100 down, new flooring is typically installed within two weeks, and the balance is due at closing.', path: '/sellers-solutions' }, '/brand/sellers-solutions.pdf'));
    }
  }
  if (req.method === 'GET' && (parsed.pathname === '/favicon.ico' || parsed.pathname === '/apple-touch-icon.png' || parsed.pathname === '/manifest.webmanifest' || parsed.pathname === '/sw.js' || parsed.pathname === '/sellers-solutions' || parsed.pathname.indexOf('/brand/') === 0)) {
    const brandName = parsed.pathname === '/sellers-solutions' ? 'sellers-solutions.pdf' : parsed.pathname.indexOf('/brand/') === 0 ? parsed.pathname.slice(7) : parsed.pathname.slice(1);
    const brandType = BRAND_FILES[brandName];
    if (!brandType) { res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, cors)); return res.end('Not found.'); }
    return cachedFile(pathMod.join(__dirname, 'public', 'brand', brandName), function (err, entry) {
      if (err) { res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, cors)); return res.end('Not found.'); }
      // The manifest and service worker must never be held stale on a phone (it blocks installing). Logo/icon files are kept an hour;
      // when a logo file changes, bump the ?v= on the page that uses it so browsers fetch the new one right away.
      const h = Object.assign({ 'Content-Type': brandType, 'Cache-Control': /^pdfjs-/.test(brandName) ? 'public, max-age=604800' : /manifest|javascript/.test(brandType) ? 'no-cache' : 'public, max-age=3600', 'Vary': 'Accept-Encoding' }, cors);
      if (entry.gz && /svg|json|manifest|javascript/.test(brandType) && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) { h['Content-Encoding'] = 'gzip'; h['Content-Length'] = entry.gz.length; res.writeHead(200, h); return res.end(entry.gz); }
      h['Content-Length'] = entry.buf.length; res.writeHead(200, h); res.end(entry.buf);
    });
  }
  // Finance lives on its own address. On THIS (main) address: /finance only points there, /api/finance/* does not exist.
  if (require('./src/finance/routes').isFinancePath(parsed.pathname)) {
    req.resume();
    return send(res, 404, { error: 'not_found', message: 'Finance has its own address.' }, cors);
  }
  if (req.method === 'GET' && (parsed.pathname === '/finance' || parsed.pathname === '/finance.html')) {
    const fo = require('./src/finance/origin').config();
    if (fo.configured) { res.writeHead(302, { Location: fo.origin + '/', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); return res.end(); }
    res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
    return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Finance</title><div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:520px;margin:40px auto;padding:0 16px;line-height:1.5"><h2>Finance is not switched on yet</h2><p>Finance runs on its own web address, separate from Liberty OS. It is not set up on this server yet, so it stays off.</p><p>Set-up steps: FINANCE.md → “Finance address”.</p></div>');
  }
  // Serve the Imported admin page (its own page, separate from the main app).
  if (req.method === 'GET' && (parsed.pathname === '/jobber' || parsed.pathname === '/jobber.html' || parsed.pathname === '/admin/jobber')) {
    return serveFile(req, res, pathMod.join(__dirname, 'public', 'jobber.html'), 'text/html; charset=utf-8', cors);
  }

  // Customer quote page: /q/<token> (open — the unguessable token is the credential).
  if (req.method === 'GET' && /^\/q\/([a-f0-9]{32}|[a-hj-km-np-z2-9]{10})\/?$/.test(parsed.pathname)) {
    const qHdr = Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' }, cors);
    return cachedFile(pathMod.join(__dirname, 'public', 'quote.html'), function (err, entry) {
      if (err) { res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, cors)); return res.end('Not found.'); }
      let html = entry.buf.toString('utf8');
      try { html = html.replace('<title>Your Flooring Quote</title>', function () { return require('./src/quoteShare').previewHead(parsed.pathname.split('/')[2], req); }); } catch (e) { /* page still works without the preview tags */ }
      res.writeHead(200, qHdr); res.end(html);
    });
  }

  // Office preview of a quote page: /qp/<12 characters> (never sent to a customer; it expires in a few hours).
  if (req.method === 'GET' && /^\/qp\/[a-hj-km-np-z2-9]{12}\/?$/.test(parsed.pathname)) {
    return servePreviewed(req, res, pathMod.join(__dirname, 'public', 'quote.html'), Object.assign({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' }, cors),
      { title: 'Quote preview \u2014 Blue Heron Flooring Group', desc: 'Office preview of a customer quote.' });
  }

  // A short invoice link (what texts carry): /i/<10 random characters> opens the same invoice page. Unknown or deleted codes are a plain 404.
  if (req.method === 'GET' && /^\/i\/[a-hj-km-np-z2-9]{10}\/?$/.test(parsed.pathname)) {
    let long = null; try { long = require('./src/invoices').fromShort(parsed.pathname.split('/')[2]); } catch (e) { long = null; }
    if (!long) { res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' }, cors)); return res.end('This invoice link is not valid.'); }
    res.writeHead(302, Object.assign({ Location: '/i/' + long, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' }, cors)); return res.end();
  }
  // Customer invoice page: /i/<token> (open — the unguessable token is the credential), and its Pay button /ipay/<token> (a payment link for the balance).
  if (req.method === 'GET' && /^\/i\/[a-f0-9]{32}\/?$/.test(parsed.pathname)) {
    let ifirst = ''; try { const inv = require('./src/invoices').get(parsed.pathname.split('/')[2]); ifirst = String((inv && (inv.firstName || String(inv.client || '').split(' ')[0])) || '').slice(0, 40); } catch (e) { ifirst = ''; }
    // paid in full: the link preview in their text says so (read as staff, so it is not counted as the customer opening it)
    let ipaid = false; try { const pv = require('./src/invoices').publicView(parsed.pathname.split('/')[2], true); ipaid = !!(pv && pv.paidInFull); if (!ifirst && pv) ifirst = String(pv.firstName || '').slice(0, 40); } catch (e) { ipaid = false; }
    return servePreviewed(req, res, pathMod.join(__dirname, 'public', 'invoice.html'), Object.assign({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' }, cors),
      ipaid ? { title: (ifirst ? ifirst + ', your paid-in-full invoice from ' : 'Your paid-in-full invoice from ') + 'Blue Heron Flooring Group', desc: 'Paid in full. Thank you! Your invoice for your records.', path: parsed.pathname }
        : { title: (ifirst ? ifirst + ', your invoice from ' : 'Your invoice from ') + 'Blue Heron Flooring Group', desc: 'Tap to view your invoice and pay securely online.', path: parsed.pathname });
  }
  if (req.method === 'GET' && /^\/ipay\/[a-f0-9]{32}\/?$/.test(parsed.pathname)) {
    const itok = parsed.pathname.split('/')[2];
    // anything unexpected goes back to the invoice page — never to a page where any amount can be typed
    return require('./src/invoices').payTarget(itok).then(function (url) {
      res.writeHead(302, Object.assign({ Location: url || ('/i/' + itok), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' }, cors)); res.end();
    }).catch(function () { res.writeHead(302, Object.assign({ Location: '/i/' + itok + '?pay=unavailable', 'Cache-Control': 'no-store' }, cors)); res.end(); });
  }
  // The customer's Pay button: /pay/<quote link id> makes a payment link just for that quote (amount + quote number filled in), then sends them to it.
  if (req.method === 'GET' && /^\/pay\/([a-f0-9]{32}|[a-hj-km-np-z2-9]{10})\/?$/.test(parsed.pathname)) {
    const ptok = parsed.pathname.split('/')[2];
    return require('./src/quoteShare').payTarget(ptok, req).then(function (url) {
      res.writeHead(302, Object.assign({ Location: url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' }, cors)); res.end();
    }).catch(function () {
      res.writeHead(302, Object.assign({ Location: 'https://pay.example.com/oakandstone', 'Cache-Control': 'no-store' }, cors)); res.end();
    });
  }
  // A client photo (open, like a quote link: the unguessable 24-character id is the key): /photo/<id> (full) and /photo/<id>/t (small preview).
  if (req.method === 'GET' && /^\/photo\/[a-f0-9]{24}(\/t)?$/.test(parsed.pathname)) {
    let f = null;
    try { f = require('./src/clientPhotos').open(parsed.pathname.split('/')[2], /\/t$/.test(parsed.pathname)); } catch (e) { f = null; }
    if (!f) { res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, cors)); return res.end('Not found.'); }
    res.writeHead(200, Object.assign({ 'Content-Type': f.mime, 'Content-Length': f.buffer.length, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' }, cors));
    return res.end(f.buffer);
  }
  // A job photo an installer took (open, unguessable 24-character id): /jobphoto/<id> (full) and /jobphoto/<id>/t (small preview).
  if (req.method === 'GET' && /^\/jobphoto\/[a-f0-9]{24}(\/t)?$/.test(parsed.pathname)) {
    let f = null;
    try { f = require('./src/jobPhotos').open(parsed.pathname.split('/')[2], /\/t$/.test(parsed.pathname)); } catch (e) { f = null; }
    if (!f) { res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, cors)); return res.end('Not found.'); }
    res.writeHead(200, Object.assign({ 'Content-Type': f.mime, 'Content-Length': f.buffer.length, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' }, cors));
    return res.end(f.buffer);
  }
  // Installer document opened in a new tab: /files/installer/<one-time token>/<file name> (open — short-lived token made by POST /api/installers/doc/link).
  if (req.method === 'GET' && /^\/files\/installer\/[a-f0-9]{32}(\/[^/]*)?$/i.test(parsed.pathname)) {
    let f = null;
    try { f = require('./src/installers/installerStore').openLink(parsed.pathname.split('/')[3]); } catch (e) { f = null; }
    if (!f) { res.writeHead(410, Object.assign({ 'Content-Type': 'text/html; charset=utf-8' }, cors)); return res.end('<!doctype html><meta name="viewport" content="width=device-width"><p style="font-family:sans-serif;padding:24px">This link has expired. Go back to the app and tap the document again.</p>'); }
    const ascii = f.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    res.writeHead(200, Object.assign({ 'Content-Type': f.mime, 'Content-Length': f.buffer.length, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer',
      'Content-Disposition': 'inline; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(f.fileName) }, cors));
    return res.end(f.buffer);
  }
  // Installer work order: /wo/<token> (open — the unguessable token is the credential).
  if (req.method === 'GET' && /^\/wo\/[a-hj-km-np-z2-9]{10}\/?$/.test(parsed.pathname)) {
    return servePreviewed(req, res, pathMod.join(__dirname, 'public', 'workorder.html'), Object.assign({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' }, cors),
      { title: 'Work order from Blue Heron Flooring Group', desc: 'Tap to view the job details.', path: parsed.pathname });
  }
  // Installer's page as an installable app: each link gets its own manifest so the app opens to THAT installer's page.
  if (req.method === 'GET' && /^\/cal\/[a-f0-9]{32}\/app\.webmanifest$/i.test(parsed.pathname)) {
    const tok = parsed.pathname.slice(5, 37).toLowerCase();
    let who = null; try { who = require('./src/calendarFeed').resolve(tok); } catch (e) { who = null; }
    if (!who) { res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, cors)); return res.end('Not found.'); }
    const office = who.kind === 'company', home = '/cal/' + tok;
    const man = { id: home, name: office ? 'Blue Heron Office Calendar' : 'Blue Heron Schedule', short_name: office ? 'Blue Heron Office' : 'Blue Heron Schedule',
      description: office ? 'Blue Heron Flooring Group office calendar' : 'Your schedule with Blue Heron Flooring Group',
      start_url: home, scope: home, display: 'standalone', background_color: '#ffffff', theme_color: '#172e56',
      icons: [{ src: '/brand/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: '/brand/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }, { src: '/brand/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }] };
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex, nofollow' }, cors));
    return res.end(JSON.stringify(man));
  }
  // Installer's page: /cal/<token> (open — same unguessable token as their calendar feed).
  if (req.method === 'GET' && /^\/cal\/[a-f0-9]{32}\/?$/i.test(parsed.pathname)) {
    let isOffice = false;
    try { const w = require('./src/calendarFeed').resolve(parsed.pathname.slice(5, 37)); isOffice = !!(w && w.kind === 'company'); } catch (e) { isOffice = false; }
    return servePreviewed(req, res, pathMod.join(__dirname, 'public', isOffice ? 'officecal.html' : 'installer.html'), Object.assign({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' }, cors),
      isOffice ? { title: 'Liberty OS Calendar Sync', desc: 'Every Blue Heron estimate, measure, install and delivery in your own phone calendar. Tap to add it once; it stays up to date.' }
        : { title: 'Your schedule with Blue Heron Flooring Group', desc: 'Tap to see your upcoming Blue Heron jobs.' });
  }
  // Office calendar page, short link: /c/<code> (open — the unguessable code is the credential). Serves the same page, with the feed token filled in.
  if (req.method === 'GET' && /^\/c\/[a-hj-km-np-z2-9]{10}\/?$/.test(parsed.pathname)) {
    let tok = null;
    try { tok = require('./src/calendarFeed').officeTokenForShort(parsed.pathname.split('/')[2]); } catch (e) { tok = null; }
    if (!tok) return send(res, 404, { error: 'not_found', message: 'This calendar link is not valid.' }, cors);
    let html = '';
    try { html = fs.readFileSync(pathMod.join(__dirname, 'public', 'officecal.html'), 'utf8').replace('__FEED_TOKEN__', tok); } catch (e) { return send(res, 500, { error: 'server_error' }, cors); }
    try { html = require('./src/linkPreview').apply(html, req, { title: 'Liberty OS Calendar Sync', desc: 'Every Blue Heron estimate, measure, install and delivery in your own phone calendar. Tap to add it once; it stays up to date.', path: parsed.pathname }); } catch (e) { /* page still works */ }
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' }, cors));
    return res.end(html);
  }
  // Calendar feed: /cal/<token>.ics (open — the unguessable token is the credential, so Outlook / Google can subscribe).
  if ((req.method === 'GET' || req.method === 'HEAD') && /^\/cal\/[a-f0-9]{32}\.ics$/i.test(parsed.pathname)) {
    let who = null;
    try { who = require('./src/calendarFeed').resolve(parsed.pathname.slice(5, 37)); } catch (e) { who = null; }
    if (!who) return send(res, 404, { error: 'not_found', message: 'This calendar link is not valid.' }, cors);
    let ics = '';
    try { ics = require('./src/calendarFeed').build(who, undefined, require('./src/quoteShare').baseUrl(req)); } catch (e) { return send(res, 500, { error: 'server_error' }, cors); }
    res.writeHead(200, Object.assign({ 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-cache, max-age=0', 'X-Robots-Tag': 'noindex, nofollow', 'Content-Disposition': 'inline; filename="liberty-calendar.ics"' }, cors));
    return res.end(req.method === 'HEAD' ? undefined : ics);
  }

  // Access-code gate: protects Liberty AI (Anthropic spend + internal manual) and
  // Realtor Outreach (names/phones/emails are PII). /api/health stays open.
  // Imported admin routes are gated too — except the OAuth callback, which Imported
  // redirects the browser to without our header (it's validated by OAuth state).
  // /callback (OAuth) and /refresh + /refresh-status (nightly auto-sync; status-only
  // responses, no Imported data) stay open so the scheduled task can hit them tokenless.
  const jobberOpen = parsed.pathname === '/api/jobber/callback' || parsed.pathname === '/api/jobber/refresh' || parsed.pathname === '/api/jobber/refresh-status';
  const jobberProtected = parsed.pathname.indexOf('/api/jobber') === 0 && !jobberOpen;
  const protectedApi = parsed.pathname.indexOf('/api/ai/') === 0 || parsed.pathname.indexOf('/api/realtors') === 0 || parsed.pathname.indexOf('/api/outreach') === 0 || parsed.pathname.indexOf('/api/backup') === 0 || parsed.pathname.indexOf('/api/data') === 0
    || parsed.pathname.indexOf('/api/down-clients') === 0 // $100 Down Clients: client names + balances
    || parsed.pathname.indexOf('/api/service-area') === 0 // service area definition (shared by Liberty AI Skills)
    || parsed.pathname.indexOf('/api/usage') === 0 // team usage (AI use + time in app)
    || parsed.pathname.indexOf('/api/performance') === 0 // team performance (owner only, checked again in the route)
    || parsed.pathname.indexOf('/api/team') === 0 || parsed.pathname.indexOf('/api/home') === 0 // team sign-in + personal home page
    || parsed.pathname.indexOf('/api/trophies') === 0 // Trophy Room (everyone's badges)
    || parsed.pathname.indexOf('/api/payroll') === 0 // payroll: commission + installer pay (admin + each person's own)
    || parsed.pathname.indexOf('/api/tax1099') === 0 // 1099 readiness: W-9 details and payee totals (Marcus only, checked again in the route)
    || parsed.pathname.indexOf('/api/closed-deals') === 0 // each salesperson's closed deals + commission status
    || parsed.pathname.indexOf('/api/purchase-orders') === 0 // ordering materials for sold jobs (Tools -> Orders)
    || parsed.pathname.indexOf('/api/adhesives') === 0 // adhesive rules (shared settings)
    || parsed.pathname.indexOf('/api/custom-products') === 0 // flooring that is not in the catalog (our costs)
    || parsed.pathname.indexOf('/api/client-photos') === 0 // photos kept in a client's folder
    || parsed.pathname.indexOf('/api/push') === 0 // phone notifications (each phone signs itself up)
    || parsed.pathname.indexOf('/api/payments') === 0 // payment history from the card processor (the webhook at /api/payrilla/webhook stays open, it checks its own signature)
    || parsed.pathname.indexOf('/api/trim-lengths') === 0 // trim piece lengths the team has typed (shared)
    || parsed.pathname.indexOf('/api/calendar') === 0 // calendar feed links + the events behind them
    || (parsed.pathname.indexOf('/api/workorders') === 0 && parsed.pathname !== '/api/workorders/public') // publishing a work order — gated (the installer's page stays open)
    || parsed.pathname.indexOf('/api/installers') === 0 // installers: contact details + insurance documents
    || parsed.pathname.indexOf('/api/jobtimes') === 0 // install times + estimate (the office). The installer's own /api/jobsite stays open: the job link is the credential
    || parsed.pathname.indexOf('/api/showroom') === 0 // showroom samples list + photo scanning
    || parsed.pathname.indexOf('/api/rollmaster/write') === 0 // Catalog WRITE (creates customers/quotes/jobs) — always gated
    || (parsed.pathname.indexOf('/api/quotes') === 0 && parsed.pathname.indexOf('/api/quotes/public') !== 0) // sending quotes to customers — gated (customer view stays open)
    || (parsed.pathname.indexOf('/api/invoices') === 0 && parsed.pathname !== '/api/invoices/public') // making invoices — gated (the customer's invoice page stays open)
    || parsed.pathname.indexOf('/api/ar/') === 0 // receivables ledger: invoices, payments applied, AR aging (also needs a signed-in person)
    || jobberProtected;
  if (config.ai.accessToken && protectedApi) {
    const tok = req.headers['x-liberty-token'] || parsed.searchParams.get('token') || '';
    if (tok !== config.ai.accessToken) {
      return send(res, 401, { error: 'unauthorized', message: 'A valid Liberty access code is required.' }, cors);
    }
  }


  const routeKey = req.method + ' ' + parsed.pathname;
  const handler = handlers[routeKey];

  logger.info('request', { method: req.method, path: parsed.pathname, ip: ip });

  if (!handler) { return send(res, 404, { error: 'not_found', message: 'Unknown route.' }, cors); }

  function readBody() {
    return new Promise(function (resolve) {
      if (req.method !== 'POST' && req.method !== 'PUT') return resolve(null);
      var ct = (req.headers['content-type'] || '').toLowerCase();
      // Raw binary upload (PDF knowledge documents): collect as a Buffer, higher cap.
      if (ct.indexOf('application/pdf') >= 0 || ct.indexOf('application/octet-stream') >= 0) {
        var cap = config.ai.maxUploadBytes;
        var buffers = [], size = 0, aborted = false;
        req.on('data', function (c) { size += c.length; if (size > cap) { aborted = true; req.destroy(); return; } buffers.push(c); });
        req.on('end', function () { resolve(aborted ? { __raw: null, tooLarge: true } : { __raw: Buffer.concat(buffers), contentType: ct }); });
        req.on('error', function () { resolve({ __raw: null }); });
        return;
      }
      // JSON body (everything else).
      var data = '';
      req.on('data', function (c) { data += c; if (data.length > 16e6) req.destroy(); }); // 16MB — allows a full client/quote/job sync push
      req.on('end', function () { req.rawBody = data; try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve({}); } });   // rawBody: signed webhooks are checked against the exact bytes
      req.on('error', function () { resolve({}); });
    });
  }

  readBody()
    .then(function (body) {
      // Who is asking, carried through the whole request so AI usage can be logged per person (src/usage).
      var who = null; try { who = require('./src/team/teamStore').verify(req.headers['x-liberty-user']); } catch (e) { who = null; }
      return require('./src/usage/usageStore').runWith({ userId: who ? who.id : '', userName: who ? who.name : '', path: parsed.pathname }, function () { return handler(parsed.searchParams, body, req); });
    })
    .then(function (result) {
      if (result && result.buffer) {
        res.writeHead(result.status || 200, Object.assign({ 'Content-Type': result.contentType || 'application/octet-stream', 'Cache-Control': 'no-store' }, cors));
        return res.end(result.buffer);
      }
      if (result && result.html) {
        res.writeHead(result.status || 200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8' }, cors));
        return res.end(result.body);
      }
      send(res, (result && result.status) || 200, result ? result.body : {}, cors);
    })
    .catch(function (err) {
      // Sanitize: never leak internal/API errors or secrets to the client.
      logger.error('handler_error', { path: parsed.pathname, code: err && err.code, msg: err && err.message });
      const friendly = (require('./src/rollmasterClient').friendlyError(err)) || 'Request failed.';
      send(res, 502, { error: 'upstream_error', message: friendly }, cors);
    });
});

server.listen(config.port, function () {
  // receivables: repair anything a crash left half-done (event log line, rollback copy) before anything else writes
  try { const rec = require('./src/receivables/ledger').recover(); if (!rec.ok || rec.logAppended || rec.logRepairedBytes || rec.mirrorRebuilt || rec.tempsRemoved) logger.info('receivables recovery', rec); } catch (e) { /* reported by /api/ar/status */ }
  try { require('./src/payrilla').startBackground(); } catch (e) { /* payments are optional */ }
  logger.info('Liberty backend listening', {
    port: config.port,
    mock: config.mock,
    live: config.isLive,
    baseUrlConfigured: !!config.rollmaster.baseUrl,
  });
  if (config.mock) logger.warn('RUNNING IN MOCK MODE — sample data only. Set ROLLMASTER_MOCK=false + credentials to go live.');
  if (config.aiMock) logger.warn('LIBERTY AI in MOCK generation (grounded extractive answers from real retrieval). Set AI_MOCK=false + AI_API_KEY for a live LLM.');

  // Auto-seed the bundled Flooring Consultant Manual on first run (non-blocking).
  try {
    const knowledge = require('./src/ai/knowledgeService');
    const seedMod = require('./scripts/seed');
    if (!knowledge.activeVersion(seedMod.DOC_KEY)) {
      seedMod.seed().then(function (r) {
        if (r && r.seeded) logger.info('Liberty AI: seeded knowledge base', { pages: r.document.pageCount, chunks: r.document.chunkCount, version: r.document.version });
        else logger.info('Liberty AI: seed skipped', { reason: r && r.reason });
      }).catch(function (e) { logger.warn('Liberty AI: auto-seed failed (upload the manual via admin KB)', { msg: e && e.message }); });
    } else {
      logger.info('Liberty AI: active knowledge document present', { docKey: seedMod.DOC_KEY });
    }
  } catch (e) { logger.warn('Liberty AI: seed step error', { msg: e && e.message }); }

  // Off-site backups: the nightly schedule (does nothing until BACKUP_S3_* settings exist; BACKUP_SCHEDULE=off stops it).
  try { if (process.env.NODE_ENV !== 'restore-test') require('./src/push').start(); } catch (e) { logger.warn('morning notice failed to start', { msg: e && e.message }); }
  try { if (process.env.NODE_ENV !== 'restore-test') require('./src/backupScheduler').start(); } catch (e) { logger.warn('backup schedule failed to start', { msg: e && e.message }); }
  // Finance: resume statement reading that a restart interrupted (only when Finance has been set up; never creates its database).
  try { require('./src/finance/routes').startIfPresent(); } catch (e) { logger.warn('finance start failed', { code: e && e.code }); }

  // Realtor Outreach: the first time this runs, put every realtor already on the list into a strategy (once; history untouched).
  setTimeout(function () {
    try { const O = require('./src/outreach/outreachStore'); const r = O.backfill(); if (!r.already) logger.info('Realtor outreach: realtors placed into strategies', r.counts); O.repairBackfillDates(); O.upgradeLinkWords(); O.addFirstLinks(); }
    catch (e) { logger.warn('Realtor outreach: placing realtors failed', { msg: e && e.message }); }
  }, 4000);
});
