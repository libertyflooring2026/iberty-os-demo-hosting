'use strict';
/**
 * Imported persistence — file-backed JSON on the persistent disk.
 *
 *   <dataDir>/connection.json        OAuth tokens + account + sync summary (SECRET: tokens)
 *   <dataDir>/oauth_pending.json      in-flight OAuth state + PKCE verifier
 *   <dataDir>/raw_<collection>.json   RAW Imported mirror, id-keyed map { jobberId: record }
 *   <dataDir>/norm_<entity>.json      normalized Oak & Stone layer (added in 1D)
 *   <dataDir>/links.json              external_record_links (added in 1D)
 *   <dataDir>/sync_runs.json          sync history (array)
 *   <dataDir>/sync_errors.json        per-record failures (array)
 *
 * Imported IDs are kept as STRINGS and used as the upsert key, so re-running an
 * import updates in place and never duplicates. Raw Imported JSON is preserved
 * untouched (the source of truth); interpreted/AI data will live separately.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');

const DIR = config.jobber.dataDir;
function ensureDir() { try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) { /* ignore */ } }
ensureDir();

function fileFor(name) { return path.join(DIR, name); }
function readJSON(file, dflt) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; } }
function writeJSON(file, obj) {
  ensureDir();
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file); // atomic replace
}
function nowISO() { return new Date().toISOString(); }

// The raw Imported object types we mirror (1:1 collections).
const RAW_COLLECTIONS = [
  'accounts', 'clients', 'properties', 'requests', 'quotes', 'jobs',
  'invoices', 'notes', 'custom_field_configs', 'team_members', 'products_services',
];

// ---- connection / tokens ----
function getConnection() { return readJSON(fileFor('connection.json'), null); }
function saveConnection(conn) { conn.updatedAt = nowISO(); writeJSON(fileFor('connection.json'), conn); return conn; }
function clearConnection() { try { fs.unlinkSync(fileFor('connection.json')); } catch (e) { /* ignore */ } }

// ---- in-flight OAuth (state + PKCE verifier) ----
function savePending(p) { writeJSON(fileFor('oauth_pending.json'), p); }
function getPending() { return readJSON(fileFor('oauth_pending.json'), null); }
function clearPending() { try { fs.unlinkSync(fileFor('oauth_pending.json')); } catch (e) { /* ignore */ } }

// ---- raw mirror (id-keyed map per collection) ----
function rawPath(coll) { return fileFor('raw_' + coll + '.json'); }
function rawLoad(coll) { var m = readJSON(rawPath(coll), null); return (m && typeof m === 'object') ? m : {}; }
function rawSave(coll, map) { writeJSON(rawPath(coll), map); }

// Upsert one raw record. `record.raw` holds the untouched Imported object.
// Returns 'created' | 'updated' | 'unchanged'.
function rawUpsert(coll, jobberId, fields) {
  if (!jobberId) return 'skipped';
  var map = rawLoad(coll);
  var existing = map[jobberId];
  var now = nowISO();
  var rec = Object.assign({}, existing || {}, fields, {
    jobberId: String(jobberId),
    source: 'jobber',
    jobberAccountId: fields.jobberAccountId || (existing && existing.jobberAccountId) || null,
    importedAt: (existing && existing.importedAt) || now,
    lastSyncedAt: now,
  });
  if (!existing) { rec.createdLocalAt = now; map[jobberId] = rec; rawSave(coll, map); return 'created'; }
  // changed? compare the raw payload (the source of truth)
  var changed = JSON.stringify(existing.raw) !== JSON.stringify(fields.raw) ||
                JSON.stringify(existing.jobberUpdatedAt) !== JSON.stringify(fields.jobberUpdatedAt);
  map[jobberId] = rec;
  rawSave(coll, map);
  return changed ? 'updated' : 'unchanged';
}
function rawGet(coll, jobberId) { return rawLoad(coll)[jobberId] || null; }
function rawList(coll) { var m = rawLoad(coll); return Object.keys(m).map(function (k) { return m[k]; }); }
function rawCount(coll) { return Object.keys(rawLoad(coll)).length; }
function counts() { var out = {}; RAW_COLLECTIONS.forEach(function (c) { out[c] = rawCount(c); }); return out; }

// ---- sync runs + errors ----
function listSyncRuns(limit) { var a = readJSON(fileFor('sync_runs.json'), []); a = Array.isArray(a) ? a : []; return limit ? a.slice(-limit).reverse() : a.slice().reverse(); }
function addSyncRun(run) { var a = readJSON(fileFor('sync_runs.json'), []); if (!Array.isArray(a)) a = []; a.push(run); writeJSON(fileFor('sync_runs.json'), a); return run; }
function updateSyncRun(id, patch) {
  var a = readJSON(fileFor('sync_runs.json'), []); if (!Array.isArray(a)) a = [];
  for (var i = 0; i < a.length; i++) { if (a[i].id === id) { a[i] = Object.assign(a[i], patch); writeJSON(fileFor('sync_runs.json'), a); return a[i]; } }
  return null;
}
function listErrors(limit) { var a = readJSON(fileFor('sync_errors.json'), []); a = Array.isArray(a) ? a : []; return limit ? a.slice(-limit).reverse() : a.slice().reverse(); }
function addError(err) {
  var a = readJSON(fileFor('sync_errors.json'), []); if (!Array.isArray(a)) a = [];
  a.push(Object.assign({ at: nowISO() }, err));
  if (a.length > 2000) a = a.slice(-2000); // cap
  writeJSON(fileFor('sync_errors.json'), a);
}

module.exports = {
  RAW_COLLECTIONS: RAW_COLLECTIONS, DIR: DIR, nowISO: nowISO,
  getConnection: getConnection, saveConnection: saveConnection, clearConnection: clearConnection,
  savePending: savePending, getPending: getPending, clearPending: clearPending,
  rawUpsert: rawUpsert, rawGet: rawGet, rawList: rawList, rawCount: rawCount, counts: counts, rawLoad: rawLoad,
  listSyncRuns: listSyncRuns, addSyncRun: addSyncRun, updateSyncRun: updateSyncRun,
  listErrors: listErrors, addError: addError,
};
