'use strict';
/**
 * Adhesives that go with glued-down flooring.
 *
 * The app decides WHICH kind of adhesive a room needs (kind) and how much floor it covers; this module
 * decides WHICH Catalog product to use and what it costs.
 *
 *   kinds:  wood_glue    glue-down hardwood / engineered
 *           lvp_glue     glue-down LVP / LVT (and laminate)
 *           carpet_glue  glue-down carpet (broadloom, commercial)
 *           carpet_tile  carpet tile
 *           eng_glue     glue-down engineered hardwood (any brand): Mohawk Timberstrong 4 gal, 130 SF per pail
 *           comm_carpet_glue  commercial carpet tile (always glued down): Mohawk A700 commercial carpet adhesive, 800 SF per bucket
 *           cove_base    commercial carpet's optional cove base: Fishman, 100 LF per roll
 *           cove_glue    cove base glue: 2 per 100 LF (coverage 50 LF each)
 *           wood_felt    felt paper under nail-down hardwood / engineered: Northgate, 450 SF per roll, whole rolls
 *
 * Product choice for a room of manufacturer M and kind K, first match wins:
 *   1. a rule set for manufacturer M + kind K          (Settings -> Adhesives)
 *   2. an adhesive from the SAME manufacturer found in the Catalog catalog whose name fits kind K
 *      (turn off with autoMatch=false)
 *   3. the default rule for kind K (manufacturer left blank)
 *   4. nothing  -> the app shows "adhesive needed" and adds no charge
 *
 * Coverage (SF per pail/gallon) comes from the rule, else the kind's default. The starting defaults below are
 * typical-trowel ESTIMATES and are flagged as such until someone saves their own number.
 *
 * File: <data root>/adhesives.json (shared by the whole team).
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const rmCatalog = require('./rollmasterCatalog');
const store = require('./ai/store');
const costMemory = require('./costMemory');

const FILE = process.env.ADHESIVES_FILE || path.join(path.dirname(config.ai.dataDir), 'adhesives.json');

const KINDS = {
  wood_glue:   { label: 'Glue-down hardwood / engineered', defaultSF: 160, unit: 'pail',
                 want: /wood|hardwood|engineer|urethane|parquet/i, not: /carpet|lvt|lvp|vinyl|tile|laminate/i },
  lvp_glue:    { label: 'Glue-down LVP / LVT',             defaultSF: 600, unit: 'pail',
                 want: /lvt|lvp|vinyl|luxury|plank|resilient|pressure|multi/i, not: /carpet|wood|tile|ceramic/i },
  carpet_glue: { label: 'Glue-down carpet',                defaultSF: 800, unit: 'pail',
                 want: /carpet|broadloom|cushion|double/i, not: /tile|modular|wood|lvt|lvp|vinyl/i },
  eng_glue:    { label: 'Engineered hardwood glue (4 gal pail)', defaultSF: 130, unit: 'pail', confirmed: true,
                 want: /timberstrong|wood|engineer/i, not: /carpet|lvt|lvp|vinyl|laminate/i },
  carpet_tile: { label: 'Carpet tile',                     defaultSF: 1000, unit: 'pail',
                 want: /carpet.*tile|tile.*carpet|modular|releas|pressure/i, not: /ceramic|porcelain|stone|wood/i },
  comm_carpet_glue: { label: 'Commercial carpet tile adhesive', defaultSF: 800, unit: 'bucket', confirmed: true,
                 want: /a700|carpet/i, not: /wood|lvt|lvp|vinyl|laminate/i },
  cove_base:   { label: 'Cove base (100 LF roll)', defaultSF: 100, unit: 'roll', measure: 'LF', confirmed: true,
                 want: /cove/i, not: /glue|adhesive/i },
  wood_felt:   { label: 'Felt paper, nail-down hardwood (450 SF roll)', defaultSF: 450, unit: 'roll', confirmed: true,
                 want: /felt/i, not: /pad|cushion|carpet/i },
  cove_glue:   { label: 'Cove base glue (2 per 100 LF)',   defaultSF: 50, unit: 'each', measure: 'LF', confirmed: true,
                 want: /cove.*(glue|adhesive)/i, not: /wood|lvt|lvp/i },
};
const ADHESIVE_RE = /adhesive|glue|\bcement\b|mastic|urethane/i;

function str(v) { return (v == null ? '' : String(v)).trim(); }
function num(v) { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : 0; }

function defaults() {
  const coverage = {};
  Object.keys(KINDS).forEach(function (k) { coverage[k] = { sf: KINDS[k].defaultSF, unit: KINDS[k].unit, confirmed: !!KINDS[k].confirmed }; });
  return { autoMatch: true, coverage: coverage, rules: [] };
}

/** The saved settings, topped up with any default that is missing. */
function get() {
  const d = defaults();
  const s = store.readJSON(FILE, null);
  if (s && typeof s === 'object') {
    if (s.autoMatch === false) d.autoMatch = false;
    Object.keys(KINDS).forEach(function (k) {
      const c = s.coverage && s.coverage[k];
      if (c && num(c.sf) > 0) d.coverage[k] = { sf: num(c.sf), unit: str(c.unit) || KINDS[k].unit, confirmed: c.confirmed !== false };
    });
    if (Array.isArray(s.rules)) d.rules = s.rules.filter(function (r) { return r && KINDS[r.kind]; });
  }
  return d;
}

