'use strict';
/**
 * Hosted Liberty OS demo: private 3-hour sessions started by scanning a QR code (Dec 2 directive).
 *
 *   node os/gateway.js            listens on DEMO_GATEWAY_PORT (default 8080) on DEMO_GATEWAY_HOST (default 127.0.0.1)
 *
 * One public address. Behind it, each visitor gets their OWN copy of the chosen company's starting data and their own
 * process of the real Liberty OS app (the copies built by os/multi.js, run with the same clean environment as the
 * offline demo: every integration mocked, outbound connections blocked). The gateway routes every request by the
 * visitor's signed session cookie to that visitor's process, and to nothing else.
 *
 *   /presenter              presenter screen (protected by the presenter key): QR code + invitation code, new code,
 *                           pause new demos, code lifetime, active sessions (end one), contact info for the end screen
 *   /join/<code>            what the QR opens: pick a company size; starts a private session (server-side, 3 hours)
 *   /__gw/…                 the visitor's session: status, switch company, sign in as another person, the demo bar
 *   everything else         proxied to the visitor's own copy of the app (a demo bar is added to each page)
 *
 * Rules enforced on the server:
 *   - an invitation code is valid until it expires or the presenter replaces/pauses it; it only STARTS sessions
 *   - a session ends DEMO_SESSION_HOURS (3) after it started, whatever happens: refreshing, reopening the link,
 *     scanning again or switching company never restarts or extends it; after the end every request gets the
 *     "demo ended" page (or HTTP 410 for API calls) and the session's data is deleted
 *   - each (session, company) has its own data folder, copied from the company's starting data when first opened and
 *     kept for the rest of the session; dates are moved by whole weeks plus business days so the history ends on the
 *     session's own day (weekday work stays on weekdays)
 *   - idle app processes are stopped (data stays on disk) and started again on the next request
 *
 * Settings (environment): DEMO_GATEWAY_PORT, DEMO_GATEWAY_HOST, DEMO_PUBLIC_URL (e.g. https://demo.example.com; used
 * for the QR code and secure cookies), DEMO_PRESENTER_KEY (else one is made and saved in <hosted>/presenter-key.txt),
 * DEMO_SESSION_HOURS (3), DEMO_INVITE_MINUTES (30), DEMO_MAX_SESSIONS (40), DEMO_MAX_PROCS (8), DEMO_IDLE_MINUTES (15),
 * DEMO_TRUST_PROXY (1 = take the visitor address from X-Forwarded-For), DEMO_HOSTED_DIR, DEMO_DATA_DIR,
 * DEMO_CONTACT_JSON (end-screen contact as JSON; the presenter can also edit it), DEMO_STARTS_PER_IP (30 new demos per visitor
 * address per 10 minutes; phones on one cell carrier can share an address), DEMO_PUBLIC_SITE_URL (the Liberty OS website, for the
 * Innovation Network demo's application buttons; hidden when unset).
 *
 * Besides the three companies, a visitor can open the Innovation Network demo (server.js in this folder: fictional retailers,
 * reciprocal territory protection, shared innovations, Retailer Community, Headquarters). It gets its own private copy
 * per session too, under the same clock.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const run = require('./run');
const multi = require('./multi');
const bizrun = require('./bizrun');
const dateshift = require('./dateshift');
const qr = require('./qr');
const leads = require('./leads');
const { BUSINESSES, byKey } = require('./businesses');

const DATA = path.dirname(path.dirname(path.dirname(multi.appDir('x'))));
const SEED = process.env.DEMO_SEED_DIR || path.join(DATA, 'biz-seed');
const HOSTED = process.env.DEMO_HOSTED_DIR || path.join(DATA, 'hosted');
const SESS_DIR = path.join(HOSTED, 'sessions');
const STATE_FILE = path.join(HOSTED, 'state.json');
const LEADS_DIR = process.env.DEMO_LEADS_DIR || path.join(HOSTED, 'leads');   // on Render: the persistent disk
/** Memory this container may use: the cgroup limit when there is one (hosted containers), else the machine's. */
function memLimitMB() {
  const total = require('os').totalmem() / 1048576;
  for (const f of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try { const v = Number(fs.readFileSync(f, 'utf8').trim()); if (v > 0 && v / 1048576 < total) return v / 1048576; } catch (e) { /* not limited */ }
  }
  return total;
}
const num = function (k, d) { const v = Number(process.env[k]); return isFinite(v) && v > 0 ? v : d; };
const CFG = {
  port: num('DEMO_GATEWAY_PORT', num('PORT', 8080)), host: process.env.DEMO_GATEWAY_HOST || '127.0.0.1',
  publicUrl: String(process.env.DEMO_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, ''),   // Render sets RENDER_EXTERNAL_URL
  sessionMs: num('DEMO_SESSION_HOURS', 3) * 3600e3, inviteMin: num('DEMO_INVITE_MINUTES', 30),
  maxSessions: num('DEMO_MAX_SESSIONS', 40), maxProcs: num('DEMO_MAX_PROCS', 8), idleMs: num('DEMO_IDLE_MINUTES', 15) * 60e3,
  startsPerIp: num('DEMO_STARTS_PER_IP', 30), publicSiteUrl: String(process.env.DEMO_PUBLIC_SITE_URL || '').replace(/\/+$/, ''),
  trustProxy: process.env.DEMO_TRUST_PROXY === '1', portBase: num('DEMO_INTERNAL_PORT_BASE', 5100),
  // capacity: visitors using the demo at the same time (any request in the last DEMO_ACTIVE_MINUTES). New visitors beyond
  // that wait in a queue; running visitors are never turned away. Memory: app copies stay within DEMO_MEMORY_MB.
  maxActive: num('DEMO_MAX_ACTIVE', 0), activeMs: num('DEMO_ACTIVE_MINUTES', 10) * 60e3,
  memoryMB: num('DEMO_MEMORY_MB', Math.round(memLimitMB() * 0.8)),
};
if (!CFG.maxActive) CFG.maxActive = CFG.maxProcs;
const ACCESS = run.ACCESS_CODE;
const COOKIE = 'lfsgw', PCOOKIE = 'lfsgw_p', QCOOKIE = 'lfsgw_q', LCOOKIE = 'lfsgw_l';

// ------------------------------------------------------------------------------------------------- state (on disk)
let S = null;
function now() { return Date.now(); }
function load() {
  fs.mkdirSync(SESS_DIR, { recursive: true });
  try { S = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { S = null; }
  if (!S || !S.secret) S = { secret: crypto.randomBytes(32).toString('hex'), sessions: {}, invite: null, autoRenew: true, paused: false, inviteMin: CFG.inviteMin, contact: null };
  S.sessions = S.sessions || {};
  // Kept on the persistent disk (next to the sign-ups) so a restart or deploy does not sign the presenter out or break
  // links already sent: the signing secret, the current invitation code and the presenter's settings.
  const keep = readKeep();
  if (keep && keep.secret) {
    S.secret = keep.secret;
    ['invite', 'inviteMin', 'autoRenew', 'paused'].forEach(function (k) { if (keep[k] !== undefined) S[k] = keep[k]; });
  }
  S.contact = loadContact();
  let key = process.env.DEMO_PRESENTER_KEY || '';
  const kf = path.join(HOSTED, 'presenter-key.txt');
  if (!key) { try { key = fs.readFileSync(kf, 'utf8').trim(); } catch (e) { key = ''; } }
  if (!key) { key = crypto.randomBytes(15).toString('base64url'); fs.writeFileSync(kf, key + '\n', { mode: 0o600 }); }
  S.presenterKeyHash = crypto.createHash('sha256').update(key).digest('hex');
  save();
  return key;
}
/** The "Demo ended" contact. Saved on the presenter screen into CONTACT_FILE (on Render: the persistent disk, next to the
 *  sign-ups), so it survives restarts and deploys. Until it is first saved: DEMO_CONTACT_JSON, else a generic text. */
const CONTACT_FIELDS = ['heading', 'message', 'name', 'company', 'phone', 'email', 'website'];
function contactFile() { return path.join(LEADS_DIR, 'contact.json'); }
function cleanContact(b) {
  const c = {};
  CONTACT_FIELDS.forEach(function (k) {
    let v = String((b && b[k]) || '').replace(/\r\n?/g, '\n');
    v = k === 'message' ? v.split('\n').map(function (l) { return l.replace(/[ \t]+/g, ' ').trim(); }).join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2000)
      : v.replace(/\s+/g, ' ').trim().slice(0, 160);
    c[k] = v;
  });
  return c;
}
function loadContact() {
  try { return cleanContact(JSON.parse(fs.readFileSync(contactFile(), 'utf8'))); } catch (e) { if (e.code !== 'ENOENT') console.error('gateway: contact file unreadable; using the default'); }
  let c = null; try { c = JSON.parse(process.env.DEMO_CONTACT_JSON || 'null'); } catch (e) { c = null; }
  return cleanContact(c || { heading: 'Thanks for trying Liberty OS', company: 'Liberty OS', message: 'Your private demo has ended and its data has been deleted. Talk to us about running Liberty OS for your own business.' });
}
function saveContact(c) {
  fs.mkdirSync(LEADS_DIR, { recursive: true });
  const t = contactFile() + '.tmp'; fs.writeFileSync(t, JSON.stringify(c, null, 1), { mode: 0o600 }); fs.renameSync(t, contactFile());
}
let saveT = null;
function keepFile() { return path.join(LEADS_DIR, 'presenter.json'); }
function readKeep() { try { return JSON.parse(fs.readFileSync(keepFile(), 'utf8')); } catch (e) { return null; } }
let keptJson = '';
function save() {
  clearTimeout(saveT); saveT = null; const t = STATE_FILE + '.tmp'; fs.writeFileSync(t, JSON.stringify(S, null, 1), { mode: 0o600 }); fs.renameSync(t, STATE_FILE);
  const k = JSON.stringify({ secret: S.secret, invite: S.invite, inviteMin: S.inviteMin, autoRenew: S.autoRenew, paused: S.paused });
  if (k !== keptJson) {
    try { fs.mkdirSync(LEADS_DIR, { recursive: true }); const kt = keepFile() + '.tmp'; fs.writeFileSync(kt, k, { mode: 0o600 }); fs.renameSync(kt, keepFile()); keptJson = k; }
    catch (e) { console.error('gateway: could not keep presenter settings on the disk'); }
  }
}
function saveSoon() { if (!saveT) saveT = setTimeout(save, 500); }

