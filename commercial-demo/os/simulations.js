'use strict';
/**
 * Labelled LOCAL SIMULATIONS for the actions that would leave the computer (Nov 25 directive §2), on a demo copy:
 *
 *  - Texts and e-mails: recorded in the business's local outbox (data folder: demo_outbox.jsonl) and reported as
 *    delivered; nothing is sent. Shown in Management → "Outbox (simulated)".
 *  - Card / ACH payments: the app's pay links open a local "Simulated payment" page; paying there records a payment
 *    marked SIMULATED (no card is charged, no processor is called), which the receivables ledger applies through
 *    the same pay-link reference it uses in the operating app.
 *  - Liberty AI keeps the operating app's offline mode (answers are built only from the business's own documents).
 *
 * Each patch is applied before the module's exports and checked, so a changed app stops the build instead of
 * silently sending something.
 */
const fs = require('fs');
const path = require('path');

function insertBeforeExports(file, block, mustHave) {
  let s = fs.readFileSync(file, 'utf8');
  (mustHave || []).forEach(function (m) { if (s.indexOf(m) < 0) throw new Error('simulations: "' + m + '" not found in ' + path.basename(file) + ' — update os/simulations.js'); });
  const at = s.lastIndexOf('\nmodule.exports = {');
  if (at < 0) throw new Error('simulations: exports not found in ' + file);
  s = s.slice(0, at) + '\n' + block + s.slice(at);
  fs.writeFileSync(file, s);
}

const OUTBOX = [
  '// ---- COMMERCIAL DEMO: texts and e-mails go to the local outbox (simulated), never to a provider ----',
  "if (process.env.COMMERCIAL_DEMO === '1') {",
  "  const __obFile = require('path').join(require('path').dirname(require('./config').ai.dataDir), 'demo_outbox.jsonl');",
  "  const __ob = function (m) { try { require('fs').appendFileSync(__obFile, JSON.stringify(Object.assign({ at: new Date().toISOString(), simulated: true }, m)) + '\\n'); } catch (e) { /* best effort */ } };",
  '  providers = function () { return { sms: true, email: true }; };',
  "  sendSms = function (to, text) { const p = toE164(to); if (!p) return Promise.resolve({ ok: false, reason: 'bad_phone', message: 'That mobile number does not look right.' }); __ob({ channel: 'text', to: p, text: String(text || '').slice(0, 4000) }); return Promise.resolve({ ok: true, to: p, simulated: true }); };",
  "  sendEmail = function (to, subject, html, text) { if (!validEmail(to)) return Promise.resolve({ ok: false, reason: 'bad_email', message: 'That email address does not look right.' }); __ob({ channel: 'email', to: String(to).trim(), subject: String(subject || '').slice(0, 300), text: String(text || '').slice(0, 6000) }); return Promise.resolve({ ok: true, to: String(to).trim(), simulated: true }); };",
  '}',
  '',
].join('\n');

const PAY = [
  '// ---- COMMERCIAL DEMO: card / ACH payments are SIMULATED locally; no processor is ever called ----',
  "if (process.env.COMMERCIAL_DEMO === '1') {",
  '  configured = function () { return true; };',
  '  startBackground = function () {};',
  "  sync = function () { return Promise.resolve({ ok: true, simulated: true, added: 0 }); };",
  '  createPayLink = async function (o) {',
  '    o = o || {}; const amount = money(o.amount); if (!(amount >= 0.01)) return { ok: false, error: "no_amount" };',
  "    const q = Buffer.from(JSON.stringify({ a: amount, d: str(o.description, 255), n: str(o.name, 120), e: str(o.email, 160) })).toString('base64url');",
  "    return { ok: true, url: (process.env.PUBLIC_BASE_URL || '') + '/demo-pay?p=' + q, simulated: true };",
  '  };',
  '}',
  '/** COMMERCIAL DEMO: record a simulated card payment (what the processor would report after a successful charge). */',
  'function simulatePayment(o) {',
  "  if (process.env.COMMERCIAL_DEMO !== '1') throw new Error('not available');",
  '  o = o || {}; const amount = money(o.amount); if (!(amount >= 0.01)) throw badInput("Enter an amount.");',
  "  const id = 'sim_' + Date.now().toString(36) + require('crypto').randomBytes(3).toString('hex');",
  "  const p = { id: id, ref: null, at: o.at || new Date().toISOString(), settled: null, amount: amount, kind: 'charge', state: 'paid', rawStatus: 'approved (simulated)', method: 'Visa ···4242 (simulated)', last4: '4242',",
  "    name: str(o.name, 120), customerName: str(o.name, 120), email: str(o.email, 160), phone: '', invoice: '', description: str(o.description, 300), po: '', order: '', custom: [], key: '', error: '', simulated: true };",
  "  const d = load(); upsert(d, p, 'simulated'); save(d); afterChange();",
  '  return d.payments[id];',
  '}',
  '',
].join('\n');

