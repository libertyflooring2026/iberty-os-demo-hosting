'use strict';
/**
 * Catalog LIVE catalog cache (disk-backed, low-memory).
 *
 * Catalog's native hierarchy is ProductType -> ProductCode(width) -> Style ->
 * Color — an ordering structure, not how a showroom shops. The master
 * `catalogitems` table carries every product in one paginated sweep with
 * manufacturer (CAT_VENDORID), style, color, catseq (CAT_SEQUENCE) and pricing,
 * but it is large (20k-60k rows incl. years of history).
 *
 * To stay within a small instance's memory, the sync STREAMS: each page is
 * normalized to a few lean fields, the kept items are APPENDED to an NDJSON file
 * on the persistent disk, and the raw page is discarded. Nothing accumulates in
 * memory during the pull. The in-memory index (Manufacturer -> Style -> Color) is
 * built lazily from the NDJSON on first read and cached.
 *
 * READ-ONLY: only GET catalog endpoints (via rollmasterClient.catalogGet) are used.
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const client = require('./rollmasterClient');
const logger = require('./logger');

const DIR = config.rollmaster.catalogDir;
const NDJSON = path.join(DIR, 'catalog.ndjson');
const BUILDING = path.join(DIR, 'catalog.ndjson.building');
const META = path.join(DIR, 'catalog.meta.json');
const PROGRESS = path.join(DIR, 'catalog.progress.json');
function ensureDir() { try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) { /* ignore */ } }
ensureDir();
function readJSON(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } }
function writeJSON(f, o) { ensureDir(); const t = f + '.tmp-' + process.pid + '-' + Date.now(); fs.writeFileSync(t, JSON.stringify(o)); fs.renameSync(t, f); }

function s(v) { return (v == null ? '' : String(v)).trim(); }
function num(v) { const x = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return isFinite(x) ? x : 0; }
function rssMB() { try { return Math.round(process.memoryUsage().rss / 1048576); } catch (e) { return null; } }

// Admin / non-product rows (contract adjustments, handling, service charges).
const DENY_PRODCODE = { CA: 1, HC: 1, SC: 1 };
const DENY_MANUFACT = { TBD: 1, '': 1 };

// Lean normalized item — only the fields the browser + price lookup need.
function normalize(r) {
  const manufacturer = s(r.CAT_VENDORID) || s(r.CAT_MANUFACT);
  return {
    q: s(r.CAT_SEQUENCE) || s(r.CAT_KEY), // catseq
    m: manufacturer,                       // manufacturer
    s: s(r.CAT_STYLE),                     // style
    sn: s(r.CAT_STYNUM),                   // style number
    c: s(r.CAT_COLOR),                     // color
    cn: s(r.CAT_COLNUM),                   // color number
    pc: s(r.CAT_PRODCODE),                 // product code (width)
    u: num(r.CAT_UNIT_PER_BOX),            // unit per box (in the item's unit of measure: SF, or SY for carpet tile)
    uo: s(r.CAT_UOM),                      // unit of measure
    p: num(r.CAT_PRICE1),                  // price
    pr: num(r.CAT_PRP_RL_PRICE) || num(r.CAT_LPR_RL_PRICE) || num(r.CAT_LAST_PRICE_RL), // roll
    pt: num(r.CAT_PRP_CT_PRICE) || num(r.CAT_LPR_CT_PRICE) || num(r.CAT_LAST_PRICE_CT), // cut
    w: s(r.CAT_WIDTH),                     // width
    a: (s(r.CAT_DROPDATE) === '' || s(r.CAT_DROPDATE) === '00000000') ? 1 : 0, // active
    url: s(r.CAT_URL),
  };
}
function isReal(it) {
  if (!it.m || !it.s) return false;
  if (DENY_MANUFACT[it.m.toUpperCase()]) return false;
  if (DENY_PRODCODE[it.pc.toUpperCase()]) return false;
  if (/^NON-CATALOG/i.test(it.s)) return false;
  return true;
}
// Expand a lean record back to the public shape used by the API/UI.
function expand(it) {
  return {
    catseq: it.q, manufacturer: it.m, style: it.s, stynum: it.sn,
    color: it.c, colnum: it.cn, prodcode: it.pc, unitPerBox: it.u, uom: it.uo || '',
    price: it.p, priceRoll: it.pr, priceCut: it.pt, width: it.w,
    active: !!it.a, url: it.url,
  };
}

// ---- pull + cache (CHUNKED + RESUMABLE, low memory) ----
// A full pull is dozens of serialized Catalog pages and can outlast an idle
// host or a request timeout. So the sync runs in SHORT STEPS driven by HTTP: each
// /sync/step pulls a batch of pages, appends lean items to the BUILDING file, and
// saves its place (PROGRESS) to disk. The caller loops step until done — short
// requests keep the server awake and the state resumes across restarts.
const PAGE_LIMIT = 1000;
function maxPages() { return config.rollmaster.catalogMaxPages; }
function asArray(j) { return Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.Data) ? j.Data : [])); }

function freshProgress() { return { page: 1, rawCount: 0, kept: 0, dropped: 0, done: false, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), rssMB: rssMB(), error: null }; }

