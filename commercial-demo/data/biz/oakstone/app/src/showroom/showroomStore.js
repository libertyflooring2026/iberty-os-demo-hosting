'use strict';
/**
 * Showroom Samples — the sample boards / books Oak & Stone physically has to show a client.
 * One entry per product line (brand + collection): a board usually shows every color.
 *
 *   file  = <data root>/showroom_samples.json  (shared by everyone, server side)
 *   entry = { id, manufacturer, collection, category, location, notes, active,
 *             priceKey,            // the matching price-list collection, when there is one
 *             source: 'photo'|'manual', createdAt, createdBy, updatedAt }
 *
 * Liberty AI answers product questions from THIS list by default, so it only suggests
 * what can be put in front of a client.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const store = require('../ai/store');
const priceList = require('../ai/catalog/priceList');
const sync = require('../data/syncStore');
const logger = require('../logger');
let rmMod = null;
function rmc() { if (rmMod === null) { try { rmMod = require('../rollmasterCatalog'); } catch (e) { rmMod = false; } } return rmMod || null; }
let rmClientMod = null;
function rmClient() { if (rmClientMod === null) { try { rmClientMod = require('../rollmasterClient'); } catch (e) { rmClientMod = false; } } return rmClientMod || null; }
const RM = 'rm|';                       // a link to a Catalog style (vs. a price-list collection)
function isRm(k) { return typeof k === 'string' && k.indexOf(RM) === 0; }
const STANDARD_MARGIN = 40;             // same default margin the quote builder uses

const FILE = process.env.SHOWROOM_DATA_FILE || path.join(path.dirname(config.ai.dataDir), 'showroom_samples.json');
const CATS = ['lvt', 'laminate', 'hardwood', 'tile', 'carpet', 'other'];

function str(v, n) { return (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim().slice(0, n || 120); }
function nowISO() { return new Date().toISOString(); }
function rid() { return 'sr_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); }
function fail(code, msg, status) { const e = new Error(code); e.code = code; e.friendly = msg; e.status = status || 400; return e; }
function cat(v) { const c = priceList.category(v); return c || (CATS.indexOf(str(v).toLowerCase()) >= 0 ? str(v).toLowerCase() : 'other'); }

function readAll() { const a = store.readJSON(FILE, []); return Array.isArray(a) ? a : []; }
function writeAll(a) { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); } catch (e) { /* ignore */ } store.writeJSON(FILE, a); }

