'use strict';
/**
 * The Financial Command Center database: one SQLite file on the persistent disk, opened with
 * Node's built-in `node:sqlite` (no npm dependency).
 *
 *   <data root>/finance/db/finance.db        the database (WAL mode, synchronous=FULL, foreign keys ON)
 *   <data root>/finance/docs/                encrypted original documents (see docStore.js)
 *
 * Every write is synchronous and every multi-step change runs inside ONE transaction (tx()).
 * That matches the app's backup design: a backup snapshot is taken in one synchronous block, so it
 * can never see half of a change (see backupHook.js, which copies this database with VACUUM INTO).
 *
 * If this Node version has no `node:sqlite`, the finance module reports "storage unavailable" and
 * refuses every finance request (fail closed). The rest of Liberty OS is unaffected.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const { MIGRATIONS } = require('./migrations');

let sqlite = null, sqliteError = null;
function loadSqlite() {
  if (sqlite || sqliteError) return sqlite;
  try {
    // Silence only the one "SQLite is an experimental feature" start-up warning.
    const orig = process.emitWarning;
    process.emitWarning = function (w, t) { if (/SQLite is an experimental feature/.test(String(w && w.message || w))) return; return orig.apply(process, arguments); };
    try { sqlite = require('node:sqlite'); } finally { process.emitWarning = orig; }
  } catch (e) { sqliteError = e; sqlite = null; }
  return sqlite;
}

function dataDir() { return process.env.FIN_DATA_DIR || path.join(path.dirname(config.ai.dataDir), 'finance'); }
function dbFile(dir) { return path.join(dir || dataDir(), 'db', 'finance.db'); }

let db = null, openedDir = null, migrationReport = null;

function fail(code, message, status) { const e = new Error(message || code); e.code = code; e.status = status || 500; return e; }

function open(dir) {
  dir = dir || dataDir();
  if (db && openedDir === dir) return db;
  if (db) close();
  const S = loadSqlite();
  if (!S) throw fail('storage_unavailable', 'Financial storage is unavailable on this server (this Node version has no built-in SQLite; Node 22.13 or newer is needed).', 503);
  fs.mkdirSync(path.join(dir, 'db'), { recursive: true });
  const file = dbFile(dir);
  const d = new S.DatabaseSync(file);
  d.exec('PRAGMA journal_mode = WAL');
  d.exec('PRAGMA synchronous = FULL');
  d.exec('PRAGMA foreign_keys = ON');
  d.exec('PRAGMA busy_timeout = 5000');
  db = d; openedDir = dir;
  migrationReport = migrate(d, file);
  return db;
}

function close() { if (db) { try { db.close(); } catch (e) { /* ignore */ } } db = null; openedDir = null; }

function checksum(sql) { return crypto.createHash('sha256').update(sql).digest('hex'); }

function migrate(d, file) {
  d.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)');
  const applied = {};
  d.prepare('SELECT version, checksum FROM schema_migrations').all().forEach(function (r) { applied[r.version] = r.checksum; });
  const report = { applied: [], changed: [], current: 0, preMigrationCopy: null };
  const pending = MIGRATIONS.filter(function (m) { return !applied[m.version]; }).sort(function (a, b) { return a.version - b.version; });
  MIGRATIONS.forEach(function (m) { if (applied[m.version] && applied[m.version] !== checksum(m.sql)) report.changed.push(m.version); });
  if (pending.length && Object.keys(applied).length) {
    // Rollback point: a full copy before changing an existing database.
    const copy = file.replace(/\.db$/, '') + '.pre-v' + pending[0].version + '.db';
    try { fs.rmSync(copy, { force: true }); } catch (e) { /* ignore */ }
    d.exec("VACUUM INTO '" + copy.replace(/'/g, "''") + "'");
    report.preMigrationCopy = copy;
  }
  pending.forEach(function (m) {
    d.exec('BEGIN IMMEDIATE');
    try {
      d.exec(m.sql);
      d.prepare('INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)').run(m.version, m.name, checksum(m.sql), new Date().toISOString());
      d.exec('COMMIT');
      report.applied.push(m.version);
    } catch (e) { d.exec('ROLLBACK'); throw fail('migration_failed', 'Financial database migration ' + m.version + ' failed: ' + e.message); }
  });
  const v = d.prepare('SELECT MAX(version) AS v FROM schema_migrations').get();
  report.current = (v && v.v) || 0;
  return report;
}

function get() { return db || open(); }

/** Run fn() inside one IMMEDIATE transaction. fn must be synchronous. Nested calls join the outer transaction. */
let depth = 0;
function tx(fn) {
  const d = get();
  if (depth > 0) { depth++; try { return fn(d); } finally { depth--; } }
  d.exec('BEGIN IMMEDIATE'); depth = 1;
  let r;
  try {
    r = fn(d);
    if (r && typeof r.then === 'function') throw fail('async_in_tx', 'A financial transaction must be synchronous.');
    d.exec('COMMIT');
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch (x) { /* already rolled back */ }
    throw e;
  } finally { depth = 0; }
  return r;
}

function all(sql, params) { return get().prepare(sql).all(...(params || [])); }
function one(sql, params) { return get().prepare(sql).get(...(params || [])) || null; }
function run(sql, params) { return get().prepare(sql).run(...(params || [])); }

/** Write a consistent, self-contained copy of the database to `dest` (synchronous). */
function snapshotTo(dest) {
  const d = get();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { fs.rmSync(dest, { force: true }); } catch (e) { /* ignore */ }
  d.exec("VACUUM INTO '" + String(dest).replace(/'/g, "''") + "'");
  return fs.statSync(dest).size;
}

function id(prefix) { return prefix + '_' + crypto.randomBytes(9).toString('base64url'); }
function nowISO() { return new Date().toISOString(); }

function status() {
  const S = loadSqlite();
  return { available: !!S, error: S ? null : 'Node ' + process.version + ' has no built-in SQLite (needs 22.13+).', schemaVersion: migrationReport ? migrationReport.current : null, changedMigrations: migrationReport ? migrationReport.changed : [] };
}

/** The database file this process has open right now, or null. */
function openFile() { return db ? dbFile(openedDir) : null; }

module.exports = { openFile: openFile, open: open, close: close, get: get, tx: tx, all: all, one: one, run: run, snapshotTo: snapshotTo, id: id, nowISO: nowISO,
  dataDir: dataDir, dbFile: dbFile, status: status, available: function () { return !!loadSqlite(); }, migrationReport: function () { return migrationReport; } };
