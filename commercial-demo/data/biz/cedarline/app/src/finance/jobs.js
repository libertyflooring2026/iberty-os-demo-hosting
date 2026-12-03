'use strict';
/**
 * Background jobs for long financial work (reading statements, OCR). Jobs live in the database, so they
 * survive a restart: a job that was running when the server stopped is put back in the queue and run
 * again from the start (every job is written to be safely repeatable). One job runs at a time.
 * Job results are only reachable through the guarded finance API.
 */
const db = require('./db');
const logger = require('../logger');

const HANDLERS = {};
const MAX_ATTEMPTS = 3;
let running = false, timer = null, started = false;

function register(type, fn) { HANDLERS[type] = fn; }

function enqueue(type, refId, payload) {
  return db.tx(function (d) {
    const active = d.prepare("SELECT * FROM jobs WHERE type = ? AND ref_id = ? AND status IN ('queued','running')").get(type, refId);
    if (active) {
      if (payload !== undefined && active.status === 'queued') d.prepare('UPDATE jobs SET payload = ?, updated_at = ? WHERE id = ?').run(payload == null ? null : JSON.stringify(payload), db.nowISO(), active.id);
      return active.id;
    }
    const id = db.id('job'), ts = db.nowISO();
    d.prepare('INSERT INTO jobs (id, type, ref_id, status, payload, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)').run(id, type, refId, 'queued', payload == null ? null : JSON.stringify(payload), ts, ts);
    return id;
  });
}

function setProgress(jobId, text) { try { db.run('UPDATE jobs SET progress = ?, updated_at = ? WHERE id = ?', [String(text).slice(0, 200), db.nowISO(), jobId]); } catch (e) { /* ignore */ } }

async function runOne() {
  if (running) return false;
  const j = db.one("SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at LIMIT 1");
  if (!j) return false;
  running = true;
  try {
    db.run("UPDATE jobs SET status = 'running', attempts = attempts + 1, started_at = ?, updated_at = ? WHERE id = ?", [Date.now(), db.nowISO(), j.id]);
    const fn = HANDLERS[j.type];
    if (!fn) throw Object.assign(new Error('No handler for job type ' + j.type), { permanent: true });
    await fn(j.ref_id, j.payload ? JSON.parse(j.payload) : null, function (t) { setProgress(j.id, t); });
    db.run("UPDATE jobs SET status = 'done', progress = NULL, error = NULL, updated_at = ? WHERE id = ?", [db.nowISO(), j.id]);
  } catch (e) {
    const row = db.one('SELECT attempts FROM jobs WHERE id = ?', [j.id]);
    const final = e.permanent || (row && row.attempts >= MAX_ATTEMPTS);
    db.run('UPDATE jobs SET status = ?, error = ?, updated_at = ? WHERE id = ?', [final ? 'failed' : 'queued', String(e.friendly || e.message || 'failed').slice(0, 300), db.nowISO(), j.id]);
    logger.warn('finance job failed', { type: j.type, job: j.id, final: !!final, code: e.code || null });   // ids only — never document content
    if (final && HANDLERS[j.type + ':failed']) { try { HANDLERS[j.type + ':failed'](j.ref_id, e); } catch (x) { /* ignore */ } }
  } finally { running = false; }
  return true;
}

/** Drain the queue (tests and the worker use this). */
async function drain() { let n = 0; while (await runOne()) n++; return n; }

function recover() {
  // Anything "running" belongs to a process that no longer exists: queue it again (or fail it after MAX_ATTEMPTS).
  db.run("UPDATE jobs SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'queued' END, error = CASE WHEN attempts >= ? THEN 'Stopped during a restart too many times.' ELSE error END, updated_at = ? WHERE status = 'running'", [MAX_ATTEMPTS, MAX_ATTEMPTS, db.nowISO()]);
}

function start() {
  if (started) return; started = true;
  try { recover(); } catch (e) { logger.warn('finance jobs: recover failed', { code: e.code }); }
  timer = setInterval(function () { if (!running) runOne().catch(function () { /* logged */ }); }, 1500);
  if (timer.unref) timer.unref();
}
function stop() { if (timer) clearInterval(timer); timer = null; started = false; }
function kick() { setImmediate(function () { if (!running) runOne().catch(function () {}); }); }

function forRef(refId) { return db.all('SELECT id, type, status, progress, error, attempts, updated_at FROM jobs WHERE ref_id = ? ORDER BY created_at DESC LIMIT 5', [refId]); }
function active() { return db.all("SELECT id, type, ref_id, status, progress, attempts, updated_at FROM jobs WHERE status IN ('queued','running') ORDER BY created_at"); }

module.exports = { register: register, enqueue: enqueue, runOne: runOne, drain: drain, recover: recover, start: start, stop: stop, kick: kick, forRef: forRef, active: active };