// Start (or restart) a sync: clear the building file + progress cursor.
function syncStart() {
  ensureDir();
  try { fs.unlinkSync(BUILDING); } catch (e) { /* ignore */ }
  const prog = freshProgress();
  writeJSON(PROGRESS, prog);
  return prog;
}

function finalize(prog) {
  // Publish whatever we appended (empty file if nothing kept).
  try { fs.renameSync(BUILDING, NDJSON); }
  catch (e) { try { if (!fs.existsSync(NDJSON)) fs.writeFileSync(NDJSON, ''); } catch (e2) { /* ignore */ } }
  writeJSON(META, { builtAt: new Date().toISOString(), rawCount: prog.rawCount, itemCount: prog.kept, dropped: prog.dropped });
  prog.done = true;
  mem = null; // force index rebuild from the new file
  logger.info && logger.info('Catalog catalog synced', { raw: prog.rawCount, kept: prog.kept });
}

function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// Pull up to `batch` pages, appending to BUILDING, then return progress.
// Tolerant: if Catalog hiccups (e.g. a 503 under load), the step PAUSES
// gracefully — progress is saved and the page is NOT advanced, so the next step
// re-fetches it. The caller just loops step again.
function syncStep(batch) {
  batch = Math.max(1, Math.min(20, batch || 8));
  let prog = readJSON(PROGRESS, null);
  if (!prog) prog = syncStart();
  if (prog.done) return Promise.resolve(stepResult(prog));
  prog.paused = false; prog.error = null;
  let count = 0;
  function one() {
    return client.catalogGet('catalogitems', { page: prog.page, pagelimit: PAGE_LIMIT }).then(function (j) {
      let rows = asArray(j);
      const n = rows.length;
      let buf = '', k = 0, d = 0;
      for (let i = 0; i < n; i++) {
        const it = normalize(rows[i]);
        if (isReal(it)) { buf += JSON.stringify(it) + '\n'; k++; } else d++;
      }
      if (buf) fs.appendFileSync(BUILDING, buf);
      prog.rawCount += n; prog.kept += k; prog.dropped += d; prog.page += 1;
      prog.updatedAt = new Date().toISOString(); prog.rssMB = rssMB();
      rows = null; j = null; buf = null;
      if (n < PAGE_LIMIT || prog.page > maxPages()) finalize(prog);
      writeJSON(PROGRESS, prog);
      count++;
      if (!prog.done && count < batch) return delay(250).then(one); // pace to avoid overloading Catalog
      return;
    }, function (err) {
      // Transient/upstream failure: pause this step without advancing the page.
      prog.paused = true;
      prog.error = (err && (err.friendly || err.message)) || (err && err.code) || 'paused';
      prog.updatedAt = new Date().toISOString();
      writeJSON(PROGRESS, prog);
      return; // resolve so the caller can retry/resume
    });
  }
  return one().then(function () { return stepResult(prog); });
}

function stepResult(prog) {
  const meta = prog.done ? readJSON(META, null) : null;
  return {
    done: !!prog.done, paused: !!prog.paused, error: prog.error || null,
    nextPage: prog.page, rawCount: prog.rawCount, kept: prog.kept, dropped: prog.dropped,
    rssMB: prog.rssMB, startedAt: prog.startedAt, updatedAt: prog.updatedAt,
    builtAt: meta ? meta.builtAt : null, itemCount: meta ? meta.itemCount : null,
  };
}

// Full synchronous sync (for cron/scripts where waiting is fine).
function sync() {
  syncStart();
  function loop() { return syncStep(20).then(function (r) { return r.done ? summary() : loop(); }); }
  return loop();
}

// Fire-and-forget full sync for automation (nightly refresh). Runs entirely
// server-side; safe on a non-idling (paid) instance. Guarded against overlap.
let fullRunning = false;
function runFull() {
  if (fullRunning) return { started: false, running: true, message: 'A full sync is already running.' };
  fullRunning = true;
  sync().then(function () { fullRunning = false; }, function (e) { fullRunning = false; logger.error && logger.error('Catalog full sync failed', { error: (e && e.message) || 'error' }); });
  return { started: true, running: true, message: 'Full catalog refresh started in the background.' };
}

function syncStatePublic() {
  const prog = readJSON(PROGRESS, null);
  if (!prog) return { running: false, done: false };
  return { running: !prog.done, done: !!prog.done, nextPage: prog.page, rawCountSoFar: prog.rawCount, kept: prog.kept, dropped: prog.dropped, rssMB: prog.rssMB, startedAt: prog.startedAt, updatedAt: prog.updatedAt, error: prog.error };
}

// ---- in-memory index (built lazily from the NDJSON on disk) ----
let mem = null;
function load() {
  if (mem) return mem;
  const meta = readJSON(META, null);
  const items = [];
  try {
    const txt = fs.readFileSync(NDJSON, 'utf8');
    const lines = txt.split('\n');
    for (let i = 0; i < lines.length; i++) { if (lines[i]) { try { items.push(JSON.parse(lines[i])); } catch (e) { /* skip */ } } }
  } catch (e) { /* no file yet */ }
  const mfr = new Map();
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!mfr.has(it.m)) mfr.set(it.m, { manufacturer: it.m, styles: new Map(), itemCount: 0 });
    const g = mfr.get(it.m);
    g.itemCount++;
    if (!g.styles.has(it.s)) g.styles.set(it.s, []);
    g.styles.get(it.s).push(it);
  }
  mem = { meta: meta, items: items, mfr: mfr };
  return mem;
}

