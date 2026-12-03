'use strict';
/**
 * Carpet pad upgrades offered on the customer's quote link.
 *
 * Company-wide, set by an admin in Home → ⚙ Settings. Stored on the persistent disk:
 *   { message, stdName, pads: [{ catseq, style, label }], updatedAt, updatedBy }
 *
 * The app prices each upgrade from the pad's live Catalog cost at the job margin when the quote is
 * sent, and sends the customer only retail numbers. Nothing here holds a cost.
 */
const path = require('path');
const config = require('./config');
const store = require('./ai/store');

const FILE = process.env.PAD_UPGRADES_FILE || path.join(path.dirname(config.ai.dataDir), 'pad_upgrades.json');
const DEFAULT_MESSAGE = 'Our standard pad is considered a premium pad, and it is already included in your price. '
  + 'If you would like even more comfort underfoot, pad upgrades are available. Choose one below to see the cost.';
const DEFAULT_STD_NAME = 'Standard 8lb Pad w/ Moisture Barrier';
const OLD_DEFAULT_NAMES = ['standard premium pad', 'liberty standard premium pad'];   // earlier defaults: show the current one instead
const MAX_PADS = 8;

function str(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200); }

function get() {
  const d = store.readJSON(FILE, null) || {};
  return {
    message: str(d.message, 600) || DEFAULT_MESSAGE,
    stdName: (OLD_DEFAULT_NAMES.indexOf(str(d.stdName, 80).toLowerCase()) >= 0 ? '' : str(d.stdName, 80)) || DEFAULT_STD_NAME,
    pads: clean(d.pads),
    updatedAt: d.updatedAt || null, updatedBy: d.updatedBy || null,
  };
}

function clean(list) {
  const seen = {};
  return (Array.isArray(list) ? list : []).map(function (p) {
    return { catseq: str(p && p.catseq, 60), style: str(p && p.style, 200), label: str(p && p.label, 80) };
  }).filter(function (p) {
    if (!p.catseq || seen[p.catseq]) return false;
    seen[p.catseq] = 1; if (!p.label) p.label = p.style || 'Pad upgrade';
    return true;
  }).slice(0, MAX_PADS);
}

function fail(code, msg, status) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = status || 400; return e; }

/** me = the signed-in employee (team.verify). Admins only. */
function save(me, body) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  if (me.role !== 'admin') throw fail('admin_only', 'Only an admin can change the pad upgrades.', 403);
  body = body || {};
  if (Array.isArray(body.pads) && body.pads.length > MAX_PADS) throw fail('too_many', 'Pick up to ' + MAX_PADS + ' upgrade pads.');
  const out = {
    message: str(body.message, 600) || DEFAULT_MESSAGE,
    stdName: str(body.stdName, 80) || DEFAULT_STD_NAME,
    pads: clean(body.pads),
    updatedAt: new Date().toISOString(), updatedBy: me.name || null,
  };
  store.writeJSON(FILE, out);
  return get();
}

module.exports = { get: get, save: save, DEFAULT_MESSAGE: DEFAULT_MESSAGE, DEFAULT_STD_NAME: DEFAULT_STD_NAME, MAX_PADS: MAX_PADS };
