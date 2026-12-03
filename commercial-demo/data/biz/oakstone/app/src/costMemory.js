'use strict';
/**
 * Last dealer cost Catalog gave us for each color (catseq), kept on the persistent disk.
 * Used only when Catalog can't answer right now, and always shown as "last known, from <date>".
 */
const path = require('path');
const config = require('./config');
const store = require('./ai/store');

const FILE = process.env.COST_MEMORY_FILE || path.join(path.dirname(config.ai.dataDir), 'rm_cost_memory.json');
const MAX = 5000;
let mem = null;
function load() { if (!mem) { mem = store.readJSON(FILE, null) || {}; } return mem; }

function remember(catseq, c) {
  if (!catseq || !c || !(Number(c.unitCost) > 0)) return;
  const m = load(), k = String(catseq);
  const prev = m[k];
  const day = new Date().toISOString().slice(0, 10);
  if (prev && prev.unitCost === c.unitCost && prev.uom === (c.uom || null) && String(prev.at || '').slice(0, 10) === day) return;
  m[k] = { unitCost: Number(c.unitCost), uom: c.uom || null, rollCost: c.rollCost == null ? null : c.rollCost, at: new Date().toISOString() };
  const keys = Object.keys(m);
  if (keys.length > MAX) keys.sort(function (a, b) { return String(m[a].at).localeCompare(String(m[b].at)); }).slice(0, keys.length - MAX).forEach(function (x) { delete m[x]; });
  try { store.writeJSON(FILE, m); } catch (e) { /* best effort */ }
}
function recall(catseq) { const r = load()[String(catseq)]; return r ? Object.assign({}, r) : null; }
function _reset() { mem = null; }
module.exports = { remember, recall, _reset, FILE };
