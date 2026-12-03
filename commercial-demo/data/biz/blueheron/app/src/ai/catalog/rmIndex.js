'use strict';
/**
 * Catalog product index for Liberty AI — the catalog the quote builder now prices from.
 *
 * Built on top of the Catalog catalog cache (src/rollmasterCatalog.js, read-only use)
 * and adds the two things a product search needs that the cache does not carry:
 *
 *   1. KIND of flooring per style (LVP, laminate, hardwood, tile, carpet), from the catalog's
 *      own product-code descriptions (e.g. code 42 = "LVP/LVT - SF"), with a name-based
 *      fallback while those are not loaded yet.
 *   2. DEALER UNIT COST per style (CAT_UNITCOST from catalogdetails — the same basis the quote
 *      builder uses: customer price = cost / (1 - margin)). Looked up once per style in the
 *      background at a gentle pace (Catalog allows only a few sessions), saved to disk and
 *      refreshed weekly. Searches with a price range can also look up a few on the spot.
 *
 * Read-only: only whitelisted GET catalog endpoints are called.
 */
const fs = require('fs');
const path = require('path');
const config = require('../../config');
const store = require('../store');
const logger = require('../../logger');

let rmCat = null, rmClient = null;
function cat() { if (rmCat === null) { try { rmCat = require('../../rollmasterCatalog'); } catch (e) { rmCat = false; } } return rmCat || null; }
function client() { if (rmClient === null) { try { rmClient = require('../../rollmasterClient'); } catch (e) { rmClient = false; } } return rmClient || null; }

const DATA = path.dirname(config.ai.dataDir);
const COST_FILE = process.env.RM_COST_FILE || path.join(DATA, 'ai_rm_costs.json');
const CODES_FILE = process.env.RM_CODES_FILE || path.join(DATA, 'ai_rm_productcodes.json');
const COST_TTL = 7 * 86400000, CODES_TTL = 7 * 86400000, PACE_MS = Number(process.env.RM_COST_PACE_MS || 1200);
const STANDARD_MARGIN = 40;
const LABELS = { lvt: 'LVP / LVT', laminate: 'Laminate', hardwood: 'Hardwood', tile: 'Tile', carpet: 'Carpet' };
const ALIASES = { lvp: 'lvt', lvt: 'lvt', vinyl: 'lvt', 'luxury vinyl': 'lvt', spc: 'lvt', wpc: 'lvt', laminate: 'laminate', hardwood: 'hardwood', wood: 'hardwood',
  engineered: 'hardwood', 'engineered wood': 'hardwood', tile: 'tile', carpet: 'carpet' };

