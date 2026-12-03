'use strict';
/**
 * HTTP API for the Financial Command Center: everything under /api/finance/.
 * server.js hands these requests here BEFORE the general router (and after the team access-code gate),
 * so finance never shares a code path, a body parser or an error log line with the rest of the app.
 *
 * Access levels (checked in this file for EVERY route — there is no unguarded finance route):
 *   owner   — Marcus's verified app sign-in (sign-in/set-up screens only)
 *   session — owner + a live finance session (passphrase + authenticator code)
 *   recent  — session + an authenticator code entered in the last 5 minutes (exports, settings, reversals)
 * A request that is not Marcus gets 403 for every /api/finance path — including paths that do not exist —
 * so nobody else can even tell which finance routes exist.
 */
const fs = require('fs');
const path = require('path');
const db = require('./db');
const auth = require('./auth');
const origin = require('./origin');
const audit = require('./audit');
const logger = require('../logger');

function lazy(name) { return function () { return require('./' + name); }; }
const M = { accounts: lazy('accounts'), docStore: lazy('docStore'), imports: lazy('imports'), coverage: lazy('coverage'), activity: lazy('activity'), transfers: lazy('transfers'),
  settings: lazy('settings'), sot: lazy('sourceOfTruth'), jobs: lazy('jobs'), textSources: lazy('textSources'), plaid: lazy('plaid') };

const JSON_MAX = 1024 * 1024;


function fail(code, message, status) { const e = new Error(message); e.code = code; e.status = status; e.friendly = message; return e; }
function str(v) { return v == null ? '' : String(v); }

function ok(body) { return { status: 200, body: body }; }
/** Turns an auth result into a reply that sets or clears the host-only session cookie (the token never goes in the body). */
function session(r) {
  const out = { status: 200, body: r.body, headers: {} };
  if (r.setCookie) out.headers['Set-Cookie'] = origin.setCookie(r.setCookie);
  if (r.clearCookie) { out.headers['Set-Cookie'] = origin.clearCookie(); out.headers['Clear-Site-Data'] = '"cache", "storage"'; }   // not "cookies": browsers apply that to every subdomain of the site; Set-Cookie clears the session
  return out;
}
function actorOf(ctx) { return ctx && ctx.me ? ctx.me.name : 'Marcus'; }

/** Phase status shown on the overview — what is built vs. not, so nothing planned is presented as done. */
const PHASES = [
  { phase: 1, title: 'Security, records foundation, statement import & coverage', status: 'built' },
  { phase: '1b', title: 'Live bank and credit card feeds (Plaid): balances and daily transactions, read-only', status: 'built', note: 'Needs PLAID_CLIENT_ID and PLAID_SECRET on the server, then Accounts → Link a bank or card.' },
  { phase: 2, title: 'QuickBooks connection, matching, category mapping, reconciliation workpapers', status: 'not_started', note: 'QuickBooks Online. Not started: needs an Intuit developer app and production keys.' },
  { phase: 3, title: 'Receipts matching, job costing, receivables/payables, deposits, loans', status: 'not_started', note: 'Receipts can already be uploaded and stored; reading and matching them comes here.' },
  { phase: 4, title: 'Forecasting, budgeting, reporting, financial AI', status: 'not_started' },
];