// ------------------------------------------------------------------------------------------------- signing, cookies
function sign(v) { return v + '.' + crypto.createHmac('sha256', S.secret).update(v).digest('base64url').slice(0, 32); }
function unsign(s) {
  const i = String(s || '').lastIndexOf('.'); if (i <= 0) return null;
  const v = s.slice(0, i), good = sign(v);
  const a = Buffer.from(good), b = Buffer.from(String(s));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? v : null;
}
function cookies(req) { const o = {}; String(req.headers.cookie || '').split(';').forEach(function (p) { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }); return o; }
function secure(req) { return /^https:/.test(CFG.publicUrl) || (CFG.trustProxy && /^https/.test(String(req.headers['x-forwarded-proto'] || ''))); }
function cookieHeader(req, name, value, maxAgeS, strict) {
  return name + '=' + encodeURIComponent(value) + '; Path=/; HttpOnly; SameSite=' + (strict ? 'Strict' : 'Lax') + '; Max-Age=' + Math.max(0, Math.floor(maxAgeS)) + (secure(req) ? '; Secure' : '');
}
function clientIp(req) { return (CFG.trustProxy && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?'; }

// ------------------------------------------------------------------------------------------------- invitations
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() { const b = crypto.randomBytes(8); let s = ''; for (let i = 0; i < 8; i++) s += ALPHA[b[i] % ALPHA.length]; return s.slice(0, 4) + '-' + s.slice(4); }
function rotate() { S.invite = { code: newCode(), createdAt: now(), expiresAt: now() + S.inviteMin * 60e3 }; save(); return S.invite; }
function currentInvite() {
  if (S.paused) return null;
  if ((!S.invite || S.invite.expiresAt <= now()) && S.autoRenew) rotate();
  return S.invite && S.invite.expiresAt > now() ? S.invite : null;
}
function inviteValid(code) {
  const inv = S.paused ? null : S.invite; if (!inv || inv.expiresAt <= now()) return false;
  const a = Buffer.from(String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')), b = Buffer.from(inv.code.replace('-', ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const starts = {};   // per visitor address: session starts in the last 10 minutes (abuse guard)
function startAllowed(ip) { const t = now(); starts[ip] = (starts[ip] || []).filter(function (x) { return t - x < 600e3; }); if (starts[ip].length >= CFG.startsPerIp) return false; starts[ip].push(t); return true; }

// ------------------------------------------------------------------------------------------------- sessions
function sessionOf(req) { const sid = unsign(cookies(req)[COOKIE]); return sid && S.sessions[sid] ? { sid: sid, s: S.sessions[sid] } : (sid ? { sid: sid, s: null } : null); }
function live(s) { return s && !s.ended && s.expiresAt > now(); }
function activeCount() { return Object.keys(S.sessions).filter(function (k) { return live(S.sessions[k]); }).length; }
/** visitors using the demo right now: a live session with any request in the last few minutes */
function inUse(exceptSid) { const t = now(); return Object.keys(S.sessions).filter(function (k) { const x = S.sessions[k]; return k !== exceptSid && live(x) && t - (x.lastSeen || x.createdAt) < CFG.activeMs; }).length; }
// ---- waiting room: first come, first served; a ticket only waits while its page keeps asking
const queue = [];   // { id, biz, at, polled }
function dropStale() { const t = now(); for (let i = queue.length - 1; i >= 0; i--) if (t - queue[i].polled > 60e3 || t - queue[i].at > 45 * 60e3) queue.splice(i, 1); }
function freeSlot() { dropStale(); return inUse() < CFG.maxActive && activeCount() < CFG.maxSessions; }
function createSession(biz, ip, lead) {
  const sid = crypto.randomBytes(18).toString('base64url');
  S.sessions[sid] = { createdAt: now(), expiresAt: now() + CFG.sessionMs, active: biz, companies: {}, lastSeen: now(), lead: lead || null, ipHash: crypto.createHash('sha256').update(S.secret + ip).digest('hex').slice(0, 10) };
  save(); return sid;
}
function seedMeta(key) { try { return JSON.parse(fs.readFileSync(path.join(SEED, key, 'seed-meta.json'), 'utf8')); } catch (e) { return {}; } }
function companyDir(sid, key) { return path.join(SESS_DIR, sid, key); }
// the Innovation Network demo (server.js in this folder): one more choice next to the three companies
const NET = 'network';
const NET_INFO = { key: NET, name: 'Innovation Network', short: 'Network', color: '#7c3aed',
  kind: 'For retailers: reciprocal territory protection, shared innovations, the Retailer Community and Headquarters' };
const NET_SERVER = path.join(__dirname, '..', 'server.js');
function known(key) { return key === NET ? fs.existsSync(NET_SERVER) : !!byKey(key); }
function hasStart(key) { return key === NET ? fs.existsSync(NET_SERVER) : fs.existsSync(path.join(SEED, key, 'data')); }
function shortName(key) { return key === NET ? NET_INFO.short : (byKey(key) || {}).short || key; }
const HOURS = CFG.sessionMs / 3600e3, HOURS_TXT = HOURS === 1 ? '1 hour' : (Math.round(HOURS * 10) / 10) + ' hours', HOURS_ADJ = (Math.round(HOURS * 10) / 10) + '-hour';
/** This visitor's own copy of the company's starting data: made once per session, kept until the session ends.
 *  The copy and the date move run in a child process, so other visitors are never held up while a large company is copied. */
const making = {};   // "<sid>:<key>" → promise while the copy is being made
function provision(sid, key) {
  const s = S.sessions[sid]; if (s.companies[key]) return Promise.resolve(s.companies[key]);
  if (key === NET) {   // the network demo makes its own fictional data, dated today, on first start
    fs.mkdirSync(path.join(companyDir(sid, key), 'data'), { recursive: true });
    s.companies[key] = { createdAt: now() }; save(); leads.noteOpened(s.lead, key); return Promise.resolve(s.companies[key]);
  }
  const k = sid + ':' + key; if (making[k]) return making[k];
  const src = path.join(SEED, key, 'data'), dst = path.join(companyDir(sid, key), 'data');
  if (!fs.existsSync(src)) return Promise.reject(new Error('No starting data for ' + key));
  const days = dateshift.planTo(seedMeta(key).now, s.createdAt);   // anchored to the session's start, not to later visits
  const epoch = crypto.randomBytes(8).toString('hex');
  const job = "const fs=require('fs'),path=require('path');const [src,dst,days,epoch,meta]=process.argv.slice(1);" +
    "fs.rmSync(dst,{recursive:true,force:true});fs.mkdirSync(path.dirname(dst),{recursive:true});fs.cpSync(src,dst,{recursive:true});" +
    "require(" + JSON.stringify(path.join(__dirname, 'dateshift.js')) + ").shift(dst,JSON.parse(days));" +
    "fs.writeFileSync(path.join(dst,'demo_epoch.txt'),epoch);fs.writeFileSync(path.join(dst,'demo_restored.json'),meta);";
  const meta = JSON.stringify({ at: new Date(s.createdAt).toISOString(), shiftedDays: days, seedNow: seedMeta(key).now || null, hostedSession: true });
  making[k] = new Promise(function (resolve, reject) {
    require('child_process').execFile(process.execPath, ['-e', job, src, dst, JSON.stringify(days), epoch, meta], { timeout: 120000 }, function (err) {
      delete making[k];
      if (err) return reject(new Error('could not prepare the demo copy'));
      if (!S.sessions[sid] || S.sessions[sid].ended) return reject(new Error('the demo has ended'));
      s.companies[key] = { createdAt: now(), shiftedDays: days, epoch: epoch }; save(); leads.noteOpened(s.lead, key); resolve(s.companies[key]);
    });
  });
  return making[k];
}
function endSession(sid, why) {
  const s = S.sessions[sid]; if (!s) return;
  Object.keys(procs).forEach(function (k) { if (k.indexOf(sid + ':') === 0) stopProc(k); });
  fs.rmSync(path.join(SESS_DIR, sid), { recursive: true, force: true });
  s.ended = true; s.endedAt = now(); s.endReason = why || 'expired'; s.companies = {}; save();
}

// ------------------------------------------------------------------------------------------------- app processes
const procs = {};   // "<sid>:<biz>" → { child, port, ready, lastUsed }
function portFree(p) { return new Promise(function (r) { const s = net.createServer(); s.once('error', function () { r(false); }); s.listen(p, '127.0.0.1', function () { s.close(function () { r(true); }); }); }); }
async function freePort() {
  const used = new Set(Object.values(procs).map(function (p) { return p.port; }));
  for (let p = CFG.portBase; p < CFG.portBase + 800; p++) if (!used.has(p) && await portFree(p)) return p;
  throw new Error('no free internal port');
}
function stopProc(k) { const p = procs[k]; if (!p) return; delete procs[k]; try { p.child.kill(); } catch (e) { /* already gone */ } }
function rssMB(pid) {   // Linux: resident memory of one app copy; elsewhere unknown
  try { const m = fs.readFileSync('/proc/' + pid + '/status', 'utf8').match(/VmRSS:\s+(\d+)/); return m ? Number(m[1]) / 1024 : null; } catch (e) { return null; }
}
const EST_MB = { oakstone: 380, cedarline: 600, blueheron: 850, network: 90 };   // per app copy while a visitor uses it (tests/capacity.js, Dec 3); replaced by real readings
function memUse() { let used = 0; Object.keys(procs).forEach(function (k) { const p = procs[k], m = p.child && rssMB(p.child.pid); if (m) p.mb = Math.max(p.mb || 0, m); used += p.mb || EST_MB[k.split(':')[1]] || 300; }); return used; }
async function ensureProc(sid, key) {
  const k = sid + ':' + key;
  if (procs[k]) { procs[k].lastUsed = now(); await procs[k].ready; if (procs[k]) return procs[k].port; }
  // make room: stop the least recently used copies (their data stays on disk; they start again when used)
  const need = EST_MB[key] || 300;
  let running = Object.keys(procs).sort(function (a, b) { return procs[a].lastUsed - procs[b].lastUsed; });
  while (running.length && (running.length >= CFG.maxProcs || memUse() + need > CFG.memoryMB)) {
    const victim = running.shift();
    if (now() - procs[victim].lastUsed < 60e3 && running.length + 1 < CFG.maxProcs) break;   // never stop a copy that is in use this minute just for memory
    stopProc(victim);
  }
  if (Object.keys(procs).length >= CFG.maxProcs || memUse() + need > CFG.memoryMB) { const e = new Error('The demo is very busy right now. Your copy will open in a moment.'); e.busy = true; throw e; }
  const entry = { port: await freePort(), lastUsed: now() };
  procs[k] = entry;
  const child = key === NET ? startNetwork(entry.port, path.join(companyDir(sid, key), 'data'))
    : run.start(entry.port, { app: multi.appDir(key), data: path.join(companyDir(sid, key), 'data'), env: Object.assign({}, bizrun.DEMO_ENV, { DEMO_BUSINESS: key, DEMO_HOSTED: '1' }) });
  entry.child = child;
  child.stdout && child.stdout.on('data', function () {}); child.stderr && child.stderr.on('data', function () {});
  child.on('exit', function () { if (procs[k] === entry) delete procs[k]; });
  entry.ready = (key === NET ? waitNetwork(entry.port, 20000) : run.waitUp(entry.port, 45000)).then(function (ok) { if (!ok) { stopProc(k); throw new Error('the demo copy did not start'); } return entry.port; });
  return entry.ready;
}
/** The Innovation Network demo for one visitor: clean environment (nothing inherited), outbound connections blocked. */
function startNetwork(port, dataDir) {
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', NODE_ENV: 'demo', PORT: String(port), HOST: '127.0.0.1', DEMO_DATA_DIR: dataDir,
    DEMO_OS_URL: 'http://127.0.0.1:9', DEMO_PUBLIC_SITE_URL: CFG.publicSiteUrl, DEMO_HOSTED: '1', TZ: process.env.TZ || '' };
  if (!env.TZ) delete env.TZ;
  return require('child_process').spawn(process.execPath, ['--require', path.join(__dirname, 'block-egress.js'), NET_SERVER],
    { cwd: path.dirname(NET_SERVER), env: env, stdio: ['ignore', 'pipe', 'pipe'] });
}
async function waitNetwork(port, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch('http://127.0.0.1:' + port + '/health'); if (r.ok) return true; } catch (e) { /* not yet */ }
    await new Promise(function (r) { setTimeout(r, 150); });
  }
  return false;
}
/** Copies grow after they start: every few seconds, stop the least recently used idle ones while over the memory limit. */
function trimMemory() {
  let used = memUse();
  if (used <= CFG.memoryMB) return;
  Object.keys(procs).sort(function (a, b) { return procs[a].lastUsed - procs[b].lastUsed; }).forEach(function (k) {
    if (used > CFG.memoryMB && now() - procs[k].lastUsed > 60e3) { used -= procs[k].mb || 0; stopProc(k); }
  });
}
function reap() {
  const t = now();
  Object.keys(S.sessions).forEach(function (sid) {
    const s = S.sessions[sid];
    if (!s.ended && s.expiresAt <= t) endSession(sid, 'expired');
    if (s.ended && t - (s.endedAt || 0) > 24 * 3600e3) delete S.sessions[sid];   // forget the record a day later
  });
  Object.keys(procs).forEach(function (k) { if (t - procs[k].lastUsed > CFG.idleMs) stopProc(k); });
  // leftovers on disk from sessions that no longer exist (e.g. a crash)
  try { fs.readdirSync(SESS_DIR).forEach(function (d) { const s = S.sessions[d]; if (!s || s.ended) fs.rmSync(path.join(SESS_DIR, d), { recursive: true, force: true }); }); } catch (e) { /* none */ }
  saveSoon();
}

// ------------------------------------------------------------------------------------------------- pages
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
const CSS = 'body{font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;background:#eef2f7;color:#14243a;margin:0}main{max-width:760px;margin:0 auto;padding:20px 16px 40px}' +
  'h1{font-size:24px;margin:6px 0}p{line-height:1.45}.k{color:#5b6b80;font-size:14px}.card{background:#fff;border-radius:16px;padding:16px;margin:12px 0;box-shadow:0 4px 18px rgba(0,0,0,.06)}' +
  '.biz{display:block;width:100%;text-align:left;border:0;border-left:8px solid var(--c);background:#fff;border-radius:14px;padding:16px;margin:12px 0;box-shadow:0 4px 18px rgba(0,0,0,.07);font:inherit;color:inherit;cursor:pointer}' +
  '.biz b{font-size:18px}.biz .sz{float:right;background:var(--c);color:#fff;border-radius:999px;padding:3px 10px;font-weight:800;font-size:14px}.note{background:#fff3cd;color:#6b4e00;border-radius:10px;padding:10px 12px;font-size:14px}' +
  '.btn{display:inline-block;border:0;border-radius:10px;padding:11px 16px;font:inherit;font-weight:700;background:#1f4e8c;color:#fff;cursor:pointer;text-decoration:none;margin:4px 4px 4px 0}.btn.sec{background:#e5ebf3;color:#14243a}.btn.warn{background:#fde8e1;color:#9a3412}';
// The card a texted or e-mailed demo link shows (same style as the Liberty OS client links, with Liberty OS in place of the store).
const ASSETS = path.join(__dirname, 'assets');
const ASSET_FILES = { '/__gw/link-preview.png': 'link-preview.png', '/__gw/icon-512.png': 'icon-512.png', '/__gw/apple-touch-icon.png': 'apple-touch-icon.png', '/__gw/favicon-32.png': 'favicon-32.png' };
let lastBase = '';   // the public address of the latest request (Render: RENDER_EXTERNAL_URL), for the absolute picture URL
const PREVIEW = { title: 'Try Liberty OS', desc: 'Your own private demo of the real Liberty OS app, on your phone. A fictional flooring company to click around in. No commitment needed.' };
function previewHead() {
  const base = CFG.publicUrl || lastBase, img = base + '/__gw/link-preview.png?v=1', t = esc(PREVIEW.title), d = esc(PREVIEW.desc);
  return '<meta name="description" content="' + d + '"><meta name="theme-color" content="#172e56">' +
    '<meta property="og:type" content="website"><meta property="og:site_name" content="Liberty OS"><meta property="og:title" content="' + t + '"><meta property="og:description" content="' + d + '">' +
    (base ? '<meta property="og:image" content="' + esc(img) + '"><meta property="og:image:secure_url" content="' + esc(img) + '"><meta property="og:image:type" content="image/png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="Liberty OS">' +
      '<meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="' + esc(img) + '">' : '') +
    '<meta name="twitter:title" content="' + t + '"><meta name="twitter:description" content="' + d + '">' +
    '<link rel="icon" href="/__gw/favicon-32.png" type="image/png" sizes="32x32"><link rel="icon" href="/__gw/icon-512.png" type="image/png" sizes="512x512"><link rel="apple-touch-icon" href="/__gw/apple-touch-icon.png">';
}
function shell(title, body, extraHead) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>' + esc(title) + '</title>' + previewHead() + '<style>' + CSS + '</style>' + (extraHead || '') + '</head><body><main>' + body + '</main></body></html>';
}
function send(res, code, type, body, headers) { res.writeHead(code, Object.assign({ 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }, headers || {})); res.end(body); }
function html(res, code, body, headers) { send(res, code, 'text/html; charset=utf-8', body, headers); }
function json(res, code, o, headers) { send(res, code, 'application/json', JSON.stringify(o), headers); }
function wantsHtml(req) { return req.method === 'GET' && /text\/html/.test(String(req.headers.accept || '')); }