function str(v, n) { return (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim().slice(0, n || 200); }
function num(v) { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : null; }
function category(v) { return ALIASES[str(v).toLowerCase()] || null; }
function customerPrice(cost, marginPct) { const m = Math.min(Math.max(Number(marginPct) || STANDARD_MARGIN, 0), 90) / 100; return Math.round(cost / (1 - m) * 100) / 100; }

// ---- kind of flooring ----
// From a product-code description ("LVP/LVT - SF", "CARPET - SY", "LABOR", "PAD"...)
function kindFromText(t) {
  t = str(t).toUpperCase();
  if (!t) return null;
  if (/LABOR|INSTALL|FREIGHT|DELIVER|SUNDR|ADHESIVE|GLUE|TRIM|MOLD|MOULD|TRANSITION|STAIR|CUSHION|\bPAD\b|UNDERLAY|ACCESS|MISC|SERVICE|TAX|DISCOUNT|GROUT|MORTAR|THINSET/.test(t)) return 'other';
  if (/LVP|LVT|VINYL|RESILIENT|\bSPC\b|\bWPC\b|RIGID/.test(t)) return 'lvt';
  if (/LAMINATE/.test(t)) return 'laminate';
  if (/HARDWOOD|\bWOOD\b|ENGINEERED/.test(t)) return 'hardwood';
  if (/TILE|PORCELAIN|CERAMIC|STONE|MOSAIC/.test(t)) return 'tile';
  if (/CARPET|BROADLOOM|\bRUG/.test(t)) return 'carpet';
  return null;
}
// Fallback from the style name while the product codes are not loaded.
function kindFromStyle(s) {
  s = str(s).toUpperCase();
  if (/\b(SPC|WPC|LVP|LVT|VINYL|RIGID CORE)\b/.test(s)) return 'lvt';
  if (/\bLAMINATE\b/.test(s)) return 'laminate';
  if (/\b(PORCELAIN|CERAMIC|TILE)\b/.test(s)) return 'tile';
  return null;
}

let codes = { at: 0, map: {} }, codesLoading = false;
function loadCodes() {
  if (!codes.at) { const d = store.readJSON(CODES_FILE, null); if (d && d.map) codes = d; }
  if (codesLoading || (codes.at && Date.now() - codes.at < CODES_TTL)) return;
  const C = client(); if (!C) return;
  codesLoading = true;
  Promise.resolve(C.catalogGet('productcodes', { company: config.rollmaster.company })).then(function (j) {
    const rows = Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : []));
    const map = {};
    rows.forEach(function (r) {
      if (!r || typeof r !== 'object') return;
      // field names vary: take the short code-like value and the longest description-like text
      let code = null, desc = '';
      Object.keys(r).forEach(function (k) {
        const v = str(r[k]); if (!v) return;
        if (!code && /CODE|PRODCODE|PRC|^PC/i.test(k) && v.length <= 8) code = v;
        if (/DESC|NAME|TITLE/i.test(k) && v.length > desc.length) desc = v;
      });
      if (code && desc) map[code.toUpperCase()] = desc;
    });
    if (Object.keys(map).length) { codes = { at: Date.now(), map: map }; try { store.writeJSON(CODES_FILE, codes); } catch (e) { /* ignore */ } logger.info('rm product codes loaded', { count: Object.keys(map).length }); }
    else logger.warn('rm product codes: nothing usable returned', { sample: JSON.stringify(rows[0] || j || null).slice(0, 300) });
  }).catch(function (e) { logger.warn('rm product codes failed', { msg: e && (e.friendly || e.message) }); })
    .then(function () { codesLoading = false; });
}
function kindOf(pc, style) {
  const d = codes.map[str(pc).toUpperCase()];
  return (d && kindFromText(d)) || kindFromStyle(style) || (d ? 'other' : null);
}

// ---- the index: one row per field style (trims excluded) ----
let idx = { at: 0, rows: [] };
function index() {
  const R = cat(); if (!R) return [];
  loadCodes();
  if (Date.now() - idx.at < 10 * 60000 && idx.rows.length) return idx.rows;
  const rows = [];
  try {
    if (!R.isReady()) return [];
    R.listManufacturers().forEach(function (m) {
      R.listStyles(m.manufacturer, true).forEach(function (st) {
        const colors = R.listColors(m.manufacturer, st.style);
        const active = colors.filter(function (c) { return c.active; });
        if (!active.length) return;                                   // dropped from the catalog
        const rep = active[0];
        rows.push({ key: ('rm|' + m.manufacturer + '|' + st.style).toLowerCase(), manufacturer: m.manufacturer, style: st.style, catseq: rep.catseq,
          pc: rep.prodcode, colors: active.length, colorNames: active.slice(0, 6).map(function (c) { return c.color; }) });
      });
    });
  } catch (e) { logger.warn('rm index failed', { msg: e && e.message }); }
  idx = { at: Date.now(), rows: rows };
  return rows;
}
function ready() { const R = cat(); try { return !!(R && R.isReady()); } catch (e) { return false; } }

// ---- dealer unit costs ----
let costs = null;
function costMap() { if (!costs) { const d = store.readJSON(COST_FILE, null); costs = (d && d.items) ? d : { items: {} }; } return costs; }
let saveTimer = null;
function saveCosts() { if (saveTimer) return; saveTimer = setTimeout(function () { saveTimer = null; try { fs.mkdirSync(path.dirname(COST_FILE), { recursive: true }); store.writeJSON(COST_FILE, costMap()); } catch (e) { /* ignore */ } }, 2000); }
function costOf(catseq) { const c = costMap().items[catseq]; return c && c.cost > 0 ? c : null; }
function fresh(catseq) { const c = costMap().items[catseq]; return !!c && Date.now() - Date.parse(c.at) < COST_TTL; }

