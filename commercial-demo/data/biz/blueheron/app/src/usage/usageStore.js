'use strict';
/**
 * Team usage (Marcus's "Team usage" tool):
 *   1. AI usage  — every call to Claude / voice is logged with WHO asked (events file, one JSON line each).
 *   2. Time in app — the app sends a small "still here" ping every ~30 s while someone is signed in, looking at
 *      the screen and actually using it; the seconds are added up per person, per day, per screen.
 *
 * Files (on the same persistent disk as team.json):
 *   <data root>/usage/ai-events.jsonl   { ts, user, kind, in, out, model, ms, path }
 *   <data root>/usage/app-time.json     { users: { "<employee id>": { name, lastSeen, days: { "YYYY-MM-DD": {...} } } } }
 *
 * Who made a request is carried through the whole request with AsyncLocalStorage (set once in server.js),
 * so the code that calls Claude never has to pass a user around.
 */
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const config = require('../config');
const store = require('../ai/store');

const DIR = process.env.USAGE_DATA_DIR || path.join(path.dirname(config.ai.dataDir), 'usage');
const EVENTS = path.join(DIR, 'ai-events.jsonl');
const TIME = path.join(DIR, 'app-time.json');
const TZ = 'America/New_York';
const als = new AsyncLocalStorage();

function ensure() { try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) { /* ignore */ } }
function str(v) { return (v == null ? '' : String(v)).trim(); }
function num(v) { const n = Number(v); return isFinite(n) ? n : 0; }

function runWith(ctx, fn) { return als.run(ctx || {}, fn); }
function current() { return als.getStore() || {}; }

function dayKey(d) { return (d || new Date()).toLocaleDateString('en-CA', { timeZone: TZ }); }   // YYYY-MM-DD, Blue Heron's local day

