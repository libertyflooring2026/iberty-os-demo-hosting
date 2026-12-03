'use strict';
/**
 * Supplier-neutral products in the demo copies. The operating app finds a few sundries by their real supplier product
 * names (tile mortar and grout, a 2-in-1 underlayment, a poly vapor barrier) and labels some adhesive kinds with real
 * products. The demo businesses buy from fictional suppliers, so the copy looks these up by fictional names instead,
 * and the local catalog (os/local/catalog.js) carries matching fictional items. Nothing else in the app's logic changes.
 */
const fs = require('fs');
const path = require('path');

const NAMES = {
  underlayment: 'DEMO 2-IN-1 UNDERLAYMENT',
  vapor: 'POLY UNDERLAYMENT 100 SQFT DEMO',
  mortar: 'SETWELL LITE MORTAR 25 LB',
  grout: 'COLORSET GROUT 17 LB',
};

// [file, from (string or RegExp), to]
const EDITS = [
  ['src/routes.js', "'ROBERTS UNISON 2-IN-1 UNDERLAYMENT'", "'" + NAMES.underlayment + "'"],
  ['src/routes.js', "'POLY UNDERLAYMENT 100 SQFT MHWK'", "'" + NAMES.vapor + "'"],
  ['src/adhesives.js', /const TILE_VENDOR = [^;]+;/, 'const TILE_VENDOR = /demo\\s*supply/i;'],
  ['src/adhesives.js', /style: \/MAP\\s\+ULTRA\\s\*LITE\\s\+MORTAR\\s\+25\\s\*LB\/i/, 'style: /SETWELL\\s+LITE\\s+MORTAR\\s+25\\s*LB/i'],
  ['src/adhesives.js', /style: \/CBP\\s\+PRISM\\s\+17\\s\*LB\/i/, 'style: /COLORSET\\s+GROUT\\s+17\\s*LB/i'],
  ['src/adhesives.js', "'Engineered hardwood (Mohawk Timberstrong)'", "'Engineered hardwood glue (4 gal pail)'"],
  ['src/adhesives.js', "'Commercial carpet tile (Mohawk A700)'", "'Commercial carpet tile adhesive'"],
  ['src/adhesives.js', "'Cove base (Fishman, 100 LF roll)'", "'Cove base (100 LF roll)'"],
  ['src/adhesives.js', /'Felt paper, nail-down hardwood \([^)]*\)'/, "'Felt paper, nail-down hardwood (450 SF roll)'"],
  ['src/adhesives.js', /\/\/ Mortar: DALTILE[^\n]*/, '// Mortar: "' + NAMES.mortar + '" (Demo Supply Co.), white or gray, 45 SF per 25 lb bag.'],
  ['src/adhesives.js', /\/\/ Grout: DALTILE[^\n]*/, '// Grout: "' + NAMES.grout + '" (Demo Supply Co.), any of its colors.'],
  ['public/index.html', /MAP Ultralite Mortar 25 lb \(DALTILE\)/g, 'SetWell Lite Mortar 25 lb (Demo Supply)'],
  ['public/index.html', /CBP Prism 17 lb \(DALTILE\)/g, 'ColorSet Grout 17 lb (Demo Supply)'],
  ['public/index.html', 'tile mortar and grout come from the DALTILE items in the catalog', 'tile mortar and grout come from the Demo Supply items in the catalog'],
  // the operating business's own built-in crew list (first names of its installers): the demo businesses have their own crews
  ['src/installers/installerStore.js', /const DEFAULT_NAMES = \[[^\]]*\];/, 'const DEFAULT_NAMES = [];   // demo: each business has its own crews (installers.json)'],
  ['public/index.html', /var set=\{\}; \[[^\]]*\]\.forEach\(function\(c\)\{set\[c\]=1;\}\);/, 'var set={}; [].forEach(function(c){set[c]=1;});'],
];

function apply(app) {
  const done = [];
  EDITS.forEach(function (e) {
    const f = path.join(app, e[0]); let s = fs.readFileSync(f, 'utf8'); const before = s;
    s = typeof e[1] === 'string' ? s.split(e[1]).join(e[2]) : s.replace(e[1], e[2]);
    if (s === before) throw new Error('neutral.js: no match in ' + e[0] + ' for ' + e[1] + ' — update os/neutral.js');
    fs.writeFileSync(f, s); done.push(e[0]);
  });
  return { edits: done.length };
}

module.exports = { apply, NAMES };