function fetchCost(catseq) {
  const C = client(); if (!C) return Promise.resolve(null);
  return Promise.resolve(C.catalogGet('catalogdetails', { company: config.rollmaster.company, catseq: catseq })).then(function (j) {
    const d = Array.isArray(j) ? (j[0] || {}) : (j || {});
    const n = num(d.CAT_UNITCOST);
    const rec = { cost: n > 0 ? Math.round(n * 1000) / 1000 : null, uom: str(d.CAT_UOM, 8).toUpperCase() || null, at: new Date().toISOString() };
    costMap().items[catseq] = rec; saveCosts();
    return rec.cost ? rec : null;
  });
}

// Background worker: every flooring style's cost, one request at a time, politely paced.
let worker = { running: false, done: 0, queued: 0, startedAt: null, lastError: null };
function warm() {
  if (worker.running || !ready() || process.env.RM_COST_WARM === 'off') return;
  // showroom boards first (those are what Liberty AI recommends), then everything else
  let mine = {};
  try { const sr = require('../../showroom/showroomStore'); sr.list().forEach(function (e) { const k = sr.rmKeyFor(e); if (k) mine[k] = 1; }); } catch (e) { mine = {}; }
  const todo = index().filter(function (r) { const k = kindOf(r.pc, r.style); return k !== 'other' && !fresh(r.catseq); })
    .sort(function (a, b) { return (mine[b.key] ? 1 : 0) - (mine[a.key] ? 1 : 0); }).map(function (r) { return r.catseq; });
  if (!todo.length) return;
  worker = { running: true, done: 0, queued: todo.length, startedAt: new Date().toISOString(), lastError: null };
  logger.info('rm cost warm-up started', { styles: todo.length });
  (function next(i) {
    if (i >= todo.length) { worker.running = false; logger.info('rm cost warm-up finished', { styles: todo.length }); return; }
    if (fresh(todo[i])) return next(i + 1);
    fetchCost(todo[i]).catch(function (e) { worker.lastError = (e && (e.friendly || e.message)) || 'error'; })
      .then(function () { worker.done++; setTimeout(function () { next(i + 1); }, PACE_MS); });
  })(0);
}
function startBackground() {
  const t = setTimeout(warm, 90 * 1000); if (t.unref) t.unref();     // after start-up settles (never keeps the process alive)
  setInterval(warm, 6 * 3600000).unref();                            // keep it topped up
}

/**
 * search({ category, text, manufacturer, minPrice, maxPrice, priceBasis, marginPercent, onlyKeys })
 *   -> { ready, total, rows:[{ key, manufacturer, collection, type, unit, colors, cost, customerPrice, examples }], unpriced }
 * With a price range, styles whose cost is not known yet are counted in `unpriced`
 * (up to `fetchNow` of them are looked up on the spot first).
 */