function contactCard(c) {
  const line = function (label, v, href) { return v ? '<div><span class="k">' + label + '</span><br><b>' + (href ? '<a href="' + esc(href) + '">' + esc(v) + '</a>' : esc(v)) + '</b></div>' : ''; };
  const body = line('Contact', c.name) + line('Company', c.company) + line('Phone', c.phone, c.phone ? 'tel:' + c.phone.replace(/[^\d+]/g, '') : '') +
    line('E-mail', c.email, c.email ? 'mailto:' + c.email : '') + line('Website', c.website, /^https?:\/\//.test(c.website || '') ? c.website : '');
  return body ? '<div class="card" style="display:grid;gap:12px">' + body + '</div>' : '';
}
function messageParas(c) { return String(c.message || '').split(/\n+/).filter(Boolean).map(function (para) { return '<p style="text-align:left">' + esc(para) + '</p>'; }).join(''); }
/** An expired QR code or texted link: the presenter's message and contact (set on the presenter screen), and how to get a new link. */
function expiredPage() {
  const c = S.contact || {}, who = c.name ? esc(c.name.split(' ')[0]) : 'the person who shared it';
  return shell('Link expired · Liberty OS', '<div class="card" style="text-align:center"><div style="font-size:44px">🔗</div><h1>This link has expired</h1>' +
    '<p>Text or e-mail ' + who + ' for a fresh link, or scan the QR code on the presenter’s screen again.</p></div>' +
    (c.message ? '<div class="card"><h2 style="margin-top:0;font-size:20px">' + esc(c.heading || 'Liberty OS') + '</h2>' + messageParas(c) + '</div>' : '') + contactCard(c));
}
function endedPage() {
  const c = S.contact || {};
  const line = function (label, v, href) { return v ? '<div><span class="k">' + label + '</span><br><b>' + (href ? '<a href="' + esc(href) + '">' + esc(v) + '</a>' : esc(v)) + '</b></div>' : ''; };
  return shell('Demo ended · Liberty OS', '<div class="card" style="text-align:center"><div style="font-size:44px">⏱</div><h1>' + esc(c.heading || 'This demo has ended') + '</h1>' + String(c.message || '').split(/\n+/).filter(Boolean).map(function (para) { return '<p style="text-align:left">' + esc(para) + '</p>'; }).join('') + '</div>' +
    '<div class="card" style="display:grid;gap:12px">' + line('Contact', c.name) + line('Company', c.company) + line('Phone', c.phone, c.phone ? 'tel:' + c.phone.replace(/[^\d+]/g, '') : '') +
    line('E-mail', c.email, c.email ? 'mailto:' + c.email : '') + line('Website', c.website, /^https?:\/\//.test(c.website || '') ? c.website : '') + '</div>' +
    '<p class="k" style="text-align:center">Every business, person and number in the demo was fictional. Nothing was sent, charged or saved outside the demo.</p>');
}
function noAccessPage() {
  return shell('Liberty OS demo', '<div class="card"><h1>Liberty OS demo</h1><p>Scan the QR code on the presenter’s screen to start your own private demo. No account is needed.</p><p class="k">Each demo lasts ' + HOURS_TXT + ' and uses fictional businesses only.</p></div>');
}
function pickerPage(code, msg, cur) {
  const pick = function (key, color, inner) {
    return '<form method="post" action="/__gw/start"><input type="hidden" name="code" value="' + esc(code) + '"><input type="hidden" name="biz" value="' + esc(key) + '">' +
      '<button class="biz" style="--c:' + esc(color) + '">' + inner + (cur && cur.companies[key] ? '<br><span class="k">✓ already open in your demo, with your changes</span>' : '') + '</button></form>';
  };
  const cards = BUSINESSES.map(function (p) {
    const sellers = p.staff.filter(function (s) { return s.sells; }).length, locs = (p.locations || []).length;
    return pick(p.key, p.color, '<span class="sz">$' + esc(p.size) + '/yr</span><b>' + esc(p.name) + '</b><br><span class="k">' + esc(p.kind) + '</span><br>' +
      '<span class="k">' + p.staff.length + ' people · ' + sellers + ' selling · ' + p.crews.length + ' install crews · ' + locs + ' location' + (locs === 1 ? '' : 's') + '</span>');
  }).join('');
  const net = known(NET) ? '<h2 style="font-size:18px;margin:22px 0 0">For flooring retailers</h2>' + pick(NET, NET_INFO.color, '<span class="sz">Network</span><b>' + esc(NET_INFO.name) + '</b><br><span class="k">' + esc(NET_INFO.kind) + '. Starts at the overview; then explore as fictional retailers A–D or Headquarters.</span>') : '';
  if (cur) {
    const m = Math.max(0, Math.floor((cur.expiresAt - now()) / 60000));
    return shell('Your Liberty OS demo', '<h1>Your demo is still running</h1><p class="k">' + Math.floor(m / 60) + 'h ' + (m % 60) + 'm left. Pick what to open; switching does not add time.</p>' +
      '<a class="btn" href="/__gw/open">Continue where you left off</a>' + (msg ? '<div class="note">' + esc(msg) + '</div>' : '') + cards + net);
  }
  return shell('Start your Liberty OS demo', '<h1>Start your private demo</h1><p class="k">Pick the company closest to your size. You get your own copy of the real Liberty OS app with 18 months of history, a full pipeline and this week’s calendar. You can switch companies later.</p>' +
    (msg ? '<div class="note">' + esc(msg) + '</div>' : '') + cards + net +
    '<p class="note">Private to you for ' + HOURS_TXT + ' from when you start. Fictional businesses and people. Texts, e-mails, calls and payments are simulated: nothing is sent or charged.</p>');
}
function leadOf(req) { const v = unsign(cookies(req)[LCOOKIE]); return v && v.indexOf('l:') === 0 ? leads.get(v.slice(2)) : null; }
const leadStarts = {};   // sign-up form posts per visitor address in the last 10 minutes
function leadAllowed(ip) { const t = now(); leadStarts[ip] = (leadStarts[ip] || []).filter(function (x) { return t - x < 600e3; }); if (leadStarts[ip].length >= CFG.startsPerIp) return false; leadStarts[ip].push(t); return true; }
function leadForm(code, errors, values, msg) {
  errors = errors || {}; values = values || {};
  const f = function (name, label, type, auto, extra) {
    return '<label for="f_' + name + '" style="display:block;font-weight:700;margin:12px 0 4px">' + label + '</label>' +
      '<input id="f_' + name + '" name="' + name + '" type="' + type + '" autocomplete="' + auto + '" required ' + (extra || '') + ' value="' + esc(values[name] || '') + '"' +
      ' style="width:100%;box-sizing:border-box;padding:13px;font-size:17px;border:1px solid ' + (errors[name] ? '#c2410c' : '#cdd6e2') + ';border-radius:10px"' + (errors[name] ? ' aria-invalid="true" aria-describedby="e_' + name + '"' : '') + '>' +
      (errors[name] ? '<div id="e_' + name + '" style="color:#c2410c;font-size:14px;margin-top:4px">' + esc(errors[name]) + '</div>' : '');
  };
  return shell('Start your Liberty OS demo', '<h1>Try Liberty OS on your phone</h1><p class="k">Your own private copy of the real app with a fictional flooring company, for ' + HOURS_TXT + '. First, tell us who you are.</p>' +
    (msg ? '<div class="note">' + esc(msg) + '</div>' : '') +
    '<form class="card" method="post" action="/__gw/lead" novalidate><input type="hidden" name="code" value="' + esc(code) + '">' +
    '<div style="position:absolute;left:-9999px" aria-hidden="true"><label>Leave empty<input name="website" tabindex="-1" autocomplete="off"></label></div>' +
    f('name', 'Your name', 'text', 'name') + f('business', 'Business name', 'text', 'organization') + f('email', 'E-mail', 'email', 'email', 'inputmode="email"') + f('phone', 'Phone', 'tel', 'tel', 'inputmode="tel"') +
    '<button class="btn" style="width:100%;margin-top:16px;padding:14px;font-size:17px">Continue to the demo</button>' +
    '<p class="k" style="margin-bottom:0">Liberty OS uses these details to follow up with you about the demo.</p></form>');
}
function waitingPage() {
  return shell('Waiting for a demo place', '<div class="card" style="text-align:center"><div style="font-size:40px">⏳</div><h1>You’re in line</h1><p id="m">Every demo place is in use right now. Keep this page open: your demo starts automatically.</p>' +
    '<p style="font-size:28px;font-weight:800;margin:6px 0" id="pos"></p><p class="k">Your ' + HOURS_TXT + ' start when your demo opens, not now.</p></div>' +
    '<script>(function(){function go(){fetch("/__gw/queue",{method:"POST",headers:{"x-gw":"1"}}).then(function(r){return r.json();}).then(function(j){' +
    'if(j.admitted){location.replace("/__gw/open");return;}if(j.gone){document.getElementById("m").textContent="Your place in line has expired. Scan the presenter’s QR code again.";document.getElementById("pos").textContent="";return;}' +
    'document.getElementById("pos").textContent=j.position===1?"You’re next":"Number "+j.position+" in line";setTimeout(go,4000);}).catch(function(){setTimeout(go,6000);});}go();})();</script>');
}
function waitPage(as) {
  return shell('Opening your demo…', '<div class="card" style="text-align:center"><h1>Setting up your copy…</h1><p class="k" id="m">This takes a few seconds.</p></div>' +
    '<script>(function(){var as=' + JSON.stringify(as || '') + ';function go(){fetch("/__gw/me",{headers:{"x-gw":"1"}}).then(function(r){if(r.status===410){location.replace("/");return null;}return r.json();}).then(function(j){if(!j)return;' +
    'if(j.error){document.getElementById("m").textContent=j.error;return;}if(!j.ready){setTimeout(go,800);return;}if(j.network){location.replace("/");return;}var who=(j.people||[]).filter(function(p){return p.id===as;})[0]||(j.people||[])[0];' +
    'location.replace("/demo-login#id="+encodeURIComponent(who.id)+"&pin="+encodeURIComponent(who.pin)+"&go=%2F");}).catch(function(){setTimeout(go,1200);});}go();})();</script>');
}

// ------------------------------------------------------------------------------------------------- presenter
const LIFETIMES = [[10, '10 minutes'], [15, '15 minutes'], [30, '30 minutes'], [60, '1 hour'], [120, '2 hours'], [240, '4 hours'], [1440, '1 day'], [4320, '3 days'], [10080, '7 days']];
const PRESENTER_DAYS = 365;   // the presenter stays signed in on that phone or computer for a year
function presenterOk(req) { const v = unsign(cookies(req)[PCOOKIE]), m = /^p:(\d+):([0-9a-f]{12})$/.exec(v || ''); return !!(m && Number(m[1]) > now() && m[2] === S.presenterKeyHash.slice(0, 12)); }   // a new key signs every presenter out
function keyOk(k) { const h = crypto.createHash('sha256').update(String(k || '')).digest('hex'); return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(S.presenterKeyHash)); }
function publicBase(req) {
  if (CFG.publicUrl) return CFG.publicUrl;
  const host = String(req.headers.host || ('127.0.0.1:' + CFG.port)).replace(/[^A-Za-z0-9.:\-\[\]]/g, '');
  return (secure(req) ? 'https' : 'http') + '://' + host;
}
function presenterLogin(msg) {
  return shell('Presenter · Liberty OS demo', '<div class="card"><h1>Presenter</h1><p class="k">Enter the presenter key.</p>' + (msg ? '<div class="note">' + esc(msg) + '</div>' : '') +
    '<form method="post" action="/presenter/login"><input name="key" type="password" autocomplete="current-password" style="width:100%;box-sizing:border-box;padding:12px;font-size:16px;border:1px solid #cdd6e2;border-radius:10px;margin:8px 0"><button class="btn">Open presenter screen</button></form></div>' +
    '<script>(function(){var k=new URLSearchParams(location.hash.slice(1)).get("key");if(k){history.replaceState(null,"",location.pathname);var f=document.forms[0];f.key.value=k;f.submit();}})();</script>');
}
function presenterPage() {
  return shell('Presenter · Liberty OS demo', '<style>main{max-width:980px}.grid{display:grid;grid-template-columns:minmax(260px,380px) 1fr;gap:16px}@media(max-width:720px){.grid{grid-template-columns:minmax(0,1fr)}}.grid>*{min-width:0}' +
    '#qr svg{width:100%;height:auto;display:block}.code{font-size:34px;font-weight:800;letter-spacing:.08em;text-align:center;margin:8px 0}table{width:100%;border-collapse:collapse;font-size:14px}td,th{padding:6px 4px;border-bottom:1px solid #e5ebf3;text-align:left}' +
    'label{display:block;font-size:13px;color:#5b6b80;margin-top:8px}input[type=text]{width:100%;box-sizing:border-box;padding:9px;border:1px solid #cdd6e2;border-radius:8px;font:inherit}</style>' +
    '<h1>Liberty OS demo · presenter</h1><div class="grid"><div class="card"><div id="qr" aria-live="polite"></div><div class="code" id="code">…</div><div class="k" id="exp" style="text-align:center"></div>' +
    '<div style="text-align:center;margin-top:8px"><button class="btn" onclick="act(\'rotate\')">New code</button><button class="btn sec" id="pz" onclick="act(S.paused?\'resume\':\'pause\')">Pause new demos</button></div>' +
    '<div style="text-align:center;margin-top:6px"><button class="btn" id="shr" onclick="share()">💬 Text this demo</button><button class="btn sec" id="cpy" onclick="copyLink()">Copy link</button></div>' +
    '<label>Code lifetime <select id="life" onchange="act(\'settings\',{inviteMin:+this.value})">' + LIFETIMES.map(function (l) { return '<option value="' + l[0] + '">' + l[1] + '</option>'; }).join('') + '</select></label>' +
    '<p class="k">For links you text, pick 1, 3 or 7 days so people can open them later. Anyone with the link can start a demo until it expires; “New code” or “Pause” stops it.</p>' +
    '<label><input type="checkbox" id="ar" onchange="act(\'settings\',{autoRenew:this.checked})"> Make a new code automatically when one expires</label>' +
    '<p class="k">The code only starts demos. Each visitor’s demo then runs for ' + HOURS_TXT + ' from its own start, on the server; new codes do not affect running demos.</p></div>' +
    '<div><div class="card"><b id="cnt"></b><div style="overflow-x:auto"><table><thead><tr><th>Who</th><th>Started</th><th>Time left</th><th>Opened</th><th></th></tr></thead><tbody id="ss"></tbody></table></div></div>' +
    '<div class="card"><b id="lc">Sign-ups</b> <a class="btn sec" href="/presenter/leads.csv" style="float:right;margin-top:-6px">Download all (spreadsheet)</a><div class="k" id="al" style="clear:both"></div>' +
    '<div style="overflow-x:auto"><table><thead><tr><th>When</th><th>Name</th><th>Business</th><th>Phone</th><th>E-mail</th><th>Opened</th></tr></thead><tbody id="ld"></tbody></table></div></div>' +
    '<div class="card"><b>“Demo ended” screen</b><form id="cf" onsubmit="event.preventDefault();var o={};[].forEach.call(this.elements,function(e){if(e.name)o[e.name]=e.value;});act(\'contact\',o);">' +
    CONTACT_FIELDS.map(function (f) { const lab = f[0].toUpperCase() + f.slice(1); return f === 'message' ? '<label>' + lab + ' <span style="font-weight:400">(line breaks are kept)</span><textarea name="message" rows="9" style="width:100%;box-sizing:border-box;padding:9px;border:1px solid #cdd6e2;border-radius:8px;font:inherit;resize:vertical"></textarea></label>' : '<label>' + lab + '<input type="text" name="' + f + '"></label>'; }).join('') +
    '<button class="btn" style="margin-top:10px">Save</button></form></div></div></div>' +
    '<script>var S={},lastCode="";function act(a,b){return fetch("/presenter/api/"+a,{method:"POST",headers:{"Content-Type":"application/json","x-gw":"1"},body:JSON.stringify(b||{})}).then(function(r){return r.json();}).then(draw);}' +
    'var HRS=' + JSON.stringify(HOURS_ADJ) + ';function until(t){return new Date(t).toLocaleString([],{weekday:"short",month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});}' +
    'function msg(){return ' + JSON.stringify('Hey! Here’s your link to give Liberty OS a try. You’ll have ' + HOURS_TXT + ' to explore the real app on your phone, using a fictional flooring company so you can click around and make yourself at home. No commitment needed. I’d love to hear what you think!') + ';}' +
    'function share(){if(!S.invite)return;var u=S.joinUrl;if(navigator.share){navigator.share({title:"Liberty OS demo",text:msg(),url:u}).catch(function(){});}else{location.href="sms:?&body="+encodeURIComponent(msg()+" "+u);}}' +
    'function copyLink(){if(!S.invite)return;var u=S.joinUrl,b=document.getElementById("cpy");function ok(){b.textContent="Copied ✓";setTimeout(function(){b.textContent="Copy link";},2000);}' +
    'if(navigator.clipboard)navigator.clipboard.writeText(u).then(ok,function(){prompt("Copy this link",u);});else prompt("Copy this link",u);}' +
    'function h(x){return String(x==null?"":x).replace(/[&<>"\x27]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\\x22":"&quot;","\\x27":"&#39;"}[c];});}' +
    'function left(ms){if(ms<=0)return "ended";var m=Math.floor(ms/60000);return Math.floor(m/60)+"h "+(m%60)+"m";}' +
    'function draw(j){if(!j||j.error){if(j&&j.error==="login")location.reload();return;}S=j;var c=j.invite?j.invite.code:"";document.getElementById("code").textContent=c||(j.paused?"Paused":"No code");' +
    'if(c!==lastCode){lastCode=c;document.getElementById("qr").innerHTML=c?j.qr:"<p class=k style=text-align:center>New demos are not open.</p>";}' +
    'var mins=j.invite?Math.max(0,Math.ceil((j.invite.expiresAt-j.now)/60000)):0;document.getElementById("exp").textContent=j.invite?((mins>120?"Code valid until "+until(j.invite.expiresAt):"Code valid for "+mins+" more min")+" · "+j.joinUrl):"";' +
    'document.getElementById("shr").disabled=document.getElementById("cpy").disabled=!j.invite;' +
    'document.getElementById("pz").textContent=j.paused?"Open new demos":"Pause new demos";document.getElementById("life").value=String(j.inviteMin);document.getElementById("ar").checked=!!j.autoRenew;' +
    'document.getElementById("cnt").textContent=j.sessions.length+" demo"+(j.sessions.length===1?"":"s")+" running · "+j.inUse+"/"+j.maxActive+" in use now · "+j.waiting+" waiting · "+j.procs+" app copies, "+j.memoryMB+"/"+j.memoryLimitMB+" MB";' +
    'document.getElementById("ss").innerHTML=j.sessions.map(function(s){return "<tr><td>"+h(s.who)+"</td><td>"+new Date(s.createdAt).toLocaleTimeString([], {hour:"numeric",minute:"2-digit"})+"</td><td>"+left(s.expiresAt-j.now)+"</td><td>"+s.companies.join(", ")+"</td><td><button class=\\"btn warn\\" onclick=\\"if(confirm(\'End this demo now? Its data is deleted.\'))act(\'end\',{id:\'"+s.id+"\'})\\">End</button></td></tr>";}).join("");' +
    'document.getElementById("lc").textContent="Sign-ups ("+j.signupCount+")";document.getElementById("al").textContent="Alerts: "+(j.alerts.email?"e-mail on":"e-mail off")+" · "+(j.alerts.sms?"text on":"text off")+(j.signupCount>25?" · newest 25 shown":"");' +
    'document.getElementById("ld").innerHTML=j.signups.map(function(l){return "<tr><td>"+new Date(l.at).toLocaleString([],{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"})+"</td><td>"+h(l.name)+"</td><td>"+h(l.business)+"</td><td><a href=\\"tel:"+h(l.phone.replace(/[^\\d+]/g,""))+"\\">"+h(l.phone)+"</a></td><td><a href=\\"mailto:"+h(l.email)+"\\">"+h(l.email)+"</a></td><td>"+h(l.opened.join(", "))+"</td></tr>";}).join("")||"<tr><td colspan=6 class=k>No sign-ups yet.</td></tr>";' +
    'var f=document.getElementById("cf");if(!f.dataset.filled&&j.contact){[].forEach.call(f.elements,function(e){if(e.name)e.value=j.contact[e.name]||"";});f.dataset.filled=1;}}' +
    'function poll(){fetch("/presenter/api/state",{method:"POST",headers:{"x-gw":"1"}}).then(function(r){return r.json();}).then(draw).catch(function(){});}poll();setInterval(poll,5000);</script>');
}
function presenterState(req) {
  const inv = currentInvite(), joinUrl = inv ? publicBase(req) + '/join/' + inv.code : '';
  const pubId = function (sid) { return crypto.createHmac('sha256', S.secret).update('pub:' + sid).digest('hex').slice(0, 12); };
  return {
    now: now(), paused: !!S.paused, autoRenew: !!S.autoRenew, inviteMin: S.inviteMin, invite: inv ? { code: inv.code, expiresAt: inv.expiresAt } : null, joinUrl: joinUrl,
    qr: inv ? qr.svg(joinUrl, { size: 360 }) : '', procs: Object.keys(procs).length, maxProcs: CFG.maxProcs, maxSessions: CFG.maxSessions, contact: S.contact,
    signups: leads.list(25, shortName), signupCount: leads.count(), alerts: leads.alertStatus().configured,
    inUse: inUse(), maxActive: CFG.maxActive, waiting: (dropStale(), queue.length), memoryMB: Math.round(memUse()), memoryLimitMB: CFG.memoryMB,
    sessions: Object.keys(S.sessions).filter(function (k) { return live(S.sessions[k]); }).map(function (k) { const s = S.sessions[k]; const l = leads.get(s.lead); return { id: pubId(k), createdAt: s.createdAt, expiresAt: s.expiresAt, who: l ? l.name + ' · ' + l.business : '', companies: Object.keys(s.companies).map(shortName) }; }),
    _pub: pubId,
  };
}

// ------------------------------------------------------------------------------------------------- the demo bar (added to every app page)
const BAR = "(function(){if(window.__lfsgw)return;window.__lfsgw=1;var off=0,me=null,open=false;" +
  "var b=document.createElement('div');b.id='lfsgw-bar';b.setAttribute('role','region');b.setAttribute('aria-label','Demo controls');" +
  "b.style.cssText='position:fixed;left:8px;bottom:8px;z-index:2147483647;font:13px -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#14243a';" +
  "function el(t,c,txt){var e=document.createElement(t);if(c)e.style.cssText=c;if(txt!=null)e.textContent=txt;return e;}" +
  "function fmt(ms){if(ms<=0)return '0:00';var m=Math.floor(ms/60000);return Math.floor(m/60)+':'+('0'+(m%60)).slice(-2);}" +
  "function post(u,o){return fetch(u,{method:'POST',headers:{'Content-Type':'application/json','x-gw':'1'},body:JSON.stringify(o||{})}).then(function(r){return r.json();});}" +
  "function draw(){b.innerHTML='';if(!me||!me.people)return;var left=me.expiresAt-(Date.now()+off);" +
  "var pill=el('button','border:0;border-radius:999px;padding:7px 12px;background:#14243a;color:#fff;font:inherit;font-weight:700;box-shadow:0 4px 14px rgba(0,0,0,.25);cursor:pointer','Demo · '+fmt(left)+' left '+(open?'▾':'▴'));" +
  "pill.onclick=function(){open=!open;draw();};pill.setAttribute('aria-expanded',open?'true':'false');" +
  "if(open){var p=el('div','background:#fff;border-radius:14px;box-shadow:0 8px 30px rgba(0,0,0,.25);padding:12px;margin-bottom:8px;width:min(320px,calc(100vw - 32px));max-height:70vh;overflow:auto');" +
  "p.appendChild(el('div','font-weight:800;font-size:14px',me.companyName));p.appendChild(el('div','color:#5b6b80;margin:2px 0 8px','Private demo · ends '+new Date(me.expiresAt).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})+' · fictional data, nothing is sent'));" +
  "if(me.network)p.appendChild(el('div','color:#5b6b80;margin:4px 0 6px','Fictional retailers. From the overview, tap “Explore the demo as Retailer A”; then switch between retailers A–D and Headquarters at the top.'));if(me.people.length)p.appendChild(el('div','font-weight:700;margin-top:6px','Sign in as'));me.people.forEach(function(x){var a=el('a','display:block;padding:6px 8px;border-radius:8px;text-decoration:none;color:#14243a;background:'+(x.current?'#e5ebf3':'transparent'),x.name+' · '+x.title);a.href='/demo-login#id='+encodeURIComponent(x.id)+'&pin='+encodeURIComponent(x.pin)+'&go=%2F';p.appendChild(a);});" +
  "if(me.crews&&me.crews.length){p.appendChild(el('div','font-weight:700;margin-top:8px','Installer phone view'));me.crews.forEach(function(c){var a=el('a','display:block;padding:6px 8px;color:#14243a;text-decoration:none','📱 '+c.name);a.href=c.page;a.target='_blank';p.appendChild(a);});}" +
  "if(!me.network){var ob=el('a','display:block;padding:6px 8px;color:#14243a;text-decoration:none;margin-top:6px','📤 Outbox (simulated texts & e-mails)');ob.href='/demo-outbox.html';p.appendChild(ob);}" +
  "p.appendChild(el('div','font-weight:700;margin-top:8px','Switch'));me.companies.forEach(function(c){var x=el('button','display:block;width:100%;text-align:left;border:1px solid #d5dde8;border-radius:8px;padding:7px 8px;margin:4px 0;background:'+(c.active?'#e5ebf3':'#fff')+';font:inherit;cursor:pointer',(c.size?c.name+' · $'+c.size+'/yr':'🌐 '+c.name)+(c.active?' (open)':''));" +
  "if(!c.active)x.onclick=function(){x.textContent='Opening…';post('/__gw/switch',{biz:c.key}).then(function(j){if(j.ok)location.href='/__gw/open';else alert(j.error||'Could not switch');});};p.appendChild(x);});" +
  "p.appendChild(el('div','color:#5b6b80;font-size:12px;margin-top:6px','Each one keeps your changes until the demo ends. Switching does not add time.'));b.appendChild(p);}" +
  "b.appendChild(pill);if(left<=0)location.reload();}" +
  "function load(){fetch('/__gw/me',{headers:{'x-gw':'1'}}).then(function(r){if(r.status===410){location.reload();return null;}return r.json();}).then(function(j){if(!j)return;off=j.now-Date.now();me=j;draw();}).catch(function(){});}" +
  "function mount(){if(!document.body)return setTimeout(mount,50);document.body.appendChild(b);load();setInterval(draw,20000);setInterval(load,120000);}mount();})();";

// ------------------------------------------------------------------------------------------------- proxy
function readBody(req, max) {
  return new Promise(function (res, rej) { const ch = []; let n = 0; req.on('data', function (c) { n += c.length; if (n > (max || 65536)) { rej(new Error('too large')); req.destroy(); } else ch.push(c); }); req.on('end', function () { res(Buffer.concat(ch).toString('utf8')); }); req.on('error', rej); });
}
function form(s) { const o = {}; new URLSearchParams(s).forEach(function (v, k) { o[k] = v; }); return o; }
const HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer'];
function proxy(req, res, port) {
  const h = {};
  Object.keys(req.headers).forEach(function (k) { if (HOP.indexOf(k) < 0 && !/^x-forwarded-/.test(k)) h[k] = req.headers[k]; });
  // the gateway's cookies never reach the app
  if (h.cookie) { h.cookie = h.cookie.split(';').filter(function (p) { const n = p.split('=')[0].trim(); return n !== COOKIE && n !== PCOOKIE && n !== LCOOKIE && n !== QCOOKIE; }).join(';'); if (!h.cookie.trim()) delete h.cookie; }
  h['x-forwarded-proto'] = secure(req) ? 'https' : 'http';
  if (wantsHtml(req)) h['accept-encoding'] = 'identity';   // pages are read to add the demo bar
  const up = http.request({ host: '127.0.0.1', port: port, method: req.method, path: req.url, headers: h }, function (r) {
    const type = String(r.headers['content-type'] || ''), hd = Object.assign({}, r.headers);
    HOP.forEach(function (k) { delete hd[k]; });
    if (/text\/html/.test(type) && !r.headers['content-encoding'] && req.method === 'GET') {
      const ch = []; r.on('data', function (c) { ch.push(c); });
      r.on('end', function () {
        let s = Buffer.concat(ch).toString('utf8'); const tag = '<script src="/__gw/bar.js" defer></script>';
        s = /<\/body>/i.test(s) ? s.replace(/<\/body>(?![\s\S]*<\/body>)/i, tag + '</body>') : s + tag;
        delete hd['content-length']; hd['cache-control'] = 'no-store';
        let out = Buffer.from(s, 'utf8');
        if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || '')) && out.length > 1024) {   // the app page is ~3 MB: ~0.6 MB on the phone's connection
          out = require('zlib').gzipSync(out, { level: 6 }); hd['content-encoding'] = 'gzip'; hd.vary = 'Accept-Encoding';
        }
        hd['content-length'] = String(out.length);
        res.writeHead(r.statusCode, hd); res.end(out);
      });
      return;
    }
    res.writeHead(r.statusCode, hd); r.pipe(res);
  });
  up.on('error', function () { if (!res.headersSent) json(res, 502, { ok: false, message: 'The demo copy is restarting. Try again in a moment.' }); else res.end(); });
  req.pipe(up);
}

