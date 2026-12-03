'use strict';
/**
 * The operating-app demo on one laptop: three fictional flooring retailers, each running its own copy of the real
 * Liberty OS (own port, own data folder, own browser origin, so nothing crosses between businesses), plus a small
 * launcher page to pick the business and the role.
 *
 *   node os/demo.js              start everything and open the launcher  (http://127.0.0.1:4610)
 *   node os/demo.js --reset      put every business back to its starting data first
 *   node os/demo.js --no-open    don't open a browser (tests)
 *
 * Starting data comes from data/biz-seed/<key>/ (made by os/seed/robot.py). On first start, and on reset, it is copied
 * to data/biz/<key>/data and every date in it moves forward by whole weeks so the year of history ends this week.
 * Changes made during the demo stay in data/biz/<key>/data until "Reset".
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const run = require('./run');
const multi = require('./multi');
const bizrun = require('./bizrun');
const dateshift = require('./dateshift');
const { BUSINESSES, byKey } = require('./businesses');

const ROOT = path.join(__dirname, '..');
const SEED = process.env.DEMO_SEED_DIR || path.join(path.dirname(path.dirname(path.dirname(multi.appDir('x')))), 'biz-seed');   // <data>/biz-seed
const PORT = Number(process.env.DEMO_LAUNCHER_PORT || 4610);
const OFF = Number(process.env.DEMO_PORT_OFFSET || 0);   // tests only: run beside another copy
function portOf(p) { return p.port + OFF; }
const CODE = 'demo-access-code';
const procs = {};

function seedDir(key) { return path.join(SEED, key); }
function seedMeta(key) { try { return JSON.parse(fs.readFileSync(path.join(seedDir(key), 'seed-meta.json'), 'utf8')); } catch (e) { return null; } }

/** Copy the starting data into place, move its dates to this week, give it a new epoch (browsers drop their old copies). */
function moveText(d) { if (typeof d === 'number') return d + ' days'; d = d || {}; return (d.weeks || 0) + ' week' + (d.weeks === 1 ? '' : 's') + (d.biz ? ' + ' + d.biz + ' business day' + (d.biz === 1 ? '' : 's') : ''); }
function moved(d) { return typeof d === 'number' ? d > 0 : !!(d && (d.weeks || d.biz)); }
function restore(key) {
  const src = path.join(seedDir(key), 'data'), dst = multi.dataDir(key);
  if (!fs.existsSync(src)) throw new Error('No starting data for ' + key + ' (' + src + ')');
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true });
  const meta = seedMeta(key) || {};
  const days = dateshift.planTo(meta.now);
  const files = dateshift.shift(dst, days);
  fs.writeFileSync(path.join(dst, 'demo_epoch.txt'), crypto.randomBytes(8).toString('hex'));
  fs.writeFileSync(path.join(dst, 'demo_restored.json'), JSON.stringify({ at: new Date().toISOString(), shiftedDays: days, files: files, seedNow: meta.now || null }, null, 1));
  return { key: key, shiftedDays: days };
}
function ensure(key) { if (!fs.existsSync(path.join(multi.dataDir(key), 'team.json'))) return restore(key); return null; }

function startBiz(key) {
  const p = byKey(key);
  const c = bizrun.start(key, { port: portOf(p), env: { DEMO_BUSINESS: key } });
  procs[key] = c;
  c.on('exit', function () { if (procs[key] === c) delete procs[key]; });
  c.stderr && c.stderr.on('data', function () {});
  c.stdout && c.stdout.on('data', function () {});
  return run.waitUp(portOf(p), 40000);
}
async function stopBiz(key) {
  const c = procs[key]; if (!c) return;
  delete procs[key]; c.kill();
  await new Promise(function (r) { c.on('exit', r); setTimeout(r, 4000); });
}

async function api(key, pathq, opts) {
  const p = byKey(key); opts = opts || {};
  const r = await fetch('http://127.0.0.1:' + portOf(p) + pathq, { method: opts.method || 'GET', headers: Object.assign({ 'x-liberty-token': CODE, 'Content-Type': 'application/json' }, opts.headers || {}), body: opts.body ? JSON.stringify(opts.body) : undefined });
  return r.json();
}
async function info(key) {
  const p = byKey(key); const out = { key: key, up: !!procs[key] };
  try {
    out.links = await api(key, '/api/calendar/links?names=' + encodeURIComponent(p.crews.map(function (c) { return c.name; }).join(',')));
    out.restored = JSON.parse(fs.readFileSync(path.join(multi.dataDir(key), 'demo_restored.json'), 'utf8'));
  } catch (e) { out.err = e.message; }
  return out;
}

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
let APPROVAL = null;   // worked out once at start (fingerprint of the three copies and their starting data)
function approvalStatus() { if (!APPROVAL) { try { APPROVAL = require('./approval').demoStatus(); } catch (e) { APPROVAL = { approved: false, reason: e.message }; } } return APPROVAL.approved ? APPROVAL : null; }

