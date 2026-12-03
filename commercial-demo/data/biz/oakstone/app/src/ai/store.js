'use strict';
/**
 * Tiny file-backed JSON store (zero dependencies).
 * Everything Liberty AI persists — the document registry, per-document chunks,
 * question logs, feedback — lives as plain files under config.ai.dataDir.
 * Writes are atomic (write temp + rename) so a crash can't corrupt the registry.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');

const DATA = config.ai.dataDir;
const CHUNK_DIR = path.join(DATA, 'chunks');
const FILES_DIR = path.join(DATA, 'files');   // stored original PDFs (internal, never served raw)
const LOG_DIR = path.join(DATA, 'logs');

function ensureDirs() {
  [DATA, CHUNK_DIR, FILES_DIR, LOG_DIR].forEach(function (d) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (e) { /* ignore */ }
  });
}
ensureDirs();

// ---- Unreadable files (data integrity foundation) ----
// A file that EXISTS but cannot be parsed is not the same as a missing file. Callers of readJSON get their default
// back exactly as before (nothing that works today changes), but the damaged file is first copied aside as
// <file>.unreadable-<time> so the next save can never destroy the only copy, and the event is recorded so the
// Data Health report shows it. readJSONGuarded refuses instead: use it where "start empty" would lose real records.
const INCIDENTS = [];
const seenBad = {};
function damaged(file, e) {
  let st = null; try { st = fs.statSync(file); } catch (e2) { return null; }   // missing: not damage
  if (!st.isFile()) return null;
  const key = file + '|' + st.size + '|' + st.mtimeMs;
  let kept = null;
  if (!seenBad[key]) {
    seenBad[key] = true;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    try { kept = file + '.unreadable-' + stamp; fs.copyFileSync(file, kept); } catch (e3) { kept = null; }
    INCIDENTS.unshift({ at: new Date().toISOString(), file: path.basename(file), dir: path.dirname(file), bytes: st.size, keptAs: kept ? path.basename(kept) : null, error: String((e && e.message) || e).slice(0, 160) });
    if (INCIDENTS.length > 50) INCIDENTS.length = 50;
    try { console.error('[data-integrity] unreadable data file', path.basename(file), st.size + ' bytes', kept ? 'kept as ' + path.basename(kept) : 'COPY FAILED'); } catch (e4) { /* ignore */ }
  }
  return { bytes: st.size };
}
function readJSON(file, dflt) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (!(e && e.code === 'ENOENT')) damaged(file, e); return dflt; }
}
/** Like readJSON, but a file that exists and cannot be read THROWS (code 'data_unreadable') instead of returning the default. */
function readJSONGuarded(file, dflt) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e && e.code === 'ENOENT') return dflt; damaged(file, e); throw unreadable(file); }
  try { return JSON.parse(text); } catch (e) { damaged(file, e); throw unreadable(file); }
}
function unreadable(file) {
  const err = new Error('A saved data file (' + path.basename(file) + ') could not be read. Nothing was changed, and a copy was kept. Restore it from the latest backup.');
  err.code = 'data_unreadable'; err.friendly = err.message; err.status = 503; return err;
}
function incidents() { return INCIDENTS.slice(); }
function writeJSON(file, obj) {
  ensureDirs();
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  // flush the new copy to disk BEFORE it replaces the old one, so a power cut can't leave an empty or half file
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, JSON.stringify(obj, null, 2)); try { fs.fsyncSync(fd); } catch (e) { /* not supported everywhere */ } } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file); // atomic replace on same filesystem
}
function appendJSONL(file, obj) {
  ensureDirs();
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}
function readJSONL(file, limit) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\n/).filter(Boolean);
    const slice = limit ? lines.slice(-limit) : lines;
    return slice.map(function (l) { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
  } catch (e) { return []; }
}

module.exports = {
  DATA: DATA,
  paths: {
    registry: path.join(DATA, 'documents.json'),
    chunksFor: function (docId) { return path.join(CHUNK_DIR, docId + '.json'); },
    fileFor: function (docId, ext) { return path.join(FILES_DIR, docId + (ext || '.pdf')); },
    questionLog: path.join(LOG_DIR, 'questions.jsonl'),
    feedbackLog: path.join(LOG_DIR, 'feedback.jsonl'),
  },
  readJSON: readJSON,
  readJSONGuarded: readJSONGuarded,
  incidents: incidents,
  writeJSON: writeJSON,
  appendJSONL: appendJSONL,
  readJSONL: readJSONL,
  ensureDirs: ensureDirs,
};