function companyList(key, s) {
  const list = BUSINESSES.map(function (b) { return { key: b.key, name: b.name, size: b.size, active: b.key === key, opened: !!s.companies[b.key] }; });
  if (known(NET)) list.push({ key: NET, name: NET_INFO.name, size: '', active: key === NET, opened: !!s.companies[NET] });
  return list;
}
async function companyInfo(sid, key, s) {
  if (key === NET) {
    await ensureProc(sid, key);
    return { now: now(), expiresAt: s.expiresAt, createdAt: s.createdAt, active: key, network: true, ready: true, crews: [], people: [],
      companyName: 'Innovation Network · fictional retailers', companies: companyList(key, s) };
  }
  const p = byKey(key); let crews = [];
  try {
    const port = await ensureProc(sid, key);
    const r = await fetch('http://127.0.0.1:' + port + '/api/calendar/links?names=' + encodeURIComponent(p.crews.map(function (c) { return c.name; }).join(',')), { headers: { 'x-liberty-token': ACCESS } });
    const j = await r.json(); crews = ((j && j.installers) || []).map(function (c) { return { name: c.name, page: String(c.page || '').replace(/^https?:\/\/[^/]+/, '') }; }).filter(function (c) { return c.page; });
  } catch (e) { crews = []; }
  return {
    now: now(), expiresAt: s.expiresAt, createdAt: s.createdAt, active: key, companyName: p.name, ready: true, crews: crews,
    people: p.staff.map(function (x) { return { id: x.id, pin: x.pin, name: x.name, title: x.title }; }),   // fictional demo PINs, shown on the launcher too
    companies: companyList(key, s),
  };
}