function isReady() { const m = load(); return !!(m.meta && m.items.length); }
function isStale() { const m = load(); if (!m.meta) return true; return (Date.now() - new Date(m.meta.builtAt).getTime()) > config.rollmaster.catalogTtlMs; }

function findMfrCI(m, name) {
  if (m.mfr.has(name)) return m.mfr.get(name);
  const k = Array.from(m.mfr.keys()).find(function (x) { return x.toLowerCase() === String(name).toLowerCase(); });
  return k ? m.mfr.get(k) : null;
}
function listManufacturers() {
  const m = load();
  const out = [];
  m.mfr.forEach(function (v) { out.push({ manufacturer: v.manufacturer, styleCount: v.styles.size, colorCount: v.itemCount }); });
  return out.sort(function (a, b) { return a.manufacturer.localeCompare(b.manufacturer); });
}
function listStyles(manufacturer, fieldOnly) {
  const m = load();
  const rec = findMfrCI(m, manufacturer);
  if (!rec) return [];
  const out = [];
  rec.styles.forEach(function (rows, style) {
    // Field products only (hide trims/transitions) when requested — the picker
    // shows flooring, and matching trim is coordinated automatically.
    if (fieldOnly && isTrim(style)) return;
    // catseq of the first color is a representative for the style's live price.
    out.push({ style: style, colorCount: rows.length, catseq: rows[0] ? rows[0].q : '' });
  });
  return out.sort(function (a, b) { return a.style.localeCompare(b.style); });
}
function listColors(manufacturer, style) {
  const m = load();
  const rec = findMfrCI(m, manufacturer);
  if (!rec) return [];
  let rows = rec.styles.get(style);
  if (!rows) { const k = Array.from(rec.styles.keys()).find(function (x) { return x.toLowerCase() === String(style).toLowerCase(); }); rows = k ? rec.styles.get(k) : []; }
  return (rows || []).map(expand).sort(function (a, b) { return a.color.localeCompare(b.color); });
}
// ---- product category: field (plank/carpet) vs trim/transition ----
// Trim/transition/accessory pieces are named for their function; everything else
// is the field product. Used to hide trims from search and group them under their
// collection's plank.
// Tolerant of Catalog's fixed-width name truncation (STAIRNOSE->STAIRNOS,
// OVERLAP->OVRLAP, STAIR TREAD->STAIR TRE, REDUCER->REDUC, etc.).
const TRIM_RE = /(SHOE[\s-]?MO|END[\s-]?CAP|STAIR[\s-]?(?:TRE|NOS)|STAIRNOS|STEP[\s-]?NOS|STEPNOS|NOSING|BULLNOSE|REDUC|T[\s-]?MOLD|MOULD|MOLDING|QUARTER[\s-]?R?OUND|QUARTERRND|QTR[\s-]?R?OUND|THRESH|TRANSITION|TRANSITN|OVE?RLAP|WALL[\s-]?BASE|BASEBOARD|COVE[\s-]?BASE|RISER|SKIRTING|EDGING|CAP[\s-]?A[\s-]?TRE)/i;
function isTrim(style) { return TRIM_RE.test(String(style || '')); }
function collectionRoot(style) { const m = String(style || '').trim().toUpperCase().match(/[A-Z0-9]+/); return m ? m[0] : ''; }

// Trim/transition styles that belong to the same collection as a field style.
function collectionTrims(manufacturer, fieldStyle) {
  const m = load();
  const rec = findMfrCI(m, manufacturer);
  if (!rec) return [];
  const root = collectionRoot(fieldStyle);
  if (!root || root.length < 3) return [];
  const out = [];
  rec.styles.forEach(function (rows, style) {
    if (style === fieldStyle) return;
    if (!isTrim(style)) return;
    if (collectionRoot(style) !== root) return;
    out.push({ style: style, colorCount: rows.length, catseq: rows[0] ? rows[0].q : '' });
  });
  return out.sort(function (a, b) { return a.style.localeCompare(b.style); });
}