// ---- AI events -------------------------------------------------------------
function recordAI(ev) {
  try {
    ensure();
    const c = current();
    const rec = {
      ts: new Date().toISOString(),
      user: str(ev && ev.user) || str(c.userId) || '',          // employee id when signed in
      name: str(ev && ev.name) || str(c.userName) || '',
      kind: str(ev && ev.kind) || 'claude',                     // claude | question | voice_out | voice_in
      in: num(ev && ev.in), out: num(ev && ev.out),
      chars: num(ev && ev.chars),
      model: str(ev && ev.model), ms: num(ev && ev.ms),
      path: str(ev && ev.path) || str(c.path),
    };
    fs.appendFileSync(EVENTS, JSON.stringify(rec) + '\n');
  } catch (e) { /* usage logging must never break a request */ }
}
function readEvents(sinceMs) {
  let rows = [];
  try { rows = fs.readFileSync(EVENTS, 'utf8').split('\n').filter(Boolean).map(function (l) { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean); } catch (e) { return []; }
  if (sinceMs) rows = rows.filter(function (r) { return Date.parse(r.ts) >= sinceMs; });
  return rows;
}

// ---- time in app -----------------------------------------------------------
function loadTime() { return store.readJSON(TIME, { users: {} }) || { users: {} }; }
const MAX_PING_SEC = 120;
/** One "still here" ping: `sec` active seconds since the last one, on screen `view`. */
function recordPing(me, p) {
  if (!me || !me.id) return { ok: false };
  ensure();
  const sec = Math.max(0, Math.min(MAX_PING_SEC, Math.round(num(p && p.sec))));
  const now = new Date(), dk = dayKey(now);
  const d = loadTime();
  const u = d.users[me.id] || (d.users[me.id] = { name: me.name, days: {} });
  u.name = me.name; u.lastSeen = now.toISOString();
  const day = u.days[dk] || (u.days[dk] = { sec: 0, pings: 0, first: now.toISOString(), views: {}, sids: [] });
  day.sec += sec; day.pings += 1; day.last = now.toISOString();
  const view = str(p && p.view).replace(/^panel-/, '').slice(0, 40) || 'other';
  day.views[view] = (day.views[view] || 0) + sec;
  const sid = str(p && p.sid).slice(0, 40);
  if (sid && day.sids.indexOf(sid) < 0) { day.sids.push(sid); if (day.sids.length > 40) day.sids.shift(); }
  // keep the file small: drop days older than ~14 months
  const cut = dayKey(new Date(Date.now() - 430 * 86400000));
  Object.keys(u.days).forEach(function (k) { if (k < cut) delete u.days[k]; });
  store.writeJSON(TIME, d);
  return { ok: true, sec: sec };
}

// ---- report ----------------------------------------------------------------
// List price of the model Liberty AI uses (Claude Sonnet 5.5), dollars per million tokens. Set AI_PRICE_IN_PER_MTOK / AI_PRICE_OUT_PER_MTOK in Render to change it.
const DEFAULT_IN_PER_MTOK = 2, DEFAULT_OUT_PER_MTOK = 10;
function rates() {
  const i = parseFloat(process.env.AI_PRICE_IN_PER_MTOK), o = parseFloat(process.env.AI_PRICE_OUT_PER_MTOK);
  if (i > 0 && o > 0) return { inPerMTok: i, outPerMTok: o, source: 'render' };   // the rates set in Render win
  return { inPerMTok: DEFAULT_IN_PER_MTOK, outPerMTok: DEFAULT_OUT_PER_MTOK, source: 'default', model: 'Claude Sonnet 5.5' };   // otherwise the model's list price, so the page can always show dollars
}
function cost(inT, outT) { const r = rates(); return r ? Math.round(((inT / 1e6) * r.inPerMTok + (outT / 1e6) * r.outPerMTok) * 100) / 100 : null; }

/**
 * summary({ days, employees:[{id,name,role}] }) -> one row per person with AI use + time in app for the period.
 */
function summary(opts) {
  opts = opts || {};
  const days = Math.max(1, Math.min(400, parseInt(opts.days, 10) || 30));
  const since = Date.now() - days * 86400000;
  const fromKey = dayKey(new Date(since));
  const emps = (opts.employees || []).slice();
  const byId = {}; emps.forEach(function (e) { byId[e.id] = e; });
  const rows = {};
  function row(id, name) {
    id = id || 'unknown';
    if (!rows[id]) rows[id] = { id: id, name: name || (byId[id] && byId[id].name) || 'Unknown / not signed in', role: byId[id] ? byId[id].role : '',
      ai: { questions: 0, calls: 0, inTokens: 0, outTokens: 0, voiceOut: 0, voiceIn: 0, lastAt: null, byDay: {} },
      time: { totalSec: 0, activeDays: 0, sessions: 0, lastSeen: null, byDay: {}, views: {} } };
    return rows[id];
  }
  emps.forEach(function (e) { row(e.id, e.name); });

  readEvents(since).forEach(function (ev) {
    const r = row(ev.user || (ev.name ? 'name:' + ev.name : ''), ev.name);
    const dk = dayKey(new Date(ev.ts));
    const bd = r.ai.byDay[dk] || (r.ai.byDay[dk] = { questions: 0, calls: 0, inTokens: 0, outTokens: 0 });
    if (ev.kind === 'question') { r.ai.questions++; bd.questions++; }
    else if (ev.kind === 'voice_out') r.ai.voiceOut++;
    else if (ev.kind === 'voice_in') r.ai.voiceIn++;
    else { r.ai.calls++; bd.calls++; r.ai.inTokens += num(ev.in); r.ai.outTokens += num(ev.out); bd.inTokens += num(ev.in); bd.outTokens += num(ev.out); }
    if (!r.ai.lastAt || ev.ts > r.ai.lastAt) r.ai.lastAt = ev.ts;
  });

  const t = loadTime();
  Object.keys(t.users || {}).forEach(function (id) {
    const u = t.users[id], r = row(id, u.name);
    if (u.lastSeen) r.time.lastSeen = u.lastSeen;
    Object.keys(u.days || {}).forEach(function (dk) {
      if (dk < fromKey) return;
      const d = u.days[dk];
      r.time.totalSec += num(d.sec); r.time.byDay[dk] = num(d.sec); if (num(d.sec) > 0) r.time.activeDays++;
      r.time.sessions += (d.sids || []).length;
      Object.keys(d.views || {}).forEach(function (v) { r.time.views[v] = (r.time.views[v] || 0) + num(d.views[v]); });
    });
  });

  const out = Object.keys(rows).map(function (k) {
    const r = rows[k];
    r.ai.costUSD = cost(r.ai.inTokens, r.ai.outTokens);
    r.time.avgPerActiveDaySec = r.time.activeDays ? Math.round(r.time.totalSec / r.time.activeDays) : 0;
    return r;
  }).sort(function (a, b) { return (b.time.totalSec + b.ai.calls) - (a.time.totalSec + a.ai.calls); });
  const totIn = out.reduce(function (a, r) { return a + r.ai.inTokens; }, 0), totOut = out.reduce(function (a, r) { return a + r.ai.outTokens; }, 0);
  return { days: days, from: fromKey, to: dayKey(), rates: rates(), totals: { inTokens: totIn, outTokens: totOut, costUSD: cost(totIn, totOut) }, people: out };
}

module.exports = { runWith, current, recordAI, recordPing, summary, dayKey, EVENTS, TIME };
