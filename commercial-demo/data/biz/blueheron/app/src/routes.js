'use strict';
/** HTTP route handlers. Each returns a Promise of { status, body }. */
const config = require('./config');
const cache = require('./cache');
const client = require('./rollmasterClient');
const rmCatalog = require('./rollmasterCatalog');
const rmWrite = require('./rollmasterWrite');
const rmImport = require('./rollmasterImport');
const mapping = require('./mapping');
const logger = require('./logger');
const google = require('./googleClient');
// ---- Liberty AI (Phase 1: document knowledge base / RAG) ----
const aiService = require('./ai/aiService');
const knowledge = require('./ai/knowledgeService');
const retrieval = require('./ai/retrievalService');
const documentService = require('./ai/documentService');
const aiProvider = require('./ai/aiProvider');
const embeddings = require('./ai/embeddingProvider');
const pdfExtract = require('./ai/pdfExtract');
const ttsProvider = require('./ai/ttsProvider');
const realtors = require('./realtors/realtorStore');
const openHouses = require('./realtors/openHouseStore');
const officeVisits = require('./realtors/officeVisitStore');
const scriptStore = require('./scripts/scriptStore');
const cardScan = require('./realtors/cardScan');
const siteScan = require('./realtors/siteScan');
const clientPhotos = require('./clientPhotos');
const sync = require('./data/syncStore');
const jobberAuth = require('./jobber/jobberAuth');
const jobberClient = require('./jobber/jobberClient');
const jobberStore = require('./jobber/jobberStore');
const jobberSync = require('./jobber/jobberSync');
const skills = require('./ai/skills');
const serviceArea = require('./serviceArea/serviceArea');
const intelStore = require('./ai/research/intelStore');
const measure = require('./ai/measure/measureService');
const transcriber = require('./ai/measure/transcribe');
const quoteShare = require('./quoteShare');
const workOrders = require('./workOrders');
const padUpgrades = require('./padUpgrades');
const calendarFeed = require('./calendarFeed');
const installerBusy = require('./installerBusy');
const costMemory = require('./costMemory');
try { installerBusy.startAutoRefresh(); } catch (e) { /* ignore */ }
// Signed quotes: any app quote that isn't marked Accepted yet is fixed shortly after start-up and every half hour.
if (process.env.QUOTE_REPAIR_AUTO !== '0') {
  try {
    const t1 = setTimeout(function () { quoteShare.repairAll(); }, 15000), t2 = setInterval(function () { quoteShare.repairAll(); }, 30 * 60e3);
    [t1, t2].forEach(function (t) { if (t && t.unref) t.unref(); });
  } catch (e) { /* ignore */ }
}
// Quote / job numbers: fix any duplicates already saved, shortly after start-up (new ones are prevented as they arrive).
if (process.env.SYNC_DEDUPE_AUTO !== '0') {
  try { const t3 = setTimeout(function () { try { sync.dedupeNumbers('quotes'); sync.dedupeNumbers('jobs'); } catch (e) { /* ignore */ } }, 5000); if (t3 && t3.unref) t3.unref(); } catch (e) { /* ignore */ }
}
const adhesives = require('./adhesives');

function ok(body) { return { status: 200, body: body }; }
function installerWho(t) { const w = calendarFeed.resolve(t); return w && w.kind === 'installer' ? w : null; }
function installerNotFound() { return { status: 404, body: { error: 'not_found', message: 'This installer link is not valid. Ask Blue Heron for a new one.' } }; }
function bad(msg) { return { status: 400, body: { error: 'bad_request', message: msg } }; }
// Refinish extras (banister, newel post, stair tread, cove mold, oak shoe mold): found BY NAME in the
// Catalog REFINISH labor group (L8) and priced from the catalog dealer cost. Remembered for 6 hours.
const REFINISH_EXTRA_CACHE = { at: 0, data: null, ok: false };
// Runner / rug labor items, found BY NAME under the carpet labor code (L1) and priced from the catalog:
//   serging  = "RUGS & RUNNERS - SERGING"  (per foot of edge)
//   install  = "RUNNER INSTALL"            (one unit per step or landing)
//   template = "STAIR RUNNER TEMPLATE"     (one per runner)
// Names are matched loosely ("RUNNER INSTALL", "CARPET - RUNNER INSTALL", "Runner-Template"...). The cached catalog is tried first
// (carpet labor L1, then any labor list); an item added to the catalog after the last catalog pull is found live (L1 first).
const RR_LABOR_RE = { serging: /serg/i, install: /runner\s*-?\s*install/i, template: /runner\s*-?\s*template/i };
const RR_LABOR_CACHE = {};
function rrLaborCatseq(kind) {
  try { const it = rmCatalog.findLaborByRe('L1', RR_LABOR_RE[kind]) || rmCatalog.findLaborAny(RR_LABOR_RE[kind], ['L1']); return it ? (it.catseq || it.q || null) : null; } catch (e) { return null; }
}
// Runner / rug labor cost. Catalog can be slow right after a restart (the app asks it for many prices at once), so: try the
// cached catalog, then the item found before (remembered on disk), then a live search; ask for the cost twice; and if Catalog
// still doesn't answer, use the last cost it gave for that item (marked remembered). A miss is only remembered for a minute.
function rrLaborInfo(kind) {
  const c = RR_LABOR_CACHE[kind];
  if (c && Date.now() - c.at < (c.data.price != null ? 6 * 3600 * 1000 : 60 * 1000)) return Promise.resolve(c.data);
  const memKey = 'rr:' + kind, known = LABOR_PRICE_CACHE[memKey];
  const cached = rrLaborCatseq(kind) || (known && known.catseq) || null;
  function live() { return liveLaborByName([RR_LABOR_RE[kind]], ['L1', 'L9', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8']); }
  const first = cached ? Promise.resolve({ catseq: cached, style: known && known.catseq === cached ? known.style : undefined, from: 'catalog' })
    : live().then(function (x) { return x || new Promise(function (r) { setTimeout(r, 500); }).then(live); }).then(function (x) { return x ? { catseq: x.catseq, style: x.style, from: 'live' } : null; });
  return first.then(function (hit) {
    if (!hit || !hit.catseq) { const miss = { found: false }; RR_LABOR_CACHE[kind] = { at: Date.now(), data: miss }; return miss; }
    const cs = hit.catseq;
    function cost() { return rmCatalog.costAndUom(cs).catch(function () { return null; }); }
    return cost().then(function (r) { return (r && r.unitCost != null) ? r : new Promise(function (ok2) { setTimeout(ok2, 500); }).then(cost); }).then(function (r) {
      let price = r ? r.unitCost : null, uom = r ? r.uom : null, remembered = false;
      const last = LABOR_PRICE_CACHE[memKey];
      if (price != null && price > 0) { LABOR_PRICE_CACHE[memKey] = { catseq: cs, style: hit.style || (last && last.style) || null, price: price, uom: uom, at: new Date().toISOString() }; LABOR_PRICE_CACHE[cs] = price; saveLaborCache(); }
      else if (last && last.catseq === cs && last.price > 0) { price = last.price; uom = uom || last.uom || null; remembered = true; }
      else if (LABOR_PRICE_CACHE[cs] > 0) { price = LABOR_PRICE_CACHE[cs]; remembered = true; }
      const out = { found: true, catseq: cs, style: hit.style || (last && last.style) || undefined, from: hit.from, price: price, uom: uom, remembered: remembered || undefined };
      RR_LABOR_CACHE[kind] = { at: remembered ? Date.now() - 6 * 3600 * 1000 + 60 * 1000 : Date.now(), data: out };   // a remembered cost is asked for again in a minute
      return out;
    });
  });
}
function sergingInfo() { return rrLaborInfo('serging'); }
// Tile backer board labor ("Labor - Tile - Backer Board"), found by name in the tile labor list (L4, else any labor list). Priced per sheet (15 SF).
const BACKER_CACHE = { at: 0, data: null };
// Live fallback for an item the cached catalog does not have yet (added to the catalog after the last catalog pull): ask Catalog for the
// styles under each labor code and take the first whose text mentions "backer". Returns { catseq, style } or null.
function liveBackerItem() {
  const pcs = ['L4', 'L9', 'L1', 'L2', 'L3', 'L5', 'L6', 'L7', 'L8'];
  return pcs.reduce(function (ch, pc) {
    return ch.then(function (found) {
      if (found) return found;
      return client.catalogGet('productstyles', { company: config.rollmaster.company, prodcode: pc }).then(function (j) {
        const arr = Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : []));
        for (let i = 0; i < arr.length; i++) {
          const row = arr[i] || {}, keys = Object.keys(row);
          const tk = keys.filter(function (k) { return typeof row[k] === 'string' && /backer/i.test(row[k]); })[0];
          if (!tk) continue;
          const sk = keys.filter(function (k) { return /seq/i.test(k) && /^\d{6,}$/.test(String(row[k]).trim()); })[0] || keys.filter(function (k) { return /^\d{10,}$/.test(String(row[k]).trim()); })[0];
          if (sk) return { catseq: String(row[sk]).trim(), style: String(row[tk]).trim() };
        }
        return null;
      }).catch(function () { return null; });
    });
  }, Promise.resolve(null));
}
function backerBoardInfo() {
  const c = BACKER_CACHE;
  if (c.data && Date.now() - c.at < (c.data.price != null ? 6 * 3600 * 1000 : 3 * 60 * 1000)) return Promise.resolve(c.data);
  let it = null; try { it = rmCatalog.findLaborAny(/backer/i, ['L4']); } catch (e) { it = null; }
  const first = it ? Promise.resolve({ catseq: it.catseq || it.q || null, style: it.style, from: 'catalog' }) : liveBackerItem().then(function (x) { return x ? { catseq: x.catseq, style: x.style, from: 'live' } : null; });
  return first.then(function (hit) {
    if (!hit || !hit.catseq) return { found: false };
    return rmCatalog.costAndUom(hit.catseq).catch(function () { return null; }).then(function (r) {
      const out = { found: true, catseq: hit.catseq, style: hit.style, from: hit.from, price: r ? r.unitCost : null, uom: r ? r.uom : null };
      BACKER_CACHE.at = Date.now(); BACKER_CACHE.data = out; return out;
    });
  });
}
// Particle board subfloor replacement (optional, per room): Catalog labor "REMOVE ADDITIONAL SUBFLOOR" and "INSTALL SUBFLOOR",
// found by name in any labor list (cached catalog first, live Catalog second), and 3/4" plywood from vendor NORTHGATE
// (any Northgate plywood if no 3/4" one is listed). Each comes back with its dealer cost and unit of measure.
const SUBFLOOR_RE = {
  remove: [/remove\s*-?\s*additional\s*sub\s*-?\s*floor/i, /additional\s*sub\s*-?\s*floor/i],
  install: [/install\s*-?\s*sub\s*-?\s*floor/i],
};
const SUBFLOOR_CACHE = { at: 0, data: null };
function liveLaborByName(res, order) {
  const pcs = order || ['L9', 'L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8'];
  return pcs.reduce(function (ch, pc) {
    return ch.then(function (found) {
      if (found) return found;
      return client.catalogGet('productstyles', { company: config.rollmaster.company, prodcode: pc }).then(function (j) {
        const arr = Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : []));
        for (let n = 0; n < res.length; n++) {
          for (let i = 0; i < arr.length; i++) {
            const row = arr[i] || {}, keys = Object.keys(row);
            const tk = keys.filter(function (k) { return typeof row[k] === 'string' && res[n].test(row[k]); })[0];
            if (!tk) continue;
            const sk = keys.filter(function (k) { return /seq/i.test(k) && /^\d{6,}$/.test(String(row[k]).trim()); })[0] || keys.filter(function (k) { return /^\d{10,}$/.test(String(row[k]).trim()); })[0];
            if (sk) return { catseq: String(row[sk]).trim(), style: String(row[tk]).trim() };
          }
        }
        return null;
      }).catch(function () { return null; });
    });
  }, Promise.resolve(null));
}
function subfloorLaborItem(kind) {
  const res = SUBFLOOR_RE[kind]; let it = null;
  for (let i = 0; i < res.length && !it; i++) { try { it = rmCatalog.findLaborAny(res[i]); } catch (e) { it = null; } }
  if (it) return Promise.resolve({ catseq: it.catseq || it.q || null, style: it.style, from: 'catalog' });
  return liveLaborByName(res).then(function (x) { return x ? { catseq: x.catseq, style: x.style, from: 'live' } : null; });
}
function subfloorPlywoodItem() {
  const ply = /ply\s*-?\s*wood|\bply\b|\bcdx\b|sub\s*-?\s*floor/i, thick = /3\s*\/\s*4|23\s*\/\s*32|\.75\b|\b3-4\b/, thin = /luan|lauan|underlay|1\s*\/\s*4|1\s*\/\s*8/i;
  let it = null, best = -Infinity;
  try {
    rmCatalog.findVendorItems(/knight/i, ply, 200).forEach(function (x) {
      const nm = String(x.style || '') + ' ' + String(x.color || '');
      const sc = (thick.test(nm) ? 100 : 0) - (thin.test(nm) ? 60 : 0) + (x.active ? 10 : 0) - nm.length / 100;
      if (sc > best) { best = sc; it = x; }
    });
  } catch (e) { it = null; }
  return Promise.resolve(it ? { catseq: it.catseq || it.q || null, style: it.style, color: it.color || '', vendor: it.manufacturer || it.mfr || 'NORTHGATE', from: 'catalog' } : null);
}
function withCost(hit) {
  if (!hit || !hit.catseq) return Promise.resolve({ found: false });
  return rmCatalog.costAndUom(hit.catseq).catch(function () { return null; }).then(function (r) {
    return Object.assign({ found: true }, hit, { price: r ? r.unitCost : null, uom: r ? r.uom : null });
  });
}
function subfloorInfo() {
  const c = SUBFLOOR_CACHE;
  const priced = c.data && c.data.remove.price != null && c.data.install.price != null && c.data.plywood.price != null;
  if (c.data && Date.now() - c.at < (priced ? 6 * 3600 * 1000 : 3 * 60 * 1000)) return Promise.resolve(c.data);
  return subfloorLaborItem('remove').then(withCost).then(function (remove) {
    return subfloorLaborItem('install').then(withCost).then(function (install) {
      return subfloorPlywoodItem().then(withCost).then(function (plywood) {
        const out = { remove: remove, install: install, plywood: plywood };
        SUBFLOOR_CACHE.at = Date.now(); SUBFLOOR_CACHE.data = out; return out;
      });
    });
  });
}
// ---- live carpet pads (product code 18) ----
const PADS_LIVE = { at: 0, rows: [] };
function livePads() {
  if (Date.now() - PADS_LIVE.at < 20 * 60 * 1000) return Promise.resolve(PADS_LIVE.rows);
  return client.catalogGet('productstyles', { company: config.rollmaster.company, prodcode: '18' }, { timeoutMs: 6000, retries: 0 }).then(function (j) {
    const arr = Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : []));
    const rows = [];
    arr.forEach(function (row) {
      row = row || {}; const keys = Object.keys(row);
      const seqKey = keys.filter(function (k) { return /seq/i.test(k) && /^\d{6,}$/.test(String(row[k]).trim()); })[0] || keys.filter(function (k) { return /^\d{10,}$/.test(String(row[k]).trim()); })[0];
      const nameKey = keys.filter(function (k) { return /^(cat_?)?style(_?name)?$/i.test(k) && typeof row[k] === 'string' && /[A-Za-z]/.test(row[k]); })[0]
        || keys.filter(function (k) { return /style|desc|name/i.test(k) && !/num|code|id|seq/i.test(k) && typeof row[k] === 'string' && /[A-Za-z]{3}/.test(row[k]); })[0];
      const mKey = keys.filter(function (k) { return /vendor|manuf/i.test(k) && typeof row[k] === 'string'; })[0];
      if (seqKey && nameKey) rows.push({ catseq: String(row[seqKey]).trim(), manufacturer: mKey ? String(row[mKey]).trim() : '', style: String(row[nameKey]).trim(), active: true, live: true });
    });
    PADS_LIVE.at = Date.now(); PADS_LIVE.rows = rows; return rows;
  }).catch(function () { PADS_LIVE.at = Date.now() - 17 * 60 * 1000; return PADS_LIVE.rows; });   // a failed ask is tried again in a few minutes
}
/** The cached pad list plus any live pad the cache does not have (matched by name, punctuation and spacing ignored). */
function mergePads(cached, live) {
  const have = {}; (cached || []).forEach(function (p) { have[normStyle(p.style)] = 1; });
  const out = (cached || []).slice();
  (live || []).forEach(function (p) { const k = normStyle(p.style); if (k && !have[k]) { have[k] = 1; out.push(p); } });
  return out.sort(function (a, b) { return String(a.style).localeCompare(String(b.style)); });
}
function normStyle(v) { return String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim(); }
// Find one L8 style when the cached catalog does not have it: ask Catalog for the labor styles under L8 and
// match by name (punctuation and spacing ignored). The response field names are not fixed, so look for the
// style text and a catseq-looking value (long number) in whatever fields come back.
function liveLaborCatseq(pc, style) {
  const want = normStyle(style);
  return client.catalogGet('productstyles', { company: config.rollmaster.company, prodcode: pc }).then(function (j) {
    const arr = Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : []));
    for (let i = 0; i < arr.length; i++) {
      const row = arr[i] || {}, keys = Object.keys(row);
      const hit = keys.some(function (k) { return typeof row[k] === 'string' && normStyle(row[k]) === want; });
      if (!hit) continue;
      const seqKey = keys.filter(function (k) { return /seq/i.test(k) && /^\d{6,}$/.test(String(row[k]).trim()); })[0]
        || keys.filter(function (k) { return /^\d{10,}$/.test(String(row[k]).trim()); })[0];
      if (seqKey) return String(row[seqKey]).trim();
    }
    return null;
  }).catch(function () { return null; });
}
function refinishExtraCosts() {
  const ttl = REFINISH_EXTRA_CACHE.ok ? 6 * 3600 * 1000 : 5 * 60 * 1000;   // a result with anything missing is only remembered briefly, so it is looked up again soon
  if (REFINISH_EXTRA_CACHE.data && Date.now() - REFINISH_EXTRA_CACHE.at < ttl) return Promise.resolve(REFINISH_EXTRA_CACHE.data);
  const laborMap = require('./laborMap');
  const out = {};
  return laborMap.REFINISH_EXTRAS.reduce(function (ch, x) {
    return ch.then(function () {
      let item = null;
      try { item = rmCatalog.findExact('L8', x.style); } catch (e) { item = null; }
      let catseqP = Promise.resolve(item ? (item.catseq || item.q) : null);
      if (!item) {   // not in the cached catalog (or named slightly differently): try the live labor list
        catseqP = Promise.resolve(laborMap.CATALOG.L8[x.style] || null).then(function (known) { return known || liveLaborCatseq('L8', x.style); });
      }
      return catseqP.then(function (catseq) {
        if (!catseq) { out[x.app] = { found: false, style: x.style, unit: x.unit, unitFromRM: !!x.unitFromRM, anyUom: !!x.anyUom }; return; }
        return rmCatalog.costAndUom(catseq).catch(function () { return null; }).then(function (r) {
          out[x.app] = { found: true, style: x.style, catseq: catseq, unit: x.unit, unitFromRM: !!x.unitFromRM, anyUom: !!x.anyUom, price: r ? r.unitCost : null, uom: r ? r.uom : null };
        });
      });
    });
  }, Promise.resolve()).then(function () {
    const all = Object.keys(out).every(function (k) { return out[k].found && out[k].price != null; });
    REFINISH_EXTRA_CACHE.at = Date.now(); REFINISH_EXTRA_CACHE.data = out; REFINISH_EXTRA_CACHE.ok = all;
    return out;
  });
}
const LABOR_PRICE_CACHE = {}; // catseq -> labor UNIT COST (Catalog), cached in memory AND on disk
// Persisted so a restart/redeploy doesn't leave labor at $0 while the cache rebuilds.
const LABOR_CACHE_FILE = require('path').join(config.rollmaster.catalogDir, 'labor-prices.json');
try { Object.assign(LABOR_PRICE_CACHE, JSON.parse(require('fs').readFileSync(LABOR_CACHE_FILE, 'utf8'))); } catch (e) { /* none yet */ }
function saveLaborCache() {
  try { require('fs').mkdirSync(require('path').dirname(LABOR_CACHE_FILE), { recursive: true }); require('fs').writeFileSync(LABOR_CACHE_FILE, JSON.stringify(LABOR_PRICE_CACHE)); } catch (e) { /* best effort */ }
}
// Warm the labor price cache in the background on startup so the pricebook is fast.
function warmLaborPrices() {
  if (config.mock) return;
  const laborMap = require('./laborMap');
  const spec = laborMap.pricebookSpec();
  const seqs = {};
  Object.keys(spec).forEach(function (ft) { const o = spec[ft]; Object.keys(o.install).forEach(function (k) { seqs[o.install[k]] = 1; }); Object.keys(o.demo).forEach(function (k) { seqs[o.demo[k]] = 1; }); if (o.furniture) seqs[o.furniture] = 1; if (o.stairs) seqs[o.stairs] = 1; if (o.appliance) seqs[o.appliance] = 1; });
  Object.keys(laborMap.EXTRA).forEach(function (k) { if (laborMap.EXTRA[k]) seqs[laborMap.EXTRA[k]] = 1; });
  Object.keys(seqs).reduce(function (ch, cs) {
    return ch.then(function () {
      // Labor is priced from COST + margin like material, so cache CAT_UNITCOST.
      // Always refresh (the disk copy may be stale); keep the old value if the lookup fails.
      return rmCatalog.unitCost(cs).then(function (n) { if (n != null) LABOR_PRICE_CACHE[cs] = n; }).catch(function () { });
    });
  }, Promise.resolve()).then(function () { saveLaborCache(); try { logger.info('labor price cache warmed', { count: Object.keys(LABOR_PRICE_CACHE).length }); } catch (e) { } })
    .then(function () { return ['install', 'template', 'serging'].reduce(function (ch, k) { return ch.then(function () { return rrLaborInfo(k).catch(function () { return null; }); }); }, Promise.resolve()); });   // runner / rug labor too, one at a time
}

// ---- Accessory MATERIALS (quarter round, shoe mold, vapor barrier) -> Catalog products ----
// Resolved from the live catalog by name (non-labor products), with an optional manual
// override file {quarterRound:"catseq",...} in the catalog dir. Cost + unit of measure
// come from catalogdetails and are cached/persisted with the labor prices.
const ACCESSORY_RULES = {
  quarterRound: { re: /quarter\s*round|1\/4\s*round/i, prefer: /prime|white|pine|primed/i },
  shoeMold:     { re: /shoe\s*mold(ing)?/i,           prefer: /prime|white|oak|primed/i },
  vaporBarrier: { re: /poly(ethylene)?.*6\s*mil|6\s*mil.*poly|vapor\s*barrier/i, prefer: /6\s*mil/i },
  underlayment: { re: /unison.*underlay|2-in-1.*underlay/i, prefer: /unison/i },
  pu280:        { re: /pu\s*280/i,                     prefer: /sealer|moisture/i },
  stairRiser:   { re: /riser/i,                        prefer: /white/i },
};
// Confirmed Catalog products (catseq) for accessory materials. Fill in after reviewing /api/rollmaster/accessories.
const CONFIRMED_ACCESSORIES = {};
// Confirmed from the catalog's own catalog screens (MISC > PC 88/89, vendor NORTHGATE, color WHITE,
// 12-foot pieces). Catalog quotes these in LINEAR FEET (cost $/LF) and rounds the quantity
// up to whole 12-ft pieces itself, so the unit is forced to LF whatever CAT_UOM says.
const CONFIRMED_BY_NAME = {
  quarterRound: { pc: '88', style: 'QUARTER ROUND', color: 'WHITE', unit: 'LF' },
  shoeMold:     { pc: '89', style: 'SHOE MOLD',     color: 'WHITE', unit: 'LF' },
  // 6 mil poly underlayment, 100 SF roll, sold per roll (EA), cost $11.88/roll
  // Roberts Unison 2-in-1 underlayment (laminate without attached pad), PC 94, per roll (EA), cost $12.97
  underlayment: { pc: '94', style: 'DEMO 2-IN-1 UNDERLAYMENT', color: 'WHITE', unit: 'EA' },
  // PU280 painted-on moisture barrier sealer, PC 62, one bucket (EA) covers 1,000 SF, cost $219.00
  pu280:        { pc: '62', style: 'PU280 SEALER (MOISTURE BARRIER)', color: 'SEALER', unit: 'EA' },
  vaporBarrier: { pc: 'n2', style: 'POLY UNDERLAYMENT 100 SQFT DEMO', color: 'BLACK 100 SF', unit: 'EA' },
};
function accessoryOverrides() {
  try { return JSON.parse(require('fs').readFileSync(require('path').join(config.rollmaster.catalogDir, 'accessory-products.json'), 'utf8')); } catch (e) { return {}; }
}
function resolveAccessories() {
  const ov = accessoryOverrides(); const out = {};
  Object.keys(ACCESSORY_RULES).forEach(function (k) {
    const rule = ACCESSORY_RULES[k];
    let cands = [];
    try { cands = rmCatalog.findProducts(rule.re, 500); } catch (e) { cands = []; }
    cands.sort(function (a, b) { return (b.active - a.active) || ((rule.prefer.test(b.style) ? 1 : 0) - (rule.prefer.test(a.style) ? 1 : 0)); });
    // SAFETY: a product is only USED once confirmed (override file / CONFIRMED_ACCESSORIES);
    // the best name match is shown as a suggestion only, so a wrong guess can't misprice quotes.
    let pick = null;
    if (CONFIRMED_ACCESSORIES[k]) ov[k] = CONFIRMED_ACCESSORIES[k];
    if (!ov[k] && CONFIRMED_BY_NAME[k]) { const c = CONFIRMED_BY_NAME[k]; let ex = null; try { ex = rmCatalog.findExact(c.pc, c.style, c.color); } catch (e) { ex = null; } if (ex) ov[k] = ex.catseq; }
    // Northgate's WHITE stair riser (one riser covers two steps) is identified by vendor + name, so it is used as soon as it is in the catalog.
    if (!ov[k] && k === 'stairRiser') { let kr = null; try { kr = rmCatalog.findVendorItem(/knight/i, /riser/i, /white/i); } catch (e) { kr = null; } if (kr) ov[k] = kr.catseq; }
    if (ov[k]) { const it = rmCatalog.getItem(ov[k]); pick = it ? { catseq: it.catseq, manufacturer: it.manufacturer, style: it.style, prodcode: it.prodcode } : { catseq: String(ov[k]) }; }
    out[k] = { pick: pick, suggested: cands[0] || null, candidates: cands.slice(0, 15) };
  });
  return out;
}
// cost + uom for the resolved accessory materials (cached per catseq, persisted)
function accessoryMaterialCosts() {
  const res = resolveAccessories(); const out = {};
  return Object.keys(res).reduce(function (ch, k) {
    return ch.then(function () {
      const pick = res[k].pick; if (!pick || !pick.catseq) { out[k] = null; return; }
      const ck = 'acc:' + pick.catseq; const hit = LABOR_PRICE_CACHE[ck];
      const base = { catseq: pick.catseq, style: pick.style || null, manufacturer: pick.manufacturer || null };
      if (hit && hit.unitCost != null) { out[k] = Object.assign({}, base, hit); if (CONFIRMED_BY_NAME[k] && CONFIRMED_BY_NAME[k].unit) out[k].uom = CONFIRMED_BY_NAME[k].unit; return; }
      return rmCatalog.costAndUom(pick.catseq).catch(function () { return null; }).then(function (cu) {
        if (cu && cu.unitCost != null) LABOR_PRICE_CACHE[ck] = cu;
        const r = Object.assign({}, base, cu || { unitCost: null, uom: null });
        if (CONFIRMED_BY_NAME[k] && CONFIRMED_BY_NAME[k].unit) r.uom = CONFIRMED_BY_NAME[k].unit;
        out[k] = r;
      });
    });
  }, Promise.resolve()).then(function () { saveLaborCache(); return out; });
}
try { setTimeout(warmLaborPrices, 10000); } catch (e) { /* ignore */ }
const team = require('./team/teamStore');
const geo = require('./geo');
const deals = require('./deals');
const homeService = require('./home/homeService');
const showroom = require('./showroom/showroomStore');
const showroomScan = require('./showroom/scan');
function showroomOut(e) { return showroom.outOnCheckout(e); }
function showroomPrice(e) { return showroom.priceFor(e); }
function whoIs(req) { return team.verify(req && req.headers && req.headers['x-liberty-user']); }
// Company reports are Marcus's alone (checked against the signed-in person, so another device or login can't open them).
const SCORECARD_METRICS = {};
['revenue', 'avgTicket', 'gp', 'margin', 'gpPerDeal', 'discount', 'commission', 'sentClose', 'apptToQuote', 'apptToSale', 'viewRate', 'quotesSent', 'sendLag',
  'apptToSold', 'cycle', 'createToClose', 'apptsDone', 'showRate', 'leads', 'fn_leads', 'fn_reached', 'fn_appt', 'fn_quoted', 'fn_sent', 'fn_sold', 'fn_unreached',
  'toAppt', 'toQuote', 'toSent', 'signedOnline', 'belowFloor', 'followUps', 'open', 'weighted', 'stale', 'hot', 'drafts', 'acceptedNotConverted', 'unscheduled', 'booked', 'coverage']
  .forEach(function (k) { SCORECARD_METRICS[k] = true; });