// ------------------------------------------------------------------------------------------------- server
/** A new visitor's demo (after the sign-up): a session in `biz`, or a place in line when every place is in use. */
function startNew(req, res, code, biz, ip) {
  if (!inviteValid(code)) return html(res, 410, expiredPage());
  const lead = leadOf(req);
  if (!lead) { res.writeHead(303, { Location: '/join/' + encodeURIComponent(String(code || '')) }); return res.end(); }   // the sign-up comes first (checked on the server)
  if (!startAllowed(ip)) return html(res, 429, shell('One moment', '<div class="card"><h1>Too many demos started from this connection</h1><p>Please wait a few minutes, then scan again.</p></div>'));
  dropStale();
  if (queue.length || !freeSlot()) {   // full: wait in line (the invitation was valid when they joined)
    const tk = { id: crypto.randomBytes(12).toString('base64url'), biz: biz, at: now(), polled: now(), ip: ip, lead: lead.id };
    queue.push(tk);
    return send(res, 303, 'text/plain', '', { Location: '/__gw/waiting', 'Set-Cookie': cookieHeader(req, QCOOKIE, sign('q:' + tk.id), 3600) });
  }
  const sid = createSession(biz, ip, lead.id);
  if (!hasStart(biz)) { endSession(sid, 'setup failed'); return html(res, 500, shell('Demo unavailable', '<div class="card"><h1>Sorry — this demo is not available</h1></div>')); }
  provision(sid, biz).then(function () { return ensureProc(sid, biz); }).catch(function () {});
  return send(res, 303, 'text/plain', '', { Location: '/__gw/open', 'Set-Cookie': cookieHeader(req, COOKIE, sign(sid), CFG.sessionMs / 1000 + 3600) });
}
const FIRST = function () { return known(NET) ? NET : BUSINESSES[0].key; };   // a new demo opens on the Liberty OS overview