const ROUTES = [
  '',
  '// ---- COMMERCIAL DEMO: simulated payment page + local outbox (labelled SIMULATED) ----',
  'function __demoSim(req, res) {',
  "  if (process.env.COMMERCIAL_DEMO !== '1') return false;",
  "  const u = new URL(req.url, 'http://local');",
  "  const send = function (code, obj) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };",
  "  if (req.method === 'GET' && u.pathname === '/demo-pay') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(require('fs').readFileSync(require('path').join(__dirname, 'public', 'demo-pay.html'))); return true; }",
  "  if (req.method === 'POST' && u.pathname === '/api/demo/pay') {",
  "    let b = ''; req.on('data', function (c) { b += c; if (b.length > 20000) req.destroy(); });",
  "    req.on('end', function () { try { const j = JSON.parse(b || '{}'); const p = JSON.parse(Buffer.from(String(j.p || ''), 'base64url').toString('utf8')); const amt = j.amount != null ? Number(j.amount) : p.a;",
  "      const pay = require('./src/payrilla').simulatePayment({ amount: amt, description: p.d, name: p.n, email: p.e }); send(200, { ok: true, payment: { id: pay.id, amount: pay.amount, method: pay.method, at: pay.at }, simulated: true }); } catch (e) { send(400, { error: 'bad_request', message: e.message }); } });",
  '    return true;',
  '  }',
  "  if (req.method === 'GET' && u.pathname === '/api/demo/outbox') {",
  "    if (String(req.headers['x-liberty-token'] || '') !== String(process.env.LIBERTY_ACCESS_TOKEN || '')) { send(401, { error: 'access_code' }); return true; }",
  "    let lines = []; try { lines = require('fs').readFileSync(require('path').join(require('path').dirname(require('./src/config').ai.dataDir), 'demo_outbox.jsonl'), 'utf8').split('\\n').filter(Boolean).slice(-300).map(function (l) { return JSON.parse(l); }).reverse(); } catch (e) { lines = []; }",
  '    send(200, { simulated: true, messages: lines }); return true;',
  '  }',
  // the demo's data epoch: changes when the demo is reset, so browsers drop what they kept from before the reset
  "  if (req.method === 'GET' && u.pathname === '/api/demo/epoch') {",
  "    let ep = ''; try { ep = require('fs').readFileSync(require('path').join(require('path').dirname(require('./src/config').ai.dataDir), 'demo_epoch.txt'), 'utf8').trim(); } catch (e) { ep = ''; }",
  "    send(200, { epoch: ep, business: process.env.DEMO_BUSINESS || '' }); return true;",
  '  }',
  // the demo's own static files (the app serves only its known files)
  "  if (req.method === 'GET' && (u.pathname === '/demo-standalone.js' || u.pathname === '/demo-outbox.html')) { const js = u.pathname.slice(-3) === '.js'; res.writeHead(200, { 'Content-Type': js ? 'application/javascript; charset=utf-8' : 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(require('fs').readFileSync(require('path').join(__dirname, 'public', u.pathname.slice(1)))); return true; }",
  // demo sign-in page: the launcher opens /demo-login#id=<staff id>&pin=<fictional PIN>&go=<page>
  "  if (req.method === 'GET' && u.pathname === '/demo-login') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(require('fs').readFileSync(require('path').join(__dirname, 'public', 'demo-login.html'))); return true; }",
  '  return false;',
  '}',
  '',
].join('\n');