function page(infos) {
  const appr = approvalStatus();
  const cards = BUSINESSES.map(function (p) {
    const i = infos[p.key] || {}, base = 'http://127.0.0.1:' + portOf(p);
    const login = function (s, go) { return base + '/demo-login#id=' + encodeURIComponent(s.id) + '&pin=' + encodeURIComponent(s.pin) + '&go=' + encodeURIComponent(go || '/'); };
    const owner = p.staff[0], officeS = p.staff.filter(function (s) { return s.office; })[0], sales = p.staff.filter(function (s) { return s.role === 'sales'; });
    const crews = (i.links && i.links.installers) || [];
    return '<section class="biz" style="--c:' + p.color + ';--d:' + p.dark + ';--l:' + p.light + '">' +
      '<header><div class="logo">' + esc(p.short.split(' ').filter(function (w) { return /^[A-Za-z]/.test(w); }).map(function (w) { return w[0].toUpperCase(); }).join('').slice(0, 2)) + '</div><div><h2>' + esc(p.name) + '</h2><div class="k">' + esc(p.kind) + ' · ' + esc(p.city) + ', ' + p.state + '</div></div>' +
      '<span class="st ' + (i.up ? 'ok' : 'down') + '">' + (i.up ? 'running' : 'stopped') + '</span></header>' +
      '<h3>Owner / manager</h3><a class="btn main" target="_blank" href="' + login(owner) + '">' + esc(owner.name) + ' · ' + esc(owner.title) + '</a>' +
      '<h3>Office / sales</h3>' + (officeS ? '<a class="btn" target="_blank" href="' + login(officeS) + '">' + esc(officeS.name) + ' · ' + esc(officeS.title) + '</a>' : '') +
      sales.map(function (s) { return '<a class="btn" target="_blank" href="' + login(s) + '">' + esc(s.name) + ' · ' + esc(s.title) + '</a>'; }).join('') +
      '<h3>Installer (phone)</h3>' + (crews.length ? crews.map(function (c) { return '<a class="btn" target="_blank" href="/phone?u=' + encodeURIComponent(c.page) + '&t=' + encodeURIComponent(c.name + ' · ' + p.short) + '">📱 ' + esc(c.name) + '</a>'; }).join('') : '<div class="k">Start the business to list its crews.</div>') +
      '<h3>Simulated</h3><a class="btn sm" target="_blank" href="' + login(owner, '/demo-outbox.html') + '">Outbox (texts & e-mails, not sent)</a>' +
      '<form method="post" action="/reset?biz=' + p.key + '" onsubmit="return confirm(\'Put ' + esc(p.short) + ' back to its starting data? Changes made in the demo are discarded.\')"><button class="btn sm warn">Reset ' + esc(p.short) + ' data</button></form>' +
      (i.restored ? '<div class="k small">Starting data restored ' + esc(new Date(i.restored.at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })) + (moved(i.restored.shiftedDays) ? ' · dates moved forward ' + moveText(i.restored.shiftedDays) : '') + '</div>' : '') +
      '</section>';
  }).join('');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Liberty OS · demo launcher</title>' +
    '<style>body{font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;background:#eef2f7;color:#14243a;margin:0}main{max-width:1180px;margin:0 auto;padding:22px}' +
    'h1{margin:0 0 4px;font-size:26px}.top{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;margin-bottom:16px}.note{background:#fff3cd;color:#6b4e00;border-radius:10px;padding:10px 14px;font-size:13.5px;max-width:560px}' +
    '.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px}.biz{background:#fff;border-radius:16px;padding:16px;box-shadow:0 4px 18px rgba(0,0,0,.06);border-top:6px solid var(--c)}' +
    '.biz header{display:flex;gap:12px;align-items:center}.logo{width:44px;height:44px;border-radius:12px;background:var(--d);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:800}' +
    'h2{font-size:17px;margin:0}.k{color:#5b6b80;font-size:13px}.small{font-size:12px;margin-top:8px}h3{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#5b6b80;margin:14px 0 6px}' +
    '.btn{display:block;text-decoration:none;color:#14243a;border:1.5px solid #d5dde8;border-radius:10px;padding:9px 12px;margin:6px 0;font-weight:600;font-size:14px;background:#fff;cursor:pointer;width:100%;text-align:left;box-sizing:border-box;font-family:inherit}' +
    '.btn:hover{border-color:var(--c)}.btn.main{background:var(--c);color:#fff;border-color:var(--c)}.btn.sm{font-size:13px;padding:7px 10px}.btn.warn{color:#9a3412;border-color:#fdba74}' +
    '.st{margin-left:auto;font-size:12px;font-weight:700;border-radius:999px;padding:3px 9px}.st.ok{background:#dcfce7;color:#166534}.st.down{background:#fee2e2;color:#991b1b}</style></head><body><main>' +
    '<div class="top"><div><h1>Liberty OS — demo launcher</h1><div class="k">The real Liberty OS app, running offline on this laptop for three fictional flooring retailers. Pick a business and a role.</div></div>' +
    '<div class="note"><b>Internal — fictional data.</b> Every business, person, product and price is invented. Card payments, texts and e-mails are simulated; nothing leaves this laptop. ' +
    (appr ? 'Approved for external presentation by ' + esc(appr.by) + ' on ' + esc(String(appr.at).slice(0, 10)) + '.' : '<b>Not yet approved for external presentation</b> (' + esc((APPROVAL && APPROVAL.reason) || 'Jimmy reviews it first') + ').') + '</div></div>' +
    '<div class="grid">' + cards + '</div></main></body></html>';
}
function phone(u, t) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' + esc(t) + ' · installer view</title><style>body{margin:0;background:#1f2937;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;display:flex;flex-direction:column;align-items:center;padding:18px;color:#e5e7eb}' +
    '.ph{width:390px;height:780px;border-radius:44px;background:#000;padding:14px;box-shadow:0 20px 60px rgba(0,0,0,.5)}iframe{width:100%;height:100%;border:0;border-radius:32px;background:#fff}.t{margin-bottom:12px;font-size:14px}</style></head>' +
    '<body><div class="t">Installer view · ' + esc(t) + ' — what the crew sees on their phone (links from their schedule open the work order)</div><div class="ph"><iframe src="' + esc(u) + '"></iframe></div></body></html>';
}

