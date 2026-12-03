'use strict';
/**
 * Oak & Stone's product price list — the SAME list the quote builder uses.
 *
 * The list lives in the app (public/index.html, the `__M["Manufacturer"] = {...}` lines)
 * so there is one copy to keep up to date. This module reads those lines straight out of
 * that file (in a sandbox, data only) whenever the file changes, so Liberty AI always
 * searches exactly what the quote builder prices from.
 *
 *   __M[manufacturer][category] = [[name, code, cost], ...]
 *   category: carpet (cost per SY) | lvt | laminate | hardwood | tile (cost per SF)
 *
 * Customer price = cost / (1 - margin), the app's own formula (toR), standard margin 40%.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const logger = require('../../logger');

const APP_FILE = process.env.LIBERTY_APP_FILE || path.join(__dirname, '..', '..', '..', 'public', 'index.html');
const STANDARD_MARGIN = 40;
const CATS = {
  lvt: { label: 'LVP / LVT', unit: 'SF' }, laminate: { label: 'Laminate', unit: 'SF' }, hardwood: { label: 'Hardwood', unit: 'SF' },
  tile: { label: 'Tile', unit: 'SF' }, carpet: { label: 'Carpet', unit: 'SY' },
};
const ALIASES = { lvp: 'lvt', vinyl: 'lvt', 'luxury vinyl': 'lvt', spc: 'lvt', wpc: 'lvt', laminate: 'laminate', hardwood: 'hardwood', wood: 'hardwood',
  engineered: 'hardwood', 'engineered wood': 'hardwood', tile: 'tile', carpet: 'carpet', lvt: 'lvt' };

let cache = { mtime: 0, items: [] };

function str(v) { return (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim(); }
function category(v) { const k = str(v).toLowerCase(); return ALIASES[k] || (CATS[k] ? k : null); }

// Rows that are clearly not a floor covering (patch, adhesive, "Item #" headers...).
const JUNK = /\b(patch|adhesive|glue|primer|underlayment|item #|trowel|caulk|sealer|cleaner)\b/i;

function load() {
  let st; try { st = fs.statSync(APP_FILE); } catch (e) { return cache.items; }
  if (st.mtimeMs === cache.mtime) return cache.items;
  const items = [];
  try {
    const lines = fs.readFileSync(APP_FILE, 'utf8').split('\n').filter(function (l) { return /^__M\["/.test(l); });
    const ctx = vm.createContext({ __M: {} });
    lines.forEach(function (l) { try { vm.runInContext(l, ctx, { timeout: 2000 }); } catch (e) { /* skip a bad line */ } });
    const M = ctx.__M;
    Object.keys(M).forEach(function (mfr) {
      Object.keys(M[mfr] || {}).forEach(function (cat) {
        if (!CATS[cat] || !Array.isArray(M[mfr][cat])) return;
        M[mfr][cat].forEach(function (row) {
          if (!Array.isArray(row)) return;
          const name = str(row[0]), code = str(row[1]), cost = Number(row[2]);
          if (!name || !(cost > 0) || JUNK.test(name)) return;
          items.push({ manufacturer: str(mfr), category: cat, name: name, code: code, cost: cost });
        });
      });
    });
    cache = { mtime: st.mtimeMs, items: items };
    logger.info('price list loaded', { items: items.length });
  } catch (e) { logger.warn('price list could not be read', { msg: e && e.message }); }
  return cache.items;
}

/**
 * The collection a row belongs to. Colors of one collection share their specs, so specs
 * are looked up once per collection:
 *   "VersaCore Pure Edge — Baha Bay"  -> "VersaCore Pure Edge"
 *   "CHLHEM401" (a bare item code)     -> "CHLHEM#" (the same code with the color digits blanked)
 */
