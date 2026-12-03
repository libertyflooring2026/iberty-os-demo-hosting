'use strict';
/**
 * Trim piece lengths the team has typed ("CAPTIVA STAIR TREAD" = 94"), remembered for everyone so each product is typed once.
 * Catalog does not carry a length for these pieces, so this is where a length comes from.
 *   { lengths: { "<TRIM NAME>": { len, by, at } } }
 */
const path = require('path');
const config = require('./config');
const store = require('./ai/store');

const FILE = process.env.TRIM_LENGTHS_FILE || path.join(path.dirname(config.ai.dataDir), 'trim_lengths.json');

function keyOf(name) { return String(name == null ? '' : name).replace(/\s+/g, ' ').trim().toUpperCase().slice(0, 120); }
function load() { const d = store.readJSON(FILE, null) || {}; return { lengths: (d.lengths && typeof d.lengths === 'object') ? d.lengths : {} }; }

/** { "CAPTIVA STAIR TREAD": '94"' ... } */
function all() { const d = load(), out = {}; Object.keys(d.lengths).forEach(function (k) { if (d.lengths[k] && d.lengths[k].len) out[k] = d.lengths[k].len; }); return out; }

/** Remember (or, with an empty length, forget) the length of one trim product. */
function set(me, name, len) {
  const k = keyOf(name); if (!k) { const e = new Error('Which trim piece?'); e.code = 'bad_request'; e.friendly = 'Which trim piece?'; e.status = 400; throw e; }
  const l = String(len == null ? '' : len).replace(/\s+/g, ' ').trim().slice(0, 20);
  const d = load();
  if (l) d.lengths[k] = { len: l, by: (me && me.name) || '', at: new Date().toISOString() }; else delete d.lengths[k];
  store.writeJSON(FILE, d);
  return { key: k, len: l };
}

module.exports = { all, set, keyOf, FILE };