async function search(o) {
  o = o || {};
  if (!ready()) return { ready: false, total: 0, rows: [], unpriced: 0 };
  const want = category(o.category), basis = o.priceBasis === 'cost' ? 'cost' : 'customer';
  const margin = Number(o.marginPercent) || STANDARD_MARGIN;
  const words = str(o.text).toLowerCase().split(' ').filter(Boolean), mfr = str(o.manufacturer).toLowerCase();
  const min = o.minPrice != null && o.minPrice !== '' ? Number(o.minPrice) : null, max = o.maxPrice != null && o.maxPrice !== '' ? Number(o.maxPrice) : null;
  let list = index().filter(function (r) {
    const k = kindOf(r.pc, r.style);
    if (k === 'other') return false;
    if (want && k !== want) return false;
    if (o.onlyKeys && !o.onlyKeys[r.key]) return false;
    if (mfr && r.manufacturer.toLowerCase().indexOf(mfr) < 0) return false;
    const hay = (r.manufacturer + ' ' + r.style + ' ' + r.colorNames.join(' ')).toLowerCase();
    return words.every(function (w) { return hay.indexOf(w) >= 0; });
  });
  const ranged = min != null || max != null;
  if (ranged && o.fetchNow) {                                        // price a few unknown ones right away
    const missing = list.filter(function (r) { return !fresh(r.catseq); }).slice(0, o.fetchNow);
    for (let i = 0; i < missing.length; i++) { try { await fetchCost(missing[i].catseq); } catch (e) { /* skip */ } }
  }
  let unpriced = 0;
  const rows = [];
  list.forEach(function (r) {
    const c = costOf(r.catseq), k = kindOf(r.pc, r.style);
    const price = c ? (basis === 'cost' ? c.cost : customerPrice(c.cost, margin)) : null;
    if (ranged) {
      if (price == null) { unpriced++; return; }
      if (min != null && price < min - 0.004) return;
      if (max != null && price > max + 0.004) return;
    }
    rows.push({ key: r.key, manufacturer: r.manufacturer, collection: r.style, type: k ? LABELS[k] : 'Not sure (Catalog code ' + (r.pc || '?') + ')',
      unit: c && c.uom ? c.uom : null, colors: r.colors, examples: r.colorNames.slice(0, 4),
      cost: c ? c.cost : null, customerPrice: c ? customerPrice(c.cost, margin) : 'cost not loaded yet', catseq: r.catseq });
  });
  rows.sort(function (a, b) { const pa = typeof a.customerPrice === 'number' ? a.customerPrice : 1e9, pb = typeof b.customerPrice === 'number' ? b.customerPrice : 1e9; return pa - pb || a.manufacturer.localeCompare(b.manufacturer); });
  return { ready: true, total: rows.length, rows: rows, unpriced: unpriced, basis: basis, marginPercent: margin };
}

// ---- floor-type filtering for the app's product pickers ----
// kind: lvt | laminate | hardwood | tile | carpet. Returns null when we can't tell kinds
// apart yet (Catalog product codes not loaded) so the caller shows everything.
function codesLoaded() { loadCodes(); return Object.keys(codes.map).length > 0; }
function kindRows(kind) {
  kind = category(kind) || str(kind).toLowerCase();
  if (!LABELS[kind]) return null;
  const all = index();
  if (!all.length || !codesLoaded()) return null;
  return all.filter(function (r) { return kindOf(r.pc, r.style) === kind; });
}
function manufacturersFor(kind) {
  const rows = kindRows(kind); if (!rows) return null;
  const g = new Map();
  rows.forEach(function (r) {
    if (!g.has(r.manufacturer)) g.set(r.manufacturer, { manufacturer: r.manufacturer, styleCount: 0, colorCount: 0 });
    const x = g.get(r.manufacturer); x.styleCount++; x.colorCount += r.colors;
  });
  return Array.from(g.values()).sort(function (a, b) { return a.manufacturer.localeCompare(b.manufacturer); });
}
function stylesFor(kind, manufacturer) {
  const rows = kindRows(kind); if (!rows) return null;
  const mf = str(manufacturer).toLowerCase();
  return rows.filter(function (r) { return r.manufacturer.toLowerCase() === mf; })
    .map(function (r) { return { style: r.style, colorCount: r.colors, catseq: r.catseq }; })
    .sort(function (a, b) { return a.style.localeCompare(b.style); });
}

// Style-or-color search limited to one kind of flooring (when kinds are known).
function allowedKeys(kind) {
  const rows = kindRows(kind); if (!rows) return null;
  const set = new Set(); rows.forEach(function (r) { set.add((r.manufacturer + '|' + r.style).toLowerCase()); });
  return set;
}

function status() {
  const all = index(), m = costMap().items;
  const floor = all.filter(function (r) { return kindOf(r.pc, r.style) !== 'other'; });
  return { ready: ready(), styles: all.length, flooringStyles: floor.length, priced: floor.filter(function (r) { return costOf(r.catseq); }).length,
    productCodesLoaded: Object.keys(codes.map).length, warmUp: worker };
}

module.exports = { allowedKeys: allowedKeys, manufacturersFor: manufacturersFor, stylesFor: stylesFor, search: search, index: index, ready: ready, kindOf: kindOf, kindFromText: kindFromText, costOf: costOf, fetchCost: fetchCost,
  customerPrice: customerPrice, category: category, warm: warm, startBackground: startBackground, status: status, LABELS: LABELS,
  _reset: function () { idx = { at: 0, rows: [] }; costs = null; codes = { at: 0, map: {} }; } };