const LOGIN_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Signing in · Liberty OS demo</title>' +
  '<style>body{font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;background:#f3f6fa;color:#14243a;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}</style></head>' +
  '<body><div id="m">Signing in…</div><script src="/demo-standalone.js"></script><script>(function(){' +
  'var h=new URLSearchParams(location.hash.slice(1));var id=h.get("id")||"",pin=h.get("pin")||"",go=h.get("go")||"/";' +
  'var tok="demo-access-code";localStorage.setItem("lfs_ai_token",tok);' +
  'fetch("/api/team/login",{method:"POST",headers:{"Content-Type":"application/json","x-liberty-token":tok},body:JSON.stringify({id:id,pin:pin})}).then(function(r){return r.json()}).then(function(j){' +
  'if(!j||!j.token){document.getElementById("m").textContent="Could not sign in: "+((j&&j.message)||"unknown");return;}' +
  'var e=j.employee||{};localStorage.setItem("lfs_home_session",JSON.stringify({token:j.token,id:e.id,name:e.name,role:e.role}));localStorage.setItem("lfs_employee",e.name||"");localStorage.setItem("lfs_role",e.role||"");' +
  'localStorage.setItem("lfs_perms",JSON.stringify({id:e.id,perms:e.perms||{},role:e.role}));' +
  'location.replace(go.charAt(0)==="/"?go:"/");}).catch(function(e){document.getElementById("m").textContent="Could not sign in: "+e.message;});})();</script></body></html>';

const PAY_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Simulated payment · Liberty OS demo</title>' +
  '<style>body{font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;background:#f3f6fa;margin:0;color:#14243a}.c{max-width:420px;margin:40px auto;background:#fff;border-radius:16px;padding:26px;box-shadow:0 6px 30px rgba(0,0,0,.08)}' +
  '.sim{background:#fff3cd;color:#6b4e00;border-radius:10px;padding:10px 12px;font-size:14px;margin-bottom:16px}h1{font-size:20px;margin:0 0 6px}.amt{font-size:34px;font-weight:800;margin:10px 0}.muted{color:#5b6b80;font-size:14px}' +
  'input{width:100%;box-sizing:border-box;padding:11px;border:1px solid #cdd6e2;border-radius:9px;font-size:16px;margin:6px 0}button{width:100%;padding:14px;border:0;border-radius:10px;background:#1f6feb;color:#fff;font-size:17px;font-weight:700;margin-top:12px;cursor:pointer}.ok{color:#0b6b3a;font-weight:700}</style></head><body><div class="c">' +
  '<div class="sim"><b>SIMULATED PAYMENT</b> — Liberty OS demo. No card is charged and nothing leaves this computer.</div><h1 id="d">Payment</h1><div class="amt" id="a"></div><div class="muted" id="n"></div>' +
  '<input value="4242 4242 4242 4242" aria-label="Card number (demo)" readonly><input value="12 / 30   ·   123" aria-label="Expiry and code (demo)" readonly><button id="b">Pay (simulated)</button><p id="r" class="muted"></p></div>' +
  '<script>(function(){var q=new URLSearchParams(location.search).get("p")||"";var p={};try{p=JSON.parse(atob(q.replace(/-/g,"+").replace(/_/g,"/")))}catch(e){}' +
  'document.getElementById("d").textContent=p.d||"Payment";document.getElementById("a").textContent="$"+Number(p.a||0).toFixed(2);document.getElementById("n").textContent=p.n||"";' +
  'document.getElementById("b").onclick=function(){var b=this;b.disabled=true;fetch("/api/demo/pay",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({p:q})}).then(function(r){return r.json()}).then(function(j){' +
  'document.getElementById("r").innerHTML=j.ok?"<span class=ok>Paid (simulated) — "+j.payment.method+"</span>. The business sees it in Payments and on the invoice.":(j.message||"Could not record it");}).catch(function(){b.disabled=false;})};})();</script></body></html>';

