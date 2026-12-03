'use strict';
/**
 * Self-tests Marcus can run on the LIVE server without touching real records.
 *
 *  smoke()  — runs scripts/finance-smoke.js in a separate process with its own temporary folder and random key
 *             (synthetic statement only), then reports each step. Proves the deployed runtime (Node, SQLite,
 *             PDF reading, encryption, approval, duplicate rules) works before real uploads.
 *  aiLive() — sends ONLY the bundled synthetic statement (fictitious "First Carolina Bank", known values) to the
 *             AI reading provider and checks the transcription parses to exactly the known period, balances and 7
 *             amounts. AI reading cannot be switched on until this passes for the configured model.
 * Neither test logs document content.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const db = require('./db');
const audit = require('./audit');

const SYNTHETIC = path.join(__dirname, '..', '..', 'scripts', 'fixtures', 'finance', 'checking-2026-01-flate.pdf');
const EXPECT = { periodStart: '2026-01-01', periodEnd: '2026-01-31', opening: 1000000, closing: 873383, amounts: [-421050, -100000, -34567, -500, -500, 180000, 250000] };

function smoke(actor) {
  return new Promise(function (resolve) {
    const env = { PATH: process.env.PATH || '', NODE_ENV: 'finance-smoke', AI_DATA_DIR: path.join(require('os').tmpdir(), 'liberty-smoke-unused') };
    const ch = spawn(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'finance-smoke.js')], { env: env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const t = setTimeout(function () { ch.kill('SIGKILL'); }, 180000);
    ch.stdout.on('data', function (c) { out += c; if (out.length > 200000) ch.kill('SIGKILL'); });
    ch.stderr.on('data', function () { /* experimental warnings */ });
    ch.on('close', function () {
      clearTimeout(t);
      let r; try { r = JSON.parse(out.trim().split('\n').pop()); } catch (e) { r = { passed: false, steps: [{ step: 'Smoke test did not finish', ok: false }] }; }
      r.at = db.nowISO();
      try { db.run("INSERT INTO settings (key, value, updated_at) VALUES ('smoke_test', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", [JSON.stringify(r), r.at]); } catch (e) { /* ignore */ }
      audit.record(actor, 'smoke_test', 'selftest', null, { passed: r.passed, node: r.node, failed: (r.steps || []).filter(function (s) { return !s.ok; }).map(function (s) { return s.step; }) });
      resolve(r);
    });
  });
}

async function aiLive(actor) {
  const ts = require('./textSources');
  const cfg = require('../config');
  const model = process.env.FIN_AI_MODEL || cfg.ai.model;
  const out = { passed: false, provider: 'Anthropic API (api.anthropic.com/v1/messages)', model: model, sent: 'Only the bundled synthetic statement (fictitious "First Carolina Bank", January 2026, 2 pages). No real records.', checks: [], at: db.nowISO() };
  if (!ts.aiConfigured()) { out.checks.push({ check: 'AI key configured on the server', ok: false }); return save(out, actor); }
  try {
    const a = await ts.aiTranscribe(fs.readFileSync(SYNTHETIC), 'pdf');
    const p = require('./parsers/pdfStatement').extract(a.pages, { accountType: 'checking' });
    const amounts = p.rows.map(function (r) { return r.amountCents; }).sort(function (x, y) { return x - y; });
    out.checks.push({ check: 'Statement period', ok: p.periodStart === EXPECT.periodStart && p.periodEnd === EXPECT.periodEnd, got: [p.periodStart, p.periodEnd] });
    out.checks.push({ check: 'Beginning and ending balance', ok: p.openingCents === EXPECT.opening && p.closingCents === EXPECT.closing, got: [p.openingCents, p.closingCents] });
    out.checks.push({ check: 'All 7 transactions with exact amounts', ok: JSON.stringify(amounts) === JSON.stringify(EXPECT.amounts), got: amounts });
    out.passed = out.checks.every(function (c) { return c.ok; });
  } catch (e) { out.checks.push({ check: 'AI reading request', ok: false, got: String(e.message || e).slice(0, 120) }); }
  return save(out, actor);
}
function save(out, actor) {
  db.run("INSERT INTO settings (key, value, updated_at) VALUES ('ai_selftest', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", [JSON.stringify(out), out.at]);
  audit.record(actor, 'ai_reading_live_check', 'selftest', null, { passed: out.passed, model: out.model, failed: out.checks.filter(function (c) { return !c.ok; }).map(function (c) { return c.check; }) });
  return out;
}
/**
 * ADDRESS CHECK on the real deployment: the server calls its OWN public addresses (through Render's edge, exactly as
 * a browser would) and checks the separation holds there — not just in tests:
 *   finance address answers as Finance (proves Render passes the custom domain through as the Host header),
 *   the main address has no Finance API and only redirects /finance, the finance address serves none of the main
 *   app, a cross-origin preflight from the main app is refused, and the page carries its security headers.
 * Sends no credentials and reads no records.
 */