/** Who a scorecard request is for: a salesperson always gets their own; someone with Team performance may name any rep. */
function scorecardWho(me, asked) {
  if (!me) return { error: { status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first.' } } };
  const all = team.can(me, 'performance');
  const want = String(asked || '').trim().slice(0, 60);
  const rep = all && want ? want : String(me.name || '').trim();
  if (!rep || rep.toLowerCase() === 'all') return { error: { status: 400, body: { error: 'no_rep', message: 'Pick a salesperson.' } } };
  // Sales are matched to people by first name ("Avery", "Avery Smith"), so two people on the team with the same first name
  // can't be told apart: neither may see a scorecard that could be the other one's.
  const first = function (n) { return String(n || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').trim().split(/\s+/)[0]; };
  const same = team.list().filter(function (e) { return first(e.name) === first(rep); });
  if (same.length > 1) return { error: { status: 409, body: { error: 'name_shared', message: same.map(function (e) { return e.name; }).join(' and ') + ' share a first name. Sales are matched by first name, so their scorecards can’t be kept apart until one of them is listed on the team under a different first name.' } } };
  if (same.length === 1) return { rep: same[0].name, all: all };
  return { rep: rep, all: all };
}
// Who may use Payments -> Bank deposits to assign: Marcus, any admin, and anyone Marcus switches "Bank deposits" on for (Morgan, say).
function canBankDeposits(me) { return !!me && (team.isOwner(me) || me.role === 'admin' || team.can(me, 'bankDeposits')); }
function bankDepositsDenied() { return { status: 403, body: { error: 'no_permission', message: 'Bank deposits are for Marcus, admins and anyone Marcus gives “Bank deposits” to.' } }; }
// Card batches from Payrilla are already on the Payments page, so they are never offered as bank deposits.
function isPayrillaDeposit(t) { return /payrilla/i.test(String(t && t.description || '') + ' ' + String(t && t.merchant || '')); }
function ownerOnlyReply(msg) { return { status: 403, body: { error: 'owner_only', message: msg || 'Reports are for Marcus only. Sign in as Marcus on the Home page.' } }; }

// Realtor Outreach: who can change strategies, statuses and settings (Marcus; later a sales manager flagged outreachAdmin).
const outreach = require('./outreach/outreachStore');
const SCRIPTS_EDIT_MSG = 'Changing scripts needs permission from Marcus.';
const OUTREACH_ADMIN_MSG = 'The Strategy Builder is for Marcus only. Sign in as Marcus on the Home page.';
function outreachAdmin(me) { return !!(me && (team.isOwner(me) || me.outreachAdmin === true)); }
function outreachErr(e) { return { status: e.status || (e.code ? 400 : 500), body: { error: e.code || 'error', message: e.friendly || e.message || 'Something went wrong.' } }; }
function outreachCall(fn) {
  return function (q, body, req) {
    const me = whoIs(req);
    if (!me) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first, so outreach is recorded under your name.' } });
    try { return Promise.resolve(ok(Object.assign({ ok: true }, fn(me, body || {})))); } catch (e) { return Promise.resolve(outreachErr(e)); }
  };
}
function outreachAdminCall(fn) {
  return function (q, body, req) {
    const me = whoIs(req);
    if (!outreachAdmin(me)) return Promise.resolve(ownerOnlyReply(OUTREACH_ADMIN_MSG));
    try { return Promise.resolve(ok(Object.assign({ ok: true }, fn(me, body || {})))); } catch (e) { return Promise.resolve(outreachErr(e)); }
  };
}
// Revenue and gross profit from a realtor's referred clients. Gross profit only exists for deals signed in this app
// (margin saved at signing); Imported history has revenue only — reported as "not tracked", never as $0.
function referralMoney(r) {
  const ids = {}; (r.referredClients || []).forEach(function (c) { if (c.clientId) ids[c.clientId] = 1; });
  let rows = []; try { rows = require('./closedDeals').list().filter(function (x) { return x.clientId && ids[x.clientId]; }); } catch (e) { rows = []; }
  let gp = 0, tracked = 0;
  rows.forEach(function (x) { if (x.margin != null && x.marginBase != null) { gp += x.marginBase * x.margin / 100; tracked++; } });
  return { referrals: r.referralCount || 0, clientsWithJobs: r.soldReferrals || 0, jobs: r.jobsLanded || 0, revenue: r.jobValue || 0,
    appDeals: rows.length, grossProfit: tracked ? Math.round(gp * 100) / 100 : null, gpDeals: tracked };
}
// Receivables: a signed-in team member (an admin when adminOnly); friendly errors keep their status (409 = changed since opened).
function arCall(req, adminOnly, fn) {
  const me = whoIs(req);
  if (!me) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first, so changes are recorded under your name.' } });
  if (adminOnly && me.role !== 'admin' && !team.isOwner(me)) return Promise.resolve({ status: 403, body: { error: 'admin_only', message: 'Receivables reports and corrections are for admins.' } });
  try { return Promise.resolve(ok(fn(me))); }
  catch (e) {
    if (e && e.friendly) return Promise.resolve({ status: e.status || 400, body: Object.assign({ error: e.code || 'bad_request', message: e.friendly }, e.extra || {}) });
    return Promise.reject(e);
  }
}
function teamCall(fn) {
  try { return Promise.resolve(ok(fn())); }
  catch (e) {
    if (e && e.friendly) return Promise.resolve({ status: e.status || 400, body: { error: e.code || 'bad_request', message: e.friendly } });
    return Promise.reject(e);
  }
}

// Strip server-only raw payload before sending to the browser.
function publicProduct(n) {
  if (!n) return n;
  const c = Object.assign({}, n);
  delete c.rawRollMasterData;
  return c;
}

const handlers = {

  // ---- Customer quote sharing (see src/quoteShare.js) ----
  // Owner routes (/api/quotes/* except /public) are gated by the Liberty access code in server.js.
  'GET /api/quotes/providers': function () {
    return Promise.resolve(ok(quoteShare.providers()));
  },
  'POST /api/quotes/share': function (q, body, req) {
    body = body || {};
    let snap;
    // The salesperson the customer will deal with: their work number + email go in the text/email.
    try { const c = team.contactFor(body.salesperson); body.sender = c && (c.phone || c.email) ? c : null; } catch (e) { body.sender = null; }
    // A sent quote is locked: sending it again re-sends the same link exactly as it went out.
    if (body.reuseToken) { try { snap = quoteShare.reuse(body.reuseToken, body); } catch (e) { snap = null; } }
    if (!snap) {
      try { snap = quoteShare.create(body); }
      catch (e) { return Promise.resolve(bad(e && e.code === 'no_options' ? 'There are no priced options to send yet.' : 'Could not save the quote.')); }
      // a changed copy of a sent quote: the old link sends the customer to this one
      if (body.supersedes) { try { quoteShare.supersede(String(body.supersedes), snap.token); } catch (e) { /* the new link still works */ } }
    }
    const channels = (Array.isArray(body.channels) ? body.channels : []).filter(function (c) { return c === 'sms' || c === 'email'; });
    if (!channels.length) return Promise.resolve(ok({ token: snap.token, link: quoteShare.linkFor(req, snap.token), providers: quoteShare.providers() }));
    return quoteShare.deliver(snap, req, channels, { phone: body.phone, email: body.email }).then(function (out) {
      out.token = snap.token;
      return ok(out);
    });
  },
  // Archived quotes (see src/quoteArchive.js): Delete on a quote archives it; one list for the whole company.
  'POST /api/quotes/archive': function (q, body, req) {
    const r = require('./quoteArchive').archive(whoIs(req), body);
    return Promise.resolve(r.ok ? ok(r) : { status: r.status, body: { error: r.error, message: r.message } });
  },
  'GET /api/quotes/archived': function () {
    return Promise.resolve(ok(require('./quoteArchive').list()));
  },
  'POST /api/quotes/archived/restore': function (q, body, req) {
    const r = require('./quoteArchive').restore(whoIs(req), body);
    return Promise.resolve(r.ok ? ok(r) : { status: r.status, body: { error: r.error, message: r.message } });
  },
  'POST /api/quotes/archived/delete': function (q, body, req) {
    const me = whoIs(req);
    if (!me) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first.' } });
    if (!(me.role === 'admin' || team.isOwner(me))) return Promise.resolve({ status: 403, body: { error: 'forbidden', message: 'Only Marcus or an admin can delete a quote for good.' } });
    const r = require('./quoteArchive').purge(me, body);
    return Promise.resolve(r.ok ? ok(r) : { status: r.status, body: { error: r.error, message: r.message } });
  },
  // Preview the customer's quote page without sending it: nothing is saved on the quote and no customer link is made or changed.
  'POST /api/quotes/preview': function (q, body, req) {
    body = body || {};
    try { const c = team.contactFor(body.salesperson); body.sender = c && (c.phone || c.email) ? c : null; } catch (e) { body.sender = null; }
    let snap;
    try { snap = quoteShare.previewCreate(body); }
    catch (e) { return Promise.resolve(bad(e && e.code === 'no_options' ? 'There are no priced options to show yet.' : 'Could not make the preview.')); }
    return Promise.resolve(ok({ token: snap.token, link: quoteShare.previewLink(req, snap.token) }));
  },
  'POST /api/quotes/send': function (q, body, req) {
    body = body || {};
    const snap = quoteShare.load(body.token);
    if (!snap) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'Quote not found.' } });
    const channels = (Array.isArray(body.channels) ? body.channels : []).filter(function (c) { return c === 'sms' || c === 'email'; });
    if (!channels.length) return Promise.resolve(bad('Choose text and/or email.'));
    return quoteShare.deliver(snap, req, channels, { phone: body.phone, email: body.email }).then(function (out) {
      out.token = snap.token;
      return ok(out);
    });
  },
  // Carpet pad upgrades the customer can pick on their quote link (company-wide; admins change them in Home → Settings).
  'GET /api/quotes/pad-upgrades': function () {
    return Promise.resolve(ok(padUpgrades.get()));
  },
  'POST /api/quotes/pad-upgrades': function (q, body, req) {
    return teamCall(function () { return padUpgrades.save(whoIs(req), body); });
  },
  'GET /api/quotes/status': function (q) {
    const snap = quoteShare.load(q.get('t'));
    if (!snap) return Promise.resolve({ status: 404, body: { error: 'not_found' } });
    return Promise.resolve(ok(quoteShare.ownerView(snap)));
  },
  // Customer-facing (open): the token is the credential.
  // Views for many shared quotes at once (the app asks for the ones in view): ?t=token1,token2,...
  'GET /api/quotes/views': function (q) {
    const out = {};
    String(q.get('t') || '').split(',').slice(0, 80).forEach(function (t) { const v = quoteShare.viewsOf(t.trim()); if (v) out[t.trim()] = v; });
    return Promise.resolve(ok({ views: out }));
  },
  // A client's page asks: which of this client's quotes did the customer sign? (matched by client id, else phone / email / name)
  // Tools -> Signed quotes: every signature on the server and the quote it is attached to; attach one by hand.
  // Recover sent quotes (Marcus only): customer links whose quote never reached the server (Nov 11, 2026 full-storage bug), and putting one back.
  'GET /api/quotes/recoverable': function (q, body, req) {
    if (!team.isOwner(whoIs(req))) return Promise.resolve(ownerOnlyReply('Recovering quotes is for Marcus only. Sign in as Marcus on the Home page.'));
    return Promise.resolve(ok({ links: require('./quoteRecovery').list().map(function (x) { return Object.assign({ link: quoteShare.linkFor(req, x.token) }, x); }) }));
  },
  // Fix client files (Marcus only): records in no visible client file, and the same customer in two files.
  'GET /api/clients/check': function (q, body, req) {
    if (!team.isOwner(whoIs(req))) return Promise.resolve(ownerOnlyReply('Fixing client files is for Marcus only. Sign in as Marcus on the Home page.'));
    return Promise.resolve(ok(require('./clientFiles').check()));
  },
  'POST /api/clients/combine': function (q, body, req) {
    const me = whoIs(req);
    if (!team.isOwner(me)) return Promise.resolve(ownerOnlyReply('Fixing client files is for Marcus only. Sign in as Marcus on the Home page.'));
    const r = require('./clientFiles').combine((body || {}).from, (body || {}).into, me);
    if (!r.ok) return Promise.resolve({ status: r.status || 400, body: { error: 'not_combined', message: r.message } });
    return Promise.resolve(ok(r));
  },
  'GET /api/quotes/recovered': function (q, body, req) {
    if (!team.isOwner(whoIs(req))) return Promise.resolve(ownerOnlyReply('Recovering quotes is for Marcus only. Sign in as Marcus on the Home page.'));
    return Promise.resolve(ok({ quotes: require('./quoteRecovery').recovered() }));
  },
  'POST /api/quotes/recovered/move': function (q, body, req) {
    const me = whoIs(req);
    if (!team.isOwner(me)) return Promise.resolve(ownerOnlyReply('Recovering quotes is for Marcus only. Sign in as Marcus on the Home page.'));
    const r = require('./quoteRecovery').move(String((body || {}).quoteId || ''), String((body || {}).clientId || ''), me);
    if (!r.ok) return Promise.resolve({ status: r.status || 400, body: { error: 'not_moved', message: r.message } });
    return Promise.resolve(ok({ quote: r.quote, archivedDuplicate: !!r.archivedDuplicate }));
  },
  'POST /api/quotes/recover': function (q, body, req) {
    const me = whoIs(req);
    if (!team.isOwner(me)) return Promise.resolve(ownerOnlyReply('Recovering quotes is for Marcus only. Sign in as Marcus on the Home page.'));
    const r = require('./quoteRecovery').recover(String((body || {}).token || ''), me, { clientId: (body || {}).clientId ? String(body.clientId) : '' });
    if (!r.ok) return Promise.resolve({ status: r.status || 400, body: { error: 'not_recovered', message: r.message } });
    return Promise.resolve(ok({ quote: r.quote, clientId: r.clientId }));
  },
  'GET /api/quotes/signed-all': function () { return Promise.resolve(ok({ signed: quoteShare.allSigned(), waiting: quoteShare.waitingLinks(45) })); },
  // Make the job and the invoice from what the customer signed (admins): the signed copy is the contract, so the quote, job and invoice are made to match it.
  'POST /api/quotes/signed/invoice-preview': function (q, body, req) { return arCall(req, true, function (me) { return require('./signedInvoice').preview(me, body); }); },
  'POST /api/quotes/signed/invoice': function (q, body, req) {
    return arCall(req, true, function (me) {
      const r = require('./signedInvoice').make(me, body);
      return Object.assign({ link: r.invoice ? require('./quoteShare').baseUrl(req) + '/i/' + r.invoice.token : '' }, r);
    });
  },
  'POST /api/quotes/attach': function (q, body) { body = body || {}; return Promise.resolve(quoteShare.attach(body.token, body.quoteId, body.quote)); },
  'GET /api/quotes/signed-for': function (q) {
    const list = quoteShare.signedForClient({ clientId: q.get('clientId'), name: q.get('name'), phone: q.get('phone'), email: q.get('email') });
    return Promise.resolve(ok({ signed: list }));
  },
  'GET /api/quotes/public': function (q, body, req) {
    const snap = quoteShare.load(q.get('t'));
    if (!snap) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'This quote link is not valid.' } });
    const h = (req && req.headers) || {};
    const ip = String(h['x-forwarded-for'] || (req && req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();
    // staff=1 is sent by the customer page when this browser has been used for the Liberty OS app; those opens are not counted.
    return Promise.resolve(ok(quoteShare.publicView(snap, { ua: h['user-agent'] || '', ip: ip, vid: q.get('v') || '', staff: q.get('staff') === '1' })));
  },
  // A preview page (/qp/<id>) reads this: the quote as the customer would see it. Open: the unguessable id is the credential, and it expires in a few hours.
  'GET /api/quotes/public/preview': function (q) {
    const v = quoteShare.previewView(q.get('t'));
    if (!v) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'This preview has expired. Make a new one from the app.' } });
    return Promise.resolve(ok(v));
  },
  // The customer page tells us about taps that matter (Pay deposit). Open: the link token is the credential.
  'POST /api/quotes/public/event': function (q, body) { body = body || {}; return Promise.resolve(ok({ ok: quoteShare.recordEvent(body.t, body.kind) })); },
  // "Still here" ping from the customer page (which option is showing + seconds since the last ping): time-on-quote and the live "looking at it now" status.
  'POST /api/quotes/public/ping': function (q, body, req) {
    body = body || {};
    const h = (req && req.headers) || {};
    const ip = String(h['x-forwarded-for'] || (req && req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();
    return Promise.resolve(ok(quoteShare.recordPing(body.t, body, { ua: h['user-agent'] || '', ip: ip, vid: body.v || '' })));
  },
  'POST /api/quotes/public/accept': function (q, body, req) {
    body = body || {};
    return Promise.resolve(quoteShare.accept(body.t, Array.isArray(body.optionIds) && body.optionIds.length ? body.optionIds : body.optionId, body.name, req, body, quoteShare.parsePads(body.pads)));
  },
  // After signing: the customer says they will pay by check (or switches back to paying online). Open: the link token is the credential.
  'POST /api/quotes/public/payby': function (q, body, req) {
    body = body || {};
    return Promise.resolve(quoteShare.setPayBy(body.t, body.method, req));
  },
  // Terms & Expectations for the options being ticked on the customer's final page (open, like the rest of /api/quotes/public).
  'GET /api/quotes/public/terms': function (q) {
    return Promise.resolve(quoteShare.termsForPick(q.get('t'), String(q.get('ids') || '').split(','), quoteShare.parsePads(q.get('pads')), quoteShare.parsePads(q.get('paints')), quoteShare.parseOffs(q.get('offs'))));
  },
  // ---- Installer work orders (see src/workOrders.js). publish is gated by the access code; the installer's page reads /api/workorders/public (open: the token is the credential). ----
  'POST /api/workorders/publish': function (q, body, req) {
    try {
      const r = workOrders.publish(body);
      return Promise.resolve(ok({ ok: true, token: r.token, updatedAt: r.updatedAt, link: workOrders.linkFor(quoteShare.baseUrl(req), r.token) }));
    } catch (e) { return Promise.resolve(bad((e && e.message) || 'Could not save the work order.')); }
  },
  'GET /api/workorders/public': function (q) {
    const rec = workOrders.load(q.get('t'));
    if (!rec) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'This work order link is not valid.' } });
    return Promise.resolve(ok({ ok: true, updatedAt: rec.updatedAt, data: rec.data }));
  },
  // ---- Calendar feed (see src/calendarFeed.js; events come from the shared /api/data sync). Gated by the access code; the .ics itself is served open in server.js. ----
  'GET /api/calendar/links': function (q, body, req) {
    const names = String(q.get('names') || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    const l = calendarFeed.links(quoteShare.baseUrl(req), names);
    l.installers.forEach(function (i) { i.status = installerBusy.status(i.name); });
    return Promise.resolve(ok(l));
  },
  // ---- Installer availability (src/installerBusy.js): days each installer is booked with their own work ----
  'GET /api/calendar/busy': function (q) {
    return Promise.resolve(ok({ installers: installerBusy.busy(q.get('from'), q.get('to')) }));
  },
  'POST /api/calendar/busy/refresh': function () {
    return installerBusy.refreshAll(0).then(function (n) { return ok({ refreshed: n, installers: installerBusy.busy() }); });
  },
  'POST /api/calendar/rotate': function (q, body) {
    const done = calendarFeed.rotate(body && body.which);
    if (!done) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'No such calendar link.' } });
    return Promise.resolve(ok({ rotated: true }));
  },
  // Installer's own page (/cal/<token>): open — the unguessable installer link is the credential.
  'GET /api/installer-page': function (q, body, req) {
    const who = installerWho(q.get('t')); if (!who) return Promise.resolve(installerNotFound());
    const t = String(q.get('t')).toLowerCase();
    return Promise.resolve(ok(Object.assign(installerBusy.page(who.name, calendarFeed.jobDays(who.name)), { feed: calendarFeed.linksFor(quoteShare.baseUrl(req), t) })));
  },
  'POST /api/installer-page/day': function (q, body) {
    body = body || {}; const who = installerWho(body.t); if (!who) return Promise.resolve(installerNotFound());
    if (!installerBusy.setManualDay(who.name, body.date, !!body.booked)) return Promise.resolve({ status: 400, body: { error: 'bad_date', message: 'That day can\u2019t be changed.' } });
    return Promise.resolve(ok({ saved: true }));
  },
  'POST /api/installer-page/calendar': function (q, body) {
    body = body || {}; const who = installerWho(body.t); if (!who) return Promise.resolve(installerNotFound());
    return installerBusy.setCalendar(who.name, body.url).then(function (r) { return ok(Object.assign(r, { page: installerBusy.page(who.name, calendarFeed.jobDays(who.name)) })); });
  },
  'GET /api/health': function () {
    return Promise.resolve(ok({ ok: true, service: 'liberty-backend', mock: config.mock, commit: String(process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || null, time: new Date().toISOString() }));
  },

  'GET /api/rollmaster/test-connection': function () {
    return client.testConnection().then(function (r) { return ok(r); });
  },

  // Read-only API inventory from the catalog's own OpenAPI/Swagger spec.
  'GET /api/rollmaster/catalog': function () {
    return client.fetchCatalog().then(function (r) { return ok(r); })
      .catch(function (e) { return { status: 502, body: { error: 'catalog_failed', message: (e && e.message) || 'Could not read the catalog.' } }; });
  },

  // Read-only: attempt to acquire a Catalog session token (needed for data
  // endpoints). Reports success + companies, never the token value or password.
  'GET /api/rollmaster/token-test': function () {
    return client.tokenTest().then(function (r) { return ok(r); })
      .catch(function (e) { return { status: 502, body: { error: 'token_test_failed', message: (e && e.message) || 'Token test failed.' } }; });
  },

  // Read-only inventory: probe common resource endpoints (GET) to see what this
  // account can read, with field names only (no values).
  'GET /api/rollmaster/probe': function (q) {
    const custom = (q.get('resources') || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    let extra = q.get('qs') || '';
    if (!extra) { const parts = []; ['company', 'region', 'branch'].forEach(function (k) { const v = q.get(k); if (v) parts.push(k + '=' + encodeURIComponent(v)); }); extra = parts.join('&'); }
    return client.probeResources(custom.length ? custom : undefined, extra || undefined).then(function (r) { return ok(r); })
      .catch(function (e) { return { status: 502, body: { error: 'probe_failed', message: (e && e.message) || 'Probe failed.' } }; });
  },

  // Read-only LIVE catalog/pricing reader. Calls ONE whitelisted Broadlume BMS
  // Product/Retail-Pricing GET endpoint and returns its JSON. Query: ?endpoint=NAME
  // plus any params that endpoint accepts (company/branch default from config).
  // This is read-only — the whitelist in rollmasterClient has no write endpoints.
  'GET /api/rollmaster/catalog-get': function (q) {
    const endpoint = (q.get('endpoint') || '').trim();
    if (!endpoint) return Promise.resolve(ok({ ok: false, message: 'Pass ?endpoint=NAME', available: client.catalogEndpointList() }));
    const params = {};
    ['company', 'branch', 'prodtype', 'prodcode', 'prodstyle', 'catseq', 'barcode',
      'term', 'catstatus', 'customer', 'customertype', 'shipto', 'page', 'pagelimit',
      'role', 'startdate', 'enddate', 'lastdays'].forEach(function (k) {
        const v = q.get(k); if (v != null && v !== '') params[k] = v;
      });
    if (params.company == null) params.company = config.rollmaster.company;
    if (params.branch == null) params.branch = config.rollmaster.branch;
    return client.catalogGet(endpoint, params).then(function (j) {
      const arr = Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : null));
      const sampleKeys = arr && arr.length ? Object.keys(arr[0]) : (j && typeof j === 'object' && !Array.isArray(j) ? Object.keys(j) : []);
      return ok({ ok: true, endpoint: endpoint, params: params, count: arr ? arr.length : null, sampleKeys: sampleKeys, data: j });
    }).catch(function (e) {
      return { status: 502, body: { ok: false, endpoint: endpoint, params: params, error: e.code || 'error', status: e.status || null, detail: (e && e.detail) || null, message: (e && (e.friendly || client.friendlyError(e))) } };
    });
  },

  // ---------- Catalog LIVE catalog (Manufacturer -> Style -> Color) ----------
  // Chunked, resumable catalog pull (read-only). /start resets the cursor; /step
  // pulls a batch of pages and returns progress; the client loops /step until done.
  // Short requests keep the host awake and resume across restarts.
  'GET /api/rollmaster/catalog/sync/start': function () {
    return Promise.resolve(ok(rmCatalog.syncStart()));
  },
  'POST /api/rollmaster/catalog/sync/start': function () {
    return Promise.resolve(ok(rmCatalog.syncStart()));
  },
  'GET /api/rollmaster/catalog/sync/step': function (q) {
    const batch = parseInt(q.get('batch') || '8', 10) || 8;
    return rmCatalog.syncStep(batch).then(function (r) { return ok(r); })
      .catch(function (e) { return { status: 502, body: { error: 'catalog_step_failed', detail: (e && e.detail) || null, message: (e && (e.friendly || client.friendlyError(e))) || 'Catalog step failed.' } }; });
  },
  // Convenience: start + run one step (handy for a quick manual test).
  'GET /api/rollmaster/catalog/sync': function (q) {
    rmCatalog.syncStart();
    const batch = parseInt(q.get('batch') || '8', 10) || 8;
    return rmCatalog.syncStep(batch).then(function (r) { return ok(r); })
      .catch(function (e) { return { status: 502, body: { error: 'catalog_step_failed', message: (e && (e.friendly || client.friendlyError(e))) || 'Catalog step failed.' } }; });
  },
  'GET /api/rollmaster/catalog/summary': function () {
    return Promise.resolve(ok(rmCatalog.summary()));
  },
  // One-shot full refresh for automation (e.g. a nightly cron hits this). Runs the
  // whole sync server-side in the background and returns immediately.
  'GET /api/rollmaster/catalog/sync/run': function () {
    return Promise.resolve(ok(rmCatalog.runFull()));
  },
  'POST /api/rollmaster/catalog/sync/run': function () {
    return Promise.resolve(ok(rmCatalog.runFull()));
  },
  'GET /api/rollmaster/catalog/manufacturers': function (q) {
    // ?kind=lvt|laminate|hardwood|tile|carpet limits the list to manufacturers that
    // actually sell that kind of flooring (by Catalog product code). Falls back to
    // the full list when kinds can't be told apart yet (filtered:false).
    const kind = q && q.get ? q.get('kind') : '';
    if (kind) {
      let list = null; try { list = require('./ai/catalog/rmIndex').manufacturersFor(kind); } catch (e) { list = null; }
      if (list && list.length) return Promise.resolve(ok({ manufacturers: list, filtered: true, kind: kind }));
    }
    return Promise.resolve(ok({ manufacturers: rmCatalog.listManufacturers(), filtered: false }));
  },
  'GET /api/rollmaster/catalog/styles': function (q) {
    const mfr = q.get('manufacturer');
    if (!mfr) return Promise.resolve(bad('manufacturer is required'));
    const fieldOnly = q.get('fieldOnly') === '1' || q.get('fieldOnly') === 'true';
    const kind = q.get('kind');
    if (kind) {
      let list = null; try { list = require('./ai/catalog/rmIndex').stylesFor(kind, mfr); } catch (e) { list = null; }
      if (list && list.length) return Promise.resolve(ok({ manufacturer: mfr, styles: list, filtered: true, kind: kind }));
    }
    return Promise.resolve(ok({ manufacturer: mfr, styles: rmCatalog.listStyles(mfr, fieldOnly), filtered: false }));
  },
  'GET /api/rollmaster/catalog/colors': function (q) {
    const mfr = q.get('manufacturer'); const style = q.get('style');
    if (!mfr || !style) return Promise.resolve(bad('manufacturer and style are required'));
    return Promise.resolve(ok({ manufacturer: mfr, style: style, colors: rmCatalog.listColors(mfr, style), trims: rmCatalog.collectionTrims(mfr, style) }));
  },
  // Picker search by style OR color: every style that has a matching color, with the
  // matching color names. ?kind= limits to one flooring type; if nothing matches in that
  // type it widens to all flooring (widened:true) so a search never dead-ends.
  'GET /api/rollmaster/catalog/find': function (q) {
    const term = (q.get('q') || '').slice(0, 120);
    const kind = q.get('kind') || '';
    const limit = Math.min(100, parseInt(q.get('limit') || '40', 10) || 40);
    let allow = null;
    if (kind) { try { allow = require('./ai/catalog/rmIndex').allowedKeys(kind); } catch (e) { allow = null; } }
    let r = rmCatalog.findColors(term, { limit: limit, allow: allow });
    let widened = false;
    if (allow && r && !r.results.length) { r = rmCatalog.findColors(term, { limit: limit }); widened = !!(r && r.results.length); }
    r = r || { total: 0, results: [] };
    return Promise.resolve(ok({ q: term, kind: kind, filtered: !!allow && !widened, widened: widened, total: r.total, results: r.results }));
  },
  // Find a replacement piece for a PO line (trims included): every word typed must be in the manufacturer / style / color.
  'GET /api/rollmaster/catalog/items': function (q) {
    const term = (q.get('q') || '').slice(0, 120);
    return Promise.resolve(ok({ q: term, results: rmCatalog.searchItems(term, parseInt(q.get('limit') || '30', 10) || 30) }));
  },
  'GET /api/rollmaster/catalog/search': function (q) {
    const term = (q.get('q') || '').slice(0, 120);
    const limit = Math.min(200, parseInt(q.get('limit') || '50', 10) || 50);
    return Promise.resolve(ok({ q: term, results: rmCatalog.search(term, limit) }));
  },
  // Carpet PAD list: every catalog style with product code "18" (PAD category).
  // The app's pad dropdown pulls from this — no local pad list.
  // Square feet per full box for a list of catalog items (read from the local catalog cache; no Catalog call).
  // SF per box for each product. The box figure is in the product's unit of measure (carpet tile: square YARDS), so the
  // unit is looked up (saved catalog -> last Catalog answer -> Catalog now) and SY boxes are turned into SF.
  'POST /api/rollmaster/catalog/boxes': function (q, body) {
    const list = (body && Array.isArray(body.catseqs)) ? body.catseqs.slice(0, 200) : [];
    const boxes = {}, units = {};
    return list.reduce(function (ch, c) {
      return ch.then(function () {
        c = String(c);
        let raw = null; try { raw = rmCatalog.boxRaw(c); } catch (e) { raw = null; }
        if (!raw || !(raw.units > 0) || raw.named) { try { boxes[c] = rmCatalog.boxSF(c) || 0; } catch (e) { boxes[c] = 0; } units[c] = raw && raw.named ? 'SF' : (raw && raw.uom) || ''; return; }
        let uom = raw.uom || ((costMemory.recall(c) || {}).uom) || '';
        const done = function (u) { units[c] = u || ''; try { boxes[c] = rmCatalog.boxSF(c, u) || 0; } catch (e) { boxes[c] = 0; } };
        if (uom) { done(uom); return; }
        return rmCatalog.costAndUom(c).then(function (r) { if (r && r.unitCost != null) costMemory.remember(c, r); done(r && r.uom); }, function () { done(''); });
      });
    }, Promise.resolve()).then(function () { return ok({ boxes: boxes, units: units }); });
  },
  // The pad list is the catalog's product code 18 (carpet pad). The cached catalog can be behind Catalog (a pad added today),
  // so Catalog is asked for its pad styles too and anything the cache does not have is added.
  'GET /api/rollmaster/catalog/pads': function () {
    const cached = rmCatalog.listPads();
    return livePads().then(function (live) { return ok({ results: mergePads(cached, live), live: live.length }); }, function () { return ok({ results: cached, live: 0 }); });
  },
  // Resolve a trim TYPE for a product's collection to the Catalog trim catseq
  // + live per-piece price (multi-purpose aware). Also returns all collection trims.
  'GET /api/rollmaster/catalog/trim': function (q) {
    const mfr = q.get('manufacturer'); const style = q.get('style'); const type = q.get('type');
    const named = /^5[\s-]*in[\s-]*1\s+revwood/i.test(String(type || ''));   // Mohawk 5-in-1 Revwood: a named piece, not tied to the room's product
    if (!named && (!mfr || !style)) return Promise.resolve(bad('manufacturer and style are required'));
    if (!type) { // no type: just list the collection's trims tagged by type
      return Promise.resolve(ok({ manufacturer: mfr, style: style, trims: rmCatalog.collectionTrimsTyped(mfr, style) }));
    }
    // 1) the product's own collection, 2) a generic piece of the same type from the
    // same manufacturer, 3) nothing -> the app offers a placeholder with a typed cost.
    const pickedItem = named && q.get('catseq') ? rmCatalog.getItem(q.get('catseq')) : null;   // the person chose one of the suggested pieces
    const hit = named ? (pickedItem ? { catseq: pickedItem.catseq || q.get('catseq'), style: pickedItem.style, multipurpose: true } : rmCatalog.resolveFiveInOneRevwood(mfr || 'Mohawk')) : (rmCatalog.resolveTrim(mfr, style, type) || rmCatalog.resolveGenericTrim(mfr, style, type));
    if (!hit) return Promise.resolve(ok({ ok: true, type: type, matched: false, trims: named ? [] : rmCatalog.collectionTrimsTyped(mfr, style), candidates: named ? rmCatalog.fiveInOneCandidates(mfr || 'Mohawk') : undefined }));
    // Price from DEALER COST (CAT_UNITCOST) so the app can mark it up by the job margin like every
    // other line; Catalog's own sell price is returned too, only as a fallback when cost is missing.
    return Promise.all([
      rmCatalog.livePrice(hit.catseq).catch(function () { return null; }),
      rmCatalog.costAndUom(hit.catseq, true).catch(function () { return null; }),
    ]).then(function (r) {
      const live = r[0], cu = r[1];
      const n = parseFloat(String((live && live.PRICE) || '').replace(/[^0-9.\-]/g, ''));
      const length = require('./pieceLength').fromRecords([rmCatalog.getItem(hit.catseq), hit, live, cu && cu.raw]);   // how long the piece is, when Catalog's text says so
      return ok({ ok: true, type: type, matched: true, length: length, catseq: hit.catseq, trimStyle: hit.style, multipurpose: hit.multipurpose, generic: !!hit.generic, price: isFinite(n) ? n : null, cost: cu && cu.unitCost != null ? cu.unitCost : null, uom: (live && live.PRICEUOM ? String(live.PRICEUOM).trim() : (cu && cu.uom) || '') });
    });
  },

  // How long is this trim piece? Read from the catalog's own text for the product (size / description / name); '' when it doesn't say.
  'GET /api/rollmaster/catalog/length': function (q) {
    const catseq = q.get('catseq');
    if (!catseq) return Promise.resolve(bad('catseq is required'));
    const pl = require('./pieceLength'), cached = rmCatalog.getItem(catseq);
    const first = pl.fromRecords([cached]);
    if (first) return Promise.resolve(ok({ catseq: catseq, length: first }));
    return Promise.all([
      rmCatalog.livePrice(catseq).catch(function () { return null; }),
      rmCatalog.costAndUom(catseq, true).catch(function () { return null; }),
    ]).then(function (r) { return ok({ catseq: catseq, length: pl.fromRecords([r[0], r[1] && r[1].raw]) }); });
  },

  // Live price card for one color by catseq (authoritative current price).
  'GET /api/rollmaster/catalog/price': function (q) {
    const catseq = q.get('catseq');
    if (!catseq) return Promise.resolve(bad('catseq is required'));
    const extra = {};
    ['customer', 'customertype', 'shipto', 'branch', 'company'].forEach(function (k) { const v = q.get(k); if (v) extra[k] = v; });
    const cached = rmCatalog.getItem(catseq);
    const num = function (v) { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : null; };
    const unwrap = function (j) { return Array.isArray(j) ? (j[0] || null) : j; };
    // Pull the DEALER COST (CAT_UNITCOST) — the app prices from cost, not Catalog's
    // sell price. CAT_ROLL_COST is the full-roll cost; UOM for unit conversion.
    // Try with company (Catalog wants it), then without; keep the error text so the
    // UI/diagnostics can say WHY a price is missing instead of a bare "unavailable".
    // Someone is waiting on the screen: short timeouts and no repeat tries, so one item Catalog hangs on
    // can't stall the page (or every other Catalog lookup queued behind it) for minutes.
    const QUICK = { timeoutMs: Number(process.env.RM_PRICE_TIMEOUT_MS || 7000), retries: 0 };
    const slow = function (e) { return !!e && (e.code === 'timeout' || client.isGateway(e) || e.code === 'network'); };
    let costErr = null;
    function costQuery(params) {
      return client.catalogGet('catalogdetails', params, QUICK).then(unwrap).then(function (cd) {
        cd = cd || {};
        const uc = num(cd.CAT_UNITCOST), rc = num(cd.CAT_ROLL_COST);
        return { unitCost: (uc != null && uc > 0) ? uc : null, rollCost: rc, freight: num(cd.CAT_FREIGHT), uom: cd.CAT_UOM || null, rollSY: require('./padRoll').fromRecords([cd]) || null };
      });
    }
    const costP = costQuery({ company: config.rollmaster.company, catseq: catseq })
      .catch(function (e) { costErr = (e && (e.friendly || client.friendlyError(e))) || 'catalogdetails failed'; if (slow(e)) throw e; return costQuery({ catseq: catseq }); })
      .catch(function (e) { costErr = (e && (e.friendly || client.friendlyError(e))) || costErr || 'catalogdetails failed'; return null; });
    let liveErr = null;
    const liveP = rmCatalog.livePrice(catseq, extra, QUICK).then(unwrap).catch(function (e) { liveErr = (e && (e.friendly || client.friendlyError(e))) || 'productpagedetails failed'; return null; });
    return Promise.all([liveP, costP]).then(function (r) {
      let cost = r[1];
      if (cost && cost.unitCost != null) costMemory.remember(catseq, cost);
      else {   // Catalog couldn't give the cost right now: use the last one it gave for this color, marked with its date
        const m = costMemory.recall(catseq);
        if (m) cost = Object.assign({}, cost || {}, { unitCost: m.unitCost, uom: (cost && cost.uom) || m.uom, rollCost: (cost && cost.rollCost) || m.rollCost, remembered: true, at: m.at });
      }
      const out = { catseq: catseq, cached: cached, live: r[0], cost: cost, errors: { cost: costErr, live: liveErr } };
      // carpet pad: how many square yards are in a roll (read from the catalog's own text for the item)
      try { const pr = require('./padRoll'); out.rollSY = (cost && cost.rollSY) || pr.fromRecords([r[0], cached && { style: cached.style || cached.s }]) || null; } catch (e) { out.rollSY = null; }
      // Both lookups failed: is Catalog down, or is it only this item? Ask it for something small to tell.
      if (!r[0] && !r[1] && (liveErr || costErr)) {
        return client.catalogGet('producttypes', { company: config.rollmaster.company }, { timeoutMs: 5000, retries: 0 })
          .then(function () { out.rmUp = true; }, function () { out.rmUp = false; })
          .then(function () { return ok(out); });
      }
      return ok(out);
    });
  },

  // Read-only PRICE PROBE: for one product (by ?catseq= or ?style=NAME), compare
  // Catalog's productpagedetails (what the app uses now) vs productprice (the
  // customer sell price Catalog actually quotes). Reveals the true cost + sell
  // fields so app pricing can mirror a Catalog quote. ?customer= & ?customertype=
  // scope the customer price (defaults from config/none).
  'GET /api/rollmaster/price-probe': function (q) {
    let catseq = (q.get('catseq') || '').trim();
    const styleQ = (q.get('style') || '').trim();
    const extra = {};
    ['customer', 'customertype', 'shipto', 'branch', 'company'].forEach(function (k) { const v = q.get(k); if (v) extra[k] = v; });
    function pickNums(obj) {
      // surface every numeric-looking field so the real cost/retail keys are visible
      const out = {};
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        Object.keys(obj).forEach(function (k) { const n = parseFloat(String(obj[k]).replace(/[^0-9.\-]/g, '')); if (isFinite(n) && /price|cost|retail|sell|margin|gm|list|amt|amount/i.test(k)) out[k] = obj[k]; });
      }
      return out;
    }
    function unwrap(j) { return Array.isArray(j) ? (j[0] || null) : j; }
    if (!catseq && styleQ) {
      const hit = (rmCatalog.search(styleQ, 5) || [])[0];
      if (hit) catseq = hit.catseq;
    }
    if (!catseq) return Promise.resolve(ok({ ok: false, message: 'Pass ?catseq=... or ?style=NAME (style not found in catalog).' }));
    const details = rmCatalog.livePrice(catseq, extra).then(unwrap).catch(function (e) { return { error: (e && (e.friendly || e.message)) || 'err' }; });
    const custPrice = client.catalogGet('productprice', Object.assign({ catseq: catseq }, extra)).then(unwrap).catch(function (e) { return { error: (e && (e.friendly || e.message)) || 'err', status: e && e.status }; });
    const catDetail = client.catalogGet('catalogdetails', { catseq: catseq }).then(unwrap).catch(function (e) { return { error: (e && (e.friendly || e.message)) || 'err', status: e && e.status }; });
    return Promise.all([details, custPrice, catDetail]).then(function (r) {
      const d = r[0] || {}, p = r[1] || {}, cd = r[2] || {};
      return ok({
        ok: true, catseq: catseq, style: styleQ || null, customer: extra.customer || null, customertype: extra.customertype || null,
        productpagedetails: { priceFields: pickNums(d), allKeys: d && typeof d === 'object' ? Object.keys(d) : [] },
        productprice: { priceFields: pickNums(p), allKeys: p && typeof p === 'object' ? Object.keys(p) : [] },
        catalogdetails: { priceCostFields: pickNums(cd), allKeys: cd && typeof cd === 'object' ? Object.keys(cd) : [] },
      });
    });
  },

  // Read-only: how customer IDs / salesperson IDs / branches / types are formatted
  // in this account (config aggregates only — no customer PII). Guides customer writes.
  'GET /api/rollmaster/customer-config': function () {
    return client.customerConfigSample().then(function (r) { return ok(r); })
      .catch(function (e) { return { status: 502, body: { error: 'config_failed', detail: (e && e.detail) || null, message: (e && (e.friendly || client.friendlyError(e))) || 'Could not read customer config.' } }; });
  },

  // -------------------------------------------------------------------------
  // Catalog WRITE — Phase 1: app client -> Catalog customer.
  // GATED (/api/rollmaster/write/* requires the Liberty access code, see server.js).
  // Test-first: dryRun returns the exact payload without writing; the /test route
  // creates ONE clearly-labeled customer so the mapping can be verified in
  // Catalog before any auto-wiring on client save.
  // -------------------------------------------------------------------------

  // Create (or dry-run) a Catalog customer from an app client.
  // Body: { client: {...} }  OR  { clientId: "..." } (looked up in the sync store).
  // Options (body or query): dryRun, slsId, cid, whse, company, custType, priceLevel.
  'POST /api/rollmaster/write/customer': function (q, body) {
    body = body || {};
    const opts = {
      dryRun: body.dryRun === true || q.get('dryRun') === '1' || q.get('dryRun') === 'true',
      slsId: body.slsId || q.get('slsId') || undefined,
      cid: body.cid || q.get('cid') || undefined,
      whse: body.whse || q.get('whse') || undefined,
      company: body.company || q.get('company') || undefined,
      custType: body.custType || q.get('custType') || undefined,
      terr: body.terr || q.get('terr') || undefined,
      priceLevel: body.priceLevel || q.get('priceLevel') || undefined,
      taxId: body.taxId || q.get('taxId') || undefined,
    };
    let appClient = body.client || null;
    if (!appClient && body.clientId) {
      const all = sync.liveRecords('clients');
      appClient = all.filter(function (c) { return c && c.clientId === body.clientId; })[0] || null;
      if (!appClient) return Promise.resolve({ status: 404, body: { error: 'client_not_found', clientId: body.clientId } });
    }
    if (!appClient) return Promise.resolve(bad('Provide client (object) or clientId.'));
    return rmWrite.createCustomer(appClient, opts).then(function (r) {
      return ok(r);
    }).catch(function (e) {
      logger.error('rm_write_customer_failed', { code: e && e.code, status: e && e.status });
      return { status: 502, body: { error: 'write_failed', detail: (e && e.detail) || null, message: (e && (e.friendly || client.friendlyError(e))) || 'Customer write failed.' } };
    });
  },

  // Create (or dry-run) a Catalog QUOTE from a computed app quote.
  // Body: { client, rooms:[...], extras:[...], projectName, quoteStatus?, cid? }
  // The frontend sends already-computed lines; this never recomputes pricing.
  'POST /api/rollmaster/write/quote': function (q, body) {
    body = body || {};
    const opts = {
      dryRun: body.dryRun === true || q.get('dryRun') === '1' || q.get('dryRun') === 'true',
      cid: body.cid || q.get('cid') || undefined,
      quoteStatus: body.quoteStatus || q.get('quoteStatus') || undefined,
      jobType: body.jobType || q.get('jobType') || undefined,
      salesRep: body.salesRep || q.get('salesRep') || undefined,
      margin: (body.margin != null ? Number(body.margin) : (q.get('margin') ? Number(q.get('margin')) : undefined)), // quote margin % → labor sell
    };
    if (!body.client) return Promise.resolve(bad('Provide client and rooms.'));
    return rmWrite.createQuote(body, opts).then(function (r) { return ok(r); }).catch(function (e) {
      logger.error('rm_write_quote_failed', { code: e && e.code, status: e && e.status });
      return { status: 502, body: { error: 'quote_write_failed', detail: (e && e.detail) || null, message: (e && (e.friendly || client.friendlyError(e))) || 'Quote write failed.' } };
    });
  },

  // Create ONE labeled test customer (or dry-run it). Verify it inside Catalog.
  'POST /api/rollmaster/write/customer/test': function (q, body) {
    body = body || {};
    const opts = {
      dryRun: body.dryRun === true || q.get('dryRun') === '1' || q.get('dryRun') === 'true',
      slsId: body.slsId || q.get('slsId') || undefined,
    };
    return rmWrite.createTestCustomer(opts).then(function (r) {
      return ok(r);
    }).catch(function (e) {
      logger.error('rm_write_test_failed', { code: e && e.code, status: e && e.status });
      return { status: 502, body: { error: 'write_failed', detail: (e && e.detail) || null, message: (e && (e.friendly || client.friendlyError(e))) || 'Test customer write failed.' } };
    });
  },

  // Read-only: the FULL list of field NAMES on a customer record (keys only, no
  // values — no PII). Used to find exact C_ field names for tax codes / job type /
  // territory so writes map to the right columns.
  'GET /api/rollmaster/customer-fields': function (q) {
    const alias = client.catalogAlias();
    const cust = (q.get('customer') || '').trim();
    if (cust) {
      // Detail of ONE customer — return only config/code fields (C_TERR, C_STAT,
      // C_TAXID, C_CUSTTYPE, address codes). These are not PII. Used to verify what
      // Catalog stored/auto-assigned (e.g. tax) after a write.
      return client.rmGetAuthed('/api/' + alias + '/customer?company=' + encodeURIComponent(config.rollmaster.company) + '&customer=' + encodeURIComponent(cust)).then(function (raw) {
        let j = raw.json || {};
        if (Array.isArray(j)) j = j[0] || {};
        else if (j && Array.isArray(j.data)) j = j.data[0] || {};
        else if (j && Array.isArray(j.Data)) j = j.Data[0] || {};
        const pick = {};
        ['C_CID', 'C_TERRFLAG', 'C_TERR', 'C_STAT', 'C_TAXID', 'C_CUSTTYPE', 'C_CTYST', 'C_CITY', 'C_STATE', 'C_ZIPCD', 'C_SLSID', 'C_PRICE', 'C_JOBTYPE'].forEach(function (k) { if (j[k] !== undefined) pick[k] = j[k]; });
        // Every tax-related field WITH its value — reveals which fields hold the
        // state code (e.g. "NC") and county code (e.g. "060"), so customer writes
        // can set both and match Catalog's full tax.
        const taxFields = {};
        Object.keys(j).forEach(function (k) { if (/tax/i.test(k)) taxFields[k] = j[k]; });
        return ok({ ok: true, customer: cust, fields: Object.keys(j), config: pick, taxFields: taxFields });
      }).catch(function (e) { return { status: 502, body: { error: 'detail_failed', detail: (e && e.detail) || null, message: (e && (e.friendly || client.friendlyError(e))) || 'Could not read customer detail.' } }; });
    }
    return client.rmGetAuthed('/api/' + alias + '/customers?company=' + encodeURIComponent(config.rollmaster.company)).then(function (r) {
      const j = r.json;
      const arr = Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : []));
      const keys = arr.length ? Object.keys(arr[0]) : [];
      const interesting = keys.filter(function (k) { return /tax|job|terr|lead|source|type|code/i.test(k); });
      return ok({ ok: true, count: arr.length, fieldCount: keys.length, fields: keys, likely: interesting });
    }).catch(function (e) { return { status: 502, body: { error: 'fields_failed', detail: (e && e.detail) || null, message: (e && (e.friendly || client.friendlyError(e))) || 'Could not read customer fields.' } }; });
  },

  // Read-only: verify a mirrored order — header financials + line summary.
  // (The business's own order; used to confirm material/labor/total mirror.)
  'GET /api/rollmaster/order-read': function (q) {
    const alias = client.catalogAlias();
    const co = encodeURIComponent(config.rollmaster.company);
    const br = encodeURIComponent(config.rollmaster.branch);
    const order = (q.get('order') || '').trim();
    if (!order) return Promise.resolve(bad('order is required'));
    const oq = encodeURIComponent(order);
    return Promise.all([
      client.rmGetAuthed('/api/' + alias + '/order?company=' + co + '&branch=' + br + '&order=' + oq).then(function (r) { return r.json; }).catch(function (e) { return { __error: e.code }; }),
      client.rmGetAuthed('/api/' + alias + '/orderline?company=' + co + '&branch=' + br + '&order=' + oq + '&status=both').then(function (r) { return r.json; }).catch(function (e) { return { __error: e.code }; }),
    ]).then(function (a) {
      let h = a[0]; if (Array.isArray(h)) h = h[0] || {};
      const hdr = {};
      ['DMO_ORDNO', 'DMH_CUSTID', 'DMH_SHNAME', 'DMH_STATUSCODE', 'DMH_SALESREP1', 'DMH_JOBTYPE', 'DMH_JOBTOTAL', 'DMH_MATERIAL', 'DMH_INSTALL', 'DMH_ORDTOT'].forEach(function (k) { if (h && h[k] !== undefined) hdr[k] = h[k]; });
      const lines = (Array.isArray(a[1]) ? a[1] : []).map(function (l) {
        return { lnnum: l.DMI_LNNUM, catseq: l.DMI_CAT_SEQUENCE, style: l.DMI_STYLE, color: l.DMI_COLOR, wqty: l.DMI_WQUANTITY, squty: l.DMI_SQUANTITY, price: l.DMI_PRICE, total: l.DMI_TOTAL, tax: l.DMI_TAX, taxyn: l.DMI_TAXYN };
      });
      return ok({ ok: true, order: order, header: hdr, lineCount: lines.length, lines: lines });
    });
  },

  // Read-only: verify a mirrored QUOTE — header financials + line summary.
  'GET /api/rollmaster/quote-read': function (q) {
    const alias = client.catalogAlias();
    const co = encodeURIComponent(config.rollmaster.company);
    const br = encodeURIComponent(config.rollmaster.branch);
    const quote = (q.get('quote') || '').trim();
    if (!quote) return Promise.resolve(bad('quote is required'));
    const qq = encodeURIComponent(quote);
    return Promise.all([
      client.rmGetAuthed('/api/' + alias + '/quote?company=' + co + '&branch=' + br + '&quote=' + qq).then(function (r) { return r.json; }).catch(function (e) { return { __error: e.code }; }),
      client.rmGetAuthed('/api/' + alias + '/quoteline?company=' + co + '&branch=' + br + '&quote=' + qq).then(function (r) { return r.json; }).catch(function (e) { return { __error: e.code }; }),
    ]).then(function (a) {
      let h = a[0]; if (Array.isArray(h)) h = h[0] || {};
      const hdr = {};
      ['QMO_ORDNO', 'QMH_CUSTID', 'QMH_SHNAME', 'QMH_STATUSCODE', 'QMH_SALESREP1', 'QMH_JOBTYPE', 'QMH_JOBTOTAL', 'QMH_MATERIAL', 'QMH_INSTALL', 'QMH_ORDTOT', 'QMH_TAXTYPE'].forEach(function (k) { if (h && h[k] !== undefined) hdr[k] = h[k]; });
      let ls = a[1]; if (!Array.isArray(ls)) ls = ls ? [ls] : [];
      const lines = ls.map(function (l) {
        return { lnnum: l.QMI_LNNUM, catseq: l.QMI_CAT_SEQUENCE, pc: l.QMI_PRODCODE, style: l.QMI_STYLE, color: l.QMI_COLOR, wqty: l.QMI_WQUANTITY, squty: l.QMI_SQUANTITY, price: l.QMI_PRICE, total: l.QMI_TOTAL, tax: l.QMI_TAX, taxyn: l.QMI_TAXYN };
      });
      // Every tax/territory-related header field WITH its value, plus all header key names:
      // reveals where the quote stores Tax Code 1 (state) / Tax Code 2 (county).
      const taxHdr = {};
      if (h && typeof h === 'object') Object.keys(h).forEach(function (k) { if (/tax|terr/i.test(k)) taxHdr[k] = h[k]; });
      const bldHdr = {};
      if (h && typeof h === 'object') Object.keys(h).forEach(function (k) { if (/build|bldg/i.test(k)) bldHdr[k] = h[k]; });
      return ok({ ok: true, quote: quote, header: hdr, taxFields: taxHdr, buildingFields: bldHdr, headerKeys: (h && typeof h === 'object') ? Object.keys(h) : [], lineCount: lines.length, lines: lines });
    });
  },

  // The quotes Catalog has for one customer (client file -> "Pull quote from the catalog"): number, status, total, rep.
  // Catalog's quote list can be asked for one customer; when it ignores that and returns everyone, the rows are filtered here by customer id.
  // If the list cannot be read, the app falls back to asking for the quote number, so this never blocks an import.
  'GET /api/rollmaster/customer-quotes': function (q) {
    const cust = (q.get('customer') || '').trim().slice(0, 20);
    if (!cust) return Promise.resolve(bad('customer is required'));
    const alias = client.catalogAlias();
    const co = encodeURIComponent(config.rollmaster.company), br = encodeURIComponent(config.rollmaster.branch);
    const want = cust.toUpperCase();
    const S = function (v) { return (v == null ? '' : String(v)).trim(); };
    const base = '/api/' + alias + '/quote?company=' + co + '&branch=' + br;
    function list(j) { return Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : [])); }
    function numOf(h) { const ks = ['QMO_ORDNO', 'QMH_QRDNO', 'QMH_QUOTE', 'QMH_QUOTENO']; for (let i = 0; i < ks.length; i++) { if (h[ks[i]] != null && S(h[ks[i]])) return S(h[ks[i]]); } return ''; }
    function rowsFor(j) { return list(j).filter(function (h) { return h && typeof h === 'object' && S(h.QMH_CUSTID).toUpperCase() === want && numOf(h); }); }
    return client.rmGetAuthed(base + '&customer=' + encodeURIComponent(cust)).then(function (r) { return rowsFor(r.json); }).catch(function () { return []; })
      .then(function (rows) {
        if (rows.length) return rows;
        return client.rmGetAuthed(base).then(function (r) { return rowsFor(r.json); }).catch(function () { return []; });
      }).then(function (rows) {
        const seen = {}, out = [];
        rows.forEach(function (h) { const n = numOf(h); if (seen[n]) return; seen[n] = 1; out.push({ quote: n, status: S(h.QMH_STATUSCODE), total: parseFloat(String(h.QMH_JOBTOTAL != null ? h.QMH_JOBTOTAL : h.QMH_ORDTOT).replace(/[^0-9.\-]/g, '')) || 0, rep: S(h.QMH_SALESREP1), name: S(h.QMH_SHNAME) }); });
        out.sort(function (a, b) { return (parseInt(b.quote, 10) || 0) - (parseInt(a.quote, 10) || 0); });
        return ok({ ok: true, customer: cust, listed: out.length > 0, quotes: out.slice(0, 30) });
      }).catch(function (e) { return { status: 502, body: { error: 'customer_quotes_failed', message: 'Could not read the quote list from the catalog.' } }; });
  },

  // Grab a quote that was built in the catalog: header, priced lines (with dealer cost) and the customer.
  'GET /api/rollmaster/quote-import': function (q) {
    const quote = (q.get('quote') || '').trim().slice(0, 20);
    if (!quote) return Promise.resolve(bad('Enter the Catalog quote number.'));
    return rmImport.importQuote(quote).then(function (r) {
      return r.ok ? ok(r) : { status: 404, body: { error: 'quote_not_found', message: r.message } };
    }).catch(function (e) {
      logger.error('rm_quote_import_failed', { code: e && e.code, status: e && e.status });
      const nf = e && (e.status === 404 || e.code === 'not_found');
      return { status: nf ? 404 : 502, body: { error: nf ? 'quote_not_found' : 'quote_import_failed', message: nf ? ('Catalog has no quote ' + quote + '.') : ((e && (e.friendly || client.friendlyError(e))) || 'Could not read that quote from the catalog.') } };
    });
  },

  // Which Catalog products the app uses for quarter round / shoe mold / vapor barrier,
  // their dealer cost + unit of measure, and the other candidates considered.
  'GET /api/rollmaster/accessories': function () {
    return accessoryMaterialCosts().then(function (costs) { return ok({ ok: true, using: costs, candidates: resolveAccessories() }); });
  },

  // Labor PRICEBOOK: resolve every labor option (per flooring type) to its live
  // Catalog price, so the app prices labor from the catalog (not local rates).
  // { ftype: { install:{label:{catseq,price}}, demo:{...}, furniture:{catseq,price}, stairs:{catseq,price} }, extras:{...} }
  'GET /api/rollmaster/labor/pricebook': function () {
    const laborMap = require('./laborMap');
    const spec = laborMap.pricebookSpec();
    // collect unique catseqs
    const seqs = {};
    Object.keys(spec).forEach(function (ft) {
      const o = spec[ft];
      Object.keys(o.install).forEach(function (k) { seqs[o.install[k]] = 1; });
      Object.keys(o.demo).forEach(function (k) { seqs[o.demo[k]] = 1; });
      if (o.furniture) seqs[o.furniture] = 1;
      if (o.stairs) seqs[o.stairs] = 1;
      if (o.appliance) seqs[o.appliance] = 1;
    });
    Object.keys(laborMap.EXTRA).forEach(function (k) { if (laborMap.EXTRA[k]) seqs[laborMap.EXTRA[k]] = 1; });
    const unique = Object.keys(seqs);
    // fetch price for each (serialized, cached on the catalog module's live price)
    const priceOf = {};
    function parseP(j) { const n = parseFloat(String((j && j.PRICE) || '').replace(/[^0-9.\-]/g, '')); return isFinite(n) ? n : null; }
    // Single-flight: concurrent requests share one Catalog pull instead of piling up.
    if (global.__laborBookFlight) return global.__laborBookFlight;
    const chain = unique.reduce(function (ch, cs) {
      return ch.then(function () {
        if (LABOR_PRICE_CACHE[cs] != null) { priceOf[cs] = LABOR_PRICE_CACHE[cs]; return; }
        // one retry on a Catalog hiccup (e.g. right after a restart) before giving up
        function tryOnce() { return rmCatalog.unitCost(cs).catch(function () { return null; }); }
        return tryOnce().then(function (n) { return n != null ? n : new Promise(function (r) { setTimeout(r, 400); }).then(tryOnce); })
          .then(function (n) { priceOf[cs] = n; if (n != null) LABOR_PRICE_CACHE[cs] = n; });
      });
    }, Promise.resolve());
    const flight = chain.then(function () {
      saveLaborCache();
      const book = {};
      Object.keys(spec).forEach(function (ft) {
        const o = spec[ft]; const b = { install: {}, demo: {} };
        Object.keys(o.install).forEach(function (k) { b.install[k] = { catseq: o.install[k], price: priceOf[o.install[k]] }; });
        Object.keys(o.demo).forEach(function (k) { b.demo[k] = { catseq: o.demo[k], price: priceOf[o.demo[k]] }; });
        if (o.furniture) b.furniture = { catseq: o.furniture, price: priceOf[o.furniture] };
        if (o.stairs) b.stairs = { catseq: o.stairs, price: priceOf[o.stairs] };
        if (o.appliance) b.appliance = { catseq: o.appliance, price: priceOf[o.appliance] };
        book[ft] = b;
      });
      const extras = {};
      Object.keys(laborMap.EXTRA).forEach(function (k) { const cs = laborMap.EXTRA[k]; if (cs) extras[k] = { catseq: cs, price: priceOf[cs] }; });
      const missing = unique.filter(function (cs) { return priceOf[cs] == null; }).length;
      return Promise.all([accessoryMaterialCosts().catch(function () { return {}; }), refinishExtraCosts().catch(function () { return {}; }), sergingInfo().catch(function () { return { found: false }; }), rrLaborInfo('install').catch(function () { return { found: false }; }), rrLaborInfo('template').catch(function () { return { found: false }; }), backerBoardInfo().catch(function () { return { found: false }; }), subfloorInfo().catch(function () { return null; })]).then(function (both) {
        const materials = both[0];
        return ok({ ok: true, pricebook: book, extras: extras, materials: materials, refinishExtras: both[1], serging: both[2], runnerInstall: both[3], runnerTemplate: both[4], backerBoard: both[5], subfloor: both[6], missing: missing, total: unique.length });
      });
    });
    global.__laborBookFlight = flight;
    const done = function () { global.__laborBookFlight = null; };
    flight.then(done, done);
    return flight;
  },

  // Read-only: ship-to codes for a customer — Catalog says the TAX CODES on a job come
  // from the customer + ship-to code combination (/shiptocode), which has no POST, so county
  // tax must be set by hand in Customer Maintenance for brand-new customers. This lets us
  // verify what a customer actually has. Returns field names + only tax/code-type values
  // (no addresses). Tries both endpoint spellings Catalog mentioned.
  'GET /api/rollmaster/shiptocodes': function (q) {
    const alias = client.catalogAlias();
    const co = encodeURIComponent(config.rollmaster.company);
    const cust = (q.get('customer') || '').trim();
    const tried = [];
    function attempt(ep) {
      const url = '/api/' + alias + '/' + ep + '?company=' + co + (cust ? '&customer=' + encodeURIComponent(cust) : '');
      return client.rmGetAuthed(url).then(function (r) {
        let j = r.json;
        const arr = Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : (j && typeof j === 'object' ? [j] : [])));
        const keys = arr.length ? Object.keys(arr[0]) : [];
        const rows = arr.slice(0, 10).map(function (row) {
          const o = {};
          Object.keys(row).forEach(function (k) { if (/tax|ship|code|seq|cid|cust/i.test(k) && !/addr|name|phone|email|city|zip/i.test(k)) o[k] = row[k]; });
          return o;
        });
        return { ep: ep, count: arr.length, keys: keys, rows: rows };
      }).catch(function (e) { tried.push({ ep: ep, error: (e && e.code) || 'failed', detail: (e && e.detail) || null }); return null; });
    }
    return attempt('shiptocode').then(function (a) { return a || attempt('shiptocodes'); }).then(function (a) {
      if (a) return ok({ ok: true, endpoint: a.ep, count: a.count, fields: a.keys, rows: a.rows });
      return { status: 502, body: { error: 'shiptocode_failed', tried: tried, message: 'Neither /shiptocode nor /shiptocodes returned data.' } };
    });
  },

  // Read-only: the state/county tax codes Catalog has for ONE customer (from its ship-to
  // codes: CADD_TAXCD1 = state, CADD_TAXCD2 = county). Used to warn before a quote is sent
  // for a customer whose county tax code was never entered (the API cannot set it).
  'GET /api/rollmaster/customer-tax': function (q) {
    const alias = client.catalogAlias();
    const co = encodeURIComponent(config.rollmaster.company);
    const cust = (q.get('customer') || '').trim();
    if (!cust) return Promise.resolve(bad('customer is required'));
    function norm(v) { return String(v == null ? '' : v).trim().toUpperCase(); }
    const want = norm(cust);
    return client.rmGetAuthed('/api/' + alias + '/shiptocodes?company=' + co + '&customer=' + encodeURIComponent(cust)).then(function (r) {
      const j = r.json;
      const arr = Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : []));
      const rows = arr.filter(function (x) { return norm(x.CADD_CUST) === want; }).map(function (x) {
        return { addrCode: norm(x.CADD_ADDRCD), state: norm(x.CADD_TAXCD1), county: norm(x.CADD_TAXCD2) };
      });
      return ok({ ok: true, customer: cust, found: rows.length > 0, rows: rows });
    }).catch(function (e) { return { status: 502, body: { error: 'customer_tax_failed', message: (e && (e.friendly || client.friendlyError(e))) || 'Could not read tax codes.' } }; });
  },

  // Read-only: tax regions + tax codes, to learn how quote tax is assigned.
  'GET /api/rollmaster/tax-info': function (q) {
    const alias = client.catalogAlias();
    const co = encodeURIComponent(config.rollmaster.company);
    const region = q.get('region') ? ('&region=' + encodeURIComponent(q.get('region'))) : '';
    function g(ep) { return client.rmGetAuthed('/api/' + alias + '/' + ep).then(function (r) { return r.json; }).catch(function (e) { return { __error: e.code, detail: e.detail }; }); }
    return Promise.all([ g('regiontax?company=' + co + region), g('taxcode?company=' + co) ]).then(function (a) {
      return ok({ ok: true, regiontax: a[0], taxcodes: a[1] });
    });
  },

  // TEST: PATCH a quote with arbitrary extra fields (to discover how to set tax
  // codes on a quote). Gated under /write. Body/query: quote + any fields.
  'POST /api/rollmaster/write/quote/patch': function (q, body) {
    body = body || {};
    const alias = client.catalogAlias();
    const quote = body.quote || q.get('quote');
    if (!quote) return Promise.resolve(bad('quote is required'));
    const params = { company: config.rollmaster.company, branch: config.rollmaster.branch, quote: quote };
    // merge any extra fields from body (e.g. { taxtype:'NC', taxcd1:'NC', taxcd2:'060' })
    Object.keys(body).forEach(function (k) { if (k !== 'quote') params[k] = body[k]; });
    const qs = Object.keys(params).map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
    return client.rmPatchAuthed('/api/' + alias + '/quote?' + qs, null).then(function (r) {
      return ok({ ok: true, sent: params, response: r.json });
    }).catch(function (e) { return { status: 502, body: { error: 'patch_failed', detail: (e && e.detail) || null, message: (e && (e.friendly || client.friendlyError(e))) } }; });
  },

  // TAX PROBE for ONE named quote (e.g. 4829). Without apply=1 it only READS the quote header and
  // lists every tax-looking field. With apply=1 it tries to set the state/county tax code ON THAT QUOTE
  // (PATCH, one candidate field name at a time, reading the header back after each) and reports which
  // field name Catalog actually accepted. Touches nothing but the quote named. Gated under /write.
  //   /api/rollmaster/write/tax-probe?quote=4829                         (read only)
  //   /api/rollmaster/write/tax-probe?quote=4829&apply=1&county=090      (try to set county code)
  'GET /api/rollmaster/write/tax-probe': function (q) {
    const alias = client.catalogAlias();
    const co = config.rollmaster.company, br = config.rollmaster.branch;
    const quote = (q.get('quote') || '').trim();
    if (!quote) return Promise.resolve(bad('quote is required'));
    const apply = q.get('apply') === '1';
    const county = (q.get('county') || '').trim();
    const state = (q.get('state') || 'NC').trim().toUpperCase();
    function readHeader() {
      return client.rmGetAuthed('/api/' + alias + '/quote?company=' + encodeURIComponent(co) + '&branch=' + encodeURIComponent(br) + '&quote=' + encodeURIComponent(quote)).then(function (r) {
        let h = r.json; if (Array.isArray(h)) h = h[0] || {}; else if (h && Array.isArray(h.data)) h = h.data[0] || {};
        return h || {};
      });
    }
    function taxView(h) {
      const o = {};
      Object.keys(h).forEach(function (k) { if (/TAX|TOT|JOB/i.test(k)) o[k] = h[k]; });
      return o;
    }
    return readHeader().then(function (before) {
      const out = { ok: true, quote: quote, before: taxView(before), applied: apply };
      if (!apply) { out.hint = 'Add &apply=1&county=090 (and &state=NC) to try setting the code on this quote.'; return ok(out); }
      if (!county) return ok(Object.assign(out, { ok: false, error: 'county is required with apply=1' }));
      const taxKeys = Object.keys(before).filter(function (k) { return /TAX/i.test(k); });
      const c2 = taxKeys.filter(function (k) { return /(CD|CODE)2$|2$/i.test(k); });
      const c1 = taxKeys.filter(function (k) { return /(CD|CODE)1$|1$/i.test(k); });
      const cands = [];
      function add(name, val) { if (!cands.some(function (x) { return x.name === name; })) cands.push({ name: name, val: val }); }
      c2.forEach(function (k) { add(k, county); add(k.replace(/^QMH_/i, '').toLowerCase(), county); });
      ['taxcd2', 'taxcode2', 'taxcd2code', 'tax2'].forEach(function (n) { add(n, county); });
      out.stateFieldsSeen = c1; out.countyFieldsSeen = c2; out.tries = [];
      let chain = Promise.resolve(false);
      cands.forEach(function (c) {
        chain = chain.then(function (done) {
          if (done) return true;
          const params = { company: co, branch: br, quote: quote };
          params[c.name] = c.val;
          const qs = Object.keys(params).map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
          return client.rmPatchAuthed('/api/' + alias + '/quote?' + qs, null).then(function (r) {
            return readHeader().then(function (after) {
              const changed = {};
              Object.keys(after).forEach(function (k) { if (String(after[k]) !== String(before[k]) && /TAX|TOT|JOB/i.test(k)) changed[k] = { was: before[k], now: after[k] }; });
              const took = Object.keys(changed).length > 0;
              out.tries.push({ field: c.name, patchStatus: r.status, changed: took ? changed : null });
              if (took) { out.accepted = c.name; out.after = taxView(after); }
              return took;
            });
          }).catch(function (e) { out.tries.push({ field: c.name, error: (e && (e.code || e.status)) || 'failed', detail: (e && e.detail) || null }); return false; });
        });
      });
      return chain.then(function (done) { if (!done) out.accepted = null; out.state = state; return ok(out); });
    }).catch(function (e) { return { status: 502, body: { error: 'tax_probe_failed', message: (e && (e.friendly || client.friendlyError(e))) || 'Could not read the quote.', detail: (e && e.detail) || null } }; });
  },

  // Read-only: walk the Catalog product-type -> product-code tree so we can
  // locate every LABOR product code (labor items have no manufacturer and are
  // excluded from the main catalog cache). One call reveals the structure.
  'GET /api/rollmaster/labor/discover': function () {
    const co = config.rollmaster.company;
    function asArr(j) { return Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : [])); }
    function ptOf(t) { return t.PRODTYPE || t.PT_CODE || t.PT_PRODTYPE || t.prodtype || t.CODE || (t && Object.values(t)[0]) || ''; }
    return client.catalogGet('producttypes', { company: co }).then(function (ptJson) {
      const types = asArr(ptJson);
      const out = [];
      return types.reduce(function (chain, t) {
        const pt = ptOf(t);
        return chain.then(function () {
          return client.catalogGet('productcodes', { company: co, prodtype: pt }).then(function (pcJson) {
            out.push({ prodtype: pt, type: t, codes: asArr(pcJson) });
          }).catch(function (e) { out.push({ prodtype: pt, type: t, error: e.code || 'error' }); });
        });
      }, Promise.resolve()).then(function () { return ok({ ok: true, typeCount: types.length, tree: out }); });
    }).catch(function (e) { return { status: 502, body: { error: 'discover_failed', detail: (e && e.detail) || null, message: (e && (e.friendly || client.friendlyError(e))) } }; });
  },

  // Read-only: list the labor STYLES (with catseq + price) under one labor product
  // code, so each app labor component can attach the correct Catalog labor line.
  'GET /api/rollmaster/labor/styles': function (q) {
    const co = config.rollmaster.company;
    const prodcode = (q.get('prodcode') || '').trim();
    const prodtype = (q.get('prodtype') || '').trim();
    if (!prodcode) return Promise.resolve(bad('prodcode is required'));
    function asArr(j) { return Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : [])); }
    return client.catalogGet('productstyles', { company: co, prodcode: prodcode, prodtype: prodtype }).then(function (j) {
      return ok({ ok: true, prodcode: prodcode, prodtype: prodtype, count: asArr(j).length, styles: asArr(j) });
    }).catch(function (e) { return { status: 502, body: { error: 'styles_failed', detail: (e && e.detail) || null, message: (e && (e.friendly || client.friendlyError(e))) } }; });
  },

  // Read-only: order reference codes needed to build quotes/orders —
  // job types (JT_CODE), quote status codes (jobstats jstattype=quote), and
  // sales reps (SAL_INITIALS). Config lists only, no customer data.
  'GET /api/rollmaster/order-refs': function () {
    const alias = client.catalogAlias();
    const co = encodeURIComponent(config.rollmaster.company);
    function g(ep) { return client.rmGetAuthed('/api/' + alias + '/' + ep).then(function (r) { return r.json; }).catch(function (e) { return { __error: e.code || 'error', detail: (e && e.detail) || null }; }); }
    return Promise.all([
      g('ordertype?company=' + co),
      g('jobstats?company=' + co + '&jstattype=quote'),
      g('jobstats?company=' + co + '&jstattype=order'),
      g('salesreps?company=' + co),
    ]).then(function (a) {
      return ok({ ok: true, jobTypes: a[0], quoteStatuses: a[1], orderStatuses: a[2], salesReps: a[3] });
    });
  },

  // Clean read-only health check: proves LIVE vs MOCK + auth, no business data,
  // no secret. Hits Catalog's documented /api/demo/version in live mode.
  'GET /api/rollmaster/health': function () {
    return client.ping().then(function (p) {
      const d = client.getDiagnostics();
      return ok({
        mode: config.mock ? 'mock' : 'live',
        configured: config.isLive,
        apiKeyConfigured: !!config.rollmaster.apiKey || config.rollmaster.authScheme === 'basic',
        baseUrlConfigured: !!config.rollmaster.baseUrl,
        authScheme: config.rollmaster.authScheme,
        account: config.rollmaster.account,
        baseUrl: config.rollmaster.baseUrl,
        healthPath: config.rollmaster.healthPath,
        ping: p,
        lastSuccessAt: d.lastSuccessAt,
        lastError: d.lastError,
        lastLatencyMs: d.lastLatencyMs,
        apiVersion: d.apiVersion,
      });
    });
  },

  'GET /api/rollmaster/diagnostics': function () {
    // include a small sample of raw fields actually present (first page), no secrets
    return client.searchProducts({}).then(function (list) {
      const avail = mapping.fieldAvailability(list);
      const sampleRawKeys = list.length && list[0].rawRollMasterData ? Object.keys(list[0].rawRollMasterData) : [];
      const unknownTypes = list.filter(function (p) { return p.flooringType === 'unknown'; }).length;
      return ok({
        connection: client.getDiagnostics(),
        cache: cache.stats(),
        manufacturerCount: new Set(list.map(function (p) { return p.manufacturer; }).filter(Boolean)).size,
        productCount: list.length,
        unknownMappedProducts: unknownTypes,
        fieldAvailability: avail,
        rawFieldKeysSeen: sampleRawKeys,
        mockMode: config.mock,
      });
    }).catch(function (err) {
      return ok({ connection: client.getDiagnostics(), cache: cache.stats(), error: client.friendlyError(err), mockMode: config.mock });
    });
  },

  'GET /api/rollmaster/manufacturers': function () {
    return cache.wrap('manufacturers', config.cache.manufacturersTtlMs, client.listManufacturers).then(ok);
  },

  'GET /api/rollmaster/styles': function (q) {
    const mid = q.get('manufacturerId');
    if (!mid) return Promise.resolve(bad('manufacturerId is required'));
    if (!/^[\w .&/\-]{1,120}$/.test(mid)) return Promise.resolve(bad('invalid manufacturerId'));
    return cache.wrap('styles:' + mid, config.cache.stylesTtlMs, function () { return client.listStyles(mid); }).then(ok);
  },

  'GET /api/rollmaster/colors': function (q) {
    const sid = q.get('styleId');
    if (!sid) return Promise.resolve(bad('styleId is required'));
    if (!/^[\w .&/\-]{1,120}$/.test(sid)) return Promise.resolve(bad('invalid styleId'));
    return cache.wrap('colors:' + sid, config.cache.colorsTtlMs, function () { return client.listColors(sid); }).then(ok);
  },

  'GET /api/rollmaster/products': function (q) {
    const search = (q.get('search') || '').slice(0, 120);
    const manufacturerId = (q.get('manufacturerId') || '').slice(0, 120) || undefined;
    const styleId = (q.get('styleId') || '').slice(0, 120) || undefined;
    const key = 'products:' + JSON.stringify({ search, manufacturerId, styleId });
    return cache.wrap(key, config.cache.productsTtlMs, function () {
      return client.searchProducts({ search: search, manufacturerId: manufacturerId, styleId: styleId });
    }).then(function (list) { return ok({ count: list.length, products: list.map(publicProduct) }); });
  },

  'GET /api/rollmaster/product': function (q) {
    const id = q.get('id');
    if (!id) return Promise.resolve(bad('id is required'));
    return client.getProduct(id).then(function (p) {
      if (!p) return { status: 404, body: { error: 'not_found' } };
      return ok({ product: publicProduct(p) });
    });
  },

  // ---- Adhesives for glue-down floors: rules per manufacturer, coverage, and Catalog product + cost ----
  // Trim piece lengths the team has typed (stair tread, nose, T-mold ...), shared so each product is typed once.
  // ---- Payments from the card processor (Payrilla): history + live ----
  'GET /api/payments': function (q, body, req) {
    const py = require('./payrilla');
    if (py.configured()) py.sync({ minGapMs: 30000 }).catch(function () {});   // keeps it fresh even when the webhook is not set up yet
    const host = String((req && req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '');
    const st = py.status();
    st.webhookUrl = host && !/^localhost|^127\./.test(host) ? 'https://' + host + '/api/payrilla/webhook' : '';
    const l = py.list({ since: q.get('since') || '', limit: q.get('limit') || '' });
    return Promise.resolve(ok(Object.assign({ now: new Date().toISOString() }, st, l)));
  },
  // A paper check recorded by hand (with pictures of it kept in the client photo store under photoKey "check_<random>").
  'POST /api/payments/check': function (q, body, req) {
    const me = whoIs(req); const py = require('./payrilla');
    try { return Promise.resolve(ok({ ok: true, payment: py.addCheck(body || {}, me ? me.name : ((body && body.recordedBy) || '')) })); }   // who recorded it = the signed-in person
    catch (e) { return Promise.resolve(e && e.bad ? bad(e.message) : bad('Could not record that check.')); }
  },
  'POST /api/payments/check/update': function (q, body, req) {
    body = body || {}; const py = require('./payrilla');
    if (!whoIs(req)) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first.' } });
    const p = py.updateCheck(body.id, { photoIds: body.photoIds, photoKey: body.photoKey, note: body.note });
    return Promise.resolve(p ? ok({ ok: true, payment: p }) : { status: 404, body: { error: 'not_found', message: 'That check was not found.' } });
  },
  // A payment recorded by hand is never deleted: it is VOIDED (kept on the list with who, when and why, pictures kept), so the
  // money history stays complete. The old address (/delete) is kept for app versions that still call it.
  'POST /api/payments/check/delete': function (q, body, req) { return handlers['POST /api/payments/check/void'](q, body, req); },
  'POST /api/payments/check/void': function (q, body, req) {
    body = body || {}; const py = require('./payrilla'); const me = whoIs(req);
    const p0 = py.getPayment(body.id);
    if (!p0 || !p0.manual) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'That payment was not found.' } });
    if (!me || (me.role !== 'admin' && String(me.name).toLowerCase() !== String(p0.recordedBy || '').toLowerCase())) return Promise.resolve({ status: 403, body: { error: 'not_allowed', message: 'Only an admin, or whoever recorded the payment, can void it.' } });
    // once it is applied to an invoice or job, voiding it reopens a balance: an admin decision
    let applied = false; try { const L = require('./receivables/ledger'); const s = L.load(); applied = Object.keys(s.apps).some(function (k) { return s.apps[k].paymentId === p0.id && !s.apps[k].reversedAt; }); } catch (e) { applied = true; }
    if (applied && !require('./receivables/ledger').canCorrect(me)) return Promise.resolve({ status: 403, body: { error: 'owner_only', message: 'This payment is applied to an invoice, so voiding it reopens a balance. Only Marcus can do that for now.' } });
    const v = py.voidCheck(body.id, me.name, body.reason || 'Voided from the app');
    return Promise.resolve(ok({ ok: !!v, payment: v }));
  },
  'POST /api/payments/sync': function () {
    const py = require('./payrilla');
    return py.sync({ force: true }).then(function (r) { return ok(Object.assign({ status: py.status() }, { result: { ok: !!r.ok, added: r.added || 0, error: r.error || r.reason || '' } })); });
  },
  // Pull older payments from the gateway (the normal sync only looks back ~4 months): used to check clients' balances against what they actually paid.
  'POST /api/payments/backfill': function (q, body, req) {
    const me = whoIs(req); if (!me || me.role !== 'admin') return Promise.resolve({ status: 403, body: { error: 'admin_only', message: 'Only an admin can load older payments.' } });
    const py = require('./payrilla'); const from = String((body && body.from) || (new Date().getFullYear() - 1) + '-01-01');
    return py.sync({ force: true, from: from }).then(function (r) { return ok(Object.assign({ status: py.status(), from: from }, { result: { ok: !!r.ok, added: r.added || 0, error: r.error || r.reason || '' } })); });
  },
  // Phone notifications: each phone signs itself up (needs the person signed in, so a notice goes to the right person).
  'GET /api/push/status': function (q, body, req) {
    const me = whoIs(req); const push = require('./push');
    return Promise.resolve(ok(Object.assign({ signedIn: !!me, name: me ? me.name : '', role: me ? me.role : '' }, push.statusFor(me ? me.name : '', q.get('endpoint') || ''))));
  },
  'POST /api/push/subscribe': function (q, body, req) {
    const me = whoIs(req); if (!me) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first, so notifications go to the right person.' } });
    try { return Promise.resolve(ok(Object.assign({ ok: true }, require('./push').subscribe(me.name, body && body.subscription, req.headers['user-agent'])))); }
    catch (e) { return Promise.resolve({ status: 400, body: { error: e.message, message: e.friendly || 'Could not turn notifications on.' } }); }
  },
  'POST /api/push/unsubscribe': function (q, body) { return Promise.resolve(ok(Object.assign({ ok: true }, require('./push').unsubscribe(String(body && body.endpoint || ''))))); },
  'POST /api/push/test': function (q, body, req) {
    const me = whoIs(req); if (!me) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first.' } });
    return require('./push').sendTo(function (u) { return String(u).toLowerCase() === String(me.name).toLowerCase(); }, { title: 'Liberty OS', body: 'Notifications are on for ' + me.name + '. This is a test.', tag: 'test', url: '/' })
      .then(function (r) { return ok(Object.assign({ ok: true }, r)); });
  },
  'POST /api/push/morning': function (q, body, req) {
    const me = whoIs(req); if (!me || me.role !== 'admin') return Promise.resolve({ status: 403, body: { error: 'admin_only', message: 'Only an admin can send the morning notice.' } });
    return require('./push').sendMorning().then(function (r) { return ok(Object.assign({ ok: true }, r)); });
  },
  // Payrilla calls this when a payment happens. Open (no access code): a signed notice is recorded straight away; an unsigned one is never trusted, it just makes us ask Payrilla for the truth.
  'POST /api/payrilla/webhook': function (q, body, req) {
    const py = require('./payrilla');
    if (!py.configured()) return Promise.resolve({ status: 200, body: { ok: true, ignored: true } });
    const sig = req && req.headers && req.headers['x-signature'];
    if (sig) {
      if (!py.signatureOk(req.rawBody || '', sig)) return Promise.resolve({ status: 401, body: { ok: false, error: 'bad_signature' } });
      try { py.ingestEvent(body || {}); } catch (e) { /* the next sync covers it */ }
    }
    py.sync({ minGapMs: 5000 }).catch(function () {});
    return Promise.resolve({ status: 200, body: { ok: true } });
  },
  'GET /api/trim-lengths': function () { return Promise.resolve(ok({ lengths: require('./trimLengths').all() })); },
  'POST /api/trim-lengths': function (q, body, req) { return teamCall(function () { body = body || {}; if (!whoIs(req)) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page first.'; e.status = 401; throw e; } return require('./trimLengths').set(whoIs(req), body.name, body.len); }); },
  'GET /api/adhesives': function () {
    const kinds = {}; Object.keys(adhesives.KINDS).forEach(function (k) { kinds[k] = { label: adhesives.KINDS[k].label, measure: adhesives.KINDS[k].measure || 'SF', unit: adhesives.KINDS[k].unit }; });
    return Promise.resolve(ok({ ok: true, settings: adhesives.get(), kinds: kinds }));
  },
  'POST /api/adhesives': function (q, body) {
    const saved = adhesives.save(body || {}); adhesives.resetCache();
    return Promise.resolve(ok({ ok: true, settings: saved }));
  },
  // Which product/coverage/cost for each { kind, mfr } the quote needs.
  'POST /api/adhesives/resolve': function (q, body) {
    return adhesives.resolve((body || {}).needs).then(function (results) { return ok({ ok: true, results: results }); })
      .catch(function () { return ok({ ok: true, results: [] }); });
  },
  // ---- Custom products (flooring that is not in the catalog), shared by the team ----
  'GET /api/custom-products': function () { return Promise.resolve(ok({ ok: true, items: require('./customProducts').list() })); },
  'POST /api/custom-products': function (q, body, req) {
    try { const me = whoIs(req); return Promise.resolve(ok({ ok: true, item: require('./customProducts').upsert(body || {}, me && me.name) })); }
    catch (e) { return Promise.resolve({ status: e.status || 500, body: { error: e.code || 'error', message: e.friendly || e.message || 'Could not save.' } }); }
  },
  'POST /api/custom-products/delete': function (q, body) { return Promise.resolve(ok({ ok: true, deleted: require('./customProducts').remove((body || {}).id) })); },
  'GET /api/tile-grout-colors': function () {
    let colors = []; try { colors = adhesives.groutColors(); } catch (e) { colors = []; }
    return Promise.resolve(ok({ ok: true, colors: colors, spread: adhesives.TILE_GROUT.spread, defaultJoint: adhesives.TILE_GROUT.defaultJoint }));
  },
  'GET /api/adhesives/search': function (q) {
    return Promise.resolve(ok({ ok: true, items: adhesives.search(q.get('q') || '') }));
  },

  'POST /api/rollmaster/cache/clear': function () {
    cache.clear();
    return Promise.resolve(ok({ ok: true, cleared: true }));
  },

  // ---------- Google Calendar (Phase 1: one-way Blue Heron -> Google) ----------
  'GET /api/google/auth-url': function () {
    var r = google.getAuthUrl();
    if (r.error) return Promise.resolve(bad(r.message));
    return Promise.resolve(ok(r));
  },
  'POST /api/google/connect': function () {
    // mock-only convenience: marks the mock account connected (real flow uses /callback)
    if (!config.mockGoogle) return Promise.resolve(bad('Use the Google consent URL (/api/google/auth-url) in live mode.'));
    return google.exchangeCode('mock').then(function () { return ok({ ok: true, mock: true }); });
  },
  'GET /api/google/callback': function (q) {
    var code = q.get('code');
    if (!code) return Promise.resolve({ status: 400, body: '<html><body>Missing code.</body></html>', html: true });
    return google.exchangeCode(code)
      .then(function () { return { status: 200, body: '<html><body style="font:16px system-ui;padding:40px;text-align:center">Google Calendar connected. You can close this tab and return to Blue Heron.</body></html>', html: true }; })
      .catch(function (err) { return { status: 200, body: '<html><body style="font:16px system-ui;padding:40px;text-align:center">Connection failed: ' + google.friendlyError(err) + '</body></html>', html: true }; });
  },
  'GET /api/google/status': function () {
    return google.status().then(function (s) { return ok(s); });
  },
  'GET /api/google/calendars': function () {
    return google.listCalendars().then(function (list) { return ok({ calendars: list }); })
      .catch(function (err) { return ok({ calendars: [], error: google.friendlyError(err) }); });
  },
  'POST /api/google/disconnect': function () {
    return google.disconnect().then(function () { return ok({ ok: true }); });
  },
  'GET /api/google/diagnostics': function () {
    return google.status().then(function (s) { return ok({ connection: s, mockMode: config.mockGoogle, scopes: google.SCOPES, timeZone: config.google.timeZone }); });
  },
  'POST /api/google/sync-event': function (q, body) {
    var ev = body && body.event;
    if (!ev || !ev.startDateTime) return Promise.resolve(bad('event with startDateTime is required'));
    return google.syncEvent(ev)
      .then(function (r) { return ok(r); })
      .catch(function (err) { return ok({ googleSyncStatus: 'error', error: google.friendlyError(err) }); });
  },

  // =====================================================================
  //  LIBERTY AI  (Phase 1 — knowledge base / RAG, read-only)
  // =====================================================================

  // Chat: frontend sends ONLY { message, conversationId, userId, role, history }.
  // Retrieval, prompt construction, the LLM call and citations all happen here.
  'POST /api/ai/chat': function (q, body, req) {
    body = body || {};
    const signedIn = whoIs(req);                      // a signed-in person is filed under their real name, whatever the device says
    if (!body.message && !(Array.isArray(body.images) && body.images.length)) return Promise.resolve(bad('message or image is required'));
    return aiService.chat({
      message: body.message, conversationId: body.conversationId || null,
      // role comes only from the verified sign-in — never from what the browser says
      userId: (signedIn && signedIn.name) || body.userId || null, role: (signedIn && signedIn.role) || null, isOwner: !!(signedIn && team.isOwner(signedIn)), deviceId: body.deviceId || null,
      history: Array.isArray(body.history) ? body.history : [],
      images: Array.isArray(body.images) ? body.images : [],
      contextImages: Array.isArray(body.contextImages) ? body.contextImages : [],
    }).then(ok);
  },

  // One-time upload of the chats a device already holds, so they can be recalled later.
  // ---- Showroom Samples: the boards we physically have to show a client ----
  'GET /api/showroom': function (q) {
    return teamCall(function () {
      const all = q && q.get('all') === '1';
      const items = showroom.list({ q: q && q.get('q'), category: q && q.get('category'), includeInactive: all });
      showroom.refreshPrices();   // Catalog-linked boards: fetch / refresh live prices in the background
      return { samples: items.map(function (e) { return Object.assign({}, e, { out: showroomOut(e), price: showroomPrice(e) }); }), count: showroom.count() };
    });
  },
  'GET /api/showroom/candidates': function (q) {
    return teamCall(function () { return { candidates: showroom.candidates(q.get('manufacturer'), q.get('collection'), q.get('category'), 6) }; });
  },
  'GET /api/showroom/catalog': function (q) {
    // Price-list collections to pick from when adding a sample by hand.
    return teamCall(function () {
      // Catalog (what the quote builder prices from); the old built-in list only if Catalog is unavailable
      let rmReady = false; try { rmReady = rmCatalog.isReady(); } catch (e) { rmReady = false; }
      const out = rmReady ? [] : require('./ai/catalog/priceList').search({ text: q.get('q'), category: q.get('category') || undefined }).collections.slice(0, 20)
        .map(function (c) { return { key: showroom.keyOf(c), manufacturer: c.manufacturer, collection: c.collection, type: c.type, unit: c.unit, customerPrice: c.customerPrice, examples: c.examples.slice(0, 2) }; });
      let rmHits = [];
      try { if (q.get('q') && rmReady) rmHits = rmCatalog.search(q.get('q'), 25); } catch (e) { rmHits = []; }
      rmHits.forEach(function (g) { out.push({ key: ('rm|' + g.manufacturer + '|' + g.style).toLowerCase(), source: 'rollmaster', manufacturer: g.manufacturer, collection: g.style, type: 'Catalog', unit: null, customerPrice: null, examples: [g.colorCount + ' color' + (g.colorCount === 1 ? '' : 's')] }); });
      return { collections: out };
    });
  },
  'POST /api/showroom/add': function (q, body, req) {
    return teamCall(function () { body = body || {}; const me = whoIs(req); return showroom.add(body.items || body, (me && me.name) || body.by, body.source); });
  },
  'POST /api/showroom/update': function (q, body, req) {
    return teamCall(function () { body = body || {}; const me = whoIs(req); return { sample: showroom.update(body.id, body, (me && me.name) || body.by) }; });
  },
  'POST /api/showroom/remove': function (q, body) { return teamCall(function () { return { removed: showroom.remove((body || {}).id) }; }); },
  'POST /api/showroom/scan': function (q, body) {
    body = body || {};
    return showroomScan.scan({ image: body.image, mime: body.mime }).then(function (r) {
      if (r.ok) return ok(r);
      return { status: r.error === 'unavailable' ? 503 : (r.error === 'scan_failed' ? 502 : 400), body: { error: r.error, message: r.message } };
    });
  },

  // ---- Team sign-in (name + 4-digit PIN) and the personal home page ----
  'GET /api/team': function () { return Promise.resolve(ok({ employees: team.list() })); },
  'GET /api/team/me': function (q, body, req) {
    const me = whoIs(req);
    return Promise.resolve(me ? ok({ employee: me }) : { status: 401, body: { error: 'sign_in', message: 'Sign in again.' } });
  },
  'POST /api/team/login': function (q, body) { return teamCall(function () { body = body || {}; return team.login(body.id, body.pin); }); },
  // Owner approval (an admin's PIN) for a margin below the floor.
  'POST /api/team/approve-margin': function (q, body) {
    return teamCall(function () {
      body = body || {};
      const a = team.approveWithAdminPin(body.pin);
      logger.info('margin approved', { margin: body.margin, by: a.name });
      return { ok: true, approvedBy: a.name, margin: Number(body.margin) || null, at: new Date().toISOString() };
    });
  },
  'POST /api/team/contact': function (q, body, req) { return teamCall(function () { body = body || {}; return { employee: team.setContact(whoIs(req), body.id, body.email, body.phone) }; }); },
  'POST /api/team/pin': function (q, body, req) { return teamCall(function () { body = body || {}; return team.changePin(whoIs(req), body.pin, body.newPin); }); },
  'POST /api/team/reset-pin': function (q, body, req) { return teamCall(function () { return { employee: team.resetPin(whoIs(req), (body || {}).id) }; }); },
  'POST /api/team/employee': function (q, body, req) { return teamCall(function () { body = body || {}; return { employee: team.addEmployee(whoIs(req), body.name, body.role, { perms: body.perms, email: body.email, phone: body.phone }) }; }); },
  // Users & permissions (Marcus only): the list of permissions, and changing someone's
  'GET /api/team/permissions': function (q, body, req) {
    if (!team.isOwner(whoIs(req))) return Promise.resolve(ownerOnlyReply('Users & permissions are for Marcus only.'));
    return Promise.resolve(ok({ perms: team.PERMS, employees: team.list() }));
  },
  // Bank feeds, read-only, on Management (Marcus only, on his normal Liberty OS sign-in): balances and the bank's
  // transactions. Nothing in it changes Finance; imports, matching and every change stay behind the Finance sign-in.
  'GET /api/bank-feed': function (q, body, req) {
    const me = whoIs(req);
    if (!team.isOwner(me)) return Promise.resolve(ownerOnlyReply('Bank feeds are for Marcus only.'));
    try {
      const plaid = require('./finance/plaid'), fdb = require('./finance/db');
      const st = plaid.status();
      const f = { bankAccountId: q.get('account') || '', from: q.get('from') || '', to: q.get('to') || '', q: q.get('q') || '', limit: Math.min(Number(q.get('limit')) || 200, 500) };
      const txns = plaid.listLive(f);
      try { require('./finance/audit').record(me.name || 'Marcus', 'bank_feed_viewed', 'management', null, { filters: { account: !!f.bankAccountId, from: f.from || null, to: f.to || null, q: !!f.q }, rows: txns.length }); } catch (e) { /* the view still works */ }
      return Promise.resolve(ok({ configured: st.configured, connections: st.connections.map(function (c) { return { id: c.id, institution: c.institution, status: c.status, statusDetail: c.statusDetail, lastSyncOkAt: c.lastSyncOkAt,
        accounts: c.accounts.map(function (a) { return { id: a.id, name: a.name, mask: a.mask, type: a.type, subtype: a.subtype, liability: a.liability, currentCents: a.currentCents, availableCents: a.availableCents, limitCents: a.limitCents, balanceAt: a.balanceAt }; }) }; }),
        transactions: txns, limit: f.limit }));
    } catch (e) {
      return Promise.resolve({ status: 503, body: { error: 'finance_unavailable', message: 'Bank feeds can’t be read right now' + (e && e.code === 'storage_unavailable' ? ' (finance storage is not available on this server).' : '.') } });
    }
  },
  // ---- Bank deposits to assign (Marcus, admins, and anyone given "Bank deposits"): deposits in the live bank feed (Payrilla card deposits left out, they are already on the Payments page), to be matched to a client and what they were for ----
  // Read-only on Finance: it reads the feed the same way Management -> Bank feeds does and never changes it. Assigning records an
  // ordinary payment (Payments page) that remembers which bank deposit it came from; marking "not a customer payment" is kept on the payments side.
  'GET /api/bank-deposits': function (q, body, req) {
    const me = whoIs(req);
    if (!canBankDeposits(me)) return Promise.resolve(bankDepositsDenied());
    try {
      const plaid = require('./finance/plaid'), py = require('./payrilla'), BM = require('./bankMatch'), audit = require('./finance/audit');
      const st = plaid.status(), liab = {};
      st.connections.forEach(function (c) { c.accounts.forEach(function (a) { if (a.liability) liab[a.id] = 1; }); });
      const days = Math.min(Math.max(Number(q.get('days')) || 120, 7), 400);
      const from = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
      const ign = py.bankIgnored();
      const deps = plaid.listLive({ from: from, limit: 1000 }).filter(function (t) { return t.amountCents > 0 && !t.pending && !liab[t.bankAccountId] && !isPayrillaDeposit(t); });
      // 1) money already recorded by hand (a check entered when it came in) is the same money as the deposit: link it, never count it twice
      let links = py.bankLinkGroups();
      const waiting = function () { return deps.filter(function (t) { return !links[t.id] && !ign[t.id]; }); };
      let autoMatched = 0;
      try {
        BM.autoLinks(waiting(), py.all()).forEach(function (m) {
          const done = py.linkBankTxn([m.paymentId], m.txnId, me.name || 'Someone', 'auto');
          if (done.length) { autoMatched++; try { audit.record(me.name || 'Someone', 'bank_deposit_auto_matched', 'management', null, { bankTxnId: m.txnId, paymentId: m.paymentId, amountCents: done[0] && Math.round(done[0].amount * 100) }); } catch (e) { /* the link is kept */ } }
        });
      } catch (e) { /* matching is a help; the list still works */ }
      links = py.bankLinkGroups();
      // 2) what each waiting deposit probably is
      let ctx = { clients: {}, quotes: {} }, invoices = [];
      try { ctx = require('./receivables/sources').snapshot(); } catch (e) { /* no suggestions by amount */ }
      try { const ag = require('./receivables/aging').aging({}); invoices = ((ag.regular && ag.regular.rows) || []).concat((ag.downProgram && ag.downProgram.rows) || []).concat((ag.excluded && ag.excluded.rows) || []).filter(function (r) { return r.clientId; }); } catch (e) { /* ledger not available: quotes and names still work */ }
      let signed = [];
      try { signed = require('./quoteShare').signedDeposits(Object.keys(ctx.quotes || {}).map(function (k) { return ctx.quotes[k]; })); } catch (e) { /* signed quotes not readable: the other suggestions still work */ }
      const pool = BM.unlinkedManual(py.all());
      const rows = deps.map(function (t) {
        const grp = links[t.id] || null, ig = ign[t.id] || null;
        const row = { id: t.id, postedDate: t.postedDate, account: t.account, institution: t.institution, description: t.description || '', merchant: t.merchant || '', amountCents: t.amountCents,
          state: grp ? 'assigned' : ig ? 'ignored' : 'open', paymentId: grp ? grp[0].id : null, purpose: grp ? grp[0].purpose || '' : '', ignored: ig ? { by: ig.by, at: ig.at, reason: ig.reason } : null };
        if (grp) row.matched = grp.map(function (p) { return Object.assign(BM.brief(p, ctx.clients), { how: p.bankMatch ? p.bankMatch.how : 'created' }); });
        if (row.state === 'open') {
          row.recorded = BM.sameAmount(t, pool).map(function (p) { return BM.brief(p, ctx.clients); });
          row.combos = row.recorded.length ? [] : BM.combos(t, pool).map(function (c) { return c.map(function (p) { return BM.brief(p, ctx.clients); }); });
          row.suggest = BM.suggest(t, ctx, invoices, signed);
        }
        return row;
      });
      try { audit.record(me.name || 'Someone', 'bank_deposits_viewed', 'management', null, { rows: rows.length, from: from }); } catch (e) { /* the view still works */ }
      return Promise.resolve(ok({ configured: st.configured, from: from, deposits: rows, autoMatched: autoMatched, open: rows.filter(function (r) { return r.state === 'open'; }).length }));
    } catch (e) {
      return Promise.resolve({ status: 503, body: { error: 'finance_unavailable', message: 'Bank deposits can’t be read right now' + (e && e.code === 'storage_unavailable' ? ' (finance storage is not available on this server).' : '.') } });
    }
  },
  // Same money, two records: tie a payment (or the checks deposited together) that was recorded by hand to the bank deposit it turned out to be.
  'POST /api/bank-deposits/link': function (q, body, req) {
    const me = whoIs(req); body = body || {};
    if (!canBankDeposits(me)) return Promise.resolve(bankDepositsDenied());
    const py = require('./payrilla'), BM = require('./bankMatch'), id = String(body.bankTxnId || '').slice(0, 80);
    const ids = (Array.isArray(body.paymentIds) ? body.paymentIds : [body.paymentId]).map(function (x) { return String(x || '').slice(0, 80); }).filter(Boolean).slice(0, 6);
    if (!id || !ids.length) return Promise.resolve(bad('Pick the deposit and the payment it matches.'));
    let dep;
    try { dep = require('./finance/plaid').listLive({ limit: 1000, from: new Date(Date.now() - 420 * 86400000).toISOString().slice(0, 10) }).filter(function (t) { return t.id === id; })[0]; }
    catch (e) { return Promise.resolve({ status: 503, body: { error: 'finance_unavailable', message: 'Bank deposits can’t be read right now.' } }); }
    if (!dep || !(dep.amountCents > 0) || dep.pending) return Promise.resolve(bad('That deposit was not found in the bank feed.'));
    if (py.bankLinkGroups()[id]) return Promise.resolve(bad('That deposit is already matched to a payment.'));
    const pool = BM.unlinkedManual(py.all()), mine = ids.map(function (x) { return pool.filter(function (p) { return p.id === x; })[0]; });
    if (mine.some(function (p) { return !p; })) return Promise.resolve(bad('One of those payments is already matched to a deposit, voided, or not found.'));
    if (mine.reduce(function (t, p) { return t + BM.cents(p.amount); }, 0) !== dep.amountCents) return Promise.resolve(bad('Those payments do not add up to the deposit’s amount exactly.'));
    const done = py.linkBankTxn(ids, id, me.name || 'Someone', 'chosen');
    try { require('./finance/audit').record(me.name || 'Someone', 'bank_deposit_matched', 'management', null, { bankTxnId: id, paymentIds: ids }); } catch (e) { /* kept anyway */ }
    return Promise.resolve(ok({ ok: true, linked: done.length }));
  },
  // "Not the same deposit": undo a match that was made after the fact (a payment created FROM a deposit is voided on the Payments page instead).
  'POST /api/bank-deposits/unlink': function (q, body, req) {
    const me = whoIs(req); body = body || {};
    if (!canBankDeposits(me)) return Promise.resolve(bankDepositsDenied());
    const r = require('./payrilla').unlinkBankTxn(body.paymentId);
    if (!r) return Promise.resolve(bad('That payment was not matched to a bank deposit afterwards, so it cannot be unmatched here. If it was created from the deposit, void it instead.'));
    try { require('./finance/audit').record(me.name || 'Someone', 'bank_deposit_unmatched', 'management', null, { bankTxnId: r.was, paymentId: r.payment.id }); } catch (e) { /* kept anyway */ }
    return Promise.resolve(ok({ ok: true }));
  },
  'POST /api/bank-deposits/assign': function (q, body, req) {
    const me = whoIs(req); body = body || {};
    if (!canBankDeposits(me)) return Promise.resolve(bankDepositsDenied());
    const id = String(body.bankTxnId || '').slice(0, 80), clientId = String(body.clientId || '').slice(0, 80);
    if (!id) return Promise.resolve(bad('Pick a deposit.'));
    if (!clientId) return Promise.resolve(bad('Pick the client this deposit is from.'));
    const py = require('./payrilla');
    let dep;
    try { dep = require('./finance/plaid').listLive({ limit: 1000, from: new Date(Date.now() - 420 * 86400000).toISOString().slice(0, 10) }).filter(function (t) { return t.id === id; })[0]; }
    catch (e) { return Promise.resolve({ status: 503, body: { error: 'finance_unavailable', message: 'Bank deposits can’t be read right now.' } }); }
    if (!dep || !(dep.amountCents > 0) || dep.pending) return Promise.resolve(bad('That deposit was not found in the bank feed.'));
    if (isPayrillaDeposit(dep)) return Promise.resolve(bad('Payrilla card deposits are already on the Payments page, so they are not assigned from the bank.'));
    const have = py.bankLinks()[id]; if (have) return Promise.resolve(ok({ ok: true, already: true, payment: have }));
    // the same money may already be on the Payments page (a check entered when it came in): ask before recording it a second time
    try {
      const BM = require('./bankMatch'), same = BM.sameAmount({ postedDate: dep.postedDate, amountCents: dep.amountCents }, BM.unlinkedManual(py.all()));
      if (same.length && body.force !== true) return Promise.resolve({ status: 409, body: { error: 'possible_duplicate', message: 'This looks like money you already recorded: ' + same.slice(0, 3).map(function (p) { return (p.name || 'a payment') + ' — $' + Number(p.amount).toFixed(2) + ' on ' + String(p.at).slice(0, 10); }).join('; ') + '. Match it to that payment instead, so it is not counted twice.', candidates: same.slice(0, 3).map(function (p) { return BM.brief(p, {}); }) } });
    } catch (e) { /* the guard is a help */ }
    if (py.bankIgnored()[id]) return Promise.resolve(bad('That deposit was marked “not a customer payment”. Put it back on the list first.'));
    const type = py.MANUAL_KINDS[body.type] ? body.type : 'ach', purpose = py.PURPOSES[body.purpose] ? body.purpose : 'other';
    const label = py.PURPOSES[purpose], note = (label + (body.note ? ' — ' + String(body.note).slice(0, 200) : '')).slice(0, 300);
    // the amount and the date come from the bank, never from the screen
    const pay = { amount: dep.amountCents / 100, type: type, checkNo: String(body.checkNo || '').slice(0, 40), date: dep.postedDate, payer: String(body.payer || '').slice(0, 120), note: note, bankTxnId: id, purpose: purpose,
      photoKey: body.photoKey, photoIds: body.photoIds };
    const L = require('./receivables/ledger');
    const split = (Array.isArray(body.apply) && body.apply.length) || (Array.isArray(body.quotes) && body.quotes.length);
    return arCall(req, false, function (who) {
      if (split) return Object.assign({ ok: true }, L.recordSplit(who, { key: 'bank_' + id, clientId: clientId, apply: body.apply, quotes: body.quotes, payment: pay }));
      try { return { ok: true, payment: py.addCheck(Object.assign({ clientId: clientId, clientKey: 'bank_' + id }, pay), who && who.name ? who.name : 'Marcus') }; }
      catch (e) { if (e && e.bad) throw Object.assign(new Error(e.message), { friendly: e.message, status: 400, code: 'bad_payment' }); throw e; }
    });
  },
  'POST /api/bank-deposits/ignore': function (q, body, req) {
    const me = whoIs(req); body = body || {};
    if (!canBankDeposits(me)) return Promise.resolve(bankDepositsDenied());
    const py = require('./payrilla'), id = String(body.bankTxnId || '').slice(0, 80);
    if (!id) return Promise.resolve(bad('Pick a deposit.'));
    if (py.bankLinks()[id]) return Promise.resolve(bad('That deposit is already assigned to a payment.'));
    if (body.undo) return Promise.resolve(ok({ ok: py.unignoreBankTxn(id) }));
    return Promise.resolve(ok({ ok: true, ignored: py.ignoreBankTxn(id, me.name || 'Someone', body.reason) }));
  },
  'POST /api/team/access': function (q, body, req) { return teamCall(function () { body = body || {}; return { employee: team.setAccess(whoIs(req), body.id, { role: body.role, perms: body.perms }) }; }); },
  'POST /api/team/remove': function (q, body, req) { return teamCall(function () { return { removed: team.removeEmployee(whoIs(req), (body || {}).id) }; }); },
  'POST /api/team/goal': function (q, body, req) { return teamCall(function () { body = body || {}; return { employee: team.setGoal(whoIs(req), body.id, body.goalMonthly) }; }); },
  // ---- Closed Deals: each salesperson's closed deals and where they stand. Salespeople see their own; an admin can pick anyone or everyone. ----
  'GET /api/closed-deals': function (q, body, req) {
    return teamCall(function () {
      const me = whoIs(req);
      if (!me) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in to see your closed deals.'; e.status = 401; throw e; }
      const want = (q && q.get('employee')) || me.id;
      const closedDeals = require('./closedDeals');
      let seller = '', who = null;
      if (want === 'all') { if (me.role !== 'admin') { const e = new Error('not_yours'); e.code = 'not_yours'; e.friendly = 'You can only see your own deals.'; e.status = 403; throw e; } }
      else {
        if (!team.canView(me, want)) { const e = new Error('not_yours'); e.code = 'not_yours'; e.friendly = 'You can only see your own deals.'; e.status = 403; throw e; }
        who = want === me.id ? me : team.get(want);
        if (!who) { const e = new Error('unknown_employee'); e.code = 'unknown_employee'; e.friendly = 'That person is not on the team list.'; e.status = 404; throw e; }
        seller = who.name;
      }
      const rows = closedDeals.list(seller);
      const people = me.role === 'admin' ? team.list().map(function (p) { return { id: p.id, name: p.name }; }) : [];
      return { viewer: { id: me.id, name: me.name, role: me.role }, who: who ? { id: who.id, name: who.name } : { id: 'all', name: 'Everyone' }, canMarkPaid: me.role === 'admin', people: people, deals: rows, summary: closedDeals.summary(rows) };
    });
  },
  // ---- Purchase orders (Tools -> Orders, and the job in the client's file). Anyone signed in can work them. ----
  // The board: every closed deal with where its materials stand, and its POs.
  'GET /api/purchase-orders/board': function (q, body, req) {
    return teamCall(function () {
      const me = whoIs(req);
      if (!me) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page first.'; e.status = 401; throw e; }
      const POs = require('./purchaseOrders'), all = POs.list();
      const byQuote = {}; all.forEach(function (p) { (byQuote[p.quoteId] = byQuote[p.quoteId] || []).push(p); });
      const deals = require('./closedDeals').list('').map(function (d) { const a = POs.autoFor(d.quoteId); return Object.assign({}, d, { pos: byQuote[d.quoteId] || [], auto: a && !a.skipped ? { at: a.at, poNos: a.poNos || [], left: (a.left || []).length } : null }); });
      const known = {}; deals.forEach(function (d) { known[d.quoteId] = 1; });
      const loose = all.filter(function (p) { return !p.quoteId || !known[p.quoteId]; });   // POs made without a sold quote
      return { viewer: { id: me.id, name: me.name, role: me.role }, deals: deals, loose: loose };
    });
  },
  'GET /api/purchase-orders': function (q, body, req) {
    return teamCall(function () {
      if (!whoIs(req)) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page first.'; e.status = 401; throw e; }
      const POs = require('./purchaseOrders');
      /* every PO carries `deposit` when its job is signed but the deposit hasn't come through yet, so nobody orders materials that aren't paid for */
      const waiting = require('./closedDeals').depositsWaiting();
      const mark = function (po) { if (po && po.quoteId && waiting[po.quoteId]) po.deposit = waiting[po.quoteId]; return po; };
      if (q.get('id')) return { po: mark(POs.get(q.get('id'))) };
      return { pos: POs.list({ quoteId: q.get('quoteId') || '', clientId: q.get('clientId') || '' }).map(mark), deposits: waiting, noOrder: POs.noOrderMap() };
    });
  },
  'POST /api/purchase-orders': function (q, body, req) { return teamCall(function () { return { po: require('./purchaseOrders').create(whoIs(req), body) }; }); },
  // Invoices: the final bill for a job, sent to the customer as a link (see src/invoices.js)
  // First-generation invoices (payments matched on the phone, balance frozen when sent) are no longer made: invoices come from
  // the receivables ledger (/api/ar/invoice). An app version that still calls this is told to reload. AR_LEGACY_INVOICES=on re-opens it.
  'POST /api/invoices': function (q, body, req) {
    if (!/^(1|true|yes|on)$/i.test(String(process.env.AR_LEGACY_INVOICES || ''))) {
      return Promise.resolve({ status: 409, body: { error: 'app_out_of_date', message: 'This version of the app is out of date. Close the app completely and open it again, then send the invoice.' } });
    }
    return teamCall(function () {
      const r = require('./invoices').upsert(whoIs(req), body);
      return { token: r.token, link: require('./quoteShare').baseUrl(req) + '/i/' + r.token, invoice: r.invoice };
    });
  },
  // Turn the online Pay button off for an invoice (customers pay by check or bank transfer) and set what they are told instead.
  'POST /api/invoices/options': function (q, body, req) {
    return teamCall(function () { const r = require('./invoices').setOptions(whoIs(req), body); return { token: r.token, invoice: r.invoice }; });
  },
  // Edit an invoice after it was made (name/address, extra lines, payments received, a note to the customer)
  'POST /api/invoices/edit': function (q, body, req) {
    return teamCall(function () { const r = require('./invoices').edit(whoIs(req), body); return { token: r.token, invoice: r.invoice, link: require('./quoteShare').baseUrl(req) + '/i/' + r.token }; });
  },
  // One invoice as the team sees it (for the editor)
  'GET /api/invoices/one': function (q, body, req) {
    return teamCall(function () { const inv = require('./invoices').get(q.get('t') || ''); if (!inv) { const e = new Error('That invoice was not found.'); e.code = 'not_found'; e.friendly = e.message; e.status = 404; throw e; } return { invoice: inv }; });
  },
  // Cancel (void) an invoice that was made wrong: kept on record, its link shows it cancelled, the job can be invoiced again (the old "Delete invoice")
  'POST /api/invoices/delete': function (q, body, req) {
    return teamCall(function () { return require('./invoices').remove(whoIs(req), body && body.token, body && body.reason); });
  },
  // Read an old (pre-app) quote from a PDF or photo so it can be turned into an invoice. Nothing is saved here; the app shows it for checking first.
  'POST /api/invoices/read-quote': function (q, body, req) {
    if (!whoIs(req)) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first.' } });
    body = body || {};
    return require('./legacyQuote').read({ file: body.file, mime: body.mime, name: body.name }).then(function (r) {
      if (r.ok) return ok(r);
      return { status: r.error === 'unavailable' ? 503 : (r.error === 'scan_failed' ? 502 : 400), body: { error: r.error, message: r.message } };
    });
  },
  'GET /api/invoices': function (q, body, req) {
    return teamCall(function () { const inv = require('./invoices').forJob(q.get('jobId') || ''); return { invoice: inv, link: inv ? require('./quoteShare').baseUrl(req) + '/i/' + inv.token : '' }; });
  },
  // The short address a text carries for an invoice (random code, see src/invoices.js). SHORT_LINK_BASE (e.g. https://lfs.link) replaces the site address when a short domain is set up.
  'GET /api/invoices/short': function (q, body, req) {
    return teamCall(function () {
      if (!whoIs(req)) { const e = new Error('Sign in on the Home page first.'); e.code = 'sign_in'; e.friendly = e.message; e.status = 401; throw e; }
      const inv = require('./invoices'), code = inv.shortFor(q.get('t') || '');
      if (!code) { const e = new Error('That invoice was not found.'); e.code = 'not_found'; e.friendly = e.message; e.status = 404; throw e; }
      const base = String(process.env.SHORT_LINK_BASE || '').replace(/\/+$/, '') || require('./quoteShare').baseUrl(req);
      return { link: base + '/i/' + code };
    });
  },
  'GET /api/invoices/public': function (q) {
    const v = require('./invoices').publicView(q.get('t') || '', q.get('staff') === '1');
    return Promise.resolve(v ? ok(v) : { status: 404, body: { error: 'not_found', message: 'This invoice link is not valid.' } });
  },

  // ---- Receivables ledger (src/receivables): invoice numbers, due dates, payments applied by id, live balances, AR aging ----
  // Reading needs a signed-in team member; voiding, credits, reversals, due-date changes, aging and the review queue need an admin.
  'GET /api/ar/status': function (q, body, req) {
    return arCall(req, false, function (me) {
      const L = require('./receivables/ledger'); const rec = L.recover(); const s = L.load();
      return { rev: s.rev, createdAt: s.createdAt, invoices: Object.keys(s.invoices).length, integrity: L.integrity(), recovery: rec, paymentsPaused: L.paymentsPaused(), oneTimeLinks: L.oneTimeLinks(), canCorrect: L.canCorrect(me) };
    });
  },
  'GET /api/ar/export': function (q, body, req) { return arCall(req, true, function () { return require('./receivables/ledger').exportRows(); }); },
  'GET /api/ar/client': function (q, body, req) { return arCall(req, false, function () { return require('./receivables/ledger').clientSummary(q.get('clientId') || ''); }); },
  'GET /api/ar/invoice': function (q, body, req) {
    return arCall(req, false, function () {
      const L = require('./receivables/ledger');
      const v = L.getInvoice({ id: q.get('id') || '', token: q.get('token') || '', jobId: q.get('jobId') || '', asOf: q.get('asOf') || '', basis: q.get('basis') || '' });
      if (!v) { const e = new Error('not_found'); e.code = 'not_found'; e.friendly = 'That invoice was not found.'; e.status = 404; throw e; }
      return { invoice: v, link: require('./quoteShare').baseUrl(req) + '/i/' + v.token, history: L.history(v.id, 200), views: L.viewsOf(v.id) };
    });
  },
  'POST /api/ar/invoice/preview': function (q, body, req) { return arCall(req, false, function (me) { return require('./receivables/ledger').preview(me, body); }); },
  'POST /api/ar/invoice': function (q, body, req) {
    return arCall(req, false, function (me) {
      const L = require('./receivables/ledger'); const r = L.createInvoice(me, body);
      return Object.assign({ ok: true, link: require('./quoteShare').baseUrl(req) + '/i/' + r.token, invoice: L.getInvoice({ id: r.id }) }, r);
    });
  },
  'POST /api/ar/invoice/line': function (q, body, req) { return arCall(req, false, function (me) { const L = require('./receivables/ledger'); const r = L.addLine(me, body); return Object.assign({ ok: true, invoice: L.getInvoice({ id: r.id }) }, r); }); },
  'POST /api/ar/invoice/line/void': function (q, body, req) { return arCall(req, true, function (me) { const L = require('./receivables/ledger'); const r = L.voidLine(me, body); return Object.assign({ ok: true, invoice: L.getInvoice({ id: r.id }) }, r); }); },
  'POST /api/ar/invoice/ssp': function (q, body, req) { return arCall(req, true, function (me) { const L = require('./receivables/ledger'); const r = L.setSellersSol(me, body); return Object.assign({ ok: true, invoice: L.getInvoice({ id: r.id }) }, r); }); },
  'POST /api/ar/invoice/due': function (q, body, req) { return arCall(req, true, function (me) { const L = require('./receivables/ledger'); const r = L.setDueDate(me, body); return Object.assign({ ok: true, invoice: L.getInvoice({ id: r.id }) }, r); }); },
  // name/address as printed, a note to the customer, online Pay button on/off (and what the customer is told instead)
  'POST /api/ar/invoice/details': function (q, body, req) { return arCall(req, false, function (me) { const L = require('./receivables/ledger'); const r = L.setDetails(me, body); return Object.assign({ ok: true, invoice: L.getInvoice({ id: r.id }) }, r); }); },
  // record a payment received by hand (check, cash, transfer …) and apply it to an invoice or a job, in one step
  // One payment split over several invoices / signed jobs (and kept for unsigned quotes), from Payments → Record a payment.
  'POST /api/ar/record-split': function (q, body, req) { return arCall(req, false, function (me) { return Object.assign({ ok: true }, require('./receivables/ledger').recordSplit(me, body)); }); },
  'POST /api/ar/record': function (q, body, req) { return arCall(req, false, function (me) { const L = require('./receivables/ledger'); const r = L.recordPayment(me, body); return Object.assign({ ok: true, invoice: r.invoiceId ? L.getInvoice({ id: r.invoiceId }) : null }, r); }); },
  'POST /api/ar/invoice/void': function (q, body, req) { return arCall(req, true, function (me) { const L = require('./receivables/ledger'); const r = L.voidInvoice(me, body); return Object.assign({ ok: true, invoice: L.getInvoice({ id: r.id }) }, r); }); },
  'POST /api/ar/apply': function (q, body, req) { return arCall(req, false, function (me) { const L = require('./receivables/ledger'); const r = L.applyPayment(me, body); return Object.assign({ ok: true, invoice: r.invoiceId ? L.getInvoice({ id: r.invoiceId }) : null }, r); }); },
  'POST /api/ar/apply/reverse': function (q, body, req) { return arCall(req, true, function (me) { return Object.assign({ ok: true }, require('./receivables/ledger').reverseApplication(me, body)); }); },
  // which jobs are paid in full in Receivables, and the day (the app stamps the job's paid date from it)
  'GET /api/ar/jobs-paid': function (q, body, req) { return arCall(req, false, function () { return { invoices: require('./receivables/ledger').jobsPaid() }; }); },
  // billing follow-through: finished jobs still to invoice, and invoices due a payment reminder (nothing is sent from here)
  // the full lists are for admins (Receivables → To bill); a salesperson's Home task opens its one reminder by invoice id
  'GET /api/ar/ready': function (q, body, req) { return arCall(req, true, function () { return require('./receivables/billing').readyToInvoice(); }); },
  'GET /api/ar/reminders': function (q, body, req) {
    const raw = q.get('invoiceId'), one = String(raw || '').trim();   // the full list is admin-only; a blank id is not "one invoice"
    return arCall(req, !one, function () { return require('./receivables/billing').remindersDue(one ? { invoiceId: one } : {}); });
  },
  'POST /api/ar/reminder': function (q, body, req) { return arCall(req, false, function (me) { return Object.assign({ ok: true }, require('./receivables/billing').logReminder(me, body)); }); },
  'POST /api/ar/paid-copy': function (q, body, req) { return arCall(req, false, function (me) { return Object.assign({ ok: true }, require('./receivables/billing').logPaidCopy(me, body)); }); },
  'GET /api/ar/payments': function (q, body, req) { return arCall(req, false, function () { return require('./receivables/ledger').paymentsList({ filter: q.get('filter') || '', since: q.get('since') || '', limit: q.get('limit') || '' }); }); },
  'GET /api/ar/aging': function (q, body, req) { return arCall(req, true, function () { return require('./receivables/aging').aging({ asOf: q.get('asOf') || '', basis: q.get('basis') || '' }); }); },
  'GET /api/ar/review': function (q, body, req) { return arCall(req, true, function () { return require('./receivables/aging').reviewQueue(); }); },
  'POST /api/ar/review/ack': function (q, body, req) { return arCall(req, true, function (me) { return Object.assign({ ok: true }, require('./receivables/aging').acknowledge(me, body)); }); },
  'GET /api/ar/legacy': function (q, body, req) { return arCall(req, true, function (me) { return require('./receivables/aging').legacyPreview(me, q.get('token') || ''); }); },
  'POST /api/ar/legacy/adopt': function (q, body, req) {
    return arCall(req, true, function (me) { const r = require('./receivables/aging').adoptLegacy(me, body); return Object.assign({ ok: true, link: require('./quoteShare').baseUrl(req) + '/i/' + r.token, invoice: require('./receivables/ledger').getInvoice({ id: r.id }) }, r); });
  },
  // A sold job's POs made automatically, one per manufacturer (once per job; see purchaseOrders.autoCreate)
  'POST /api/purchase-orders/auto': function (q, body, req) { return teamCall(function () { return require('./purchaseOrders').autoCreate(whoIs(req), body); }); },
  // The manufacturer of Catalog items, to fill in a PO line's vendor
  // A color on the sold quote was corrected: the job's POs follow it
  'POST /api/purchase-orders/recolor': function (q, body, req) { return teamCall(function () { return require('./purchaseOrders').recolor(whoIs(req), body); }); },
  'POST /api/purchase-orders/vendors': function (q, body, req) { return teamCall(function () { if (!whoIs(req)) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page first.'; e.status = 401; throw e; } return { vendors: require('./purchaseOrders').vendorsFor((body || {}).catseqs) }; }); },
  'POST /api/purchase-orders/update': function (q, body, req) { return teamCall(function () { body = body || {}; return { po: require('./purchaseOrders').update(whoIs(req), body.poId, body) }; }); },
  'POST /api/purchase-orders/change-stock': function (q, body, req) { return teamCall(function () { body = body || {}; return { po: require('./purchaseOrders').changeStock(whoIs(req), body.poId, body) }; }); },
  'POST /api/purchase-orders/change-item': function (q, body, req) { return teamCall(function () { body = body || {}; return { po: require('./purchaseOrders').changeItem(whoIs(req), body.poId, body) }; }); },
  'POST /api/purchase-orders/costs': function (q, body, req) { return teamCall(function () { body = body || {}; return { po: require('./purchaseOrders').setCosts(whoIs(req), body.poId, body) }; }); },
  'POST /api/purchase-orders/ordered': function (q, body, req) { return teamCall(function () { body = body || {}; return { po: require('./purchaseOrders').markOrdered(whoIs(req), body.poId, body) }; }); },
  'POST /api/purchase-orders/received': function (q, body, req) { return teamCall(function () { body = body || {}; return { po: require('./purchaseOrders').markReceived(whoIs(req), body.poId, body) }; }); },
  'POST /api/purchase-orders/picked': function (q, body, req) { return teamCall(function () { body = body || {}; return { po: require('./purchaseOrders').markPicked(whoIs(req), body.poId, body.on !== false) }; }); },
  'POST /api/purchase-orders/reopen': function (q, body, req) { return teamCall(function () { return { po: require('./purchaseOrders').reopen(whoIs(req), (body || {}).poId) }; }); },
  'POST /api/purchase-orders/warehouse': function (q, body, req) { return teamCall(function () { body = body || {}; return require('./purchaseOrders').useWarehouse(whoIs(req), body.poId, body); }); },
  // "Delete PO" cancels it: kept, marked cancelled with who/when/why, off the lists (money records are never erased)
  'POST /api/purchase-orders/delete': function (q, body, req) { return teamCall(function () { body = body || {}; return require('./purchaseOrders').remove(whoIs(req), body.poId, body.reason); }); },
  'POST /api/purchase-orders/cancel': function (q, body, req) { return teamCall(function () { body = body || {}; return require('./purchaseOrders').remove(whoIs(req), body.poId, body.reason, { noOrderIfLast: body.noOrderIfLast === true }); }); },
  // the manufacturer's invoice, added to the PO after the order is placed
  'POST /api/purchase-orders/bill': function (q, body, req) { return teamCall(function () { body = body || {}; return require('./purchaseOrders').addBill(whoIs(req), body.poId, body); }); },
  'POST /api/purchase-orders/bill/files': function (q, body, req) { return teamCall(function () { body = body || {}; return require('./purchaseOrders').addBillFiles(whoIs(req), body.poId, body); }); },
  'POST /api/purchase-orders/bill/void': function (q, body, req) { return teamCall(function () { body = body || {}; return require('./purchaseOrders').voidBill(whoIs(req), body.poId, body); }); },
  'POST /api/purchase-orders/bill/paid': function (q, body, req) { return teamCall(function () { body = body || {}; return require('./purchaseOrders').payBill(whoIs(req), body.poId, body); }); },
  // a copy of the invoice (PDF or photo): uploaded first, then put on the bill by its id. Private: signed-in team only.
  'POST /api/purchase-orders/bill-file': function (q, body, req) { return teamCall(function () { body = body || {}; return { file: require('./billFiles').add(whoIs(req), body.data, body.name) }; }); },
  // open a copy of an invoice (signed-in team only; the app turns it into a file to view or download)
  'GET /api/purchase-orders/bill-file': function (q, body, req) { return teamCall(function () { if (!whoIs(req)) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page first.'; e.status = 401; throw e; }
    const f = require('./billFiles').read(q.get('id') || ''); if (!f) { const e = new Error('not_found'); e.code = 'not_found'; e.friendly = 'That file was not found.'; e.status = 404; throw e; }
    return { name: f.name, mime: f.mime, data: f.buffer.toString('base64') }; }); },
  // material spend from vendor invoices, by month and vendor (admins)
  // job profit: each job finished in the period — revenue before tax, material, freight, installer pay, commission, margin vs sold
  'GET /api/job-profit': function (q, body, req) {
    return teamCall(function () { const me = whoIs(req); if (!me) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page first.'; e.status = 401; throw e; }
      if (!team.can(me, 'jobProfit')) { const e = new Error('no_permission'); e.code = 'no_permission'; e.friendly = 'Job profit needs permission from Marcus.'; e.status = 403; throw e; }   // Marcus, and whoever he gives Job profit
      return require('./jobProfit').report({ from: q.get('from') || '', to: q.get('to') || '' }); });
  },
  // a job whose costs are complete as they are (no material, say): counted, with the checks it has now
  'POST /api/job-profit/confirm': function (q, body, req) {
    return teamCall(function () { const me = whoIs(req); if (!me) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page first.'; e.status = 401; throw e; }
      if (!team.can(me, 'jobProfit')) { const e = new Error('no_permission'); e.code = 'no_permission'; e.friendly = 'Job profit needs permission from Marcus.'; e.status = 403; throw e; }
      body = body || {}; return require('./jobProfit').confirm(me, body.jobId, body.note, body.undo === true); });
  },
  // material on each job (vendor invoices, or the PO until the invoice is in), for the Sales tax report
  'POST /api/job-material': function (q, body, req) {
    return teamCall(function () { const me = whoIs(req); if (!me) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page first.'; e.status = 401; throw e; }
      if (!(me.role === 'admin' || me.id === 'emp_jimmy')) { const e = new Error('admin_only'); e.code = 'admin_only'; e.friendly = 'Material cost is for admins.'; e.status = 403; throw e; }
      return require('./jobProfit').materialFor(body && body.jobIds); });
  },
  'GET /api/purchase-orders/spend': function (q, body, req) {
    return teamCall(function () { const me = whoIs(req); if (!me) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page first.'; e.status = 401; throw e; }
      if (!(me.role === 'admin' || me.id === 'emp_jimmy')) { const e = new Error('admin_only'); e.code = 'admin_only'; e.friendly = 'Material spend is for admins.'; e.status = 403; throw e; }
      return require('./purchaseOrders').spend({ from: q.get('from') || '', to: q.get('to') || '' }); });
  },
  // accounts payable: open vendor invoices aged by due date, due this week, commitments (ordered, not billed), invoices over the PO
  'GET /api/purchase-orders/ap': function (q, body, req) {
    return teamCall(function () { const me = whoIs(req); if (!me) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page first.'; e.status = 401; throw e; }
      if (!(me.role === 'admin' || me.id === 'emp_jimmy')) { const e = new Error('admin_only'); e.code = 'admin_only'; e.friendly = 'What we owe vendors is for admins.'; e.status = 403; throw e; }
      return require('./purchaseOrders').ap({ asOf: q.get('asOf') || '' }); });
  },
  'GET /api/vendors': function (q, body, req) { return teamCall(function () { if (!whoIs(req)) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page first.'; e.status = 401; throw e; } return { vendors: require('./vendors').all(q.get('all') === '1') }; }); },
  'POST /api/vendors': function (q, body, req) { return teamCall(function () { return { vendor: require('./vendors').upsert(whoIs(req), body) }; }); },
  'POST /api/vendors/merge': function (q, body, req) { return teamCall(function () { return require('./vendors').merge(whoIs(req), body); }); },
  // a job (or sold quote) opened in error: delete it, set the quote back to not sold, cancel its unordered POs (admins; see src/undoSale.js)
  'POST /api/sales/undo-check': function (q, body, req) { return teamCall(function () { return require('./undoSale').check(whoIs(req), body); }); },
  'POST /api/sales/undo': function (q, body, req) { return teamCall(function () { return require('./undoSale').run(whoIs(req), body); }); },
  'POST /api/purchase-orders/no-order': function (q, body, req) { return teamCall(function () { body = body || {}; return require('./purchaseOrders').setNoOrder(whoIs(req), body.quoteId, body.on !== false, body.note); }); },
  // ---- Stock: what we keep on our own shelves. Anyone signed in can see it and use it; only admins take an item off the list. ----
  'GET /api/stock': function (q, body, req) {
    return teamCall(function () { if (!whoIs(req)) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page first.'; e.status = 401; throw e; } return require('./stock').list(); });
  },
  'POST /api/stock/item': function (q, body, req) { return teamCall(function () { return { item: require('./stock').createItem(whoIs(req), body) }; }); },
  'POST /api/stock/item/update': function (q, body, req) { return teamCall(function () { body = body || {}; return { item: require('./stock').updateItem(whoIs(req), body.id, body) }; }); },
  'POST /api/stock/adjust': function (q, body, req) { return teamCall(function () { body = body || {}; return { item: require('./stock').adjust(whoIs(req), body.id, body) }; }); },
  'POST /api/stock/item/delete': function (q, body, req) { return teamCall(function () { return require('./stock').removeItem(whoIs(req), (body || {}).id); }); },
  'POST /api/stock/pick': function (q, body, req) { return teamCall(function () { return { item: require('./stock').pick(whoIs(req), (body || {}).id) }; }); },
  'POST /api/stock/release': function (q, body, req) { return teamCall(function () { return { item: require('./stock').release(whoIs(req), (body || {}).id) }; }); },
  'POST /api/closed-deals/commission-paid': function (q, body, req) {
    return teamCall(function () { body = body || {}; return require('./closedDeals').setCommissionPaid(whoIs(req), body.quoteId, body.paid !== false); });
  },
  // ---- Payroll: admins run it (salesperson pay / installer pay, by pay period); a salesperson sees only their own ----
  'GET /api/payroll': function (q, body, req) {
    return teamCall(function () {
      const me = whoIs(req);
      if (!me) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page to see pay.'; e.status = 401; throw e; }
      const payroll = require('./payroll');
      const admin = me.role === 'admin';
      // a salesperson only ever sees their own commission
      const kind = admin && q && q.get('kind') === 'installer' ? 'installer' : 'sales';
      let who = 'all';
      if (!admin) who = me.name;
      else if (q && q.get('person') && q.get('person') !== 'all') who = q.get('person');
      const v = payroll.view(kind, q && q.get('period'), who);
      return Object.assign(v, { viewer: { id: me.id, name: me.name, role: me.role }, admin: admin, person: who });
    });
  },
  // An installer's invoice for their work: read it and compare it with what the work orders expected (src/installerInvoices.js). Admins.
  'POST /api/payroll/installer-invoice': function (q, body, req) {
    const me = whoIs(req);
    return require('./installerInvoices').upload(me, body || {}).then(function (inv) { return ok({ invoice: inv }); })
      .catch(function (e) { if (e && e.friendly) return { status: e.status || 400, body: { error: e.code || 'bad_request', message: e.friendly } }; throw e; });
  },
  'POST /api/payroll/installer-invoice/recheck': function (q, body, req) {
    return require('./installerInvoices').recheck(whoIs(req), body || {}).then(function (inv) { return ok({ invoice: inv }); })
      .catch(function (e) { if (e && e.friendly) return { status: e.status || 400, body: { error: e.code || 'bad_request', message: e.friendly } }; throw e; });
  },
  'GET /api/payroll/installer-invoice': function (q, body, req) {
    return teamCall(function () { const me = whoIs(req); if (!me || !(me.role === 'admin' || me.id === 'emp_jimmy')) { const e = new Error('admin_only'); e.code = 'admin_only'; e.friendly = 'Only an admin can see installer invoices.'; e.status = 403; throw e; }
      const I = require('./installerInvoices'); const id = q.get('id'); if (id) return { invoice: I.get(id) }; return { invoices: I.list((q.get('refs') || '').split(',').filter(Boolean)) }; });
  },
  'POST /api/payroll/pay': function (q, body, req) { return teamCall(function () { return require('./payroll').pay(whoIs(req), body); }); },
  'POST /api/payroll/unpay': function (q, body, req) { return teamCall(function () { return require('./payroll').unpay(whoIs(req), (body || {}).id, (body || {}).reason); }); },
  // ---- 1099 readiness (Marcus only): payee tax profiles (last 4 of the TIN only), payroll-name links, payments outside payroll, the yearly report ----
  'GET /api/tax1099/report': function (q, body, req) { return teamCall(function () { return require('./tax1099').report(whoIs(req), q && q.get('year')); }); },
  'GET /api/tax1099/payees': function (q, body, req) { return teamCall(function () { return require('./tax1099').payees(whoIs(req)); }); },
  'POST /api/tax1099/payee': function (q, body, req) { return teamCall(function () { return require('./tax1099').savePayee(whoIs(req), body); }); },
  'POST /api/tax1099/link': function (q, body, req) { return teamCall(function () { return require('./tax1099').link(whoIs(req), body); }); },
  'POST /api/tax1099/payment': function (q, body, req) { return teamCall(function () { return require('./tax1099').recordPayment(whoIs(req), body); }); },
  'POST /api/tax1099/payment/void': function (q, body, req) { return teamCall(function () { return require('./tax1099').voidPayment(whoIs(req), body); }); },
  // the vault: full SSN/EIN and W-9 copies, encrypted with TAX_ID_KEY. Showing, opening and the filing file need Marcus's PIN.
  'POST /api/tax1099/reveal': function (q, body, req) { return teamCall(function () { return require('./tax1099').reveal(whoIs(req), body); }); },
  'POST /api/tax1099/w9': function (q, body, req) {   // raw file body (PDF or photo); payeeId and name in the query string
    if (body && body.tooLarge) return Promise.resolve({ status: 413, body: { error: 'too_big', message: 'That file is too large (15 MB max).' } });
    return teamCall(function () { return require('./tax1099').w9Upload(whoIs(req), q.get('payeeId') || '', body && body.__raw, q.get('name') || ''); });
  },
  'POST /api/tax1099/w9/open': function (q, body, req) { return teamCall(function () { return require('./tax1099').w9Open(whoIs(req), body); }); },
  'POST /api/tax1099/export': function (q, body, req) { return teamCall(function () { return require('./tax1099').filingExport(whoIs(req), body); }); },
  'POST /api/tax1099/rekey': function (q, body, req) { return teamCall(function () { return require('./tax1099').rekey(whoIs(req), body); }); },
  // A check was written: its number and date are logged, and the approved jobs it pays are marked paid by it.
  'POST /api/payroll/check': function (q, body, req) { return teamCall(function () { return require('./payroll').recordCheck(whoIs(req), body); }); },
  'POST /api/payroll/not-ready/remove': function (q, body, req) { return teamCall(function () { return require('./payroll').hideNotReady(whoIs(req), (body || {}).refs, false); }); },
  'POST /api/payroll/not-ready/restore': function (q, body, req) { return teamCall(function () { return require('./payroll').hideNotReady(whoIs(req), (body || {}).refs, true); }); },
  'GET /api/payroll/provider': function (q, body, req) { return teamCall(function () { return { provider: require('./payroll').providerGet(whoIs(req)) }; }); },
  'POST /api/payroll/provider': function (q, body, req) { return teamCall(function () { return { provider: require('./payroll').providerSet(whoIs(req), body) }; }); },
  'POST /api/payroll/check/void': function (q, body, req) { return teamCall(function () { return require('./payroll').voidCheck(whoIs(req), (body || {}).id); }); },
  // An installer's own pay (on their schedule page): open — the unguessable installer link is the credential.
  'GET /api/installer-pay': function (q) {
    const who = installerWho(q.get('t')); if (!who) return Promise.resolve(installerNotFound());
    const v = require('./payroll').withoutMargins(require('./payroll').view('installer', q.get('period'), who.name));
    return Promise.resolve(ok(Object.assign(v, { person: who.name })));
  },
  // An installer's completed installs with what each pays (next check, waiting for approval, paid this year): open, the installer link is the credential.
  'GET /api/installer-installs': function (q) {
    const who = installerWho(q.get('t')); if (!who) return Promise.resolve(installerNotFound());
    return Promise.resolve(ok(Object.assign(require('./payroll').installerInstalls(who.name), { person: who.name })));
  },
  // The installer saw their "check is ready" note.
  'POST /api/installer-installs/check-seen': function (q, body) {
    body = body || {}; const who = installerWho(body.t); if (!who) return Promise.resolve(installerNotFound());
    return Promise.resolve(require('./payroll').checkSeen(who.name, body.id) ? ok({ seen: true }) : { status: 404, body: { error: 'not_found', message: 'That check isn’t there.' } });
  },
  'GET /api/home': function (q, body, req) {
    return teamCall(function () {
      const me = whoIs(req);
      if (!me) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in to see your page.'; e.status = 401; throw e; }
      const id = (q && q.get('employee')) || me.id;
      if (!team.canView(me, id)) { const e = new Error('not_yours'); e.code = 'not_yours'; e.friendly = 'You can only open your own page.'; e.status = 403; throw e; }
      const who = id === me.id ? me : team.get(id);
      if (!who) { const e = new Error('unknown_employee'); e.code = 'unknown_employee'; e.friendly = 'That person is not on the team list.'; e.status = 404; throw e; }
      return Object.assign(homeService.build(who, { commFrom: q && q.get('commFrom'), commTo: q && q.get('commTo') }), { viewer: me });
    });
  },

  // ---- Home follow-ups: tick a task Done (and take it back) ----
  // Done hides the task from that person's list (for the days it was snoozed, or until the thing it is about changes). A calendar follow-up is
  // also marked Completed on the calendar, so it counts as the finished appointment it is.
  'POST /api/home/task-done': function (q, body, req) {
    return teamCall(function () {
      const me = whoIs(req); body = body || {};
      if (!me) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in to tick tasks off.'; e.status = 401; throw e; }
      const id = body.employee || me.id;
      if (!team.canView(me, id)) { const e = new Error('not_yours'); e.code = 'not_yours'; e.friendly = 'You can only change your own list.'; e.status = 403; throw e; }
      const key = String(body.key || '').slice(0, 200); if (!key) { const e = new Error('bad_request'); e.code = 'bad_request'; e.friendly = 'Which task?'; e.status = 400; throw e; }
      const today = require('./ai/tools/dateService').todayYMD();
      // what was done and how it went: required, and kept on the client's notes (or the realtor's log) for everyone to see
      const action = String(body.action || '').trim().slice(0, 600), result = String(body.result || '').trim().slice(0, 600);
      if (!action || !result) { const e = new Error('need_note'); e.code = 'need_note'; e.friendly = 'Write what you did and how it went.'; e.status = 400; throw e; }
      const title = String(body.title || '').trim().slice(0, 200), nowIso = new Date().toISOString();
      const noteText = (title ? title + '\n' : '') + 'What I did: ' + action + '\nResult: ' + result;
      const cid = String(body.clientId || '').slice(0, 80);
      if (cid && sync.liveRecords('clients').some(function (c) { return c && c.clientId === cid; })) {
        try { sync.pushChanges('clientNotes', [{ noteId: 'note_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8), clientId: cid, createdAt: nowIso, updatedAt: nowIso, createdBy: me.name || '', text: noteText, fromTask: key }], []); } catch (e2) { /* the mark still saves */ }
      }
      const rid = String(body.realtorId || '').slice(0, 80);
      if (rid) { try { require('./realtors/realtorStore').addActivity(rid, { type: 'Note', createdBy: me.name || '', content: noteText }); } catch (e3) { /* the mark still saves */ } }
      let restore = null;
      if (key.indexOf('event:') === 0) {
        const evId = key.slice(6), ev = sync.liveRecords('events').filter(function (x) { return x && x.eventId === evId; })[0];
        if (ev && ev.status !== 'COMPLETED') {
          restore = ev.status || 'SCHEDULED';
          sync.pushChanges('events', [Object.assign({}, ev, { status: 'COMPLETED', completedAt: new Date().toISOString(), updatedAt: new Date().toISOString() })]);
        }
      }
      return { ok: true, mark: require('./home/taskDone').mark(id, key, { days: body.days, today: today, by: me.name, restore: restore, action: action, result: result, title: title, clientId: cid || null }) };
    });
  },
  'POST /api/home/task-undo': function (q, body, req) {
    return teamCall(function () {
      const me = whoIs(req); body = body || {};
      if (!me) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in first.'; e.status = 401; throw e; }
      const id = body.employee || me.id;
      if (!team.canView(me, id)) { const e = new Error('not_yours'); e.code = 'not_yours'; e.friendly = 'You can only change your own list.'; e.status = 403; throw e; }
      const key = String(body.key || '').slice(0, 200), was = require('./home/taskDone').unmark(id, key);
      if (was && was.restore && key.indexOf('event:') === 0) {
        const evId = key.slice(6), ev = sync.liveRecords('events').filter(function (x) { return x && x.eventId === evId; })[0];
        if (ev && ev.status === 'COMPLETED') sync.pushChanges('events', [Object.assign({}, ev, { status: was.restore, completedAt: null, updatedAt: new Date().toISOString() })]);
      }
      return { ok: true };
    });
  },

  // ---- Trophy Room: everyone's badges (any signed-in team member can look) ----
  'GET /api/trophies': function (q, body, req) {
    return teamCall(function () {
      if (!whoIs(req)) { const e = new Error('sign_in'); e.code = 'sign_in'; e.friendly = 'Sign in on the Home page to see the Trophy Room.'; e.status = 401; throw e; }
      return homeService.trophyRoom();
    });
  },

  // ---- Team usage: AI use + time in the app (Marcus only to read; every signed-in device sends the pings) ----
  'POST /api/usage/ping': function (q, body, req) {
    const me = whoIs(req);
    if (!me) return Promise.resolve(ok({ ok: false }));        // not signed in: nothing to count
    return Promise.resolve(ok(require('./usage/usageStore').recordPing(me, body || {})));
  },
  'GET /api/usage/summary': function (q, body, req) {
    if (!team.isOwner(whoIs(req))) return Promise.resolve(ownerOnlyReply('Team usage is for Marcus only. Sign in as Marcus on the Home page.'));
    return Promise.resolve(ok(require('./usage/usageStore').summary({ days: q.get('days'), employees: team.list() })));
  },

  // ---- Team performance (Marcus only): every number comes from the shared records, nothing is stored but his targets ----
  'GET /api/performance': function (q, body, req) {
    if (!team.can(whoIs(req), 'performance')) return Promise.resolve(ownerOnlyReply('Team performance needs permission from Marcus.'));
    return Promise.resolve().then(function () { return ok(require('./performance/performanceService').build({ period: q && q.get('period') })); });
  },
  // My scorecard: every salesperson sees their own numbers only; Marcus (and anyone he gives Team performance) can pick any rep.
  'GET /api/scorecard': function (q, body, req) {
    const me = whoIs(req), who = scorecardWho(me, q.get('rep'));
    if (who.error) return Promise.resolve(who.error);
    return Promise.resolve().then(function () {
      const out = require('./performance/performanceService').repScorecard({ period: q.get('period'), rep: who.rep });
      out.canPick = who.all;
      out.self = String(out.rep || '').toLowerCase() === String(me.name || '').trim().toLowerCase();
      if (who.all) out.reps = team.list().filter(function (e) { return e.role === 'sales' || e.role === 'admin'; }).map(function (e) { return { name: e.name, role: e.role }; });
      return ok(out);
    });
  },
  'GET /api/scorecard/detail': function (q, body, req) {
    const me = whoIs(req), who = scorecardWho(me, q.get('rep'));
    if (who.error) return Promise.resolve(who.error);
    const metric = String(q.get('metric') || '');
    // only lists that are filtered to the one rep (company-wide lists such as receivables are never offered here)
    if (!SCORECARD_METRICS[metric] && !/^(noappt|lost):/.test(metric)) return Promise.resolve({ status: 400, body: { error: 'unknown_metric', message: 'That list is not on the scorecard.' } });
    return Promise.resolve(ok(require('./performance/performanceService').detail({ metric: metric, period: q.get('period'), rep: who.rep })));
  },
  // What is behind one number on the performance / reports page (tap a tile)
  'GET /api/performance/detail': function (q, body, req) {
    if (!team.can(whoIs(req), 'performance') && !team.can(whoIs(req), 'reports')) return Promise.resolve(ownerOnlyReply('Team performance needs permission from Marcus.'));
    return Promise.resolve(ok(require('./performance/performanceService').detail({ metric: q.get('metric'), period: q.get('period'), rep: q.get('rep') })));
  },
  // Quotes that should not count in the numbers (old clients filled in when we moved to the app). Admin only.
  'POST /api/performance/not-counted': function (q, body, req) {
    const me = whoIs(req);
    if (!me) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first.' } });
    if (me.role !== 'admin' && !team.isOwner(me)) return Promise.resolve({ status: 403, body: { error: 'admin_only', message: 'Only an admin can choose which quotes count.' } });
    try { return Promise.resolve(ok(require('./performance/performanceService').setNotCounted(me, body || {}))); }
    catch (e) { return Promise.resolve({ status: e.status || 400, body: { error: e.message, message: e.friendly || 'Could not save that.' } }); }
  },
  // Give an unassigned open quote to a salesperson (from the open quotes list on Team performance)
  'POST /api/performance/assign': function (q, body, req) {
    const me = whoIs(req);
    if (!me) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first.' } });
    if (me.role !== 'admin' && !team.isOwner(me)) return Promise.resolve({ status: 403, body: { error: 'admin_only', message: 'Only an admin can assign quotes.' } });
    try { return Promise.resolve(ok(require('./performance/performanceService').assignQuote(me, body || {}))); }
    catch (e) { return Promise.resolve({ status: e.status || 400, body: { error: e.message, message: e.friendly || 'Could not save that.' } }); }
  },
  // Coach's call-outs: "Notify <rep>" puts a pop-up (with an extra note) on that rep's screen
  'POST /api/rep-notices': function (q, body, req) {
    const me = whoIs(req);
    if (!me) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first.' } });
    if (me.role !== 'admin') return Promise.resolve({ status: 403, body: { error: 'admin_only', message: 'Only an admin can send a note to a rep.' } });
    let n;
    try { n = require('./repNotices').create(me, body || {}); }
    catch (e) { return Promise.resolve({ status: e.status || 400, body: { error: e.message, message: e.friendly || 'Could not send that.' } }); }
    // a phone notification too, for a rep who has them on (the pop-up is what counts, so a failure here is not an error)
    const text = (n.note ? n.note + ' — ' : '') + n.title;
    return require('./push').sendTo(function (u) { return String(u).toLowerCase() === String(n.to).toLowerCase(); }, { title: 'Note from ' + me.name, body: text.slice(0, 160), tag: 'rep-notice-' + n.id, url: '/' })
      .catch(function () { return { devices: 0, sent: 0 }; })
      .then(function (r) { return ok({ ok: true, notice: n, phone: r }); });
  },
  // What the signed-in person still has to read (their pop-ups)
  'GET /api/rep-notices/mine': function (q, body, req) {
    const me = whoIs(req); if (!me) return Promise.resolve(ok({ notices: [] }));
    return Promise.resolve(ok({ notices: require('./repNotices').forUser(me) }));
  },
  'POST /api/rep-notices/ack': function (q, body, req) {
    const me = whoIs(req); if (!me) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first.' } });
    const n = require('./repNotices').ack(me, String(body && body.id || ''));
    return Promise.resolve(n ? ok({ ok: true }) : { status: 404, body: { error: 'not_found', message: 'That note was not found.' } });
  },
  // What the admin sent lately, and whether it was read
  'GET /api/rep-notices/sent': function (q, body, req) {
    const me = whoIs(req); if (!me || me.role !== 'admin') return Promise.resolve(ok({ notices: [] }));
    return Promise.resolve(ok({ notices: require('./repNotices').sentBy(me, 40) }));
  },
  // Coach's call-outs: mark one (or some of its clients) Done, or undo
  'POST /api/performance/dismiss': function (q, body, req) {
    if (!team.can(whoIs(req), 'performance')) return Promise.resolve(ownerOnlyReply('Clearing call-outs needs the Team performance permission.'));
    return Promise.resolve(ok(require('./performance/performanceService').dismiss(whoIs(req), body || {})));
  },
  'POST /api/performance/targets': function (q, body, req) {
    if (!team.isOwner(whoIs(req))) return Promise.resolve(ownerOnlyReply('Targets can only be changed by Marcus.'));
    const svc = require('./performance/performanceService');
    return Promise.resolve(ok({ targets: svc.saveTargets(body || {}), defaults: svc.DEFAULT_TARGETS }));
  },

  // Marcus only: read every employee's Liberty AI conversations (saved by user name on the persistent disk).
  'GET /api/ai/chats/admin/owners': function (q, body, req) {
    if (!team.isOwner(whoIs(req))) return Promise.resolve(ownerOnlyReply('Team conversations are for Marcus only. Sign in as Marcus on the Home page.'));
    return Promise.resolve(ok({ owners: require('./ai/chatMemory').adminOwners() }));
  },
  'GET /api/ai/chats/admin/list': function (q, body, req) {
    if (!team.isOwner(whoIs(req))) return Promise.resolve(ownerOnlyReply('Team conversations are for Marcus only. Sign in as Marcus on the Home page.'));
    const owner = q && q.get('owner'); if (!owner) return Promise.resolve(bad('owner is required'));
    return Promise.resolve(ok({ owner: owner, name: require('./ai/chatMemory').ownerLabel(owner), conversations: require('./ai/chatMemory').adminList(owner) }));
  },
  'GET /api/ai/chats/admin/read': function (q, body, req) {
    if (!team.isOwner(whoIs(req))) return Promise.resolve(ownerOnlyReply('Team conversations are for Marcus only. Sign in as Marcus on the Home page.'));
    const owner = q && q.get('owner'), id = q && q.get('id'); if (!owner || !id) return Promise.resolve(bad('owner and id are required'));
    const c = require('./ai/chatMemory').adminRead(owner, id);
    return Promise.resolve(c ? ok(c) : { status: 404, body: { error: 'not_found', message: 'That conversation was not found.' } });
  },

  'POST /api/ai/chats/import': function (q, body) {
    body = body || {};
    const owner = body.userId ? ('user:' + body.userId) : (body.deviceId ? ('device:' + String(body.deviceId).slice(0, 80)) : null);
    if (!owner) return Promise.resolve(bad('userId or deviceId is required'));
    return Promise.resolve(ok(require('./ai/chatMemory').importChats(owner, body.chats)));
  },

  // Helpful / Not Helpful feedback on a specific answer.
  'POST /api/ai/feedback': function (q, body) {
    body = body || {};
    if (!body.answerId) return Promise.resolve(bad('answerId is required'));
    return Promise.resolve(ok(aiService.feedback(body)));
  },

  // Text-to-speech: turns an answer into spoken audio on the server so every
  // device hears the same voice. The OpenAI key stays server-side. Returns
  // binary audio (audio/mpeg) on success. Gated by the Liberty access code.
  'POST /api/ai/tts': function (q, body) {
    body = body || {};
    if (!body.text || !String(body.text).trim()) return Promise.resolve(bad('text is required'));
    if (!ttsProvider.usingServerTts()) {
      return Promise.resolve({ status: 503, body: {
        error: 'tts_not_configured',
        message: 'Server voice is not configured yet. Add OPENAI_API_KEY in the backend environment (or set TTS_PROVIDER=browser to use device voices).',
      } });
    }
    return ttsProvider.synthesize(String(body.text), { voice: body.voice })
      .then(function (r) { return { status: 200, buffer: r.audio, contentType: r.contentType }; })
      .catch(function (err) {
        logger.error('tts failed', { status: err && err.status, reason: (err && (err.friendly || err.message)) || String(err) });
        return { status: (err && err.status) || 502, body: { error: 'tts_error', message: (err && err.friendly) || 'Voice synthesis failed.' } };
      });
  },

  // Non-secret status of the server voice (provider/model/voice, whether live).
  'GET /api/ai/tts/health': function () {
    return Promise.resolve(ok(ttsProvider.health()));
  },

  // ===================================================================
  //  REALTOR OUTREACH  (shared team prospecting list)
  //  All routes gated by the Liberty access code (see server.js). Phase 1:
  //  data + contact history only — NO email/SMS sending here.
  // ===================================================================
  'GET /api/realtors': function (q) {
    return Promise.resolve(ok({
      realtors: realtors.list({ q: q.get('q') || '', status: q.get('status') || '', sort: q.get('sort') || '' }),
      reviewCount: realtors.reviewCount(),
      statuses: realtors.STATUSES,
      statusConfig: realtors.statusConfig(),
      activityTypes: realtors.ACTIVITY_TYPES,
      sources: realtors.SOURCES,
    }));
  },
  'GET /api/realtors/get': function (q) {
    const r = realtors.get(q.get('id') || '');
    if (!r) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'Realtor not found.' } });
    return Promise.resolve(ok({ realtor: r }));
  },
  // Create. If a likely duplicate exists and allowDuplicate isn't set, returns
  // { ok:false, duplicate:true, match } so the app can offer "add as another
  // listing to the existing Realtor" instead of making a duplicate record.
  'POST /api/realtors': function (q, body, req) {
    body = body || {};
    if (!body.name && !body.phone && !body.agency) return Promise.resolve(bad('a name, phone, or agency is required'));
    if (body.source === 'Realtor referral' && !String(body.referredBy || '').trim()) return Promise.resolve(bad('Write which realtor referred them.'));
    // A realtor added by a signed-in person is theirs (unless the form said otherwise).
    const me = whoIs(req);
    body = Object.assign({}, body, { by: me ? me.name : '' });
    if (!String(body.assignedTo || '').trim() && me) body.assignedTo = me.name;
    // The form can pick the outreach strategy ('auto' or empty = decide from how we found them, 'none' = don't start one yet).
    const pick = String(body.playbookId || '').trim();
    const res = outreach.withStart(pick, function () { return realtors.create(body, { allowDuplicate: !!body.allowDuplicate }); });
    if (res.duplicate) return Promise.resolve({ status: 200, body: { ok: false, duplicate: true, match: res.match } });
    if (pick && pick !== 'auto' && pick !== 'none' && res.realtor) {
      try { if (!outreach.forRealtor(res.realtor.id).enrollment) outreach.enroll(me || 'Liberty OS', res.realtor.id, pick, { person: true }); } catch (e) { /* the realtor is saved; the card offers Start outreach */ }
    }
    return Promise.resolve(ok({ ok: true, realtor: res.realtor }));
  },
  // Writes the signed facts (status, options, commission, sales tax charged) onto every signed quote that is missing them. Safe to run any time.
  'POST /api/quotes/catch-up': function (q, body, req) {
    if (!whoIs(req)) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first.' } });
    const n = deals.catchUp('2000-01-01T00:00:00.000Z').length;
    return Promise.resolve(ok({ checked: n }));
  },
  // Signed quotes for the "Deal Done!" popup: the signed-in salesperson's own (an admin sees everyone's). ?since=ISO
  'GET /api/deals/recent': function (q, body, req) {
    const me = whoIs(req);
    return Promise.resolve(ok({ deals: deals.recentFor(me, q && q.get('since')) }));
  },
  // Street address for a GPS point (the Add Realtor form's "use my location" button).
  'GET /api/geo/reverse': function (q) {
    const loc = geo.cleanLoc({ lat: q.get('lat'), lng: q.get('lng') });
    if (!loc) return Promise.resolve(bad('lat and lng are required'));
    return geo.reverse(loc.lat, loc.lng).then(function (street) { return ok({ street: street, loc: loc }); });
  },
  'POST /api/realtors/update': function (q, body, req) {
    body = body || {};
    if (!body.id) return Promise.resolve(bad('id is required'));
    const me = whoIs(req), before = realtors.peek(body.id);
    if ((body.source || (before && before.source)) === 'Realtor referral' && (body.source !== undefined || body.referredBy !== undefined) && !String(body.referredBy !== undefined ? body.referredBy : (before && before.referredBy) || '').trim()) return Promise.resolve(bad('Write which realtor referred them.'));
    // Taking someone OFF Do Not Contact is an owner decision (they asked us to stop).
    const toStatus = body.status != null && String(body.status).trim() ? realtors.currentStatusName(String(body.status).trim()) : null;
    if (before && toStatus && realtors.isStatus(toStatus) && toStatus !== before.status && realtors.roleOf(before.status) === 'dnc' && realtors.roleOf(toStatus) !== 'dnc' && !outreachAdmin(me)) {
      return Promise.resolve({ status: 403, body: { error: 'owner_only', message: 'Only Marcus can take a realtor off Do Not Contact.' } });
    }
    const r = realtors.update(body.id, body, (me && me.name) || body.by || '');
    if (r && before && body.assignedTo !== undefined && String(body.assignedTo || '').trim() !== String(before.assignedTo || '').trim()) { try { outreach.reassign(body.id, body.assignedTo); } catch (e) { /* tasks follow on next change */ } }
    // a follow-up date set by hand moves the realtor's open strategy step to that day (so it isn't reverted later)
    if (r && before && body.nextFollowUpAt && String(body.nextFollowUpAt).slice(0, 10) !== String(before.nextFollowUpAt || '').slice(0, 10)) { try { outreach.followUpSetByHand(me || body.by || '', body.id, body.nextFollowUpAt); } catch (e) { /* the date itself is saved */ } }
    if (!r) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'Realtor not found.' } });
    return Promise.resolve(ok({ ok: true, realtor: r }));
  },
  // Open house visits — a shared log, not tied to any one Realtor (the host is often not the listing agent).
  'GET /api/realtors/open-houses': function () {
    return Promise.resolve(ok({ visits: openHouses.list() }));
  },
  'POST /api/realtors/open-houses': function (q, body, req) {
    body = body || {};
    const me = whoIs(req);
    const by = String(body.createdBy || '').trim() || (me ? me.name : '');
    let visit;
    try { visit = openHouses.add(body, by); }
    catch (e) { return Promise.resolve(bad('add the Zillow link, an address, a note or the realtor you met')); }
    // A realtor met at the open house (from their business card): link to an existing one or add them to the Realtor list (source "Open house"
    // starts the open-house follow-up sequence), and log an "In Person" visit on their timeline.
    visit.people.forEach(function (p) {
      try {
        let id = p.realtorId && realtors.get && realtors.get(p.realtorId) ? p.realtorId : null;
        if (!id && p.addToList) {
          const res = realtors.create({ name: p.name, agency: p.agency, phone: p.phone, email: p.email, by: by, assignedTo: by, source: 'Open house' }, { allowDuplicate: false });
          id = res.created ? res.realtor.id : (res.duplicate && res.match ? res.match.id : null);
          if (res.created) p.addedToList = true;
        }
        if (id) {
          p.realtorId = id;
          realtors.addActivity(id, { type: 'In Person', createdBy: by,
            content: 'Met ' + p.name + ' at the open house' + (visit.address ? ' at ' + visit.address : '') + '.' + (visit.note ? ' ' + visit.note : '') + (visit.link ? ' ' + visit.link : '') });
        }
      } catch (e) { /* the visit is saved either way */ }
      delete p.addToList;
    });
    openHouses.save(visit);
    return Promise.resolve(ok({ ok: true, visit: visit }));
  },
  'POST /api/realtors/open-houses/delete': function (q, body) {
    body = body || {};
    if (!body.id) return Promise.resolve(bad('id is required'));
    const gone = openHouses.remove(body.id);
    if (gone && gone.photoKey) { try { clientPhotos.purge(gone.photoKey); } catch (e) { /* none */ } }
    return Promise.resolve(ok({ ok: !!gone }));
  },
  // Read a business-card photo (name, brokerage, phone, email, website) so the Add Realtor form can fill itself in. Nothing is saved here.
  'POST /api/realtors/card-scan': function (q, body) {
    body = body || {};
    return cardScan.scan({ image: body.image, mime: body.mime, kind: body.kind }).then(function (r) {
      if (r.ok) return ok(r);
      return { status: r.error === 'unavailable' ? 503 : (r.error === 'scan_failed' ? 502 : 400), body: { error: r.error, message: r.message } };
    });
  },
  // Read an office website link (name + address) so the Stopped-in-office form can fill itself in. Nothing is saved here.
  'POST /api/realtors/site-scan': function (q, body) {
    body = body || {};
    return siteScan.scan({ url: body.url }).then(function (r) {
      if (r.ok) return ok(r);
      return { status: r.error === 'unreachable' ? 502 : 400, body: { error: r.error, message: r.message } };
    });
  },
  // "Stopped in office" — a shared log of real-estate offices we dropped in on: who we spoke with, the office website, business-card photos.
  'GET /api/realtors/office-visits': function () {
    return Promise.resolve(ok({ visits: officeVisits.list() }));
  },
  'POST /api/realtors/office-visits': function (q, body, req) {
    body = body || {};
    const me = whoIs(req);
    const by = String(body.createdBy || '').trim() || (me ? me.name : '');
    let visit;
    try { visit = officeVisits.add(body, by); }
    catch (e) { return Promise.resolve(bad('add the office name, a realtor you spoke with, a website or a note')); }
    // Each realtor we spoke with: link to an existing one, or add them to the Realtor list — and log an "In Person" visit on their timeline.
    // The activity is dated the day they actually stopped in (a visit logged the next morning still lands on the right day).
    const when = visit.visitedAt && visit.visitedAt !== officeVisits.cleanYmd('') ? new Date(visit.visitedAt + 'T16:00:00Z').toISOString() : new Date().toISOString();
    visit.people.forEach(function (p) {
      try {
        let id = p.realtorId && realtors.get && realtors.get(p.realtorId) ? p.realtorId : null;
        if (!id && p.addToList) {
          const res = realtors.create({ name: p.name, agency: visit.office, phone: p.phone, email: p.email, by: by, assignedTo: by, source: 'Office visit' }, { allowDuplicate: false });
          id = res.created ? res.realtor.id : (res.duplicate && res.match ? res.match.id : null);
          if (res.created) { p.addedToList = true; try { outreach.alignToVisit(id, visit.visitedAt); } catch (e2) { /* sequence still starts today */ } }
        }
        if (id) {
          p.realtorId = id;
          realtors.addActivity(id, { type: 'In Person', createdBy: by, createdAt: when,
            content: 'Stopped in at ' + (visit.office || 'the office') + (visit.location ? ' (' + visit.location + ')' : '') + ' and spoke with ' + p.name + '.' + (visit.note ? ' ' + visit.note : '') + (visit.website ? ' ' + visit.website : '') });
        }
      } catch (e) { /* the visit is saved either way */ }
      delete p.addToList;
    });
    officeVisits.save(visit);
    return Promise.resolve(ok({ ok: true, visit: visit }));
  },
  'POST /api/realtors/office-visits/delete': function (q, body) {
    body = body || {};
    if (!body.id) return Promise.resolve(bad('id is required'));
    const gone = officeVisits.remove(body.id);
    if (gone && gone.photoKey) { try { clientPhotos.purge(gone.photoKey); } catch (e) { /* none */ } }
    return Promise.resolve(ok({ ok: !!gone }));
  },
  // Scripts page — the team's edited wording for every preloaded text / email. Only edited ones are stored; reset puts the original back.
  'GET /api/scripts': function () {
    return Promise.resolve(ok({ overrides: scriptStore.all() }));
  },
  'POST /api/scripts/save': function (q, body, req) {
    body = body || {};
    const me = whoIs(req);
    if (!me) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first.' } });
    if (!team.can(me, 'scripts')) return Promise.resolve(ownerOnlyReply(SCRIPTS_EDIT_MSG));   // everyone can read scripts; only Marcus changes them
    try { return Promise.resolve(ok({ ok: true, script: scriptStore.save(String(body.id || ''), body, me.name), overrides: scriptStore.all() })); }
    catch (e) { return Promise.resolve(bad(e && e.message === 'empty' ? 'the script cannot be empty (use Reset to go back to the original)' : e && e.message === 'too_many' ? 'too many edited scripts' : 'unknown script')); }
  },
  'POST /api/scripts/reset': function (q, body, req) {
    body = body || {};
    const me = whoIs(req);
    if (!me) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first.' } });
    if (!team.can(me, 'scripts')) return Promise.resolve(ownerOnlyReply(SCRIPTS_EDIT_MSG));   // everyone can read scripts; only Marcus changes them
    try { scriptStore.reset(String(body.id || '')); return Promise.resolve(ok({ ok: true, overrides: scriptStore.all() })); }
    catch (e) { return Promise.resolve(bad('unknown script')); }
  },
  'POST /api/realtors/delete': function (q, body, req) {
    body = body || {};
    if (!body.id) return Promise.resolve(bad('id is required'));
    if (!team.can(whoIs(req), 'deleteRecords')) return Promise.resolve(ownerOnlyReply('Deleting realtors needs permission from Marcus.'));   // only Marcus deletes realtors (checked here, not just hidden on screen)
    return Promise.resolve(ok({ ok: realtors.remove(body.id) }));
  },
  // Append a communication/activity entry to the Realtor's timeline.
  'POST /api/realtors/activity': function (q, body, req) {
    body = body || {};
    if (!body.id) return Promise.resolve(bad('id is required'));
    try {
      const r = realtors.addActivity(body.id, { type: body.type, content: body.content, createdBy: body.createdBy });
      if (!r) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'Realtor not found.' } });
      // An email sent on our own counts as today's touch: a call or text that was due today moves a few days out.
      let moved = null; if (body.type === 'Email') { try { moved = outreach.afterEmail(whoIs(req) || body.createdBy || '', body.id); } catch (e2) { moved = null; } }
      return Promise.resolve(ok({ ok: true, realtor: r, outreachMoved: moved }));
    } catch (e) { return Promise.resolve(bad('invalid activity type')); }
  },
  // Realtor-referral $ for a period (week/month/year/custom) with per-realtor rows.
  'GET /api/realtors/report': function (q, body, req) {
    if (!team.can(whoIs(req), 'reports')) return Promise.resolve(ownerOnlyReply('Reports need permission from Marcus.'));
    return Promise.resolve(ok(realtors.referralReport({ period: q.get('period') || 'this_month', from: q.get('from') || '', to: q.get('to') || '' })));
  },
  // Referral partners the Imported import added automatically — with likely matches so
  // misspelled duplicates can be merged into the real Realtor.
  'GET /api/realtors/review': function () { return Promise.resolve(ok(realtors.reviewList())); },
  'POST /api/realtors/merge': function (q, body) {
    body = body || {};
    const r = realtors.merge(body.fromId, body.intoId);
    if (!r) return Promise.resolve(bad('both fromId and intoId must be different, existing Realtors'));
    return Promise.resolve(ok({ ok: true, result: r }));
  },
  'POST /api/realtors/keep': function (q, body) {
    body = body || {};
    if (!body.id) return Promise.resolve(bad('id is required'));
    const r = realtors.keepPartner(body.id);
    if (!r) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'Realtor not found.' } });
    return Promise.resolve(ok({ ok: true }));
  },
  // Bulk import from a cleaned spreadsheet (Realtor Outreach → Import list). Merges
  // into anyone already on the list (fills blanks only) and adds everyone else.
  'POST /api/realtors/import': function (q, body) {
    body = body || {};
    const recs = Array.isArray(body) ? body : body.realtors;
    if (!Array.isArray(recs) || !recs.length) return Promise.resolve(bad('realtors[] is required'));
    if (recs.length > 5000) return Promise.resolve(bad('too many rows (max 5000)'));
    return Promise.resolve(ok({ ok: true, result: realtors.importMany(recs) }));
  },
  // Record another observed yard sign (street) for an existing Realtor.
  'POST /api/realtors/listing': function (q, body, req) {
    body = body || {};
    if (!body.id) return Promise.resolve(bad('id is required'));
    const me = whoIs(req);
    const r = realtors.addListing(body.id, body.street || '', body.loc, me ? me.name : '');
    if (!r) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'Realtor not found.' } });
    return Promise.resolve(ok({ ok: true, realtor: r }));
  },

  // ===================================================================
  //  REALTOR OUTREACH STRATEGY  (strategies, each realtor's sequence, outreach tasks)
  //  Consultants must be signed in (so every action is recorded under their name).
  //  Strategy Builder, statuses and settings: Marcus only (and later a sales manager).
  //  Nothing here sends a text, email or call — people do that and record it.
  // ===================================================================
  'GET /api/outreach/realtor': function (q, body, req) {
    const id = q.get('id') || '';
    const r = realtors.get(id); if (!r) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'Realtor not found.' } });
    const out = outreach.forRealtor(id);
    out.money = referralMoney(r);
    out.canManage = outreachAdmin(whoIs(req));
    return Promise.resolve(ok(out));
  },
  // Today's outreach for the signed-in person (admins can look at anyone, or everyone with ?all=1).
  'GET /api/outreach/today': function (q, body, req) {
    const me = whoIs(req);
    if (!me) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page to see your outreach.' } });
    const admin = outreachAdmin(me) || me.role === 'admin';
    const all = admin && q.get('all') === '1';
    const who = (admin && q.get('who')) ? q.get('who') : me.name;
    const host = (req && req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '';
    const proto = (req && req.headers && req.headers['x-forwarded-proto']) || (/localhost|127\.0\.0\.1/.test(host) ? 'http' : 'https');
    const out = outreach.today({ who: who, all: all, owner: team.isOwner(me) && !q.get('who'), consultant: (!all && who === me.name) ? me.name : '', programLink: host ? proto + '://' + host + '/sellers-solutions' : '' });
    out.canSeeAll = admin; out.team = admin ? team.list().map(function (e) { return e.name; }) : [];
    return Promise.resolve(ok(out));
  },
  'GET /api/outreach/playbooks': function (q, body, req) {
    const me = whoIs(req);
    return Promise.resolve(ok({ playbooks: outreach.listPlaybooks(), outcomes: outreach.OUTCOMES.map(function (o) { return { key: o[0], label: o[1] }; }), methods: outreach.METHODS,
      statusConfig: realtors.statusConfig(), lockedRoles: realtors.LOCKED_ROLES, settings: outreach.settings(), canManage: outreachAdmin(me) }));
  },
  'GET /api/outreach/playbook': function (q, body, req) {
    /* every signed-in person can read a strategy (its steps, scripts and branches); old versions stay with the Strategy Builder admins */
    const me = whoIs(req);
    if (!me) return Promise.resolve({ status: 401, body: { error: 'sign_in', message: 'Sign in on the Home page first.' } });
    const v = q.get('v');
    if (v && !outreachAdmin(me)) return Promise.resolve(ownerOnlyReply(OUTREACH_ADMIN_MSG));
    const pb = outreach.getPlaybook(q.get('id') || ''); if (!pb) return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'Strategy not found.' } });
    if (v) pb.version = outreach.getVersion(pb.id, v);
    return Promise.resolve(ok({ playbook: pb }));
  },
  'POST /api/outreach/playbook': outreachAdminCall(function (me, body) { return outreach.savePlaybook(me, body || {}); }),
  'POST /api/outreach/playbook/duplicate': outreachAdminCall(function (me, body) { return outreach.duplicatePlaybook(me, body.id, body.name); }),
  'POST /api/outreach/playbook/restore': outreachAdminCall(function (me, body) { return outreach.restoreVersion(me, body.id, body.v); }),
  'POST /api/outreach/playbook/active': outreachAdminCall(function (me, body) { return { playbook: outreach.setActive(me, body.id, body.active) }; }),
  'GET /api/outreach/analytics': function (q, body, req) {
    if (!outreachAdmin(whoIs(req))) return Promise.resolve(ownerOnlyReply('Outreach analytics are for Marcus only. Sign in as Marcus on the Home page.'));
    try {
      const A = require('./outreach/analytics');
      const out = A.report({ period: q.get('period') || 'this_month', from: q.get('from') || '', to: q.get('to') || '', consultant: q.get('consultant') || '', brokerage: q.get('brokerage') || '', strategy: q.get('strategy') || '', method: q.get('method') || '' });
      out.abTests = outreach.abTests().map(function (t) { return A.abResults(t); });
      out.playbooks = outreach.listPlaybooks().map(function (p) { return { id: p.id, name: p.name }; });
      out.team = team.list().map(function (e) { return e.name; });
      return Promise.resolve(ok(out));
    } catch (e) { return Promise.resolve(outreachErr(e)); }
  },
  'POST /api/outreach/abtest': outreachAdminCall(function (me, body) { return { test: body.end ? outreach.endAbTest(me, body.end) : outreach.startAbTest(me, body) }; }),
  'POST /api/outreach/settings': outreachAdminCall(function (me, body) { return { settings: outreach.saveSettings(me, body || {}) }; }),
  'POST /api/outreach/statuses': outreachAdminCall(function (me, body) { return realtors.saveStatuses(body.statuses, body.renames); }),
  'POST /api/outreach/enroll': outreachCall(function (me, body) { return outreach.enroll(me, body.realtorId, body.playbookId, { replace: !!body.replace, startStepId: body.startStepId, dueYmd: body.dueYmd }); }),
  'POST /api/outreach/complete': outreachCall(function (me, body) { return outreach.complete(me, body.taskId, body); }),
  'POST /api/outreach/reschedule': outreachCall(function (me, body) { return { task: outreach.reschedule(me, body.taskId, body.dueYmd) }; }),
  'POST /api/outreach/task': outreachCall(function (me, body) { return { task: outreach.addTask(me, body.realtorId, body) }; }),
  'POST /api/outreach/pause': outreachCall(function (me, body) { return outreach.pause(me, body.realtorId, body.resumeYmd); }),
  'POST /api/outreach/resume': outreachCall(function (me, body) { return outreach.resume(me, body.realtorId); }),
  'POST /api/outreach/stop': outreachCall(function (me, body) { return outreach.stop(me, body.realtorId, body.reason); }),
  'POST /api/outreach/jump': outreachCall(function (me, body) { return outreach.jumpTo(me, body.realtorId, body.stepId, body.dueYmd); }),

  // ===================================================================
  //  COMPANY-WIDE DATA SYNC  (shared clients / quotes / jobs)
  //  Gated by the access code (see server.js). Devices keep a local copy
  //  and sync it here so everyone sees the same records.
  // ===================================================================
  // Pull everything changed since the caller's last-seen revisions.
  // ?since={"clients":12,"quotes":4,"jobs":7}  (per-collection rev cursor)
  'GET /api/data/pull': function (q) {
    let since = {};
    try { since = JSON.parse(q.get('since') || '{}') || {}; } catch (e) { since = {}; }
    const out = {};
    Object.keys(sync.COLLECTIONS).forEach(function (coll) { out[coll] = sync.pull(coll, since[coll] || 0); });
    // a damaged collection file: say so (the device keeps what it has and asks again), never "nothing new"
    const badPull = Object.keys(out).filter(function (c) { return out[c] && out[c].error === 'data_unreadable'; });
    if (badPull.length) return Promise.resolve({ status: 503, body: { error: 'data_unreadable', collections: badPull, message: out[badPull[0]].message } });
    return Promise.resolve(ok({ ok: true, collections: out }));
  },
  // Push local upserts/deletes. body.collections = { clients:{upserts:[],deletes:[]}, ... }
  'POST /api/data/push': function (q, body) {
    body = body || {};
    const collections = body.collections || {};
    const result = {};
    Object.keys(collections).forEach(function (coll) {
      if (!sync.COLLECTIONS[coll]) return;
      const c = collections[coll] || {};
      result[coll] = sync.pushChanges(coll, c.upserts || [], c.deletes || []);
    });
    // a damaged collection file refused the save: answer with an error so the device keeps the change pending and sends it again
    // (resending is harmless: a record with the same saved time is never applied twice)
    const badPush = Object.keys(result).filter(function (c) { return result[c] && result[c].error === 'data_unreadable'; });
    if (badPush.length) return Promise.resolve({ status: 503, body: { error: 'data_unreadable', collections: badPush, message: result[badPush[0]].message, result: result } });
    return Promise.resolve(ok({ ok: true, result: result }));
  },
  'GET /api/data/stats': function () { return Promise.resolve(ok(sync.stats())); },
  // Data Health report (Marcus only): read-only integrity checks over shared records, receivables, backups and saved files.
  // Nothing is changed or repaired; see src/integrity/ and docs/ai/DATA_INTEGRITY.md.
  'GET /api/integrity/report': function (q, body, req) {
    return teamCall(function () {
      const me = whoIs(req);
      if (!team.isOwner(me)) { const e = new Error('owner_only'); e.code = 'owner_only'; e.friendly = 'The Data Health report is for Marcus only.'; e.status = me ? 403 : 401; throw e; }
      return require('./integrity/engine').report();
    });
  },

  // ===================================================================
  //  JOBBER INTEGRATION (READ-ONLY).  Admin routes gated by the access
  //  code — EXCEPT /api/jobber/callback (Imported redirects the browser to
  //  it without our header; it is validated by the OAuth `state` instead).
  // ===================================================================
  // Begin OAuth: returns the Imported authorization URL for the admin page to open.
  'GET /api/jobber/connect': function () {
    if (!config.jobberConfigured) return Promise.resolve({ status: 503, body: { error: 'not_configured', message: 'Add JOBBER_CLIENT_ID and JOBBER_CLIENT_SECRET on the server, then try again.' } });
    try { return Promise.resolve(ok({ authorizeUrl: jobberAuth.buildAuthorizeUrl() })); }
    catch (e) { return Promise.resolve({ status: 500, body: { error: 'connect_failed', message: e.friendly || 'Could not start the Imported connection.' } }); }
  },
  // OAuth callback (UNGATED): exchange the code, capture the account, then bounce to the admin page.
  'GET /api/jobber/callback': function (q) {
    const code = q.get('code') || '';
    const state = q.get('state') || '';
    const err = q.get('error');
    function page(title, msg, okFlag) {
      return { status: 200, html: true, body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Imported</title>' +
        '<body style="font:16px -apple-system,system-ui,sans-serif;max-width:520px;margin:60px auto;padding:0 20px;text-align:center;color:#0f172a">' +
        '<div style="font-size:42px">' + (okFlag ? '✅' : '⚠️') + '</div><h2>' + title + '</h2><p style="color:#475569">' + msg + '</p>' +
        '<p><a href="/jobber" style="display:inline-block;margin-top:10px;background:#1d4ed8;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:700">Return to Imported admin</a></p>' +
        '<script>setTimeout(function(){location.href="/jobber?connected=1";},2500)</script></body>' };
    }
    if (err) return Promise.resolve(page('Connection cancelled', 'Imported reported: ' + String(err).slice(0, 120), false));
    if (!code || !state) return Promise.resolve(page('Missing authorization', 'Imported did not return an authorization code. Please try connecting again.', false));
    return jobberAuth.handleCallback(code, state)
      .then(function (conn) {
        return jobberClient.fetchAccount().then(function (acct) {
          if (acct) { conn.account = { id: acct.id, name: acct.name }; jobberStore.saveConnection(conn); }
          return page('Imported connected', 'Blue Heron is now connected to ' + ((acct && acct.name) || 'your Imported account') + ' (read-only).', true);
        }).catch(function () { return page('Imported connected', 'Connected. (Account name could not be read yet — that is fine.)', true); });
      })
      .catch(function (e) { return page('Connection failed', (e && e.friendly) || 'Could not complete the Imported connection. Please try again.', false); });
  },
  // Connection status + imported record counts for the admin dashboard.
  'GET /api/jobber/status': function () {
    const st = jobberAuth.status();
    st.configured = config.jobberConfigured;
    st.counts = jobberStore.counts();
    st.apiVersion = config.jobber.apiVersion;
    return Promise.resolve(ok(st));
  },
  // Read-only SAMPLE fetch (Step 1B): pull a few records per collection, show
  // their shape, and mirror them into the raw store. Never writes to Imported.
  'POST /api/jobber/sample': function (q, body) {
    const limit = Math.min(Math.max(parseInt((body && body.limit) || 10, 10) || 10, 1), 50);
    return jobberClient.fetchSample(limit).then(function (sample) {
      const now = jobberStore.nowISO();
      const acctId = (sample.account && sample.account.id) || null;
      let checked = 0, created = 0, updated = 0;
      Object.keys(sample.collections || {}).forEach(function (name) {
        const c = sample.collections[name];
        if (!c || !c.ok || !Array.isArray(c.sample)) return;
        c.sample.forEach(function (node) {
          if (!node || !node.id) return;
          checked++;
          const r = jobberStore.rawUpsert(name, node.id, { raw: node, jobberUpdatedAt: node.updatedAt || null, jobberAccountId: acctId });
          if (r === 'created') created++; else if (r === 'updated') updated++;
        });
      });
      const anyError = Object.keys(sample.collections || {}).some(function (n) { return !sample.collections[n].ok; });
      jobberStore.addSyncRun({ id: 'run_' + Date.now().toString(36), type: 'sample', startedAt: now, finishedAt: jobberStore.nowISO(), checked: checked, created: created, updated: updated, failed: 0, status: anyError ? 'partial' : 'completed' });
      try { const conn = jobberStore.getConnection(); if (conn) { conn.lastAttemptedSyncAt = now; conn.lastSuccessfulSyncAt = now; jobberStore.saveConnection(conn); } } catch (e) {}
      return ok({ ok: true, sample: sample, counts: jobberStore.counts() });
    }).catch(function (e) {
      return { status: (e && e.status) || 502, body: { error: 'sample_failed', message: (e && e.friendly) || 'Could not fetch sample data from the old system.' } };
    });
  },
  // Read-only FULL IMPORT (Step 1C): paginate every collection into the raw store.
  'POST /api/jobber/import': function () {
    return jobberSync.fullImport().then(function (result) {
      return ok({ ok: true, result: result, counts: jobberStore.counts() });
    }).catch(function (e) {
      return { status: (e && e.status) || 502, body: { error: 'import_failed', message: (e && e.friendly) || 'Could not import from the old system.' } };
    });
  },
  // Bring Imported CLIENTS into the app's Clients page. body: {limit} or {all:true}.
  'POST /api/jobber/import-clients': function (q, body) {
    body = body || {};
    const opts = body.all ? { all: true } : { limit: parseInt(body.limit, 10) || 10 };
    return jobberSync.importClientsToApp(opts).then(function (r) {
      return ok(Object.assign({ ok: true }, r));
    }).catch(function (e) {
      const msg = (e && (e.friendly || e.message)) || 'Could not import clients into the app.';
      try { jobberStore.addError({ stage: 'import_clients', type: 'import', message: String(msg).slice(0, 300) }); } catch (ignore) {}
      logger.error('jobber import-clients failed', { msg: e && e.message, status: e && e.status });
      return { status: (e && e.status) || 502, body: { error: 'import_clients_failed', message: msg } };
    });
  },
  // Undo: remove app clients that were imported from the old system.
  'POST /api/jobber/import-clients/undo': function () {
    try { return Promise.resolve(ok(Object.assign({ ok: true }, jobberSync.removeJobberClientsFromApp()))); }
    catch (e) { return Promise.resolve({ status: 500, body: { error: 'undo_failed', message: 'Could not remove imported clients.' } }); }
  },
  // Bring Imported scheduled work (visits) into the app Calendar.
  'POST /api/jobber/import-calendar': function () {
    try { return Promise.resolve(ok(Object.assign({ ok: true }, jobberSync.importCalendar()))); }
    catch (e) { return Promise.resolve({ status: 500, body: { error: 'calendar_failed', message: (e && e.message) || 'Could not import calendar.' } }); }
  },
  'POST /api/jobber/import-calendar/undo': function () {
    try { return Promise.resolve(ok(Object.assign({ ok: true }, jobberSync.removeJobberEventsFromApp()))); }
    catch (e) { return Promise.resolve({ status: 500, body: { error: 'undo_failed', message: 'Could not remove imported events.' } }); }
  },
  // OPEN (ungated) one-shot full refresh for the nightly task: mirror everything,
  // import all clients, rebuild the calendar. Runs in the background; returns status
  // only (no Imported data in the response).
  'GET /api/jobber/refresh': function () { return Promise.resolve(ok(jobberSync.startRefresh())); },
  'POST /api/jobber/refresh': function () { return Promise.resolve(ok(jobberSync.startRefresh())); },
  'GET /api/jobber/refresh-status': function () { return Promise.resolve(ok(jobberSync.refreshState())); },
  // Read-only: list the real field names Imported exposes on each record type, so we
  // can wire salesperson / referral / financial fields without guessing.
  'GET /api/jobber/inspect-fields': function () {
    const types = ['Client', 'Quote', 'Job', 'Invoice', 'User', 'Property', 'Request'];
    return jobberClient.inspectTypes(types)
      .then(function (map) { return ok({ ok: true, types: map }); })
      .catch(function (e) { return { status: 502, body: { error: 'inspect_failed', message: (e && e.friendly) || 'Could not inspect Imported fields.' } }; });
  },
  // Read-only diagnostic: which Client fields look like lead source / referral, and
  // what the first few clients with a value actually contain. Changes nothing.
  'GET /api/jobber/referral-probe': function () {
    return jobberClient.fetchClientReferralData().then(function (r) {
      const rows = [];
      Object.keys(r.byClient).forEach(function (id) {
        if (rows.length >= 8) return;
        const d = jobberSync.deriveReferral(r.byClient[id]);
        if (d.leadSource || d.referralSource) rows.push({ jobberClientId: id, leadSource: d.leadSource, referralSource: d.referralSource, mappedType: jobberSync.mapLeadSource(d.leadSource) });
      });
      return ok({ ok: true, candidates: r.candidates, used: r.used, errors: r.errors, clientsScanned: Object.keys(r.byClient).length, sample: rows });
    }).catch(function (e) { return { status: 502, body: { error: 'probe_failed', message: (e && e.friendly) || 'Could not read referral fields from the old system.' } }; });
  },
  // Financial report (read-only): quotes created/won, jobs sold, by period + rep.
  'GET /api/jobber/report': function (q, body, req) {
    if (!team.can(whoIs(req), 'reports')) return Promise.resolve(ownerOnlyReply('Reports need permission from Marcus.'));
    try { return Promise.resolve(ok({ ok: true, report: (q && q.get('source') === 'app') ? require('./appReport').report() : jobberSync.report() })); }
    catch (e) { return Promise.resolve({ status: 500, body: { error: 'report_failed', message: 'Could not build the report.' } }); }
  },
  'POST /api/jobber/disconnect': function () { return Promise.resolve(ok(jobberAuth.disconnect())); },
  'GET /api/jobber/sync-runs': function (q) { return Promise.resolve(ok({ runs: jobberStore.listSyncRuns(Number(q.get('limit')) || 50) })); },
  'GET /api/jobber/errors': function (q) { return Promise.resolve(ok({ errors: jobberStore.listErrors(Number(q.get('limit')) || 100) })); },

  // ---- Voice Measure ---------------------------------------------------------
  // One spoken sentence -> checked measurement operations. The APP applies them to
  // its existing room objects; nothing about rooms is stored on the server here.
  'POST /api/ai/measure': function (q, body) {
    body = body || {};
    if (!body.utterance || !String(body.utterance).trim()) return Promise.resolve(bad('utterance is required'));
    return measure.interpret({ utterance: body.utterance, state: body.state, recent: body.recent }).then(function (r) {
      if (r.ok) return ok({ ops: r.ops, question: r.question });
      // 422 = this sentence could not be understood (the app drops it and asks again); 503 = try again later.
      return { status: r.error === 'bad_request' ? 400 : (r.error === 'measure_incomplete' ? 422 : 503), body: { error: r.error, message: r.message, detail: r.detail || null } };
    });
  },
  // Speech-to-text for devices whose browser cannot listen (iPhone / iPad).
  // Body = the raw recorded clip (Content-Type: application/octet-stream), ?mime=audio/mp4
  'POST /api/ai/transcribe': function (q, body) {
    if (!body || !body.__raw) return Promise.resolve(bad(body && body.tooLarge ? 'recording too large' : 'audio is required'));
    return transcriber.transcribe(body.__raw, q.get('mime') || '').then(function (r) {
      if (r.ok) return ok({ text: r.text });
      return { status: (r.error === 'bad_request' || r.error === 'too_large' || r.error === 'unsupported_audio') ? 400 : 503, body: { error: r.error, message: r.message } };
    });
  },
  // What Voice Measure can do on this backend right now (no secrets).
  'GET /api/ai/measure/health': function () {
    const a = measure.available(), t = transcriber.available();
    return Promise.resolve(ok({ interpret: a.ok, interpretMessage: a.ok ? null : a.message, transcribe: t.ok, transcribeMessage: t.ok ? null : t.message }));
  },

  // ---- Liberty AI Skills -----------------------------------------------------
  // Which skills are installed and whether each is ready. No secrets.
  'GET /api/ai/skills': function () {
    return Promise.resolve(ok({ skills: skills.status(), webLookupsToday: intelStore.budget() }));
  },

  // Property Intelligence: a client's home from its public listing (Zillow first) + flooring recommendations for what
  // they want. Body: { address, wanted:[...], refresh, cachedOnly }. cachedOnly = only what is already saved (no cost).
  'POST /api/ai/property/flooring-recs': function (q, body) {
    body = body || {};
    return require('./ai/skills/propertyIntelligence/home').flooringRecs({ address: body.address, wanted: body.wanted, refresh: !!body.refresh, cachedOnly: !!body.cachedOnly })
      .then(function (r) { return r.ok ? ok(r) : bad(r.message); })
      .catch(function () { return { status: 500, body: { error: 'property_failed', message: 'The home lookup failed.' } }; });
  },

  // Blue Heron's installed price per sq ft by flooring type, learned from the quotes Blue Heron has sent (the ballpark on a client's rooms).
  'GET /api/ai/property/price-book': function (q) {
    return Promise.resolve(ok(require('./ai/skills/propertyIntelligence/priceBook').get({ fresh: q.get('fresh') === '1' })));
  },
  // One room's size from photos of it (doors, windows, outlets, fans, tiles... as rulers). Body: { room:{name,type}, photos:[{data}|{photoId}], home:{...} }
  'POST /api/ai/property/measure-photos': function (q, body) {
    return require('./ai/skills/propertyIntelligence/roomMeasure').fromPhotos(body || {})
      .then(function (r) { return r.ok ? ok(r) : { status: r.error === 'bad_request' || r.error === 'implausible' ? 400 : (r.error === 'measure_incomplete' ? 422 : 503), body: r }; })
      .catch(function () { return { status: 500, body: { error: 'measure_failed', message: 'The photos could not be measured.' } }; });
  },
  // "Carpet in the bedrooms" -> which rooms of the client's estimate get which flooring (the app prices them). Body: { text, rooms:[...], stairs, home }
  'POST /api/ai/property/ballpark-ask': function (q, body) {
    return require('./ai/skills/propertyIntelligence/ballparkAsk').interpret(body || {})
      .then(function (r) { return r.ok ? ok(r) : { status: r.error === 'bad_request' ? 400 : 503, body: r }; })
      .catch(function () { return { status: 500, body: { error: 'ask_failed', message: 'That could not be worked out.' } }; });
  },
  // Every room on a floor plan (picture or PDF) with its printed dimensions. Body: { files:[{data}|{photoId}], home:{...} }
  'POST /api/ai/property/read-floor-plan': function (q, body) {
    return require('./ai/skills/propertyIntelligence/roomMeasure').fromFloorPlan(body || {})
      .then(function (r) { return r.ok ? ok(r) : { status: (r.error === 'bad_request' || r.error === 'unreadable' || r.error === 'no_rooms') ? 400 : (r.error === 'measure_incomplete' ? 422 : 503), body: r }; })
      .catch(function () { return { status: 500, body: { error: 'plan_failed', message: 'The floor plan could not be read.' } }; });
  },

  // ---- Service area (one definition for the whole app) ------------------------
  'GET /api/service-area': function () {
    const area = serviceArea.get();
    return Promise.resolve(ok({ configured: serviceArea.isConfigured(area), summary: serviceArea.describe(area), area: area }));
  },
  // Replace the service area. Body: { name, counties:[{name,state}|"Name, ST"], cities:[...], zips:[...], notes, updatedBy }
  'POST /api/service-area': function (q, body) {
    body = body || {};
    if (!Array.isArray(body.counties) && !Array.isArray(body.cities) && !Array.isArray(body.zips)) {
      return Promise.resolve(bad('Provide at least one of: counties, cities, zips (each a list).'));
    }
    const area = serviceArea.save(body, body.updatedBy || null);
    return Promise.resolve(ok({ ok: true, configured: serviceArea.isConfigured(area), summary: serviceArea.describe(area), area: area }));
  },

  // Diagnostics: which provider/mode, embeddings status, active-doc counts. No secrets.
  'GET /api/ai/diagnostics': function (q, body, req) {
    try { require('../scripts/seed').ensure(); } catch (e) { /* optional */ }
    const active = knowledge.activeDocuments();
    const me = whoIs(req);
    // Knowledge readiness = can THIS signed-in person actually search an active document (not just "a document exists").
    const roles = team.list().map(function (e) { return e.role; }).filter(function (r, i, a) { return r && a.indexOf(r) === i; });
    return Promise.all([retrieval.diagnose(me ? me.role : null)].concat(me && team.isOwner(me) ? roles.map(function (r) { return retrieval.diagnose(r); }) : [])).then(function (diags) {
    const knowledgeCheck = Object.assign({ signedIn: !!me, name: me ? me.name : null }, diags[0]);
    const byRole = diags.length > 1 ? diags.slice(1) : null;
    return ok({
      knowledge: knowledgeCheck, knowledgeByRole: byRole,
      mockMode: !aiProvider.usingLive(),
      provider: config.ai.provider,
      model: config.ai.model,
      hasApiKey: !!config.ai.apiKey,
      embeddings: { provider: embeddings.provider(), enabled: embeddings.enabled() },
      minConfidence: config.ai.minConfidence,
      topK: config.ai.topK,
      activeDocuments: active.length,
      manualLoad: (function () { try { const st = require('../scripts/seed').state; return { loading: st.running, lastResult: st.lastResult, lastError: st.lastError }; } catch (e) { return null; } })(),
      lastChatError: (function () { try { return require('./ai/aiService').lastAgentError(); } catch (e) { return null; } })(),
      dataDir: config.ai.dataDir,
      activePages: active.reduce(function (n, d) { return n + (d.pageCount || 0); }, 0),
      activeChunks: active.reduce(function (n, d) { return n + (d.chunkCount || 0); }, 0),
      extraction: {
        poppler: pdfExtract.popplerAvailable(),
        popplerPath: pdfExtract.findPdftotext() || null,
        fallback: 'pdftextjs (pure-Node, ToUnicode-aware)',
        note: pdfExtract.popplerAvailable() ? 'Using pdftotext (poppler).' : 'poppler not found — using the pure-Node fallback. Install poppler-utils for best fidelity (macOS: brew install poppler).',
      },
    });
    });
  },
  // Owner check of the REAL knowledge_search tool (the one Liberty AI calls) for each sign-in role.
  // ?q=question (repeatable). Read-only: nothing is saved, no chat is logged.
  // ---- Backups (Marcus only) ----
  'GET /api/backup/status': function (q, body, req) {
    if (!team.isOwner(whoIs(req))) return Promise.resolve(ownerOnlyReply('Backups are for Marcus only. Sign in as Marcus on the Home page.'));
    const st = require('./backupScheduler').status();
    try { st.current = require('./backupCounts').counts(require('path').dirname(config.ai.dataDir)); } catch (e) { st.current = null; }
    return Promise.resolve(ok(st));
  },
  'POST /api/backup/run': function (q, body, req) {
    const me = whoIs(req);
    if (!team.isOwner(me)) return Promise.resolve(ownerOnlyReply('Backups are for Marcus only. Sign in as Marcus on the Home page.'));
    const B = require('./backupScheduler');
    if (!B.settings().storage.configured) return Promise.resolve({ status: 400, body: { error: 'not_configured', message: 'Off-site storage is not set up yet (see the steps on this screen).' } });
    B.run('manual', me.name);   // runs in the background; the screen polls the status
    return Promise.resolve(ok({ ok: true, started: true }));
  },
  'GET /api/backup/list': function (q, body, req) {
    if (!team.isOwner(whoIs(req))) return Promise.resolve(ownerOnlyReply('Backups are for Marcus only. Sign in as Marcus on the Home page.'));
    const B = require('./backupScheduler');
    if (!B.settings().storage.configured) return Promise.resolve(ok({ objects: [] }));
    return B.list().then(function (o) { return ok({ objects: o.sort(function (a, b) { return String(b.key).localeCompare(String(a.key)); }) }); }, function (e) { return { status: 502, body: { error: 'storage', message: e.message } }; });
  },
  'POST /api/backup/test-alert': function (q, body, req) {
    const me = whoIs(req);
    if (!team.isOwner(me)) return Promise.resolve(ownerOnlyReply('Backups are for Marcus only. Sign in as Marcus on the Home page.'));
    return require('./backupScheduler').testAlert(me.name).then(function (a) { return ok({ ok: true, alert: a }); });
  },
  'POST /api/backup/restore-test': function (q, body, req) {
    if (!team.isOwner(whoIs(req))) return Promise.resolve(ownerOnlyReply('Backups are for Marcus only. Sign in as Marcus on the Home page.'));
    body = body || {};
    return Promise.resolve(ok({ ok: true, recorded: require('./backupScheduler').recordRestoreTest({ at: body.at || null, passed: !!body.passed, backup: String(body.backup || '').slice(0, 200), minutes: Number(body.minutes) || null, notes: String(body.notes || '').slice(0, 2000) }) }));
  },
  'GET /api/ai/knowledge/check': function (q, body, req) {
    const me = whoIs(req);
    if (!team.isOwner(me)) return Promise.resolve(ownerOnlyReply('The AI search check is for Marcus only. Sign in as Marcus on the Home page.'));
    let qs = q.getAll('q').map(function (s) { return String(s).trim(); }).filter(Boolean).slice(0, 5);
    if (!qs.length) qs = ['How soon must a proposal be delivered after the consultation?', 'T seams in carpet'];
    const ks = require('./ai/tools/knowledgeTools').tools.filter(function (t) { return t.name === 'knowledge_search'; })[0];
    const roles = team.list().map(function (e) { return e.role; }).filter(function (r, i, a) { return r && a.indexOf(r) === i; });
    const jobs = [];
    roles.forEach(function (role) { qs.forEach(function (question) {
      jobs.push(Promise.resolve(ks.handler({ query: question }, { role: role, userId: me.name })).then(function (r) {
        const c = r.content || {};
        return { role: role, question: question, status: c.status || (c.found ? 'found' : 'not_found'), note: c.note || null,
          excerpts: (c.excerpts || []).map(function (e) { return { tag: e.tag, location: e.location, text: String(e.text || '').replace(/\s+/g, ' ').slice(0, 220) }; }),
          citations: (r.citations || []).map(function (x) { return { title: x.documentTitle, version: x.documentVersion, page: x.pageNumber, section: x.subsection || x.section }; }) };
      }).catch(function (e) { return { role: role, question: question, status: 'retrieval_failed', note: e.message }; }));
    }); });
    return Promise.all(jobs).then(function (results) { return ok({ checkedAt: new Date().toISOString(), version: process.env.RENDER_GIT_COMMIT || null, results: results }); });
  },

  // Extraction self-test: upload a PDF to see EXACTLY what the extractor gets
  // (bytes, header, page count, char count, first 200 chars, per-attempt) WITHOUT
  // ingesting or changing the active knowledge base. For debugging a problem file.
  'POST /api/ai/knowledge/extract-test': function (q, body) {
    if (body && body.tooLarge) return Promise.resolve({ status: 413, body: { error: 'too_large' } });
    if (!body || !body.__raw) return Promise.resolve(bad('PDF body required (Content-Type: application/pdf)'));
    return pdfExtract.diagnose(body.__raw).then(function (r) { return ok(r); });
  },

  // List knowledge documents (public-safe), grouped by logical document with version history.
  'GET /api/ai/knowledge/documents': function () {
    const all = knowledge.all();
    const byKey = {};
    all.forEach(function (d) {
      byKey[d.docKey] = byKey[d.docKey] || { docKey: d.docKey, title: d.title, documentType: d.documentType, versions: [], active: null };
      const pv = knowledge.publicView(d);
      byKey[d.docKey].versions.push(pv);
      if (d.status === 'active') { byKey[d.docKey].active = pv; byKey[d.docKey].title = d.title; }
    });
    const list = Object.keys(byKey).map(function (k) {
      byKey[k].versions.sort(function (a, b) { return new Date(b.uploadedAt) - new Date(a.uploadedAt); });
      return byKey[k];
    });
    return Promise.resolve(ok({ documents: list }));
  },

  // One document version (public-safe) — status polling during indexing uses this.
  'GET /api/ai/knowledge/document': function (q) {
    const id = q.get('id');
    if (!id) return Promise.resolve(bad('id is required'));
    const d = knowledge.byId(id);
    if (!d) return Promise.resolve({ status: 404, body: { error: 'not_found' } });
    return Promise.resolve(ok({ document: knowledge.publicView(d), versions: knowledge.versionsOf(d.docKey).map(knowledge.publicView) }));
  },

  // Add a NEW logical knowledge document (first version). Raw PDF body; metadata in query.
  'POST /api/ai/knowledge/documents': function (q, body) {
    if (body && body.tooLarge) return Promise.resolve({ status: 413, body: { error: 'too_large', message: 'PDF exceeds the upload size limit.' } });
    if (!body || !body.__raw) return Promise.resolve(bad('PDF body required (Content-Type: application/pdf)'));
    const docKey = q.get('docKey') || slug(q.get('title') || 'document');
    const roles = (q.get('roles') || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    return documentService.addDocument(body.__raw, {
      docKey: docKey,
      title: q.get('title') || 'Untitled Document',
      documentType: q.get('documentType') || 'operating_manual',
      version: q.get('version') || undefined,
      effectiveDate: q.get('effectiveDate') || undefined,
      uploadedBy: q.get('uploadedBy') || null,
      originalFilename: q.get('filename') || null,
      allowedRoles: roles.length ? roles : undefined,
    }).then(function (rec) { return ok({ document: knowledge.publicView(rec) }); })
      .catch(function (err) { return { status: 422, body: { error: 'ingest_failed', message: friendlyIngest(err), stage: errStage(err), diagnostics: safeDiag(err) } }; });
  },

  // Replace the ACTIVE version of an existing logical document (atomic & safe).
  'POST /api/ai/knowledge/replace': function (q, body) {
    if (body && body.tooLarge) return Promise.resolve({ status: 413, body: { error: 'too_large', message: 'PDF exceeds the upload size limit.' } });
    if (!body || !body.__raw) return Promise.resolve(bad('PDF body required (Content-Type: application/pdf)'));
    const docKey = q.get('docKey');
    if (!docKey) return Promise.resolve(bad('docKey is required'));
    return documentService.replaceDocument(docKey, body.__raw, {
      version: q.get('version') || undefined,
      effectiveDate: q.get('effectiveDate') || undefined,
      uploadedBy: q.get('uploadedBy') || null,
      originalFilename: q.get('filename') || null,
      title: q.get('title') || undefined,
    }).then(function (rec) { return ok({ document: knowledge.publicView(rec), replaced: true }); })
      .catch(function (err) { return { status: 422, body: { error: 'replace_failed', message: friendlyIngest(err), keptActive: true, stage: errStage(err), diagnostics: safeDiag(err) } }; });
  },

  // Archive a specific version (never destroys it).
  'POST /api/ai/knowledge/archive': function (q, body) {
    body = body || {};
    const id = body.documentId || q.get('id');
    if (!id) return Promise.resolve(bad('documentId is required'));
    const r = documentService.archiveDocument(id);
    return Promise.resolve(r ? ok({ document: knowledge.publicView(r) }) : { status: 404, body: { error: 'not_found' } });
  },

  // Admin report: frequent low-confidence / unanswered questions (SOP gaps).
  'GET /api/ai/report/unanswered': function () {
    return Promise.resolve(ok({ items: aiService.unansweredReport(5000) }));
  },
};

