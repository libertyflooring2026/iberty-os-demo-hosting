'use strict';
/**
 * "Done" marks on the Home follow-up list. The list itself is worked out from the shared records every time, so a task
 * only goes away when what it points at changes — or when the person taps Done. A Done mark is kept per person:
 *   { <employeeId>: { <taskKey>: { at, until, by, restore? } } }
 * `until` is the last day the task stays hidden ('' = until the thing it is about changes, e.g. the quote gets viewed again).
 * Marks older than 120 days are dropped.
 */
const path = require('path');
const config = require('../config');
const store = require('../ai/store');

const FILE = process.env.HOME_TASKS_FILE || path.join(path.dirname(config.ai.dataDir), 'home_tasks_done.json');
function load() { const d = store.readJSON(FILE, null); return (d && typeof d === 'object' && d.marks && typeof d.marks === 'object') ? d : { marks: {} }; }

function addDays(ymd, n) { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

/** { key: until } for one person. */
function forEmployee(id) { const m = load().marks[id] || {}; const out = {}; Object.keys(m).forEach(function (k) { out[k] = m[k]; }); return out; }
/** true while the mark still hides the task. */
function hides(mark, today) { if (!mark) return false; if (!mark.until) return true; return mark.until >= today; }

function mark(id, key, o) {
  o = o || {}; const d = load(), cut = addDays(o.today, -120);
  const m = d.marks[id] = d.marks[id] || {};
  Object.keys(m).forEach(function (k) { if ((m[k].at || '').slice(0, 10) < cut) delete m[k]; });
  const days = Math.max(0, Math.min(60, Math.floor(Number(o.days) || 0)));
  m[key] = { at: new Date().toISOString(), until: days ? addDays(o.today, days - 1) : '', by: o.by || '' };
  if (o.restore) m[key].restore = o.restore;
  if (o.action) m[key].action = String(o.action).slice(0, 600);   // what was done and how it went (also on the client's notes)
  if (o.result) m[key].result = String(o.result).slice(0, 600);
  if (o.title) m[key].title = String(o.title).slice(0, 200);
  if (o.clientId) m[key].clientId = o.clientId;
  store.writeJSON(FILE, d); return m[key];
}
function unmark(id, key) { const d = load(), m = d.marks[id]; if (!m || !m[key]) return null; const was = m[key]; delete m[key]; store.writeJSON(FILE, d); return was; }

module.exports = { forEmployee: forEmployee, hides: hides, mark: mark, unmark: unmark, addDays: addDays };