// ---- trim TYPE resolution (the 6 trim types the measuring UI offers) ----
// Each type -> a pattern matching its Catalog trim style name. A multi-purpose
// piece (one trim that serves T-mold/reducer/threshold/end-cap, e.g. Revwood) is
// used when there is no dedicated piece for the requested type.
const TRIM_TYPE_RE = {
  't mold': /T[\s-]?MOLD|T[\s-]?MOULD/i,
  'reducer': /REDUC/i,
  'threshold': /THRESH|END[\s-]?MOLD|SQUARE[\s-]?NOSE/i,
  'end cap': /END[\s-]?CAP|ENDCAP|END[\s-]?MOLD/i,
  'stair nose': /STAIR[\s-]?NOS|STAIRNOS|STEP[\s-]?NOS|STEPNOS|NOSING|BULLNOSE/i,
  'stair tread': /STAIR[\s-]?TRE|STAIRTRE|STAIR[\s-]?TREAD|STAIR[\s-]?CAP/i,
  // color-match molding (Trim & extras): only the collection's own piece counts, never a multi-purpose or generic one
  'quarter round': /QUARTER[\s-]?R?OUND|QUARTERRND|QTR[\s-]?R?OUND/i,
  'shoe mold': /SHOE[\s-]?MO/i,
};
const EXACT_ONLY = { 'quarter round': 1, 'shoe mold': 1 };
const MULTI_RE = /MULTI|MULTIPURPOSE|MULTI[\s-]?PURPOSE|MULTI[\s-]?FUNC|MULTIFIT|MULTI[\s-]?FIT|4[\s-]?IN[\s-]?1|3[\s-]?IN[\s-]?1|5[\s-]?IN[\s-]?1|ALL[\s-]?IN[\s-]?ONE|UNIVERSAL|INCIZO|VERSA[\s-]?EDGE|VERSAEDGE/i;
function isMultiTrim(style) { return MULTI_RE.test(String(style || '')); }
// Resolve one trim type for a field style's collection. Returns the dedicated
// piece when present, otherwise the collection's multi-purpose piece.
function resolveTrim(manufacturer, fieldStyle, trimType) {
  const trims = collectionTrims(manufacturer, fieldStyle);
  if (!trims.length) return null;
  const re = TRIM_TYPE_RE[String(trimType || '').trim().toLowerCase()];
  if (!re) return null;
  let hit = trims.filter(function (t) { return re.test(t.style) && !isMultiTrim(t.style); })[0];
  let multipurpose = false;
  if (!hit && EXACT_ONLY[String(trimType || '').trim().toLowerCase()]) return null;
  if (!hit) { hit = trims.filter(function (t) { return isMultiTrim(t.style); })[0]; multipurpose = !!hit; }
  if (!hit) return null;
  return { catseq: hit.catseq, style: hit.style, multipurpose: multipurpose, trimType: trimType };
}
// Fallback when the product's own collection has no piece for the requested type:
// a GENERIC piece of the same type from the same manufacturer (any collection).
// Preference: pieces named generic/universal/standard, then pieces not tied to a
// collection that has its own flooring, then any dedicated piece of that type, and
// finally a manufacturer multi-purpose piece. Returns null when the manufacturer
// has nothing of that type (the UI then offers a placeholder with a typed-in cost).
const GENERIC_NAME_RE = /GENERIC|UNIVERSAL|STANDARD|\bSTD\b|\bUNIV\b|COMMON/i;
function resolveGenericTrim(manufacturer, fieldStyle, trimType) {
  if (EXACT_ONLY[String(trimType || '').trim().toLowerCase()]) return null;   // color match means this collection's piece or nothing
  const m = load();
  const rec = findMfrCI(m, manufacturer);
  if (!rec) return null;
  const re = TRIM_TYPE_RE[String(trimType || '').trim().toLowerCase()];
  if (!re) return null;
  const fieldRoots = {};
  rec.styles.forEach(function (rows, style) { if (!isTrim(style)) { const r = collectionRoot(style); if (r) fieldRoots[r] = 1; } });
  const own = collectionRoot(fieldStyle);
  const cands = [];
  rec.styles.forEach(function (rows, style) {
    if (!isTrim(style)) return;
    if (own && collectionRoot(style) === own) return; // already tried: the product's own collection
    const multi = isMultiTrim(style);
    if (!(re.test(style) || multi)) return;
    // skip discontinued pieces (no active colour)
    const live = rows.filter(function (x) { return x.a; });
    if (!live.length) return;
    let score = 0;
    if (re.test(style) && !multi) score += 10;
    if (GENERIC_NAME_RE.test(style)) score += 5;
    if (!fieldRoots[collectionRoot(style)]) score += 3;
    cands.push({ style: style, catseq: live[0].q, multipurpose: multi && !re.test(style), score: score });
  });
  if (!cands.length) return null;
  cands.sort(function (a, b) { return b.score - a.score || a.style.localeCompare(b.style); });
  const hit = cands[0];
  return { catseq: hit.catseq, style: hit.style, multipurpose: hit.multipurpose, trimType: trimType, generic: true, alternatives: cands.length - 1 };
}
// The Mohawk "5-in-1 Revwood" transition: one named piece (not tied to the room's own collection),
// used for laminate rooms. Matches the style name tolerantly (Catalog truncates names:
// "5 IN 1", "5-IN-1", "5IN1", "REVWOOD 5N1 TRANSITION" ...). Prefers an active piece, then one
// that says TRANSITION. Returns null when the catalog has nothing like it (the UI then offers a
// placeholder with a typed-in cost).
const FIVE_IN_ONE_RE = /(^|[^A-Z0-9])(5|FIVE)[\s-]*(IN|N)?[\s-]*(1|ONE)([^A-Z0-9]|$)/i;
function mohawkRecs(manufacturer) {
  const m = load(); const out = [];
  const want = String(manufacturer || 'Mohawk').toLowerCase();
  m.mfr.forEach(function (rec, name) { if (name.toLowerCase().indexOf(want) >= 0 || want.indexOf(name.toLowerCase()) >= 0) out.push(rec); });
  return out;
}
function resolveFiveInOneRevwood(manufacturer) {
  const cands = [];
  mohawkRecs(manufacturer).forEach(function (rec) {
    rec.styles.forEach(function (rows, style) {
      if (!/REVWOOD/i.test(style) || !FIVE_IN_ONE_RE.test(style)) return;
      const live = rows.filter(function (x) { return x.a; });
      const pick = live[0] || rows[0];
      if (!pick) return;
      cands.push({ style: style, catseq: pick.q, score: (live.length ? 10 : 0) + (/TRANSIT/i.test(style) ? 2 : 0) });
    });
  });
  if (!cands.length) return null;
  cands.sort(function (a, b) { return b.score - a.score || a.style.localeCompare(b.style); });
  return { catseq: cands[0].catseq, style: cands[0].style, multipurpose: true, trimType: '5-in-1 Revwood', named: true, alternatives: cands.length - 1 };
}
// When the exact piece is not found: the closest Mohawk styles (name has REVWOOD or a 5-in-1 mark),
// so the person can pick the right one instead of guessing at the name.
function fiveInOneCandidates(manufacturer) {
  const out = [];
  mohawkRecs(manufacturer).forEach(function (rec) {
    rec.styles.forEach(function (rows, style) {
      const red = /REVWOOD/i.test(style), five = FIVE_IN_ONE_RE.test(style);
      if (!red && !five) return;
      const live = rows.filter(function (x) { return x.a; });
      if (!live.length) return;
      out.push({ style: style, catseq: live[0].q, score: (red ? 5 : 0) + (five ? 5 : 0) + (isTrim(style) ? 2 : 0) });
    });
  });
  out.sort(function (a, b) { return b.score - a.score || a.style.localeCompare(b.style); });
  return out.slice(0, 15).map(function (c) { return { style: c.style, catseq: c.catseq }; });
}
// All coordinating trims for a collection, each tagged with the type(s) it serves.
function collectionTrimsTyped(manufacturer, fieldStyle) {
  return collectionTrims(manufacturer, fieldStyle).map(function (t) {
    const types = Object.keys(TRIM_TYPE_RE).filter(function (k) { return TRIM_TYPE_RE[k].test(t.style); });
    return { style: t.style, catseq: t.catseq, colorCount: t.colorCount, types: types, multipurpose: isMultiTrim(t.style) };
  });
}