const ROUTES = {
  // ---------- sign-in ----------
  // 'public' = reachable without a session; each still needs the finance origin, the X-Blue Heron-Finance header and its own secrets.
  'GET /api/finance/auth/status': { level: 'public', fn: function (c) { return ok(auth.status(c.req)); } },
  'POST /api/finance/auth/enroll/start': { level: 'public', fn: function (c) { return ok(auth.enrollStart(c.req, c.body, c.ip)); } },
  'POST /api/finance/auth/enroll/finish': { level: 'public', fn: function (c) { return session(auth.enrollFinish(c.req, c.body, c.ip)); } },
  'POST /api/finance/auth/login': { level: 'public', fn: function (c) { return session(auth.login(c.req, c.body, c.ip)); } },
  'POST /api/finance/auth/logout': { level: 'public', fn: function (c) { return session(auth.logout(c.req, false)); } },
  'POST /api/finance/auth/logout-all': { level: 'session', fn: function (c) { return session(auth.logout(c.req, true)); } },
  'POST /api/finance/auth/reauth': { level: 'session', fn: function (c) { return ok(auth.reauth(c.req, c.body, c.ip)); } },
  'POST /api/finance/auth/passphrase': { level: 'recent', fn: function (c) { return ok(auth.changePassphrase(c.req, c.body, c.ip)); } },

  // ---------- overview ----------
  'GET /api/finance/overview': { level: 'session', fn: function () {
    const n = function (sql) { return db.one(sql).n; };
    const cov = M.coverage().all();
    const missing = cov.reduce(function (s, a) { return s + ((a.counts && a.counts.missing) || 0) + ((a.counts && a.counts.partial) || 0); }, 0);
    const disc = cov.reduce(function (s, a) { return s + a.discontinuities.length; }, 0);
    return ok({
      accounts: n('SELECT COUNT(*) AS n FROM accounts'), documents: n('SELECT COUNT(*) AS n FROM documents'),
      receipts: n("SELECT COUNT(*) AS n FROM documents WHERE kind = 'receipt'"),
      needsReview: n("SELECT COUNT(*) AS n FROM import_batches WHERE status IN ('preview','needs_ocr','failed')"),
      processing: n("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued','running')"),
      transactions: n("SELECT COUNT(*) AS n FROM transactions WHERE status <> 'voided'"),
      transferSuggestions: n("SELECT COUNT(DISTINCT group_id) AS n FROM classifications WHERE status = 'suggested'"),
      monthsMissingOrPartial: missing, discontinuities: disc,
      capabilities: M.textSources().capabilities(), recoveryCodesLeft: auth.recoveryLeft(), phases: PHASES, disk: M.docStore().diskSpace(), runtime: { node: process.version, sqliteOk: db.available() },
      exceptions: cov.reduce(function (s, a) { return s + (a.exceptions || []).length; }, 0),
      storage: db.status(),
    });
  } },
  'GET /api/finance/source-of-truth': { level: 'session', fn: function () { return ok({ matrix: M.sot().MATRIX, states: M.sot().STATES }); } },

  // ---------- accounts ----------
  'GET /api/finance/accounts': { level: 'session', fn: function () { return ok({ accounts: M.accounts().list(), types: M.accounts().TYPES }); } },
  'POST /api/finance/accounts': { level: 'session', fn: function (c) { return ok({ account: M.accounts().create(actorOf(c.ctx), c.body) }); } },
  'POST /api/finance/accounts/update': { level: 'session', fn: function (c) { return ok({ account: M.accounts().update(actorOf(c.ctx), str(c.body.id), c.body) }); } },

  // ---------- documents ----------
  'POST /api/finance/documents': { level: 'session', raw: true, fn: function (c) {
    if (c.tooLarge) throw fail('too_large', 'That file is larger than 40 MB.', 413);
    let name = ''; try { name = decodeURIComponent(str(c.req.headers['x-file-name'])).slice(0, 200); } catch (e) { name = ''; }
    const kind = str(c.req.headers['x-doc-kind']) || 'statement';
    const accountId = str(c.req.headers['x-account-id']) || null;
    const r = M.docStore().save(c.raw, { name: name, kind: kind, accountId: accountId }, actorOf(c.ctx));
    audit.record(actorOf(c.ctx), r.duplicate ? 'document_reuploaded' : 'document_uploaded', 'document', r.document.id, { name: name, kind: r.document.kind, format: r.document.format, bytes: r.document.sizeBytes, sha256: r.document.sha256 });
    let job = null;
    if (!r.duplicate && M.imports().STATEMENT_KINDS.indexOf(r.document.kind) >= 0) job = M.imports().queueForDocument(r.document.id, accountId ? { accountId: accountId } : null);
    return ok({ document: r.document, duplicate: r.duplicate, saved: true, jobId: job,
      message: r.duplicate ? 'Already uploaded on ' + r.document.uploadedAt.slice(0, 10) + ' — nothing new was imported.' : 'Saved' });
  } },
  'GET /api/finance/documents': { level: 'session', fn: function (c) { return ok({ documents: M.docStore().list({ kind: c.q.get('kind'), accountId: c.q.get('accountId'), q: c.q.get('q'), limit: c.q.get('limit') }) }); } },
  'GET /api/finance/documents/file': { level: 'session', fn: function (c) {
    const r = M.docStore().read(str(c.q.get('id')));
    audit.record(actorOf(c.ctx), 'document_downloaded', 'document', r.doc.id, { name: r.doc.original_name });
    const ascii = str(r.doc.original_name || r.doc.id).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
    return { status: 200, buffer: r.buffer, contentType: r.doc.mime, headers: { 'Content-Disposition': (c.q.get('download') ? 'attachment' : 'inline') + '; filename="' + ascii + '"', 'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox" } };
  } },
  'POST /api/finance/documents/reprocess': { level: 'session', fn: function (c) {
    const b = c.body || {};
    const job = M.imports().queueForDocument(str(b.documentId), { mapping: b.mapping || undefined, signMode: b.signMode || undefined, accountId: b.accountId || undefined, forceOcr: !!b.forceOcr, useAi: !!b.useAi });
    if (!job) throw fail('not_statement', 'Only statements are read in this phase.', 400);
    audit.record(actorOf(c.ctx), 'document_reprocess', 'document', str(b.documentId), { mapping: !!b.mapping, signMode: b.signMode || null, ocr: !!b.forceOcr, ai: !!b.useAi });
    return ok({ jobId: job });
  } },

  // ---------- imports ----------
  'GET /api/finance/imports': { level: 'session', fn: function (c) { return ok({ imports: M.imports().listBatches({ review: c.q.get('review') === '1', status: c.q.get('status'), accountId: c.q.get('accountId') }) }); } },
  'GET /api/finance/imports/one': { level: 'session', fn: function (c) { return ok(M.imports().getBatch(str(c.q.get('id')))); } },
  'POST /api/finance/imports/update': { level: 'session', fn: function (c) { return ok(M.imports().updateBatch(actorOf(c.ctx), str(c.body.id), c.body)); } },
  'POST /api/finance/imports/row': { level: 'session', fn: function (c) { return ok(M.imports().updateRow(actorOf(c.ctx), str(c.body.id), str(c.body.rowId), c.body)); } },
  'POST /api/finance/imports/add-row': { level: 'session', fn: function (c) { return ok(M.imports().addRow(actorOf(c.ctx), str(c.body.id), c.body)); } },
  'POST /api/finance/imports/decide': { level: 'session', fn: function (c) { return ok(M.imports().decide(actorOf(c.ctx), str(c.body.id), c.body)); } },
  'POST /api/finance/imports/check': { level: 'session', fn: function (c) { return ok(M.imports().checkRows(actorOf(c.ctx), str(c.body.id), c.body)); } },
  'POST /api/finance/imports/reread-waiting': { level: 'session', fn: function (c) { return ok(M.imports().rereadWaiting(actorOf(c.ctx))); } },
  'POST /api/finance/imports/approve-many': { level: 'session', fn: function (c) { return ok(M.imports().approveMany(actorOf(c.ctx), c.body)); } },
  'POST /api/finance/imports/approve': { level: 'session', fn: function (c) { return ok(M.imports().approve(actorOf(c.ctx), str(c.body.id), c.body)); } },
  'POST /api/finance/imports/reject': { level: 'session', fn: function (c) { return ok(M.imports().reject(actorOf(c.ctx), str(c.body.id), c.body)); } },
  'POST /api/finance/imports/reverse': { level: 'recent', fn: function (c) { return ok(M.imports().reverse(actorOf(c.ctx), str(c.body.id), c.body)); } },

  // ---------- coverage & transactions ----------
  // ---------- live bank and card connections (Plaid, read-only) ----------
  'GET /api/finance/bank/status': { level: 'session', fn: function () { return ok(M.plaid().status()); } },
  'GET /api/finance/bank/live': { level: 'session', fn: function (c) { return ok({ rows: M.plaid().listLive({ bankAccountId: c.q.get('bankAccountId'), from: c.q.get('from'), to: c.q.get('to'), q: c.q.get('q'), limit: c.q.get('limit') }) }); } },
  'POST /api/finance/bank/link': { level: 'recent', fn: function (c) { return M.plaid().startLink(actorOf(c.ctx), {}).then(ok); } },
  'POST /api/finance/bank/relink': { level: 'recent', fn: function (c) { return M.plaid().startLink(actorOf(c.ctx), { connectionId: str(c.body.id) }).then(ok); } },
  'POST /api/finance/bank/link/check': { level: 'session', fn: function (c) { return M.plaid().checkLink(actorOf(c.ctx), str(c.body.linkId)).then(ok); } },
  'POST /api/finance/bank/sync': { level: 'session', fn: function (c) { return M.plaid().syncAll(actorOf(c.ctx)).then(function (r) { return ok({ results: r }); }); } },
  'POST /api/finance/bank/map': { level: 'session', fn: function (c) { return ok(M.plaid().mapAccount(actorOf(c.ctx), str(c.body.bankAccountId), c.body.accountId ? str(c.body.accountId) : null)); } },
  'POST /api/finance/bank/remove': { level: 'recent', fn: function (c) { return M.plaid().removeConnection(actorOf(c.ctx), str(c.body.id)).then(ok); } },

  'GET /api/finance/coverage': { level: 'session', fn: function () { return ok({ accounts: M.coverage().all() }); } },
  'GET /api/finance/transactions': { level: 'session', fn: function (c) { return ok(M.activity().list({ accountId: c.q.get('accountId'), from: c.q.get('from'), to: c.q.get('to'), q: c.q.get('q'), kind: c.q.get('kind'), amount: c.q.get('amount'), limit: c.q.get('limit') })); } },
  'GET /api/finance/transactions/one': { level: 'session', fn: function (c) { return ok(M.activity().get(str(c.q.get('id')))); } },
  'POST /api/finance/transactions/classify': { level: 'session', fn: function (c) { return ok(M.transfers().classify(actorOf(c.ctx), str(c.body.id), str(c.body.kind), c.body.reason)); } },
  'POST /api/finance/transactions/unmatch': { level: 'session', fn: function (c) { return ok(require('./matches').unmatch(actorOf(c.ctx), str(c.body.sourceId), c.body.reason)); } },
  'GET /api/finance/activity/monthly': { level: 'session', fn: function (c) { return ok(M.activity().monthly({ accountId: c.q.get('accountId'), from: c.q.get('from'), to: c.q.get('to') })); } },
  'GET /api/finance/transfers/suggestions': { level: 'session', fn: function () { return ok({ suggestions: M.transfers().suggestions() }); } },
  'POST /api/finance/transfers/decide': { level: 'session', fn: function (c) { return ok(M.transfers().decideGroup(actorOf(c.ctx), str(c.body.groupId), c.body.accept === true)); } },
  'GET /api/finance/export/transactions.csv': { level: 'recent', fn: function (c) {
    const r = M.activity().exportCsv({ accountId: c.q.get('accountId'), from: c.q.get('from'), to: c.q.get('to') });
    audit.record(actorOf(c.ctx), 'export_transactions', 'export', null, { rows: r.count, accountId: c.q.get('accountId') || null, from: c.q.get('from') || null, to: c.q.get('to') || null });
    return { status: 200, buffer: Buffer.from(r.csv, 'utf8'), contentType: 'text/csv; charset=utf-8', headers: { 'Content-Disposition': 'attachment; filename="liberty-transactions-' + new Date().toISOString().slice(0, 10) + '.csv"' } };
  } },

  // ---------- audit, jobs, settings ----------
  'GET /api/finance/audit': { level: 'session', fn: function (c) { return ok({ entries: audit.list(Number(c.q.get('limit')) || 100, Number(c.q.get('before')) || null) }); } },
  'GET /api/finance/audit/verify': { level: 'session', fn: function () { return ok(audit.verify()); } },
  'GET /api/finance/jobs': { level: 'session', fn: function () { return ok({ jobs: M.jobs().active() }); } },
  'GET /api/finance/settings': { level: 'session', fn: function () {
    const cfg = require('../config');
    return ok({ settings: M.settings().getAll(), capabilities: M.textSources().capabilities(), smokeTest: require('./selfTest').last('smoke_test'), aiLiveCheck: require('./selfTest').last('ai_selftest'), originCheck: require('./selfTest').last('origin_check'),
      aiDisclosure: { provider: 'Anthropic API (api.anthropic.com)', model: process.env.FIN_AI_MODEL || cfg.ai.model, sends: 'The whole original file (PDF or photo) of a document whose text could not be read, in one request that asks only for a transcription. Only when you press "Use AI reading" on that document, or upload a scan while AI reading is on.', keeps: 'The transcription is parsed into review rows (stored in the finance database). The AI reply itself is not stored or logged, and nothing goes to Liberty AI\u2019s chats or memory.' },
      runtime: { node: process.version, sqlite: db.available(), recommendedNode: '22.x (22.13 or newer)' }, disk: M.docStore().diskSpace() });
  } },
  'GET /api/finance/selftest': { level: 'session', fn: function () { return ok({ smokeTest: require('./selfTest').last('smoke_test'), aiLiveCheck: require('./selfTest').last('ai_selftest'), originCheck: require('./selfTest').last('origin_check') }); } },
  'POST /api/finance/selftest/smoke': { level: 'recent', fn: function (c) { return require('./selfTest').smoke(actorOf(c.ctx)).then(ok); } },
  'POST /api/finance/selftest/origin': { level: 'recent', fn: function (c) { return require('./selfTest').originCheck(actorOf(c.ctx)).then(ok); } },
  'POST /api/finance/selftest/ai': { level: 'recent', fn: function (c) { return require('./selfTest').aiLive(actorOf(c.ctx)).then(ok); } },
  'POST /api/finance/settings': { level: 'recent', fn: function (c) { return ok({ settings: M.settings().set(actorOf(c.ctx), c.body) }); } },
};

function readBody(req, raw) {
  return new Promise(function (resolve) {
    if (req.method !== 'POST') return resolve({});
    const cap = raw ? require('./docStore').MAX_BYTES : JSON_MAX;
    const chunks = []; let size = 0, over = false;
    req.on('data', function (c) { if (over) return; size += c.length; if (size > cap) { over = true; chunks.length = 0; return; } chunks.push(c); });
    req.on('end', function () {
      if (over) return resolve({ tooLarge: true });
      const buf = Buffer.concat(chunks);
      if (raw) return resolve({ raw: buf });
      if (!buf.length) return resolve({ body: {} });
      try { const j = JSON.parse(buf.toString('utf8')); resolve({ body: j && typeof j === 'object' && !Array.isArray(j) ? j : {} }); } catch (e) { resolve({ bad: true }); }
    });
    req.on('error', function () { resolve({ bad: true }); });
  });
}

function send(res, status, body, extra) {
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, origin.baseHeaders(), extra || {}));
  res.end(JSON.stringify(body));
}

