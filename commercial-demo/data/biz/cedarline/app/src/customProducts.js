'use strict';
/**
 * Custom products: flooring that is NOT in the catalog (for example matching a floor the customer already has).
 * Entered once in the app and shared by the whole team, so the next quote can pick it from a list.
 *
 *   { id, ftype, mfr, style, color, unit ('SF' | 'SY'), cost (our cost per unit), sfPerCarton,
 *     trims: [ { type ('T mold', 'Reducer', ...), name, cost (our cost per piece), len } ], by, at, updatedAt }
 *
 * File: <data root>/custom_products.json   { items: { <id>: Item } }
 */
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./ai/store');

const FILE = process.env.CUSTOM_PRODUCTS_FILE || path.join(path.dirname(config.ai.dataDir), 'custom_products.json');
const FTYPES = ['carpet', 'runrug', 'comm_carpet', 'lvt', 'lvt_tile', 'laminate', 'site_wood', 'pre_wood', 'eng_wood', 'refinish', 'tile'];

function str(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 120); }
function num(v) { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? Math.round(n * 10000) / 10000 : 0; }
function fail(code, msg) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = 400; return e; }
function load() { const d = store.readJSON(FILE, null) || {}; return { items: (d.items && typeof d.items === 'object') ? d.items : {} }; }
function save(d) { store.writeJSON(FILE, d); }

function clean(body, existing) {
  body = body || {};
  const ftype = FTYPES.indexOf(body.ftype) >= 0 ? body.ftype : '';
  if (!ftype) throw fail('ftype', 'Choose the material type.');
  const mfr = str(body.mfr, 80), style = str(body.style, 100);
  if (!mfr) throw fail('mfr', 'Enter the manufacturer.');
  if (!style) throw fail('style', 'Enter the style.');
  const unit = body.unit === 'SY' ? 'SY' : 'SF';
  const cost = num(body.cost);
  if (!(cost > 0)) throw fail('cost', 'Enter your cost per ' + unit + '.');
  const sfPerCarton = num(body.sfPerCarton);
  if (!(sfPerCarton > 0)) throw fail('carton', 'Enter the ' + unit + ' in a carton.');
  const trims = (Array.isArray(body.trims) ? body.trims : []).slice(0, 30).map(function (t) {
    t = t || {}; return { type: str(t.type, 40), name: str(t.name, 100), cost: num(t.cost), len: str(t.len, 20) };
  }).filter(function (t) { return t.type && t.cost >= 0 && (t.name || t.type); });
  return { ftype: ftype, mfr: mfr, style: style, color: str(body.color, 80), unit: unit, cost: cost, sfPerCarton: sfPerCarton, trims: trims };
}

function list() {
  const d = load();
  return Object.keys(d.items).map(function (k) { return d.items[k]; })
    .sort(function (a, b) { return (a.mfr + a.style + a.color).toLowerCase() < (b.mfr + b.style + b.color).toLowerCase() ? -1 : 1; });
}
/** Create (no id) or update (id) one product. */
function upsert(body, by) {
  const d = load(), id = str(body && body.id, 40), prev = id && d.items[id];
  if (id && !prev) throw fail('not_found', 'That product is no longer in the list.');
  const rec = Object.assign({}, prev || {}, clean(body), { updatedAt: new Date().toISOString() });
  if (!prev) { rec.id = crypto.randomBytes(8).toString('hex'); rec.by = str(by, 60); rec.at = rec.updatedAt; }
  d.items[rec.id] = rec; save(d); return rec;
}
function remove(id) {
  const d = load(); id = str(id, 40);
  if (!d.items[id]) return false;
  delete d.items[id]; save(d); return true;
}
module.exports = { list, upsert, remove, FTYPES, FILE };