// Search returns distinct STYLES (grouped), so one match per style — not per color.
// Each row carries a representative catseq (for the live style price) and the
// style's FULL color count (so tapping shows every color, not just matches).
function search(q, limit) {
  const m = load();
  q = String(q || '').trim().toLowerCase();
  if (!q) return [];
  limit = limit || 60; // max STYLES
  const terms = q.split(/\s+/).filter(Boolean);
  const groups = new Map();
  for (let i = 0; i < m.items.length; i++) {
    const it = m.items[i];
    const hay = (it.m + ' ' + it.s + ' ' + it.c + ' ' + it.sn).toLowerCase();
    if (!terms.every(function (t) { return hay.indexOf(t) >= 0; })) continue;
    const key = it.m + '|' + it.s;
    if (!groups.has(key)) {
      if (groups.size >= limit) continue;
      const rec = m.mfr.get(it.m);
      const full = rec && rec.styles.get(it.s);
      groups.set(key, { manufacturer: it.m, style: it.s, stynum: it.sn, catseq: it.q, colorCount: full ? full.length : 1 });
    }
  }
  const all = Array.from(groups.values());
  // Show FIELD products (planks/carpet) in search; trims live under their plank.
  // If a search matches only trims (e.g. "stairnose"), fall back to showing them.
  const field = all.filter(function (g) { return !isTrim(g.style); });
  const list = field.length ? field : all;
  return list.sort(function (a, b) {
    return a.manufacturer.localeCompare(b.manufacturer) || a.style.localeCompare(b.style);
  });
}
// Find by STYLE or COLOR: every style (field products only) that has a matching
// active color, each with the matching color names so a picker can show
// "Gray" under every style that has it. Options: limit (styles), perStyle (colors
// listed per style), allow (Set of "manufacturer|style" keys, optional filter).
/** Every active Catalog item (trim pieces included) whose manufacturer / style / color / name has all the words typed. For picking a replacement piece. */
function searchItems(q, limit) {
  const m = load();
  q = String(q || '').trim().toLowerCase();
  if (!q) return [];
  limit = Math.max(1, Math.min(60, limit || 30));
  const terms = q.split(/\s+/).filter(Boolean), out = [];
  for (let i = 0; i < m.items.length && out.length < limit; i++) {
    const it = m.items[i];
    if (!it.a) continue;
    const hay = (it.m + ' ' + it.s + ' ' + it.c + ' ' + it.sn).toLowerCase();
    if (!terms.every(function (t) { return hay.indexOf(t) >= 0; })) continue;
    out.push({ catseq: it.q, manufacturer: it.m, style: it.s, color: it.c, multipurpose: isMultiTrim(it.s) });
  }
  return out;
}
function findColors(q, opts) {
  const m = load();
  opts = opts || {};
  q = String(q || '').trim().toLowerCase();
  if (!q) return { total: 0, results: [] };
  const limit = opts.limit || 40, perStyle = opts.perStyle || 12;
  const terms = q.split(/\s+/).filter(Boolean);
  const groups = new Map();
  for (let i = 0; i < m.items.length; i++) {
    const it = m.items[i];
    if (!it.a || isTrim(it.s)) continue;
    const hay = (it.m + ' ' + it.s + ' ' + it.c + ' ' + it.sn).toLowerCase();
    if (!terms.every(function (t) { return hay.indexOf(t) >= 0; })) continue;
    const key = it.m + '|' + it.s;
    if (opts.allow && !opts.allow.has(key.toLowerCase())) continue;
    let g = groups.get(key);
    if (!g) {
      const rec = m.mfr.get(it.m);
      const full = rec && rec.styles.get(it.s);
      g = { manufacturer: it.m, style: it.s, catseq: it.q, colorCount: full ? full.length : 1, matchCount: 0, matches: [] };
      groups.set(key, g);
    }
    g.matchCount++;
    if (g.matches.length < perStyle) g.matches.push({ catseq: it.q, color: it.c });
  }
  const list = Array.from(groups.values()).sort(function (a, b) {
    return a.manufacturer.localeCompare(b.manufacturer) || a.style.localeCompare(b.style);
  });
  return { total: list.length, results: list.slice(0, limit) };
}
// ---- match an app material (manufacturer/style/color) to a Catalog catseq ----
// The app quote stores free-text manufacturer/style/color (from uploaded price
// lists); Catalog order lines need the catalog sequence. This scores every
// catalog item on style (required), color, and manufacturer and returns the best
// hit with a confidence flag so the caller can decide whether to auto-use it.
function nrm(x) { return String(x || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim(); }
function matchCatseq(manufacturer, style, color) {
  const m = load();
  const nMfr = nrm(manufacturer), nStyle = nrm(style), nColor = nrm(color);
  if (!nStyle) return null;
  let best = null, bestScore = -1, exactStyle = false, exactColor = false;
  for (let i = 0; i < m.items.length; i++) {
    const it = m.items[i];
    const iStyle = nrm(it.s);
    let sStyle = 0;
    if (iStyle === nStyle) sStyle = 5;
    else if (iStyle.indexOf(nStyle) >= 0 || nStyle.indexOf(iStyle) >= 0) sStyle = 3;
    else continue; // style must at least partially match
    const iColor = nrm(it.c);
    let sColor = 0;
    if (nColor) {
      if (iColor === nColor) sColor = 4;
      else if (iColor && (iColor.indexOf(nColor) >= 0 || nColor.indexOf(iColor) >= 0)) sColor = 2;
    }
    const iMfr = nrm(it.m);
    let sMfr = 0;
    if (nMfr) {
      if (iMfr === nMfr) sMfr = 3;
      else if (iMfr && (iMfr.indexOf(nMfr) >= 0 || nMfr.indexOf(iMfr) >= 0)) sMfr = 1;
    }
    const score = sStyle + sColor + sMfr + (it.a ? 1 : 0);
    if (score > bestScore) { bestScore = score; best = it; exactStyle = (sStyle === 5); exactColor = (sColor === 4); }
  }
  if (!best) return null;
  // Confident when the style matches exactly and (no color asked OR color matches).
  const confident = exactStyle && (!nColor || exactColor);
  return {
    catseq: best.q, manufacturer: best.m, style: best.s, color: best.c,
    stynum: best.sn, colnum: best.cn, prodcode: best.pc, active: !!best.a,
    score: bestScore, confident: confident, exactStyle: exactStyle, exactColor: exactColor,
  };
}

function getItem(catseq) {
  const m = load();
  catseq = s(catseq);
  const noPad = catseq.replace(/^0+/, '');
  const hit = m.items.find(function (it) { return it.q === catseq || it.q === noPad || it.q.replace(/^0+/, '') === noPad; });
  return hit ? expand(hit) : null;
}

// Square feet in one full box/carton of a catalog product. The name often says it outright ("24SF/CT");
// otherwise the catalog's units-per-box. 0 = unknown.
// Square feet in one box. the catalog’s "units per box" is in the item's own unit of measure, so a carpet tile sold
// by the square YARD with 8.00 per box holds 8 SY = 72 SF. uom: the item's unit when known ('' = unknown).
function boxSF(catseq, uom) {
  const it = module.exports.getItem(catseq); if (!it) return 0;
  const hay = [it.style, it.color, it.prodcode].join(' ');
  const m = /(\d+(?:\.\d+)?)\s*SF\s*\/?\s*(?:CT|CTN|BX|BOX|CARTON)\b/i.exec(hay);
  if (m && Number(m[1]) > 0) return Number(m[1]);   // "72 SF/CT" in the name is already square feet
  const n = Number(it.unitPerBox) > 0 ? Number(it.unitPerBox) : 0;
  const u = String(uom || it.uom || '').trim().toUpperCase();
  return (u === 'SY' || u === 'SQYD' || u === 'YD2') ? n * 9 : n;
}
function boxRaw(catseq) {   // the box figure as Catalog has it, and whether the name already says SF
  const it = module.exports.getItem(catseq); if (!it) return null;
  const named = /(\d+(?:\.\d+)?)\s*SF\s*\/?\s*(?:CT|CTN|BX|BOX|CARTON)\b/i.test([it.style, it.color, it.prodcode].join(' '));
  return { units: Number(it.unitPerBox) || 0, uom: it.uom || '', named: named };
}

// Find non-labor catalog STYLES whose manufacturer/style/color text matches `re`.
// One row per distinct style (representative catseq). Used to resolve accessory
// materials (quarter round, shoe mold, vapor barrier) to the catalog products.
function findProducts(re, limit) {
  const m = load();
  const groups = new Map();
  for (let i = 0; i < m.items.length; i++) {
    const it = m.items[i];
    const pc = String(it.pc || '').trim().toUpperCase();
    if (/^L\d/.test(pc)) continue; // skip LABOR catalog entries
    if (!re.test((it.s || '') + ' ' + (it.c || ''))) continue;
    const key = (it.m || '') + '|' + (it.s || '');
    if (!groups.has(key)) groups.set(key, { catseq: it.q, manufacturer: it.m, style: it.s, color: it.c, prodcode: it.pc, active: !!it.a });
    else if (it.a && !groups.get(key).active) groups.set(key, { catseq: it.q, manufacturer: it.m, style: it.s, color: it.c, prodcode: it.pc, active: true });
  }
  return Array.from(groups.values()).slice(0, limit || 25);
}
// Exact catalog lookup by product code + style (+ preferred color). Returns the best item
// (preferring the requested color, then an active one) or null.
function findExact(pc, style, color) {
  const m = load();
  const P = String(pc || '').trim().toUpperCase(), S = String(style || '').trim().toUpperCase(), C = String(color || '').trim().toUpperCase();
  let best = null, bestScore = -1;
  for (let i = 0; i < m.items.length; i++) {
    const it = m.items[i];
    if (String(it.pc || '').trim().toUpperCase() !== P) continue;
    if (String(it.s || '').trim().toUpperCase() !== S) continue;
    const sc = (C && String(it.c || '').trim().toUpperCase() === C ? 2 : 0) + (it.a ? 1 : 0);
    if (sc > bestScore) { bestScore = sc; best = it; }
  }
  return best ? expand(best) : null;
}
// A catalog item picked by vendor + words in its name, e.g. Northgate's WHITE stair RISER. Skips labor entries.
// Prefers an active item, then the shortest style name. Returns the expanded item or null.
function findVendorItem(mfrRe, nameRe, colorRe) {
  const m = load();
  let best = null, bestScore = -Infinity;
  for (let i = 0; i < m.items.length; i++) {
    const it = m.items[i];
    if (/^L\d/i.test(String(it.pc || '').trim())) continue;
    if (!mfrRe.test(String(it.m || ''))) continue;
    const name = String(it.s || '') + ' ' + String(it.c || '');
    if (!nameRe.test(name)) continue;
    if (colorRe && !colorRe.test(name)) continue;
    const sc = (it.a ? 1000 : 0) - String(it.s || '').length;
    if (sc > bestScore) { bestScore = sc; best = it; }
  }
  return best ? expand(best) : null;
}
// Every non-labor catalog item whose vendor matches mfrRe and whose style matches styleRe (all its colors). Active ones first.
function findVendorItems(mfrRe, styleRe, limit) {
  const m = load(); const out = [];
  for (let i = 0; i < m.items.length; i++) {
    const it = m.items[i];
    if (/^L\d/i.test(String(it.pc || '').trim())) continue;
    if (mfrRe && !mfrRe.test(String(it.m || ''))) continue;
    if (!styleRe.test(String(it.s || ''))) continue;
    out.push(expand(it));
  }
  out.sort(function (a, b) { return (b.active ? 1 : 0) - (a.active ? 1 : 0); });
  return out.slice(0, limit || 200);
}
// The MISC labor item inside one labor product code (L1..L8): the style whose name contains "MISC".
// Prefers an active item, then the shortest name. Returns the catalog item or null.
function findMiscLabor(pc) {
  const m = load();
  const P = String(pc || '').trim().toUpperCase();
  let best = null, bestScore = -1;
  for (let i = 0; i < m.items.length; i++) {
    const it = m.items[i];
    if (String(it.pc || '').trim().toUpperCase() !== P) continue;
    const st = String(it.s || '').trim().toUpperCase();
    if (!/\bMISC/.test(st)) continue;
    const sc = (it.a ? 1000 : 0) - st.length;
    if (sc > bestScore) { bestScore = sc; best = it; }
  }
  return best ? expand(best) : null;
}
// A labor item inside one labor product code (L1..L9) whose style name matches `re`, e.g. Carpet labor - Serging.
// Prefers an active item, then the shortest name. Returns the expanded catalog item or null.
function findLaborByRe(pc, re) {
  const m = load();
  const P = String(pc || '').trim().toUpperCase();
  let best = null, bestScore = -Infinity;
  for (let i = 0; i < m.items.length; i++) {
    const it = m.items[i];
    if (String(it.pc || '').trim().toUpperCase() !== P) continue;
    const st = String(it.s || '').trim();
    if (!re.test(st)) continue;
    const sc = (it.a ? 1000 : 0) - st.length;
    if (sc > bestScore) { bestScore = sc; best = it; }
  }
  return best ? expand(best) : null;
}
// A labor item (any labor product code L1..L9) whose style name matches `re`. Product codes in `prefer` win in that order.
function findLaborAny(re, prefer) {
  const m = load(); prefer = (prefer || []).map(function (x) { return String(x).toUpperCase(); });
  let best = null, bestScore = -Infinity;
  for (let i = 0; i < m.items.length; i++) {
    const it = m.items[i], pc = String(it.pc || '').trim().toUpperCase();
    if (!/^L\d/.test(pc)) continue;
    const st = String(it.s || '').trim(); if (!re.test(st)) continue;
    const pi = prefer.indexOf(pc), sc = (it.a ? 1000 : 0) + (pi >= 0 ? 100 - pi * 10 : 0) - st.length;
    if (sc > bestScore) { bestScore = sc; best = it; }
  }
  return best ? expand(best) : null;
}
// Dealer cost AND unit of measure for one catseq (catalogdetails).
function costAndUom(catseq, withRaw) {
  return client.catalogGet('catalogdetails', { company: config.rollmaster.company, catseq: catseq }).then(function (j) {
    const d = Array.isArray(j) ? (j[0] || {}) : (j || {});
    const n = parseFloat(String(d.CAT_UNITCOST == null ? '' : d.CAT_UNITCOST).replace(/[^0-9.\-]/g, ''));
    return { unitCost: isFinite(n) && n > 0 ? n : null, uom: d.CAT_UOM ? String(d.CAT_UOM).trim() : null, raw: withRaw ? d : undefined };
  });
}

// Carpet PADS: every catalog item whose product code is "18" (Catalog PAD
// category). Grouped by distinct STYLE so the app shows one row per pad, each
// with a representative catseq for the live cost lookup. No local fallback —
// this IS the pad list the app's dropdown pulls from.
function listPads() {
  const m = load();
  const groups = new Map();
  for (let i = 0; i < m.items.length; i++) {
    const it = m.items[i];
    if (String(it.pc || '').trim() !== '18') continue;
    const name = (it.s || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (!groups.has(key)) {
      groups.set(key, { catseq: it.q, manufacturer: it.m, style: it.s, active: !!it.a });
    } else if (it.a && !groups.get(key).active) {
      // prefer an active color's catseq as the representative
      groups.set(key, { catseq: it.q, manufacturer: it.m, style: it.s, active: true });
    }
  }
  return Array.from(groups.values()).sort(function (a, b) {
    return a.style.localeCompare(b.style);
  });
}

// Live price card for one color (authoritative current price), by catseq.
// company + branch are REQUIRED by Catalog — default them from config so a
// bare catseq lookup still works.
function livePrice(catseq, extra, ropts) {
  const params = Object.assign({ company: config.rollmaster.company, branch: config.rollmaster.branch, catseq: catseq }, extra || {});
  return client.catalogGet('productpagedetails', params, ropts);
}
function customerPrice(params) {
  const p = Object.assign({ company: config.rollmaster.company, branch: config.rollmaster.branch }, params || {});
  return client.catalogGet('productprice', p);
}
// DEALER UNIT COST (CAT_UNITCOST) for one catseq, via catalogdetails. The app prices
// everything from cost + margin, so this is the authoritative basis for material AND
// labor. Returns a number or null.
function unitCost(catseq) {
  return client.catalogGet('catalogdetails', { company: config.rollmaster.company, catseq: catseq }).then(function (j) {
    const d = Array.isArray(j) ? (j[0] || {}) : (j || {});
    const n = parseFloat(String(d.CAT_UNITCOST == null ? '' : d.CAT_UNITCOST).replace(/[^0-9.\-]/g, ''));
    return isFinite(n) ? n : null;
  });
}

function summary() {
  const m = load();
  const mfrs = listManufacturers();
  let withPrice = 0, active = 0;
  for (let i = 0; i < m.items.length; i++) { const it = m.items[i]; if ((it.p || it.pr || it.pt) > 0) withPrice++; if (it.a) active++; }
  return {
    ready: isReady(),
    stale: isStale(),
    syncState: syncStatePublic(),
    builtAt: m.meta ? m.meta.builtAt : null,
    rawCount: m.meta ? m.meta.rawCount : 0,
    itemCount: m.items.length,
    activeCount: active,
    dropped: m.meta ? m.meta.dropped : 0,
    manufacturerCount: mfrs.length,
    withPricePct: m.items.length ? Math.round((withPrice / m.items.length) * 100) : 0,
    topManufacturers: mfrs.slice().sort(function (a, b) { return b.colorCount - a.colorCount; }).slice(0, 40),
    sample: m.items.slice(0, 5).map(expand),
  };
}

module.exports = {
  sync, runFull, syncStart, syncStep, syncStatePublic, summary, isReady, isStale,
  listManufacturers, listStyles, listColors, search, searchItems, findColors, getItem, collectionTrims,
  livePrice, customerPrice, unitCost, matchCatseq, resolveTrim, resolveGenericTrim, resolveFiveInOneRevwood, fiveInOneCandidates, collectionTrimsTyped,
  listPads, findProducts, findExact, findVendorItem, findVendorItems, findMiscLabor, findLaborByRe, findLaborAny, costAndUom, boxSF, boxRaw,
};