function save(body) {
  body = body || {};
  const d = defaults();
  d.autoMatch = body.autoMatch !== false;
  Object.keys(KINDS).forEach(function (k) {
    const c = body.coverage && body.coverage[k];
    if (c && num(c.sf) > 0) d.coverage[k] = { sf: Math.round(num(c.sf) * 100) / 100, unit: str(c.unit).slice(0, 20) || KINDS[k].unit, confirmed: true };
  });
  d.rules = (Array.isArray(body.rules) ? body.rules : []).filter(function (r) { return r && KINDS[r.kind]; }).slice(0, 200).map(function (r, i) {
    return {
      id: str(r.id).slice(0, 40) || ('r' + Date.now().toString(36) + i),
      kind: r.kind,
      mfr: str(r.mfr).slice(0, 80),
      catseq: str(r.catseq).slice(0, 20),
      name: str(r.name).slice(0, 160),
      manufacturer: str(r.manufacturer).slice(0, 80),
      coverageSF: num(r.coverageSF) > 0 ? Math.round(num(r.coverageSF) * 100) / 100 : 0,
    };
  });
  store.writeJSON(FILE, d);
  return d;
}

// "Mohawk", "MOHAWK INDUSTRIES", "Mohawk Adhesives" all count as the same manufacturer.
function mfrKey(m) {
  return String(m || '').toLowerCase().replace(/\b(industries|industry|flooring|floors|floor|group|adhesives?|inc|llc|co|corp|the)\b/g, ' ').replace(/[^a-z0-9]+/g, '');
}
function sameMfr(a, b) {
  const x = mfrKey(a), y = mfrKey(b);
  if (!x || !y) return false;
  return x === y || (x.length >= 4 && y.indexOf(x) === 0) || (y.length >= 4 && x.indexOf(y) === 0);
}

let CAND = { at: 0, list: null };
/** Adhesive-looking products in the Catalog catalog (not labor). Remembered for 10 minutes. */
function catalogAdhesives() {
  if (CAND.list && Date.now() - CAND.at < 10 * 60 * 1000) return CAND.list;
  let list = [];
  try { list = rmCatalog.findProducts(ADHESIVE_RE, 600); } catch (e) { list = []; }
  CAND = { at: Date.now(), list: list };
  return list;
}
function resetCache() { CAND = { at: 0, list: null }; COST = {}; }

function fitsKind(kind, text) {
  const k = KINDS[kind]; if (!k) return false;
  return k.want.test(text) && !k.not.test(text);
}

