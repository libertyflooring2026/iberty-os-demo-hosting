'use strict';
/**
 * Edited scripts — the team's own wording for the texts and emails that Liberty OS preloads.
 * Only a script somebody has CHANGED is stored here; every other script keeps its original wording from the app.
 *
 *   overrides: { <scriptId>: { text, subject, updatedAt, updatedBy } }
 * Resetting a script just removes its entry, so the original comes back.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const store = require('../ai/store'); // atomic readJSON/writeJSON
const fillMod = require('./fill');

const FILE = config.scriptsFile;
const MAX_TEXT = 6000, MAX_SUBJECT = 200, MAX_SCRIPTS = 300;

function ensureParent() { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); } catch (e) { /* ignore */ } }
function readAll() { ensureParent(); var d = store.readJSON(FILE, {}); return d && typeof d === 'object' && d.overrides && typeof d.overrides === 'object' ? d : { overrides: {} }; }
function writeAll(d) { ensureParent(); store.writeJSON(FILE, d); }
function validId(id) { return typeof id === 'string' && /^[a-z0-9_]{2,60}$/.test(id); }
function clip(s, n) { return String(s == null ? '' : s).replace(/\r\n?/g, '\n').slice(0, n); }

function all() { return readAll().overrides; }

/** The wording to use now: the edited text if there is one, otherwise `fallback`. */
function text(id, fallback) { var o = readAll().overrides[id]; return o && typeof o.text === 'string' && o.text.trim() ? o.text : fallback; }
function subject(id, fallback) { var o = readAll().overrides[id]; return o && typeof o.subject === 'string' && o.subject.trim() ? o.subject : fallback; }

function save(id, input, by) {
  if (!validId(id)) { var e = new Error('bad_id'); e.bad = true; throw e; }
  input = input || {};
  var t = clip(input.text, MAX_TEXT);
  if (!t.trim()) { var e2 = new Error('empty'); e2.bad = true; throw e2; }
  var d = readAll();
  if (!d.overrides[id] && Object.keys(d.overrides).length >= MAX_SCRIPTS) { var e3 = new Error('too_many'); e3.bad = true; throw e3; }
  var rec = { text: t, subject: clip(input.subject, MAX_SUBJECT).trim(), updatedAt: new Date().toISOString(), updatedBy: clip(by, 80) || null };
  d.overrides[id] = rec; writeAll(d);
  return rec;
}
function reset(id) {
  if (!validId(id)) { var e = new Error('bad_id'); e.bad = true; throw e; }
  var d = readAll(); var had = !!d.overrides[id]; delete d.overrides[id]; if (had) writeAll(d);
  return had;
}

module.exports = { all: all, text: text, subject: subject, save: save, reset: reset, fill: fillMod.fill, tokensIn: fillMod.tokensIn };