/**
 * Handle one /api/finance request ON THE FINANCE HOST (server.js never sends any other host here). Always responds.
 * Order: request integrity (header / origin / fetch-site) → storage → session (before the body is read) → route.
 * Every refusal is just { error, message } — no data.
 */
function handle(req, res, parsed, ip) {
  const key = req.method + ' ' + parsed.pathname;
  const route = ROUTES[key];
  const problem = origin.requestProblem(req);
  if (problem) { req.resume(); return send(res, 403, { error: 'bad_request', message: 'This request was refused.' }); }
  try { db.get(); } catch (e) { req.resume(); return send(res, 503, { error: e.code || 'storage_unavailable', message: e.friendly || e.message }); }
  ensureStarted();
  if (!route) {
    req.resume();
    try { auth.guard(req); } catch (e) { return send(res, e.status || 401, { error: e.code, message: e.friendly || e.message }); }
    return send(res, 404, { error: 'not_found', message: 'Unknown finance route.' });
  }
  let ctx = null;
  try {
    if (route.level === 'session' || route.level === 'recent') ctx = auth.guard(req);
    if (route.level === 'recent') auth.requireRecent(ctx);
  } catch (e) { req.resume(); return send(res, e.status || 401, { error: e.code || 'finance_locked', message: e.friendly || e.message }); }

  readBody(req, !!route.raw).then(function (b) {
    if (b.bad) return send(res, 400, { error: 'bad_request', message: 'The request could not be read.' });
    const c = { req: req, q: parsed.searchParams, body: b.body || {}, raw: b.raw || null, tooLarge: !!b.tooLarge, ctx: ctx, ip: ip };
    return Promise.resolve().then(function () { return route.fn(c); }).then(function (r) {
      if (r && r.buffer) {
        res.writeHead(r.status || 200, Object.assign({ 'Content-Type': r.contentType || 'application/octet-stream', 'Content-Length': r.buffer.length }, origin.baseHeaders(), r.headers || {}));
        return res.end(r.buffer);
      }
      send(res, (r && r.status) || 200, r ? r.body : {}, r && r.headers);
    });
  }).catch(function (e) {
    if (e && (e.code === 'ENOSPC' || /database or disk is full|SQLITE_FULL/i.test(String(e.message || '')))) { e = Object.assign(new Error('The server’s data disk is full. Nothing was changed. Increase the Render disk size and try again.'), { code: 'disk_full', status: 507, friendly: 'The server’s data disk is full. Nothing was changed. Increase the Render disk size and try again.' }); }
    const status = e && e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
    if (status >= 500) logger.warn('finance error', { path: parsed.pathname, code: (e && e.code) || 'error' });   // never the message: it could contain document content
    const body = { error: (e && e.code) || 'error', message: status >= 500 && !(e && e.friendly) ? 'Something went wrong in Finance. Nothing was changed.' : (e.friendly || e.message) };
    if (e && e.details) body.details = e.details;
    send(res, status, body);
  });
}