async function handle(req, res) {
  const u = new URL(req.url, 'http://gw'), P = u.pathname, ip = clientIp(req);
  if (!CFG.publicUrl) lastBase = publicBase(req);
  if (ASSET_FILES[P] && req.method === 'GET') {   // link-preview picture and icons: public, no session (messaging apps fetch them)
    return fs.readFile(path.join(ASSETS, ASSET_FILES[P]), function (err, buf) {
      if (err) return json(res, 404, { error: 'not found' });
      send(res, 200, 'image/png', buf, { 'Cache-Control': 'public, max-age=86400' });
    });
  }
  // presenter
  if (P === '/presenter' || P === '/presenter/') return html(res, 200, presenterOk(req) ? presenterPage() : presenterLogin());
  if (P === '/presenter/login' && req.method === 'POST') {
    const b = form(await readBody(req));
    if (!keyOk(b.key)) { await new Promise(function (r) { setTimeout(r, 800); }); return html(res, 401, presenterLogin('That key is not right.')); }
    return send(res, 303, 'text/plain', '', { Location: '/presenter', 'Set-Cookie': cookieHeader(req, PCOOKIE, sign('p:' + (now() + PRESENTER_DAYS * 86400e3) + ':' + S.presenterKeyHash.slice(0, 12)), PRESENTER_DAYS * 86400, true) });
  }
  if (P === '/presenter/leads.csv') {
    if (!presenterOk(req)) return html(res, 401, presenterLogin());
    return send(res, 200, 'text/csv; charset=utf-8', leads.csv(shortName), { 'Content-Disposition': 'attachment; filename="liberty-os-demo-signups-' + new Date().toISOString().slice(0, 10) + '.csv"' });
  }
  if (P.indexOf('/presenter/api/') === 0) {
    if (req.method !== 'POST' || req.headers['x-gw'] !== '1') return json(res, 400, { error: 'bad request' });
    if (!presenterOk(req)) return json(res, 401, { error: 'login' });
    const a = P.slice('/presenter/api/'.length); let b = {}; try { b = JSON.parse((await readBody(req)) || '{}'); } catch (e) { b = {}; }
    if (a === 'rotate') { S.paused = false; rotate(); }
    else if (a === 'pause') { S.paused = true; S.invite = null; save(); }
    else if (a === 'resume') { S.paused = false; rotate(); }
    else if (a === 'settings') {
      if (LIFETIMES.some(function (l) { return l[0] === Number(b.inviteMin); })) { S.inviteMin = Number(b.inviteMin); if (S.invite) S.invite.expiresAt = S.invite.createdAt + S.inviteMin * 60e3; }   // the current code follows the new lifetime
      if (typeof b.autoRenew === 'boolean') S.autoRenew = b.autoRenew; save();
    } else if (a === 'contact') {
      const c = cleanContact(b); saveContact(c); S.contact = c; save();   // on the disk first: a failed write is an error, not a quiet loss
    } else if (a === 'end') {
      const st = presenterState(req); const sid = Object.keys(S.sessions).filter(function (k) { return st._pub(k) === String(b.id); })[0]; if (sid) endSession(sid, 'ended by presenter');
    } else if (a !== 'state') return json(res, 404, { error: 'unknown' });
    const st = presenterState(req); delete st._pub; return json(res, 200, st);
  }
  if (P === '/__gw/bar.js') return send(res, 200, 'text/javascript; charset=utf-8', BAR);
  if (P === '/robots.txt') return send(res, 200, 'text/plain', 'User-agent: *\nDisallow: /\n');

  const cur = sessionOf(req);
  // joining
  const jm = P.match(/^\/join\/([A-Za-z0-9-]{4,20})\/?$/);
  if (jm) {
    if (cur && live(cur.s)) return html(res, 200, pickerPage(jm[1].toUpperCase(), '', cur.s));   // already in a demo: choose what to open; same session, same clock
    { const v = unsign(cookies(req)[QCOOKIE]); if (v && queue.some(function (q) { return 'q:' + q.id === v; })) { res.writeHead(303, { Location: '/__gw/waiting' }); return res.end(); } }
    if (!inviteValid(jm[1])) return html(res, 410, expiredPage());
    if (!leadOf(req)) return html(res, 200, leadForm(jm[1].toUpperCase()));   // who they are, once, before the first demo
    return startNew(req, res, jm[1].toUpperCase(), FIRST(), ip);   // then straight to the Liberty OS overview
  }
  if (P === '/__gw/lead' && req.method === 'POST') {
    const b = form(await readBody(req)), code = String(b.code || '').toUpperCase();
    if (!inviteValid(code)) return html(res, 410, expiredPage());
    if (b.website) { res.writeHead(303, { Location: '/join/' + encodeURIComponent(code) }); return res.end(); }   // a bot filled the hidden field: nothing saved
    if (!leadAllowed(ip)) return html(res, 429, leadForm(code, {}, b, 'Too many sign-ups from this connection. Please wait a few minutes.'));
    const chk = leads.validate(b);
    if (!chk.ok) return html(res, 400, leadForm(code, chk.errors, chk.values));
    let lead;
    try { lead = leads.save(chk.values, { code: code }); }
    catch (e) { console.error('gateway: could not save a sign-up'); return html(res, 500, leadForm(code, {}, chk.values, 'Sorry, something went wrong. Please try again.')); }
    leads.notify(lead).catch(function () {});
    return send(res, 303, 'text/plain', '', { Location: '/join/' + encodeURIComponent(code), 'Set-Cookie': cookieHeader(req, LCOOKIE, sign('l:' + lead.id), 30 * 86400) });
  }
  if (P === '/__gw/start' && req.method === 'POST') {
    const b = form(await readBody(req));
    if (!known(b.biz)) return html(res, 400, noAccessPage());
    if (cur && live(cur.s)) { cur.s.active = b.biz; save(); provision(cur.sid, b.biz).catch(function () {}); res.writeHead(303, { Location: '/__gw/open' }); return res.end(); }
    return startNew(req, res, b.code, b.biz, ip);
  }
  // waiting room
  if (P === '/__gw/waiting') return html(res, 200, waitingPage());
  if (P === '/__gw/queue' && req.method === 'POST') {
    if (req.headers['x-gw'] !== '1') return json(res, 400, { error: 'bad request' });
    if (cur && live(cur.s)) return json(res, 200, { admitted: true });
    const v = unsign(cookies(req)[QCOOKIE]), id = v && v.indexOf('q:') === 0 ? v.slice(2) : null;
    dropStale();
    const i = queue.findIndex(function (q) { return q.id === id; });
    if (i < 0) return json(res, 200, { gone: true });
    queue[i].polled = now();
    if (i === 0 && freeSlot()) {
      const tk = queue.shift(), sid = createSession(tk.biz, tk.ip, tk.lead);
      provision(sid, tk.biz).then(function () { return ensureProc(sid, tk.biz); }).catch(function () {});
      return json(res, 200, { admitted: true }, { 'Set-Cookie': [cookieHeader(req, COOKIE, sign(sid), CFG.sessionMs / 1000 + 3600), cookieHeader(req, QCOOKIE, '', 0)] });
    }
    return json(res, 200, { position: i + 1, inUse: inUse(), capacity: CFG.maxActive });
  }
  // everything below needs a session
  if (!cur) return wantsHtml(req) ? html(res, 403, noAccessPage()) : json(res, 403, { ok: false, message: 'No demo session. Scan the presenter’s QR code to start one.' });
  if (!live(cur.s)) {
    if (cur.s && !cur.s.ended) endSession(cur.sid, 'expired');
    if (P.indexOf('/api/') === 0 || P.indexOf('/__gw/') === 0 || !wantsHtml(req)) return json(res, 410, { ok: false, demoEnded: true, message: 'This demo has ended.' });
    return html(res, 410, endedPage());
  }
  const s = cur.s, sid = cur.sid; s.lastSeen = now(); saveSoon();
  if (P === '/__gw/me') {
    if (!s.companies[s.active]) { provision(sid, s.active).catch(function () {}); return json(res, 200, { ready: false, now: now(), expiresAt: s.expiresAt }); }   // the wait page asks again
    try { return json(res, 200, await companyInfo(sid, s.active, s)); }
    catch (e) { return json(res, 200, { error: 'Could not open the demo: ' + e.message }); }
  }
  if (P === '/__gw/open') return html(res, 200, waitPage(u.searchParams.get('as')));
  if (P === '/__gw/switch' && req.method === 'POST') {
    if (req.headers['x-gw'] !== '1') return json(res, 400, { error: 'bad request' });
    let b = {}; try { b = JSON.parse((await readBody(req)) || '{}'); } catch (e) { b = {}; }
    if (!known(b.biz)) return json(res, 400, { error: 'unknown company' });
    if (!hasStart(b.biz)) return json(res, 500, { error: 'This company is not available.' });
    s.active = b.biz; save(); provision(sid, b.biz).then(function () { return ensureProc(sid, b.biz); }).catch(function () {});
    return json(res, 200, { ok: true });
  }
  if (P === '/__gw/pick' && req.method === 'POST') {   // a company button on the overview page (a form post, same origin)
    const b = form(await readBody(req));
    if (!known(b.biz) || !hasStart(b.biz)) return html(res, 400, shell('Not available', '<div class="card"><h1>That company is not available</h1><p><a href="/">Back</a></p></div>'));
    s.active = b.biz; save(); provision(sid, b.biz).then(function () { return ensureProc(sid, b.biz); }).catch(function () {});
    res.writeHead(303, { Location: '/__gw/open' }); return res.end();
  }
  if (P.indexOf('/__gw/') === 0) return json(res, 404, { error: 'not found' });
  if (P === '/__demo/clock') return json(res, 404, { error: 'not found' });
  let port;
  try { if (!s.companies[s.active]) await provision(sid, s.active); port = await ensureProc(sid, s.active); }
  catch (e) { return wantsHtml(req) ? html(res, 503, shell('One moment', '<div class="card"><h1>Your demo is starting…</h1><p class="k">' + esc(e.message) + '</p><script>setTimeout(function(){location.reload()},3000)</script></div>')) : json(res, 503, { ok: false, message: e.message }); }
  return proxy(req, res, port);
}