// ---- matching a sample board to the price list ----
const MFR_NOISE = /\b(flooring|floors?|floor covering|home|inc|llc|co|company|mills?|carpets?|the)\b/g;
function normMfr(v) { return str(v).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(MFR_NOISE, ' ').replace(/\s+/g, ' ').trim(); }
function words(v) { return str(v).toLowerCase().replace(/[^a-z0-9#.]+/g, ' ').replace(/\.(?!\d)/g, ' ').split(' ').filter(function (w) { return w && (w.length > 1 || /\d/.test(w)); }); }
function mfrSame(a, b) { a = normMfr(a); b = normMfr(b); return !!a && !!b && (a === b || a.indexOf(b) === 0 || b.indexOf(a) === 0); }
function hits(A, B) { let n = 0; A.forEach(function (w) { if (B.some(function (x) { return x === w || (w.length > 3 && (x.indexOf(w) === 0 || w.indexOf(x) === 0)); })) n++; }); return n; }
function similarity(a, b) { const A = words(a), B = words(b); if (!A.length || !B.length) return 0; return hits(A, B) / Math.max(A.length, B.length); }
// How much of what is on the label (a) appears in the price-list name (b): 1 = every word.
function coverage(a, b) { const A = words(a), B = words(b); if (!A.length || !B.length) return 0; return hits(A, B) / A.length; }
let colCache = { at: 0, list: [] };
function collections() {
  if (Date.now() - colCache.at > 60000) colCache = { at: Date.now(), list: priceList.search({}).collections.map(function (c) { return Object.assign({ key: keyOf(c) }, c); }) };
  return colCache.list;
}
function keyOf(c) { return (str(c.manufacturer) + '|' + str(c.collection)).toLowerCase(); }

// Catalog field styles (planks, carpet — not trims), so boards that are only in the catalog can be linked too.
let rmCache = { at: 0, list: [] };
function rmStyles() {
  const R = rmc(); if (!R) return [];
  if (Date.now() - rmCache.at > 60000) {
    const list = [];
    try {
      if (R.isReady()) R.listManufacturers().forEach(function (m) {
        R.listStyles(m.manufacturer, true).forEach(function (st) {
          list.push({ key: (RM + m.manufacturer + '|' + st.style).toLowerCase(), manufacturer: m.manufacturer, collection: st.style, catseq: st.catseq, colorCount: st.colorCount });
        });
      });
    } catch (e) { logger.warn('showroom: Catalog styles unavailable', { msg: e && e.message }); }
    rmCache = { at: Date.now(), list: list };
  }
  return rmCache.list;
}
function rmStyle(key) { return rmStyles().filter(function (x) { return x.key === key; })[0] || null; }

/** Price-list collections that could be this board, best first: [{ key, manufacturer, collection, type, customerPrice, score }] */
function candidates(manufacturer, collection, category, limit) {
  const c = cat(category);
  const out = [];
  // The quote builder prices only from the catalog now; the old built-in list is used only when Catalog is unavailable.
  let rmReady = false; try { rmReady = !!(rmc() && rmc().isReady()); } catch (e) { rmReady = false; }
  (rmReady ? [] : collections()).forEach(function (pc) {
    if (manufacturer && !mfrSame(pc.manufacturer, manufacturer)) return;
    let s = similarity(collection, pc.collection);
    const ex = (pc.examples || []).join(' ');
    if (s < 0.5 && ex && similarity(collection, ex) >= 0.5) s = 0.6;              // the label shows an item code
    if (/#/.test(pc.collection) && str(collection).toUpperCase().replace(/\s+/g, '').replace(/\d+/g, '#') === pc.collection.toUpperCase()) s = 0.95;   // CHLHEM401 -> CHLHEM#
    if (c !== 'other' && priceList.CATS[c] && pc.type === priceList.CATS[c].label) s += 0.05;    // same kind of flooring
    if (s >= 0.34) out.push({ key: pc.key, manufacturer: pc.manufacturer, collection: pc.collection, type: pc.type, unit: pc.unit, customerPrice: pc.customerPrice, examples: (pc.examples || []).slice(0, 2),
      score: Math.round(s * 100) / 100, covers: coverage(collection, pc.collection) >= 0.999, exact: similarity(collection, pc.collection) >= 0.999 });
  });
  rmStyles().forEach(function (st) {
    if (manufacturer && !mfrSame(st.manufacturer, manufacturer)) return;
    const s = similarity(collection, st.collection);
    if (s >= 0.34) out.push({ key: st.key, source: 'rollmaster', manufacturer: st.manufacturer, collection: st.collection, type: 'Catalog', unit: null, customerPrice: null,
      catseq: st.catseq, colors: st.colorCount, score: Math.round(s * 100) / 100, covers: coverage(collection, st.collection) >= 0.999, exact: s >= 0.999 });
  });
  // best first; on a tie Catalog comes first (the quote builder prices from the catalog)
  return out.sort(function (a, b) { return b.score - a.score || (b.source === 'rollmaster') - (a.source === 'rollmaster'); }).slice(0, limit || 4);
}
// The one clear match, or null when there is none or two are about as good (then a person picks).
// e.g. a label that just says "In The Grain II" fits "In The Grain II 12 mil", "20 mil" and "30" equally: ask.
function clearMatch(list) {
  const a = list[0], b = list[1]; if (!a) return null;
  if (a.exact) return a;
  const full = list.filter(function (x) { return x.covers; });
  if (full.length === 1 && full[0].score >= 0.45) return full[0];   // e.g. "EPIC" on the board -> Catalog "EPIC WPC"
  if (a.score < 0.6) return null;
  if (full.length > 1) return null;
  if (b && !a.exact && b.score >= a.score - 0.05) return null;
  return a;
}
function bestKey(e) { const c = clearMatch(candidates(e.manufacturer, e.collection, e.category, 12)); return c ? c.key : null; }

// ---- CRUD ----
function list(opts) {
  opts = opts || {};
  const q = words(opts.q), c = opts.category ? cat(opts.category) : null;
  return readAll().filter(function (e) {
    if (!opts.includeInactive && e.active === false) return false;
    if (c && e.category !== c) return false;
    if (q.length) { const hay = (e.manufacturer + ' ' + e.collection + ' ' + (e.notes || '') + ' ' + (e.location || '')).toLowerCase(); if (!q.every(function (w) { return hay.indexOf(w) >= 0; })) return false; }
    return true;
  }).sort(function (a, b) { return a.manufacturer.localeCompare(b.manufacturer) || a.collection.localeCompare(b.collection); });
}
function clean(d, by) {
  const manufacturer = str(d.manufacturer, 80), collection = str(d.collection, 120);
  if (!manufacturer) throw fail('manufacturer_required', 'Enter the brand.');
  if (!collection) throw fail('collection_required', 'Enter the collection or product name.');
  const e = { manufacturer: manufacturer, collection: collection, category: cat(d.category), location: str(d.location, 60), notes: str(d.notes, 300) };
  if (d.priceKey !== undefined) e.priceKey = d.priceKey ? str(d.priceKey, 200).toLowerCase() : null;
  if (d.labelText !== undefined) {
    e.labelText = str(d.labelText, 400) || null;
    const sp = priceList.specsInName(e.labelText || '');                       // "8mm; 20 mil wear layer" on the board
    e.labelSpecs = Object.keys(sp).length ? sp : null;
  }
  return e;
}
function same(a, b) { return mfrSame(a.manufacturer, b.manufacturer) && similarity(a.collection, b.collection) >= 0.99 && similarity(b.collection, a.collection) >= 0.99; }

/** Add one or many. Entries already on the list are skipped (or switched back on). */
function add(items, by, source) {
  const arr = readAll(); const added = [], skipped = [];
  (Array.isArray(items) ? items : [items]).slice(0, 200).forEach(function (d) {
    const e = clean(d || {}, by);
    const dup = arr.filter(function (x) { return same(x, e); })[0];
    if (dup) { if (dup.active === false) { dup.active = true; dup.updatedAt = nowISO(); added.push(dup); } else skipped.push(dup); return; }
    if (e.priceKey === undefined) e.priceKey = bestKey(e);
    const rec = Object.assign({ id: rid(), active: true, source: source === 'photo' ? 'photo' : 'manual', createdAt: nowISO(), createdBy: str(by, 40) || null, updatedAt: nowISO() }, e);
    linkRm(rec);
    arr.push(rec); added.push(rec);
  });
  writeAll(arr);
  refreshPrices();
  return { added: added, skipped: skipped };
}
function update(id, patch, by) {
  const arr = readAll(); const r = arr.filter(function (x) { return x.id === id; })[0];
  if (!r) throw fail('not_found', 'That sample is not on the list.', 404);
  const merged = clean(Object.assign({}, r, patch || {}), by);
  const nameChanged = merged.manufacturer !== r.manufacturer || merged.collection !== r.collection;
  Object.assign(r, merged);
  if (patch && patch.active !== undefined) r.active = !!patch.active;
  if (nameChanged && (!patch || patch.priceKey === undefined)) r.priceKey = bestKey(r);
  linkRm(r);
  r.updatedAt = nowISO(); r.updatedBy = str(by, 40) || null;
  writeAll(arr); refreshPrices(); return r;
}
function remove(id) { const arr = readAll(); const next = arr.filter(function (x) { return x.id !== id; }); if (next.length === arr.length) return false; writeAll(next); return true; }

/** The showroom entry for a price-list collection (or null). */
function forCollection(c) {
  const k = keyOf(c);
  return list().filter(function (e) { return e.priceKey === k || (!e.priceKey && mfrSame(e.manufacturer, c.manufacturer) && similarity(e.collection, c.collection) >= 0.6); })[0] || null;
}
function count() { return list().length; }

/** Is this board out with a client right now? (from Sample Checkout) */
function outOnCheckout(e) {
  let recs = []; try { recs = sync.liveRecords('sampleCheckouts'); } catch (err) { recs = []; }
  return recs.filter(function (s) {
    return s && (s.status || 'checked_out') === 'checked_out' && !s.returnedAt && mfrSame(s.manufacturer, e.manufacturer) && similarity(s.collection, e.collection) >= 0.6;
  }).map(function (s) { return { clientName: s.clientName || null, color: s.color || null, expectedReturnAt: s.expectedReturnAt || null, checkedOutBy: s.checkedOutBy || null }; });
}
/** What this board costs and sells for: its price-list collection, or its Catalog style. */
function priceFor(e, marginPct) {
  if (!e.priceKey) return null;
  if (isRm(e.priceKey)) {
    const st = { manufacturer: (e.rmStyle && e.rmStyle.manufacturer) || e.manufacturer, collection: (e.rmStyle && e.rmStyle.collection) || e.collection };
    if (!e.rmPrice || !(e.rmPrice.cost > 0) || e.rmPrice.basis !== 'unitcost') return Object.assign(st, { source: 'Catalog', pending: true, customerPrice: null, cost: null, unit: null });
    return Object.assign(st, { source: 'Catalog', cost: e.rmPrice.cost, unit: e.rmPrice.uom || null, checkedAt: e.rmPrice.at,
      customerPrice: priceList.customerPrice(e.rmPrice.cost, marginPct || STANDARD_MARGIN) });
  }
  const c = collections().filter(function (x) { return x.key === e.priceKey; })[0];
  if (!c) return null;
  const m = marginPct || STANDARD_MARGIN, cost = c.cost;
  const cp = Array.isArray(cost) ? [priceList.customerPrice(cost[0], m), priceList.customerPrice(cost[1], m)] : priceList.customerPrice(cost, m);
  return { source: 'price list', manufacturer: c.manufacturer, collection: c.collection, customerPrice: cp, cost: cost, unit: c.unit, type: c.type };
}

// ---- Catalog prices for linked boards ----
// Same basis as the quote builder: Catalog's DEALER UNIT COST (CAT_UNITCOST, from
// catalogdetails) + the margin. (Catalog's own live price is its SELL price, so it is
// not marked up again.)
function linkRm(r) {
  if (!isRm(r.priceKey)) { delete r.rmCatseq; delete r.rmStyle; delete r.rmPrice; return; }
  const st = rmStyle(r.priceKey);
  if (st && st.catseq !== r.rmCatseq) { r.rmCatseq = st.catseq; r.rmStyle = { manufacturer: st.manufacturer, collection: st.collection }; r.rmPrice = null; }
}
const PRICE_TTL = 24 * 3600000, RETRY_MS = 10 * 60000;
const tried = {}; let pricing = false;
function fetchCost(catseq) {
  const C = rmClient(); if (!C || typeof C.catalogGet !== 'function') return Promise.resolve(null);
  return Promise.resolve(C.catalogGet('catalogdetails', { catseq: catseq })).then(function (j) {
    const d = Array.isArray(j) ? (j[0] || {}) : (j || {});
    const n = parseFloat(String(d.CAT_UNITCOST == null ? '' : d.CAT_UNITCOST).replace(/[^0-9.\-]/g, ''));
    return n > 0 ? { cost: Math.round(n * 1000) / 1000, uom: str(d.CAT_UOM, 8).toUpperCase() || null, at: nowISO(), basis: 'unitcost' } : null;
  });
}
/** Fetch / refresh Catalog prices in the background, one at a time (Catalog allows few sessions). */
function relinkToRollMaster() {
  let R = rmc(); try { if (!R || !R.isReady()) return; } catch (e) { return; }
  const arr = readAll(); let n = 0;
  arr.forEach(function (e) {
    if (isRm(e.priceKey) || e.relinkTried === e.manufacturer + '|' + e.collection) return;
    const c = clearMatch(candidates(e.manufacturer, e.collection, e.category, 12));
    e.relinkTried = e.manufacturer + '|' + e.collection;
    if (c && isRm(c.key)) { e.priceKey = c.key; linkRm(e); n++; }
  });
  writeAll(arr);
  if (n) logger.info('showroom: boards linked to the catalog', { count: n });
}
function refreshPrices() {
  const R = rmc(); if (!R || pricing) return;
  relinkToRollMaster();
  const due = readAll().filter(function (e) {
    if (!isRm(e.priceKey) || !e.rmCatseq || e.active === false) return false;
    if (tried[e.id] && Date.now() - tried[e.id] < RETRY_MS) return false;
    return !e.rmPrice || e.rmPrice.basis !== 'unitcost' || Date.now() - Date.parse(e.rmPrice.at) > PRICE_TTL;
  });
  if (!due.length) return;
  pricing = true;
  (function next(i) {
    if (i >= due.length) { pricing = false; return; }
    const e = due[i]; tried[e.id] = Date.now();
    Promise.resolve().then(function () { return fetchCost(e.rmCatseq); }).then(function (pr) {
      if (pr) { const arr = readAll(), r = arr.filter(function (x) { return x.id === e.id; })[0]; if (r && r.rmCatseq === e.rmCatseq) { r.rmPrice = pr; writeAll(arr); } }
    }).catch(function (err) { logger.warn('showroom: Catalog price failed', { catseq: e.rmCatseq, msg: err && (err.friendly || err.message) }); })
      .then(function () { next(i + 1); });
  })(0);
}

/** Showroom boards linked to the catalog, shaped like price-list results, for Liberty AI's product search. */
function rmRows(o) {
  o = o || {};
  const c = o.category ? priceList.category(o.category) : null, basis = o.priceBasis === 'cost' ? 'cost' : 'customer';
  const margin = Number(o.marginPercent) || STANDARD_MARGIN, words2 = words(o.text), mfr = str(o.manufacturer).toLowerCase();
  const min = o.minPrice != null && o.minPrice !== '' ? Number(o.minPrice) : null, max = o.maxPrice != null && o.maxPrice !== '' ? Number(o.maxPrice) : null;
  refreshPrices();
  return list({ category: c || undefined }).filter(function (e) { return isRm(e.priceKey); }).map(function (e) {
    const p = priceFor(e, margin);
    const hay = (e.manufacturer + ' ' + e.collection + ' ' + ((e.rmStyle && e.rmStyle.collection) || '')).toLowerCase();
    if (mfr && !mfrSame(e.manufacturer, mfr) && hay.indexOf(mfr) < 0) return null;
    if (words2.length && !words2.every(function (w) { return hay.indexOf(w) >= 0; })) return null;
    const price = p && !p.pending ? (basis === 'cost' ? p.cost : p.customerPrice) : null;
    if ((min != null || max != null) && price == null) return null;
    if (min != null && price < min - 0.004) return null;
    if (max != null && price > max + 0.004) return null;
    const out = showroomOut(e);
    return { manufacturer: p.manufacturer, collection: p.collection, showroomName: e.manufacturer + ' ' + e.collection, type: (priceList.CATS[e.category] || { label: 'Other' }).label,
      unit: p.unit, cost: p.cost, customerPrice: p.pending ? 'price not loaded yet' : p.customerPrice, source: 'Catalog (dealer cost + margin)', inShowroom: true,
      specsFromName: e.labelSpecs || undefined, sampleOut: out.length ? out : undefined, showroomLocation: e.location || undefined, examples: [] };
  }).filter(Boolean);
}
function showroomOut(e) { return outOnCheckout(e); }

/** The Catalog style this board is (its link, or a clear name match), or null. */
const rmKeyMemo = {};
function rmKeyFor(e) {
  if (isRm(e.priceKey)) return e.priceKey;
  const k = e.id + '|' + e.manufacturer + '|' + e.collection, m = rmKeyMemo[k];
  if (m && Date.now() - m.at < 10 * 60000) return m.key;
  const c = clearMatch(candidates(e.manufacturer, e.collection, e.category, 12).filter(function (x) { return x.source === 'rollmaster'; }));
  rmKeyMemo[k] = { at: Date.now(), key: c ? c.key : null };
  return c ? c.key : null;
}

module.exports = { rmKeyFor: rmKeyFor, rmRows: rmRows, refreshPrices: refreshPrices, isRm: isRm, rmStyles: rmStyles, clearMatch: clearMatch, outOnCheckout: outOnCheckout, priceFor: priceFor, list: list, add: add, update: update, remove: remove, candidates: candidates, forCollection: forCollection, count: count, keyOf: keyOf, FILE: FILE,
  _internal: { normMfr: normMfr, similarity: similarity, mfrSame: mfrSame } };