// ---------- the finance HOST: nothing but the Finance page, its API, health and two icons ----------
const PAGE = path.join(__dirname, '..', '..', 'public', 'finance.html');
const ICONS = { '/favicon.ico': ['favicon.ico', 'image/x-icon'], '/brand/liberty-mark-white.svg': ['liberty-mark-white.svg', 'image/svg+xml'] };
let pageCache = null;
function pageHtml() {
  const st = fs.statSync(PAGE);
  if (!pageCache || pageCache.mtimeMs !== st.mtimeMs) { const html = fs.readFileSync(PAGE, 'utf8'); pageCache = { mtimeMs: st.mtimeMs, html: html, headers: origin.pageHeaders(html) }; }
  return pageCache;
}
function plain(res, status, text) { res.writeHead(status, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, origin.baseHeaders())); res.end(text); }

function handleHost(req, res, ip) {
  let parsed; try { parsed = new URL(req.url, origin.config().origin); } catch (e) { return plain(res, 400, 'Bad request.'); }
  const p = parsed.pathname;
  // The finance host name in another spelling (trailing dot, other/explicit port): a different browser origin. Refuse.
  if (origin.hostKind(req) !== 'exact') { req.resume(); return plain(res, 421, 'Use ' + origin.config().origin + '/'); }
  if (req.method === 'OPTIONS') { req.resume(); return plain(res, 403, 'Cross-origin requests are not allowed.'); }   // no CORS, ever
  if (p.indexOf('/api/finance/') === 0 || p === '/api/finance') return handle(req, res, parsed, ip);
  req.resume();
  if (req.method === 'GET' && p === '/api/health') return send(res, 200, { ok: true, finance: true });
  if ((req.method === 'GET' || req.method === 'HEAD') && (p === '/' || p === '/finance' || p === '/finance.html')) {
    try { const pg = pageHtml(); res.writeHead(200, pg.headers); return res.end(req.method === 'HEAD' ? undefined : pg.html); } catch (e) { return plain(res, 500, 'Finance page missing.'); }
  }
  if (req.method === 'GET' && ICONS[p]) {
    try { const buf = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'brand', ICONS[p][0])); res.writeHead(200, Object.assign({}, origin.baseHeaders(), { 'Content-Type': ICONS[p][1], 'Cache-Control': 'public, max-age=3600' })); return res.end(buf); }
    catch (e) { return plain(res, 404, 'Not found.'); }
  }
  return plain(res, 404, 'Not found.');
}

let started = false;
function ensureStarted() {
  if (started) return;
  started = true;
  try { require('./textSources').sweepTmp(); } catch (e) { /* ignore */ }
  try { require('./plaid').startScheduler(); } catch (e) { logger.warn('finance bank refresh did not start', { code: e.code }); }
  try { require('./imports'); require('./jobs').start(); } catch (e) { logger.warn('finance jobs did not start', { code: e.code }); }
}

/** Called once at server start: resume interrupted finance jobs — but only if Finance has been set up (never creates the database). */
function startIfPresent() {
  try { if (require('fs').existsSync(db.dbFile()) && db.available()) { db.get(); ensureStarted(); } }
  catch (e) { logger.warn('finance start skipped', { code: e.code }); }
}

function isFinancePath(p) { return p === '/api/finance' || p.indexOf('/api/finance/') === 0; }

module.exports = { handleHost: handleHost, handle: handle, ROUTES: ROUTES, isFinancePath: isFinancePath, startIfPresent: startIfPresent, PHASES: PHASES };