async function originCheck(actor) {
  const o = require('./origin').config();
  const main = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const out = { passed: false, at: db.nowISO(), finance: o.origin || null, main: main || null, checks: [] };
  const add = function (name, okv, got) { out.checks.push({ check: name, ok: !!okv, got: got == null ? undefined : String(got).slice(0, 160) }); };
  if (!o.configured) { add('FINANCE_ORIGIN is set and valid', false, o.problem); return saveCheck('origin_check', out, actor); }
  if (!main) { add('PUBLIC_BASE_URL (the main app address) is set', false, 'not set'); return saveCheck('origin_check', out, actor); }
  const get = async function (url, opts) {
    const ctl = new AbortController(); const t = setTimeout(function () { ctl.abort(); }, 10000);
    try { const r = await fetch(url, Object.assign({ redirect: 'manual', signal: ctl.signal, cache: 'no-store' }, opts || {})); const text = await r.text().catch(function () { return ''; }); return { status: r.status, headers: r.headers, text: text }; }
    catch (e) { return { status: 0, headers: new Headers(), text: String(e.message || e) }; } finally { clearTimeout(t); }
  };
  let r = await get(o.origin + '/api/health');
  add('Finance address reaches this app as Finance (Render passes the custom domain through)', r.status === 200 && /"finance":true/.test(r.text), r.status + ' ' + r.text.slice(0, 60));
  r = await get(o.origin + '/');
  const csp = r.headers.get('content-security-policy') || '';
  add('Finance page has its strict security headers', r.status === 200 && /script-src 'sha256-/.test(csp) && /frame-ancestors 'none'/.test(csp) && r.headers.get('cross-origin-opener-policy') === 'same-origin' && (!o.secure || /max-age=/.test(r.headers.get('strict-transport-security') || '')), r.status + ' csp=' + (csp ? 'yes' : 'no'));
  r = await get(o.origin + '/index.html');
  add('Finance address does not serve the main app', r.status === 404, r.status);
  r = await get(o.origin + '/api/finance/overview');
  add('Finance API refuses a request without the Finance header', r.status === 403, r.status);
  r = await get(o.origin + '/api/finance/overview', { method: 'OPTIONS', headers: { Origin: main, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-liberty-finance' } });
  add('Cross-origin preflight from the main app is refused (no CORS)', r.status === 403 && !r.headers.get('access-control-allow-origin'), r.status + ' acao=' + (r.headers.get('access-control-allow-origin') || 'none'));
  r = await get(main + '/api/finance/auth/status', { headers: { 'X-Blue Heron-Finance': '1' } });
  add('Main address has no Finance API', r.status === 404 && /own address/.test(r.text), r.status);
  r = await get(main + '/finance');
  add('Main address only redirects /finance to the Finance address', r.status === 302 && String(r.headers.get('location') || '').indexOf(o.origin) === 0, r.status + ' ' + (r.headers.get('location') || ''));
  out.passed = out.checks.every(function (c) { return c.ok; });
  return saveCheck('origin_check', out, actor);
}
function saveCheck(key, out, actor) {
  db.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", [key, JSON.stringify(out), out.at]);
  audit.record(actor, key, 'selftest', null, { passed: out.passed, failed: out.checks.filter(function (c) { return !c.ok; }).map(function (c) { return c.check; }) });
  return out;
}

function last(key) { const r = db.one('SELECT value FROM settings WHERE key = ?', [key]); return r ? JSON.parse(r.value) : null; }
function aiPassedFor(model) { const r = last('ai_selftest'); return !!(r && r.passed && r.model === model); }

module.exports = { originCheck: originCheck, smoke: smoke, aiLive: aiLive, last: last, aiPassedFor: aiPassedFor, SYNTHETIC: SYNTHETIC };