function collectionOf(it) {
  const n = it.name;
  if (n.indexOf(' — ') > 0) return n.split(' — ')[0].trim();
  // A bare item code (name === code, e.g. CHLHEM401, CHL3474BL, PTL04): colors differ only in the digits.
  if (n === it.code && /^[A-Z]{2,}[A-Z0-9]*\d[A-Z0-9]*$/.test(n)) return n.replace(/\d+/g, '#');
  return n;
}
function customerPrice(cost, marginPct) { const m = Math.min(Math.max(Number(marginPct) || STANDARD_MARGIN, 0), 90) / 100; return Math.round(cost / (1 - m) * 100) / 100; }

// Specs that are written into a product's own name ("6.5Mm", "20 mil").
function specsInName(name) {
  const out = {};
  const mm = String(name).match(/(\d+(?:\.\d+)?)\s*mm\b/i); if (mm) out.thicknessMm = Number(mm[1]);
  const mil = String(name).match(/(\d+(?:\.\d+)?)\s*mil\b/i); if (mil) out.wearLayerMil = Number(mil[1]);
  return out;
}

/** Search the price list. Returns collections (colors grouped), cheapest first. */
function search(opts) {
  opts = opts || {};
  const cat = category(opts.category);
  const basis = opts.priceBasis === 'cost' ? 'cost' : 'customer';
  const margin = Number(opts.marginPercent) || STANDARD_MARGIN;
  const words = str(opts.text).toLowerCase().split(' ').filter(Boolean);
  const mfr = str(opts.manufacturer).toLowerCase();
  const min = opts.minPrice != null && opts.minPrice !== '' ? Number(opts.minPrice) : null;
  const max = opts.maxPrice != null && opts.maxPrice !== '' ? Number(opts.maxPrice) : null;
  const groups = {};
  load().forEach(function (it) {
    if (cat && it.category !== cat) return;
    if (mfr && it.manufacturer.toLowerCase().indexOf(mfr) < 0) return;
    const hay = (it.manufacturer + ' ' + it.name + ' ' + it.code).toLowerCase();
    if (words.length && !words.every(function (w) { return hay.indexOf(w) >= 0; })) return;
    const price = basis === 'cost' ? it.cost : customerPrice(it.cost, margin);
    if (min != null && price < min - 0.004) return;
    if (max != null && price > max + 0.004) return;
    const col = collectionOf(it), key = it.manufacturer + '|' + it.category + '|' + col;
    const g = groups[key] || (groups[key] = { manufacturer: it.manufacturer, category: it.category, collection: col, items: [] });
    g.items.push(it);
  });
  const list = Object.keys(groups).map(function (k) {
    const g = groups[k], costs = g.items.map(function (i) { return i.cost; });
    const lo = Math.min.apply(null, costs), hi = Math.max.apply(null, costs);
    const named = {}; g.items.forEach(function (i) { Object.assign(named, specsInName(i.name)); });
    return {
      manufacturer: g.manufacturer, collection: g.collection, type: CATS[g.category].label, unit: CATS[g.category].unit,
      colorsOrItems: g.items.length,
      examples: g.items.slice(0, 4).map(function (i) { return i.name === i.code ? i.code : i.name + (i.code && i.code !== i.name ? ' (' + i.code + ')' : ''); }),
      cost: lo === hi ? lo : [lo, hi],
      customerPrice: lo === hi ? customerPrice(lo, margin) : [customerPrice(lo, margin), customerPrice(hi, margin)],
      specsFromName: Object.keys(named).length ? named : undefined,
      sortPrice: lo,
    };
  }).sort(function (a, b) { return a.sortPrice - b.sortPrice || a.manufacturer.localeCompare(b.manufacturer); });
  list.forEach(function (x) { delete x.sortPrice; });
  return { basis: basis, marginPercent: margin, category: cat ? CATS[cat].label : 'all', total: list.length, collections: list };
}

module.exports = { load: load, search: search, collectionOf: collectionOf, customerPrice: customerPrice, category: category, specsInName: specsInName, STANDARD_MARGIN: STANDARD_MARGIN, CATS: CATS };
