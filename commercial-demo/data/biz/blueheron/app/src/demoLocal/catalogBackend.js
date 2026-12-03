'use strict';
/**
 * COMMERCIAL DEMO ONLY — copied into the demo copy as src/demoLocal/catalogBackend.js.
 *
 * Liberty OS as a standalone system: the catalog questions the app normally sends to an outside supplier service are
 * answered here from the business's own locally stored catalog (catalog folder: catalog.ndjson + local_details.json,
 * written by the demo seeder). Same request paths and the same answer shapes the app's code already understands, so
 * the existing pricing, labor, trim, pad, box and accessory code runs unchanged — with no network at all.
 *
 * Reads only. Writes (customers, quotes, orders to an outside system) are refused with a clear message: in the
 * standalone demo those records live in Liberty OS itself.
 */
const fs = require('fs');
const path = require('path');

let cache = null;
function dir() {
  const config = require('../config');
  return config.rollmaster.catalogDir;
}
function load() {
  const f = path.join(dir(), 'local_details.json');
  let st = null; try { st = fs.statSync(f); } catch (e) { return { productCodes: [], details: {}, items: [], byQ: {} }; }   // no catalog (the single preview copy): nothing to price from, never a crash
  if (cache && cache.mtime === st.mtimeMs) return cache;
  const d = JSON.parse(fs.readFileSync(f, 'utf8'));
  let items = [];
  try { items = fs.readFileSync(path.join(dir(), 'catalog.ndjson'), 'utf8').split('\n').filter(Boolean).map(function (l) { return JSON.parse(l); }); } catch (e) { items = []; }
  const byQ = {}; items.forEach(function (it) { byQ[it.q] = it; });
  cache = { mtime: st.mtimeMs, productCodes: d.productCodes || [], details: d.details || {}, items: items, byQ: byQ };
  return cache;
}
function rowFor(q) {
  const L = load(), it = L.byQ[q], d = L.details[q];
  if (!it || !d) return null;
  return {
    CAT_SEQUENCE: q, CAT_VENDORID: it.m, CAT_MANUFACT: it.m, CAT_STYLE: it.s, CAT_STYNUM: it.sn, CAT_COLOR: it.c, CAT_COLNUM: it.cn, CAT_PRODCODE: it.pc,
    CAT_UOM: d.uom, CAT_UNITCOST: d.cost, CAT_ROLL_COST: d.rollCost || '', CAT_FREIGHT: d.freight || 0, CAT_UNIT_PER_BOX: d.unitPerBox || 0, CAT_PRICE1: d.price,
    CAT_WIDTH: it.w || '', CAT_DROPDATE: '', CAT_DESC: d.desc || '', CAT_SIZE: d.length || '', PRICE: d.price, PRODUCT_NAME: d.desc || '', SIZE: d.length || '',
    ROLL_SY: d.rollSY || '',
  };
}
function answer(json) { return Promise.resolve({ status: 200, json: json, headers: {}, local: true }); }
function notHere(what) {
  const e = new Error('Not available in the standalone demo: ' + what);
  e.code = 'local_only'; e.friendly = 'This Liberty OS demo is standalone — ' + what + ' are kept in Liberty OS itself.';
  return Promise.reject(e);
}

/** Answers GET /api/<alias>/<endpoint>?… the way the app's catalog code expects. */
function get(pathAndQuery) {
  const u = new URL(pathAndQuery, 'http://local');
  const parts = u.pathname.split('/').filter(Boolean);   // ['api', alias, endpoint]
  const endpoint = parts[parts.length - 1];
  const p = u.searchParams, L = load();
  switch (endpoint) {
    case 'catalogdetails': case 'productpagedetails': case 'productprice': case 'catalogattributes': case 'productstock': {
      const r = rowFor(p.get('catseq') || ''); return answer(r ? [r] : []);
    }
    case 'producttypes': return answer([{ PRODTYPE: 'FLOOR', DESCRIPTION: 'FLOORING' }, { PRODTYPE: 'LABOR', DESCRIPTION: 'LABOR' }]);
    case 'productcodes': return answer(L.productCodes.map(function (c) { return { PRODCODE: c[0], DESCRIPTION: c[1], PCODE_DESC: c[1] }; }));
    case 'productstyles': case 'productstylessearch': {
      const pc = String(p.get('prodcode') || '').toUpperCase(), seen = {};
      const rows = [];
      L.items.forEach(function (it) { if (String(it.pc).toUpperCase() !== pc || seen[it.s]) return; seen[it.s] = 1; rows.push({ CAT_SEQUENCE: it.q, CAT_STYLE: it.s, CAT_VENDORID: it.m }); });
      return answer(rows);
    }
    case 'productcolors': {
      const st = p.get('prodstyle') || '';
      return answer(L.items.filter(function (it) { return it.s === st; }).map(function (it) { return { CAT_SEQUENCE: it.q, CAT_COLOR: it.c, CAT_STYLE: it.s }; }));
    }
    case 'catalogitems': return answer([]);   // the catalog is already stored locally; nothing to pull
    default: return notHere('customer, quote and order records');
  }
}
function post() { return notHere('customer and quote records'); }
function patch() { return notHere('quote records'); }

module.exports = { get, post, patch, load };