function pickCatalog(kind, mfr) {
  const hits = catalogAdhesives().filter(function (c) {
    return sameMfr(c.manufacturer, mfr) && fitsKind(kind, c.style + ' ' + (c.color || ''));
  });
  hits.sort(function (a, b) { return ((b.active ? 1 : 0) - (a.active ? 1 : 0)) || (String(a.style).length - String(b.style).length); });
  return hits[0] || null;
}

// The built-in product for engineered hardwood: Mohawk's Timberstrong adhesive (4 gal pail), found in the live
// Catalog catalog by name so nobody has to look up a catalog number. Null when the catalog has none.
function builtInEng() {
  let it = null;
  try { it = rmCatalog.findVendorItem(/mohawk/i, /timberstrong/i) || rmCatalog.findVendorItem(/./, /timberstrong/i); } catch (e) { it = null; }
  return it || null;
}
// Commercial carpet tile: Mohawk's A700 Commercial Carpet / VP adhesive (4 gal bucket, 800 SF spread).
function builtInCommCarpet() {
  let it = null;
  try { it = rmCatalog.findVendorItem(/mohawk/i, /a700/i) || rmCatalog.findVendorItem(/./, /a700/i); } catch (e) { it = null; }
  return it || null;
}
// Cove base (Fishman's 100 ft roll). Prefers the black 6 inch roll, the one stocked; never the glue.
function builtInCoveBase() {
  let it = null;
  const base = /cove(?!.*(glue|adhesive))/i;
  try { it = rmCatalog.findVendorItem(/fishman/i, base, /black/i) || rmCatalog.findVendorItem(/fishman/i, base) || rmCatalog.findVendorItem(/./, base, /black/i); } catch (e) { it = null; }
  return it || null;
}
// Cove base glue ("2 PER 100LF"), Fishman's if it is theirs, else whoever carries it.
function builtInCoveGlue() {
  let it = null;
  const glue = /cove.*(glue|adhesive)/i;
  try { it = rmCatalog.findVendorItem(/fishman/i, glue) || rmCatalog.findVendorItem(/./, glue); } catch (e) { it = null; }
  return it || null;
}
// Felt paper for nail-down hardwood: Northgate's felt (450 SF roll); any vendor's felt paper if Northgate has none in the catalog. Never a felt carpet pad.
function builtInFelt() {
  let it = null;
  const felt = /^(?!.*(pad|cushion|carpet)).*felt/i;
  try { it = rmCatalog.findVendorItem(/knight/i, felt) || rmCatalog.findVendorItem(/./, felt, /paper|roll|15|30|#|lb|asphalt|rosin/i); } catch (e) { it = null; }
  return it || null;
}
// Kinds that always use one specific catalog product (whatever the room's manufacturer): a saved rule wins, else the built-in.
const BUILTIN = { wood_felt: builtInFelt, eng_glue: builtInEng, comm_carpet_glue: builtInCommCarpet, cove_base: builtInCoveBase, cove_glue: builtInCoveGlue };

/** Which product + coverage for one need { kind, mfr }. Returns null when nothing is set up. */
function choose(data, need) {
  const kind = need.kind, mfr = str(need.mfr);
  if (!KINDS[kind]) return null;
  const cov = data.coverage[kind];
  const out = function (o) { return Object.assign({ kind: kind, mfr: mfr, coverageSF: cov.sf, unit: cov.unit, coverageConfirmed: cov.confirmed }, o); };
  const rules = data.rules.filter(function (r) { return r.kind === kind && r.catseq; });
  if (BUILTIN[kind]) {
    // every floor of this kind gets the same product, whatever its manufacturer: a saved rule wins, else the built-in (engineered: Timberstrong)
    const rule = rules.find(function (r) { return !r.mfr; }) || rules[0];
    if (rule) return out({ source: 'rule', catseq: rule.catseq, name: rule.name, manufacturer: rule.manufacturer, coverageSF: rule.coverageSF || cov.sf, coverageConfirmed: rule.coverageSF ? true : cov.confirmed });
    const b = BUILTIN[kind]();
    return b ? out({ source: 'builtin', catseq: b.catseq, name: b.style, manufacturer: b.manufacturer }) : null;
  }
  const byMfr = mfr ? rules.find(function (r) { return r.mfr && sameMfr(r.mfr, mfr); }) : null;
  if (byMfr) return out({ source: 'rule', catseq: byMfr.catseq, name: byMfr.name, manufacturer: byMfr.manufacturer, coverageSF: byMfr.coverageSF || cov.sf, coverageConfirmed: byMfr.coverageSF ? true : cov.confirmed });
  if (data.autoMatch && mfr) {
    const c = pickCatalog(kind, mfr);
    if (c) return out({ source: 'catalog', catseq: c.catseq, name: c.style, manufacturer: c.manufacturer });
  }
  const def = rules.find(function (r) { return !r.mfr; });
  if (def) return out({ source: 'default', catseq: def.catseq, name: def.name, manufacturer: def.manufacturer, coverageSF: def.coverageSF || cov.sf, coverageConfirmed: def.coverageSF ? true : cov.confirmed });
  return null;
}

let COST = {};   // catseq -> { at, unitCost, uom }
function costOf(catseq) {
  const hit = COST[catseq];
  if (hit && Date.now() - hit.at < 6 * 3600 * 1000) return Promise.resolve(hit);
  // Catalog down or slow: use the last cost it gave for this adhesive (marked, with its date) so the line doesn't vanish from the quote.
  const fallback = function () {
    const m = costMemory.recall(catseq);
    return m ? { at: Date.now(), unitCost: m.unitCost, uom: m.uom, remembered: true, rememberedAt: m.at } : { at: Date.now(), unitCost: null, uom: null, unavailable: true };
  };
  return rmCatalog.costAndUom(catseq).then(function (r) {
    const rec = { at: Date.now(), unitCost: r && r.unitCost != null ? r.unitCost : null, uom: r && r.uom ? r.uom : null };
    if (rec.unitCost != null) { COST[catseq] = rec; costMemory.remember(catseq, rec); return rec; }
    const m = costMemory.recall(catseq);
    return m ? fallback() : rec;
  }).catch(fallback);
}

// ---- Tile mortar and grout (tile quotes) ----
// Mortar: "SETWELL LITE MORTAR 25 LB" (Demo Supply Co.), white or gray, 45 SF per 25 lb bag.
// Grout: "COLORSET GROUT 17 LB" (Demo Supply Co.), any of its colors.
const TILE_VENDOR = /demo\s*supply/i;
const TILE_MORTAR = { style: /SETWELL\s+LITE\s+MORTAR\s+25\s*LB/i, sf: 45, unit: 'bag', lb: 25 };
const TILE_GROUT = { style: /COLORSET\s+GROUT\s+17\s*LB/i, unit: 'box', lb: 17, spread: { '1/16': 232, '1/8': 117, '3/16': 79, '1/4': 60 }, defaultJoint: '1/8' };
function tileItems(spec) {
  let list = [];
  try { list = rmCatalog.findVendorItems(TILE_VENDOR, spec.style, 300); } catch (e) { list = []; }
  if (!list.length) { try { list = rmCatalog.findVendorItems(null, spec.style, 300); } catch (e) { list = []; } }   // the product is distinctive: any vendor spelling will do
  return list;
}
function colorLabel(it) {
  const c = str(it.color), n = str(it.colnum);
  return n && c.indexOf(n) < 0 ? (c + ' ' + n).trim() : c;
}
/** The grout colors in the catalog for the dropdown. */
function groutColors() {
  const seen = {};
  return tileItems(TILE_GROUT).filter(function (it) { if (seen[it.catseq]) return false; seen[it.catseq] = 1; return true; })
    .map(function (it) { return { catseq: it.catseq, label: colorLabel(it) || it.style, active: !!it.active }; })
    .sort(function (a, b) { return (b.active ? 1 : 0) - (a.active ? 1 : 0) || a.label.localeCompare(b.label); });
}
function tilePick(need) {
  const kind = need.kind;
  if (kind === 'tile_mortar') {
    const white = /white/i.test(str(need.mfr));
    const re = white ? /white/i : /gr[ae]y/i;
    const items = tileItems(TILE_MORTAR).filter(function (it) { return re.test(str(it.color)); });
    const it = items[0]; if (!it) return null;
    return { kind: kind, mfr: white ? 'white' : 'gray', source: 'builtin', catseq: it.catseq, name: it.style, color: colorLabel(it), manufacturer: it.manufacturer,
      coverageSF: TILE_MORTAR.sf, unit: TILE_MORTAR.unit, coverageConfirmed: true, lb: TILE_MORTAR.lb };
  }
  const items = tileItems(TILE_GROUT); if (!items.length) return null;
  const want = str(need.mfr);
  const it = (want && items.filter(function (x) { return String(x.catseq) === want; })[0]) || items[0];
  return { kind: kind, mfr: want, source: 'builtin', catseq: it.catseq, name: it.style, color: want ? colorLabel(it) : '', manufacturer: it.manufacturer,
    coverageSF: TILE_GROUT.spread[TILE_GROUT.defaultJoint], unit: TILE_GROUT.unit, coverageConfirmed: true, spread: TILE_GROUT.spread, lb: TILE_GROUT.lb };
}

/** needs: [{kind, mfr}] -> [{kind, mfr, none?:true, catseq, name, source, coverageSF, unit, unitCost, uom}] */
function resolve(needs) {
  const data = get();
  const list = (Array.isArray(needs) ? needs : []).slice(0, 40);
  return list.reduce(function (ch, need) {
    return ch.then(function (acc) {
      const pick = (need && (need.kind === 'tile_mortar' || need.kind === 'tile_grout')) ? tilePick(need) : choose(data, need || {});
      if (!pick) { acc.push({ kind: need && need.kind, mfr: str(need && need.mfr), none: true }); return acc; }
      return costOf(pick.catseq).then(function (c) {
        // felt priced per SF (or SY) in the catalog: turn it into the cost of one roll, since rolls are what we charge
        if (pick.unit === 'roll' && pick.kind === 'wood_felt' && c.unitCost != null && /^(SF|SQ\s*FT|SQFT|SY|SQ\s*YD)$/i.test(str(c.uom))) {
          c = Object.assign({}, c, { unitCost: Math.round(Number(c.unitCost) * (/^S(Y|Q\s*YD)$/i.test(str(c.uom)) ? pick.coverageSF / 9 : pick.coverageSF) * 100) / 100, uom: 'roll' });
        }
        // Catalog may sell the bag or box by the pound: turn it into the cost of one bag / box
        if (pick.lb && c.unitCost != null && /^(LB|LBS|POUND)/i.test(str(c.uom))) c = Object.assign({}, c, { unitCost: Math.round(Number(c.unitCost) * pick.lb * 100) / 100, uom: pick.unit });
        acc.push(Object.assign(pick, { unitCost: c.unitCost, uom: c.uom, costRemembered: !!c.remembered, costAt: c.rememberedAt || null, costUnavailable: !!c.unavailable }));
        return acc;
      });
    });
  }, Promise.resolve([]));
}

/** Free-text catalog search for the Settings picker; blank query lists the adhesive-looking products. */
function search(q) {
  q = str(q);
  let rows = [];
  try {
    if (q) rows = rmCatalog.search(q, 40).map(function (g) { return { catseq: g.catseq, manufacturer: g.manufacturer, style: g.style }; });
    else rows = catalogAdhesives().slice(0, 200).map(function (g) { return { catseq: g.catseq, manufacturer: g.manufacturer, style: g.style }; });
  } catch (e) { rows = []; }
  return rows;
}

module.exports = { KINDS, BUILTIN, get, save, resolve, search, choose, groutColors, TILE_GROUT, TILE_MORTAR, sameMfr, resetCache, catalogAdhesives, FILE };
