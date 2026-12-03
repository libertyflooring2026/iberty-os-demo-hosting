'use strict';
/**
 * Makes the demo copy a STANDALONE Liberty OS (Nov 25 directive §2), on the copy only:
 *
 *  - The supplier-catalog connection is replaced by a local backend (src/demoLocal/catalogBackend.js): every catalog,
 *    price, labor, trim, pad and accessory question the app asks is answered from the business's own stored catalog.
 *    The connection's network functions are swapped before the module exports them, so no request can leave.
 *  - Item numbers that belonged to the outside catalog (13-digit labor item ids) are replaced by fictional ones,
 *    consistently everywhere in the copy, so the local catalog and the app agree.
 *
 * The visible integration screens, settings and wording are handled by integrations.js.
 */
const fs = require('fs');
const path = require('path');

const OVERRIDE = [
  '',
  '// ---- COMMERCIAL DEMO (standalone): catalog answered locally, never over the network ----',
  "if (process.env.COMMERCIAL_DEMO === '1') {",
  "  const __local = require('./demoLocal/catalogBackend');",
  '  rmGetAuthed = function (p) { return __local.get(p); };',
  '  rmPostAuthed = function () { return __local.post(); };',
  '  rmPatchAuthed = function () { return __local.patch(); };',
  "  getToken = function () { return Promise.resolve('local'); };",
  "  ping = function () { return Promise.resolve({ ok: true, local: true, message: 'Local catalog (standalone demo)' }); };",
  '}',
  '',
].join('\n');

function walk(d, out) { out = out || []; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p, out); else out.push(p); } return out; }

function apply(app) {
  const report = {};
  // 1. local catalog backend
  const dst = path.join(app, 'src', 'demoLocal'); fs.mkdirSync(dst, { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'local', 'catalogBackend.js'), path.join(dst, 'catalogBackend.js'));
  const rc = path.join(app, 'src', 'rollmasterClient.js');
  let s = fs.readFileSync(rc, 'utf8');
  const at = s.lastIndexOf('\nmodule.exports = {');
  if (at < 0) throw new Error('standalone: rollmasterClient.js exports not found — update os/standalone.js');
  ['function rmGetAuthed(', 'function rmPostAuthed(', 'function rmPatchAuthed(', 'function getToken(', 'function ping('].forEach(function (f) { if (s.indexOf(f) < 0) throw new Error('standalone: ' + f + ' not found'); });
  s = s.slice(0, at) + '\n' + OVERRIDE + s.slice(at);
  fs.writeFileSync(rc, s);
  report.localCatalogBackend = true;

  // 2. fictional item numbers for the outside catalog's 13-digit ids, the same everywhere in the copy
  const files = walk(app).filter(function (f) { return /\.(js|html|json)$/.test(f) && !/pdfjs/.test(f); });
  const ids = new Set();
  files.forEach(function (f) { const t = fs.readFileSync(f, 'utf8'); (t.match(/(['"])0{3,}\d{6,10}\1/g) || []).forEach(function (m) { const v = m.slice(1, -1); if (v.length === 13) ids.add(v); }); });
  const map = {}; Array.from(ids).sort().forEach(function (v, i) { map[v] = '7' + String(i + 1).padStart(12, '0'); });
  let changed = 0;
  files.forEach(function (f) {
    const t = fs.readFileSync(f, 'utf8');
    const n = t.replace(/(['"])(0{3,}\d{6,10})\1/g, function (m, q, v) { return map[v] ? q + map[v] + q : m; });
    if (n !== t) { fs.writeFileSync(f, n); changed++; }
  });
  report.externalItemIdsReplaced = Object.keys(map).length; report.filesWithIdsChanged = changed;
  return report;
}

/** The copy's labor list (name → item number) for the catalog generator. */
function laborCatalog(app) {
  const p = path.join(app, 'src', 'laborMap.js');
  delete require.cache[require.resolve(p)];
  const m = require(p);
  delete require.cache[require.resolve(p)];
  return m.CATALOG;
}

module.exports = { apply, laborCatalog };