function start() {
  const key = load();
  const L = leads.init(LEADS_DIR);   // a missing or unwritable folder stops the start: sign-ups must not be lost quietly
  fs.accessSync(L.dir, fs.constants.W_OK);
  const srv = http.createServer(function (req, res) { handle(req, res).catch(function (e) { if (!res.headersSent) json(res, 500, { ok: false, message: 'gateway error' }); else res.end(); console.error('gateway:', e && e.message); }); });
  srv.on('upgrade', function (req, sock) { sock.destroy(); });   // the app uses no WebSockets
  const timer = setInterval(reap, 30e3), memTimer = setInterval(trimMemory, 5e3);
  srv.listen(CFG.port, CFG.host, function () {
    reap();
    const base = CFG.publicUrl || ('http://' + CFG.host + ':' + CFG.port);
    console.log('Liberty OS hosted demo gateway → ' + base + '/presenter');
    console.log('Presenter key: ' + (process.env.DEMO_PRESENTER_KEY ? '(from DEMO_PRESENTER_KEY)' : 'saved in ' + path.join(HOSTED, 'presenter-key.txt')));
    console.log('One-tap presenter sign-in (keep private): ' + base + '/presenter#key=' + (process.env.DEMO_PRESENTER_KEY ? '<your key>' : key));
  });
  const stop = function () { clearInterval(timer); clearInterval(memTimer); Object.keys(procs).forEach(stopProc); save(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  return srv;
}

if (require.main === module) start();
module.exports = { start, CFG, _test: { inviteValid: inviteValid, sign: sign, unsign: unsign, state: function () { return S; } } };