function slug(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'document'; }
function errStage(err) { return (err && (err.stage || (err.diagnostics && err.diagnostics.stage))) || 'extract'; }
function safeDiag(err) {
  const d = err && err.diagnostics; if (!d) return null;
  // public-safe: no filesystem paths beyond the poppler binary location; keep the useful numbers + sample
  return {
    stage: d.stage, bytes: d.bytes, pdfHeader: d.pdfHeader, looksPdf: d.looksPdf,
    objectStreams: d.objectStreams, encrypted: d.encrypted, approxPageMarkers: d.approxPageMarkers,
    poppler: d.poppler, attempts: (d.attempts || []).map(function (a) { return { extractor: a.extractor, pages: a.pages, chars: a.chars, skipped: a.skipped, error: a.error, sample: a.sample ? a.sample.slice(0, 160) : undefined }; }),
  };
}
function friendlyIngest(err) {
  const m = String(err && err.message || err);
  const d = err && err.diagnostics;
  if (/EMPTY|empty_upload/.test(m)) return 'The upload was empty — no PDF bytes were received. This is an upload problem, not a parsing one. Check the file and the connection, then try again.';
  if (/NOT_PDF|not_a_pdf/.test(m)) return 'That file does not look like a PDF (missing the %PDF header). Make sure you selected the exported PDF, not a .doc/.docx. The previous version is still active.';
  if (/NO_TEXT|no_extractable_text/.test(m)) {
    const popplerMissing = d && d.poppler && !d.poppler.available;
    if (popplerMissing) return 'No text could be extracted. poppler (pdftotext) was not found on this server, so the built-in fallback was used and still came up empty. Install poppler-utils for best results (macOS: brew install poppler; Linux: apt-get install poppler-utils), then re-upload. The previous version is still active.';
    return 'No text could be extracted from this PDF. If it is a scanned/image-only document it needs OCR (not supported in Phase 1). The previous version is still active.';
  }
  if (/no_chunks|too_little_text|empty_index/.test(m)) return 'Text was extracted but produced no readable sections — this is a downstream/processing issue, not extraction. The previous version is still active.';
  if (/validation/.test(m)) return 'The new version failed validation and was not activated. The previous version is still active.';
  return 'Ingestion failed. The previous active version is unchanged.';
}

// $100 Down Clients — self-contained module; its routes live in src/downClients/.
Object.assign(handlers, require('./downClients/downClientRoutes').handlers);
Object.assign(handlers, require('./installers/installerRoutes').handlers);
Object.assign(handlers, require('./jobsiteRoutes').handlers);   // installer arrive/leave + job photos (open, by job link) and the office's times + estimate (gated)
Object.assign(handlers, require('./clientPhotosRoutes').handlers);

module.exports = { handlers, mergePads, livePads, subfloorInfo, rrLaborInfo };