const OUTBOX_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Outbox (simulated) · Liberty OS</title>' +
  '<style>body{font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;background:#f3f6fa;margin:0;color:#14243a}.w{max-width:900px;margin:24px auto;padding:0 16px}.sim{background:#fff3cd;color:#6b4e00;border-radius:10px;padding:10px 12px;margin:10px 0 16px}' +
  '.m{background:#fff;border-radius:12px;padding:12px 14px;margin:8px 0;box-shadow:0 2px 10px rgba(0,0,0,.05)}.h{font-size:13px;color:#5b6b80}.s{font-weight:700;margin:4px 0}.t{white-space:pre-wrap;font-size:14px}</style></head><body><div class="w"><h1>Outbox</h1>' +
  '<div class="sim"><b>SIMULATED</b> — every text and e-mail this demo business would have sent. Nothing was sent; nothing leaves this computer.</div><div id="l">Loading…</div></div>' +
  '<script>(function(){var t=localStorage.getItem("lfs_ai_token")||"";fetch("/api/demo/outbox",{headers:{"x-liberty-token":t}}).then(function(r){return r.json()}).then(function(j){var e=function(s){return String(s==null?"":s).replace(/[&<>]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;"}[c]})};' +
  'document.getElementById("l").innerHTML=(j.messages||[]).length?j.messages.map(function(m){return "<div class=m><div class=h>"+e(new Date(m.at).toLocaleString())+" · "+e(m.channel)+" to "+e(m.to)+"</div>"+(m.subject?"<div class=s>"+e(m.subject)+"</div>":"")+"<div class=t>"+e(m.text)+"</div></div>"}).join(""):"<p>No messages yet.</p>"})})();</script></body></html>';

function apply(app) {
  insertBeforeExports(path.join(app, 'src', 'quoteShare.js'), OUTBOX, ['function providers()', 'function sendSms(', 'function sendEmail(', 'function toE164', 'function validEmail']);
  const pr = path.join(app, 'src', 'payrilla.js');
  insertBeforeExports(pr, PAY, ['function configured()', 'async function createPayLink(', 'function startBackground()', 'function sync(', 'function upsert(', 'function afterChange()']);
  let s = fs.readFileSync(pr, 'utf8'); s = s.replace('\nmodule.exports = {', '\nmodule.exports = { simulatePayment,'); fs.writeFileSync(pr, s);
  const sp = path.join(app, 'server.js');
  s = fs.readFileSync(sp, 'utf8');
  const at = s.indexOf('const server = http.createServer(function (req, res) {');
  if (at < 0) throw new Error('simulations: server request handler not found');
  s = s.slice(0, at) + ROUTES + s.slice(at).replace('const server = http.createServer(function (req, res) {', 'const server = http.createServer(function (req, res) {\n  if (__demoSim(req, res)) return;');
  fs.writeFileSync(sp, s);
  fs.writeFileSync(path.join(app, 'public', 'demo-pay.html'), PAY_PAGE);
  fs.writeFileSync(path.join(app, 'public', 'demo-login.html'), LOGIN_PAGE);
  fs.writeFileSync(path.join(app, 'public', 'demo-outbox.html'), OUTBOX_PAGE);
  // Management → Outbox (simulated)
  fs.appendFileSync(path.join(app, 'public', 'demo-standalone.js'), "\n(function () { var tries = 0; (function reg() { if (typeof window.lfsMgmtRegister === 'function') { window.lfsMgmtRegister({ id: 'demoOutbox', icon: '📤', label: 'Outbox (simulated)', desc: 'Every text and e-mail this demo business would have sent. Nothing is sent; nothing leaves this computer.', open: function () { window.open('/demo-outbox.html', '_blank'); } }); return; } if (++tries < 80) setTimeout(reg, 250); })(); })();\n");
  return { outbox: true, simulatedPayments: true };
}

module.exports = { apply };
