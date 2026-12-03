'use strict';
/**
 * Replaces Liberty Flooring Solutions' real price book inside the COPY of the app with a fictional one.
 *
 * In the real app, public/index.html carries Liberty's supplier cost lists and labor rates as code
 * (the block from `const LABOR={` up to `const MFRS={`). In the copy:
 *   - every price and labor rate in that block is changed (deterministic factor 0.78–1.27, never equal),
 *   - real style names and style numbers are replaced with invented ones,
 *   - the real supplier names in that block and its lookups are replaced (Engineered Floors → Demo Mills,
 *     Titan Surfaces → Summit Surfaces) consistently across the page so the app's logic still matches.
 * The structure (how quotes are priced) is untouched; only the numbers and names are fictional.
 *
 * verify() compares the copy with the source and reports any price or style name that survived.
 */
const SUPPLIERS = [['Engineered Floors', 'Demo Mills'], ['Titan Surfaces', 'Summit Surfaces']];
const PREFIX = [[/'EF — /g, "'DM — "], [/'Titan — /g, "'Summit — "]];
const ADJ = ['Harbor', 'Summit', 'Meadow', 'Cedar', 'Coastal', 'Granite', 'Willow', 'Prairie', 'Canyon', 'Bayside', 'Highland', 'Ridge', 'Juniper', 'Copper', 'Silver', 'Lakeside', 'Aspen', 'Driftwood', 'Stone', 'Maple'];
const NOUN = ['Twist', 'Loop', 'Plank', 'Haven', 'Trail', 'Crest', 'Point', 'Grove', 'Field', 'Bay', 'Vista', 'Hollow', 'Glen', 'Shore', 'Path', 'Bluff', 'Mesa', 'Brook', 'Range', 'Cove'];

function mulberry(seed) { let a = seed >>> 0; return function () { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

function scaler(seed) {
  const r = mulberry(seed);
  return function (numStr) {
    const n = Number(numStr);
    if (!isFinite(n) || n === 0) return numStr; // 0 means "none", keep it
    const decimals = (numStr.split('.')[1] || '').length;
    let f = 0.78 + r() * 0.49; if (Math.abs(f - 1) < 0.06) f += 0.11;
    let v = n * f;
    v = decimals ? Number(v.toFixed(Math.max(decimals, 2))) : Math.max(1, Math.round(v));
    if (v === n) v = decimals ? Number((n * 1.13).toFixed(2)) : n + 1;
    return String(v);
  };
}

function findBlock(html) {
  const start = html.indexOf('const LABOR={');
  const end = html.indexOf('const MFRS={');
  if (start < 0 || end < 0 || end < start) throw new Error('price-book block not found — the app changed; update os/sanitize.js before building');
  return { start, end };
}

function sanitize(html) {
  const { start, end } = findBlock(html);
  let block = html.slice(start, end);
  const scale = scaler(20261130);
  let i = 0;
  const fakeName = function (kind) { const a = ADJ[i % ADJ.length], b = NOUN[Math.floor(i / ADJ.length) % NOUN.length]; i++; return a + ' ' + b + (kind ? ' ' + kind : '') + ' ' + String(i).padStart(3, '0'); };
  // ['Style','Code',price] — supplier style rows
  block = block.replace(/\['([^'\]]*)','([^'\]]*)',([0-9]+(?:\.[0-9]+)?)\]/g, function (m, name, code, price) {
    const size = (name.match(/\b\d+(?:\.\d+)?x\d+\b/) || [''])[0];
    return "['" + fakeName(size) + "','DM" + String(1000 + i) + "'," + scale(price) + ']';
  });
  // ['Label',price,'UNIT'] — trims and accessories
  block = block.replace(/\['([^'\]]*)',([0-9]+(?:\.[0-9]+)?),'(EA|LF|SF|SY|PC|BX|CT)'\]/g, function (m, label, price, unit) { return "['" + label + "'," + scale(price) + ",'" + unit + "']"; });
  // LABOR rates and any other key:number inside the block
  block = block.replace(/(['A-Za-z0-9_)\]])\s*:\s*([0-9]+(?:\.[0-9]+)?)(?=[,}\]])/g, function (m, k, v) { return k + ':' + scale(v); });
  let out = html.slice(0, start) + block + html.slice(end);
  SUPPLIERS.forEach(function (p) { out = out.split(p[0]).join(p[1]); });
  PREFIX.forEach(function (p) { out = out.replace(p[0], p[1]); });
  return out;
}

/** Row-by-row comparison of source and copy price books. ok=false if any price, style name or supplier survived. */
function verify(srcHtml, copyHtml) {
  const a = findBlock(srcHtml), b = findBlock(copyHtml);
  const src = srcHtml.slice(a.start, a.end), cp = copyHtml.slice(b.start, b.end);
  const styleRows = function (t) { const out = []; t.replace(/\['([^'\]]*)','([^'\]]*)',([0-9]+(?:\.[0-9]+)?)\]/g, function (m, n, c, p) { out.push({ name: n, code: c, price: p }); }); return out; };
  const trimRows = function (t) { const out = []; t.replace(/\['([^'\]]*)',([0-9]+(?:\.[0-9]+)?),'(EA|LF|SF|SY|PC|BX|CT)'\]/g, function (m, n, p) { out.push(p); }); return out; };
  const kv = function (t) { const out = []; t.replace(/(['A-Za-z0-9_)\]])\s*:\s*([0-9]+(?:\.[0-9]+)?)(?=[,}\]])/g, function (m, k, v) { out.push(v); }); return out; };
  const problems = [];
  const sr = styleRows(src), cr = styleRows(cp);
  if (sr.length !== cr.length) problems.push('style row count differs');
  sr.forEach(function (r, i) { const c = cr[i] || {}; if (r.price === c.price) problems.push('price kept: ' + r.price); if (r.name === c.name) problems.push('style name kept: ' + r.name); if (r.code === c.code) problems.push('style code kept: ' + r.code); if (copyHtml.indexOf("'" + r.name + "'") !== -1 && r.name.length > 3) problems.push('style name appears elsewhere: ' + r.name); });
  const st = trimRows(src), ct = trimRows(cp);
  st.forEach(function (p, i) { if (Number(p) !== 0 && p === ct[i]) problems.push('trim price kept: ' + p); });
  const sk = kv(src), ck = kv(cp);
  sk.forEach(function (v, i) { if (Number(v) !== 0 && v === ck[i]) problems.push('rate kept: ' + v); });
  SUPPLIERS.forEach(function (p) { if (copyHtml.indexOf(p[0]) !== -1) problems.push('supplier name left: ' + p[0]); });
  return { ok: problems.length === 0, styleRows: sr.length, trimRows: st.length, rates: sk.length, problems: problems };
}

module.exports = { sanitize, verify, findBlock };