async function main() {
  const args = process.argv.slice(2);
  for (const p of BUSINESSES) {
    if (!fs.existsSync(path.join(multi.appDir(p.key), 'server.js'))) { console.log('✘ ' + p.name + ': app copy missing (' + multi.appDir(p.key) + ')'); continue; }
    let r = null;
    try { r = args.indexOf('--reset') >= 0 ? restore(p.key) : ensure(p.key); } catch (e) { console.log('✘ ' + p.name + ': ' + e.message); continue; }
    if (r) console.log('  ' + p.short + ': starting data restored (dates moved ' + moveText(r.shiftedDays) + ')');
    const busy = await fetch('http://127.0.0.1:' + portOf(p) + '/api/health').then(function () { return true; }, function () { return false; });
    if (busy) { console.log('✘ port ' + portOf(p) + ' is already in use (another copy of the demo running?). Close it and start again.'); continue; }
    process.stdout.write('  starting ' + p.name + ' on port ' + portOf(p) + '… ');
    console.log((await startBiz(p.key)) ? 'ready' : 'NOT READY');
  }
  const srv = http.createServer(async function (req, res) {
    const u = new URL(req.url, 'http://local');
    try {
      if (req.method === 'POST' && u.pathname === '/reset') {
        const key = u.searchParams.get('biz'); if (!byKey(key)) { res.writeHead(400); return res.end('unknown business'); }
        await stopBiz(key); restore(key); await startBiz(key);
        res.writeHead(303, { Location: '/' }); return res.end();
      }
      if (u.pathname === '/phone') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(phone(u.searchParams.get('u') || '', u.searchParams.get('t') || '')); }
      if (u.pathname === '/api/status') { const o = {}; for (const p of BUSINESSES) o[p.key] = await info(p.key); res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(o)); }
      if (u.pathname === '/') { const o = {}; for (const p of BUSINESSES) o[p.key] = await info(p.key); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(page(o)); }
      res.writeHead(404); res.end('Not found');
    } catch (e) { res.writeHead(500); res.end(String(e && e.message)); }
  });
  srv.listen(PORT, '127.0.0.1', function () {
    const url = 'http://127.0.0.1:' + PORT + '/';
    console.log('\nLiberty OS demo launcher: ' + url + '\nLeave this window open during the demo. Press Ctrl+C to stop everything.');
    if (args.indexOf('--no-open') < 0) { try { spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).unref(); } catch (e) { /* open it by hand */ } }
  });
  const stop = async function () { for (const k of Object.keys(procs)) await stopBiz(k); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

if (require.main === module) main().catch(function (e) { console.error('✘ ' + e.message); process.exit(1); });
module.exports = { restore, ensure, startBiz, stopBiz, SEED };
