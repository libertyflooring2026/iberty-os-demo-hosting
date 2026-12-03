'use strict';
/**
 * A FICTIONAL, locally stored product + labor catalog for one demo business, generated from scratch.
 *
 * In the operating app the quote builder prices products and labor from the supplier catalog it pulls from an
 * outside service. The commercial demo has no outside service: this file writes the same lean catalog cache the app
 * already reads (catalog.ndjson in its catalog folder) and a details table (cost, unit, sell price per item) that the
 * local backend (catalogBackend.js) answers the app's catalog questions from. Nothing here comes from a real price
 * list: manufacturers, styles, colors, item numbers and every price are invented and deterministic (seeded).
 *
 *   generate(dir, profile, laborCatalog) -> { items, labor }
 */
const fs = require('fs');
const path = require('path');

function rng(seed) { let a = seed >>> 0; return function () { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function r2(n) { return Math.round(n * 100) / 100; }

// Fictional manufacturers and the kinds of flooring they make.
const MAKERS = [
  { name: 'Ridgeway Carpets', kinds: ['carpet'] }, { name: 'Harborline Fibers', kinds: ['carpet'] }, { name: 'Demo Mills', kinds: ['carpet', 'lvt', 'laminate'] },
  { name: 'Summit Surfaces', kinds: ['lvt'] }, { name: 'Brookstone Vinyl', kinds: ['lvt'] }, { name: 'Northgate Laminates', kinds: ['laminate'] },
  { name: 'Timberview Hardwoods', kinds: ['hardwood'] }, { name: 'Elm & Anvil Wood Co.', kinds: ['hardwood'] }, { name: 'Coastal Ceramics', kinds: ['tile'] },
  { name: 'Mesa Stoneworks', kinds: ['tile'] }, { name: 'Comfortline Cushion', kinds: ['pad'] }, { name: 'Contract Carpet Group', kinds: ['comm'] },
];
const KIND = {
  carpet: { pc: '10', uom: 'SY', cost: [8.5, 26], styles: 6, colors: [5, 7], box: 0 },
  lvt: { pc: '42', uom: 'SF', cost: [1.75, 4.25], styles: 6, colors: [4, 6], box: [19, 28] },
  laminate: { pc: '44', uom: 'SF', cost: [1.2, 2.9], styles: 5, colors: [4, 5], box: [17, 24] },
  hardwood: { pc: '50', uom: 'SF', cost: [3.4, 7.8], styles: 5, colors: [3, 5], box: [18, 31] },
  tile: { pc: '60', uom: 'SF', cost: [1.4, 6.5], styles: 6, colors: [3, 5], box: [9, 16] },
  pad: { pc: '18', uom: 'SY', cost: [2.1, 5.2], styles: 5, colors: [1, 1], box: 0 },
  comm: { pc: '12', uom: 'SY', cost: [11, 19], styles: 4, colors: [4, 5], box: [5, 6] },
};
const ROOTS = ['ASHFORD', 'BELMONT', 'CALLOWAY', 'DRIFTWOOD', 'EVERLY', 'FAIRHAVEN', 'GRANVILLE', 'HOLLOWAY', 'IRONWOOD', 'JUNIPER', 'KINGSLEY', 'LARKSPUR',
  'MERIDIAN', 'NORTHWIND', 'OAKHURST', 'PINEVIEW', 'QUARRY', 'REDMOND', 'SAGEBROOK', 'TIDEWATER', 'UPLAND', 'VALEMONT', 'WESTBURY', 'YARROW', 'ALDER', 'BRAMBLE',
  'CEDARVALE', 'DUNMORE', 'EASTON', 'FOXGLOVE', 'GLENWOOD', 'HARTWELL', 'INGLESIDE', 'JASPER', 'KESTREL', 'LINDEN', 'MAPLECREST', 'NEWPORT', 'ORCHARD', 'PRESCOTT',
  'RIVERBEND', 'STONEGATE', 'THORNHILL', 'VERONA', 'WILLOWBY', 'BAYSIDE', 'COPPERFIELD', 'HIGHPOINT', 'LAUREL', 'MONARCH', 'SUMMERLIN', 'WHITMORE'];
const SUFFIX = { carpet: ['TEXTURE', 'FRIEZE', 'PATTERN', 'LOOP', 'PLUSH'], lvt: ['SPC', 'RIGID CORE', 'LVP'], laminate: ['LAMINATE 12MM', 'LAMINATE'], hardwood: ['OAK ENGINEERED', 'HICKORY ENGINEERED', 'MAPLE SOLID'], tile: ['PORCELAIN 12X24', 'CERAMIC 18X18', 'PORCELAIN PLANK'], pad: [''], comm: ['CARPET TILE'] };
const COLORS = ['NATURAL', 'SANDSTONE', 'GRAPHITE', 'DRIFT', 'HARVEST', 'LINEN', 'SMOKE', 'CHESTNUT', 'ALMOND', 'SLATE', 'PEWTER', 'WHEAT', 'MOCHA', 'FOG', 'ESPRESSO', 'IVORY', 'BIRCH', 'CANYON', 'HAZEL', 'STORM'];
const PADS = ['COMFORTLINE 6LB 7/16', 'COMFORTLINE 8LB 7/16', 'COMFORTLINE PLUS 8LB 1/2', 'MEMORY FOAM 10LB', 'MOISTURE GUARD 8LB'];
const TRIMS = ['STAIR NOSE', 'T-MOLDING', 'REDUCER', 'END CAP', 'QUARTER ROUND', 'SHOE MOLD'];

// Fictional labor cost (what the business pays for the work, per unit) by labor item name.
const LABOR_RULES = [
  [/RESTRETCH/, 85, 'EA'], [/TRIP FEE/, 75, 'EA'], [/MINIMUM CHARGE/, 1, 'EA'], [/REPAIR CARPET/, 95, 'EA'], [/MOVE APPLIANCE/, 45, 'EA'], [/MOVE (BASIC )?FURNITURE|FURNITURE UPCHARGE/, 0.35, null],
  [/STEPS CUSTOM/, 18, 'EA'], [/STEPS|STAIR TREAD AND RISER|STAIR TREAD|INSTALL-STAIR TREAD/, 14.5, 'EA'], [/STAIR RISERS AND STRINGERS/, 9, 'EA'],
  [/TEAR OUT - STRETCH IN/, 1.25, 'SY'], [/TEAR OUT - GLUE DOWN/, 2.1, 'SY'], [/TEAR OUT - LVP/, 1.6, 'SY'],
  [/WOOL/, 9.25, 'SY'], [/HEAVY CARPET/, 1.1, 'SY'], [/PATTERN MATCH/, 1.4, 'SY'], [/GLUE DOWN CARPET W\/ PAD/, 8.6, 'SY'], [/GLUE DOWN CARPET/, 7.4, 'SY'], [/INSTALL - CARPET/, 6.35, 'SY'],
  [/COVE BASE/, 1.85, 'LF'], [/FELT PAD/, 0.45, 'SY'], [/TEAR OUT - STRETCH IN/, 1.25, 'SY'], [/TEAR OUT - GLUE DOWN/, 2.1, 'SY'], [/TEAR OUT - LVP/, 1.6, 'SY'],
  [/QUARTER ROUND|SHOE MOLD|1\/4 ROUND AND BASE/, 1.05, 'LF'], [/TRANSITIONS/, 18, 'EA'], [/MISC PAINT/, 45, 'EA'],
  [/CERAMIC FLOOR|INSTALL - FLOOR/, 5.4, 'SF'], [/NAIL DOWN HARDWOOD/, 3.05, 'SF'], [/GLUE DOWN HARDWOOD/, 3.55, 'SF'], [/GLUE DOWN LAMINATE/, 2.1, 'SF'], [/INSTALL-LAMINATE/, 1.6, 'SF'],
  [/GLUE DOWN LVP/, 2.05, 'SF'], [/INSTALL-LVP/, 1.7, 'SF'], [/MOISTURE BARRIER/, 0.55, 'SF'],
  [/DEMO.*TILE/, 1.9, 'SF'], [/DEMO.*NAIL DOWN/, 1.35, 'SF'], [/DEMO.*GLUE DOWN/, 1.2, 'SF'], [/DEMO.*LUAN/, 0.85, 'SF'], [/DEMO.*FLOATING/, 0.6, 'SF'], [/DEMO.*CARPET/, 0.4, 'SF'],
  [/REFINISH W\/ OIL/, 2.45, 'SF'], [/REFINISH W\/ WATER/, 2.85, 'SF'], [/PREFINISHED SANDING/, 0.65, 'SF'], [/BLEACHING/, 0.95, 'SF'],
];
// Labor the app finds by NAME (runner/rug, tile backer board, refinish extras), in addition to the mapped labor list.
const NAMED_LABOR = [
  ['L1', 'RUGS & RUNNERS - SERGING', 3.25, 'LF'], ['L1', 'RUNNER INSTALL', 22, 'EA'], ['L1', 'STAIR RUNNER TEMPLATE', 65, 'EA'],
  ['L4', 'LABOR - TILE - BACKER BOARD', 24, 'EA'],
  ['L8', 'BANISTER', 38, 'LF'], ['L8', 'NEWEL POST', 55, 'EA'], ['L8', 'COVE MOLD', 1.4, 'LF'], ['L8', 'OAK SHOE MOLD', 2.1, 'LF'], ['L8', 'SAND NOSING', 3.5, 'LF'],
];
// Accessory materials the app looks up by exact product code + name.
const ACCESSORIES = [
  ['88', 'QUARTER ROUND', 'WHITE', 0.62, 'LF'], ['89', 'SHOE MOLD', 'WHITE', 0.55, 'LF'], ['94', 'DEMO 2-IN-1 UNDERLAYMENT', 'WHITE', 10.4, 'EA'],
  ['62', 'PU280 SEALER (MOISTURE BARRIER)', 'SEALER', 168, 'EA'], ['n2', 'POLY UNDERLAYMENT 100 SQFT DEMO', 'BLACK 100 SF', 9.6, 'EA'],
];
// Sundries the app picks by name (os/neutral.js): tile mortar and grout, and the default adhesive for each glue-down kind.
const SUNDRIES = [
  ['SETWELL LITE MORTAR 25 LB', 'WHITE', '01', 21.5, 'BAG'], ['SETWELL LITE MORTAR 25 LB', 'GRAY', '02', 18.9, 'BAG'],
  ['COLORSET GROUT 17 LB', 'BRIGHT WHITE', '10', 31, 'BOX'], ['COLORSET GROUT 17 LB', 'DOVE GRAY', '11', 31, 'BOX'], ['COLORSET GROUT 17 LB', 'CHARCOAL', '12', 31, 'BOX'],
  ['COLORSET GROUT 17 LB', 'SANDSTONE', '13', 31, 'BOX'], ['COLORSET GROUT 17 LB', 'MOCHA', '14', 31, 'BOX'],
];
const ADHESIVES = [
  ['wood_glue', 'DEMO URETHANE WOOD ADHESIVE 4 GAL', 118, 'PAIL', 160], ['lvp_glue', 'DEMO PRESSURE-SENSITIVE LVT ADHESIVE 4 GAL', 96, 'PAIL', 600],
  ['carpet_glue', 'DEMO MULTI-PURPOSE CARPET ADHESIVE 4 GAL', 54, 'PAIL', 800], ['eng_glue', 'DEMO ENGINEERED WOOD ADHESIVE 4 GAL', 132, 'PAIL', 130],
  ['carpet_tile', 'DEMO CARPET TILE RELEASE ADHESIVE 4 GAL', 72, 'PAIL', 1000], ['comm_carpet_glue', 'DEMO COMMERCIAL CARPET ADHESIVE 4 GAL', 88, 'BUCKET', 800],
  ['cove_base', 'DEMO VINYL COVE BASE 4 IN 100 LF', 46, 'ROLL', 100], ['cove_glue', 'DEMO COVE BASE ADHESIVE TUBE', 6.4, 'EA', 50],
  ['wood_felt', 'DEMO FELT PAPER 15 LB 450 SF', 27, 'ROLL', 450],
];
const PRODUCT_CODES = [['10', 'CARPET - SY'], ['12', 'CARPET TILE - SY'], ['18', 'PAD'], ['42', 'LVP/LVT - SF'], ['44', 'LAMINATE - SF'], ['50', 'HARDWOOD - SF'], ['60', 'TILE - SF'],
  ['70', 'TRIM - EA'], ['S1', 'SUNDRIES - EA'], ['88', 'MOLDING - LF'], ['89', 'MOLDING - LF'], ['94', 'UNDERLAYMENT - EA'], ['62', 'SUNDRIES - EA'], ['n2', 'UNDERLAYMENT - EA'],
  ['L1', 'LABOR - CARPET'], ['L2', 'LABOR - SHEET VINYL'], ['L3', 'LABOR - PAINT'], ['L4', 'LABOR - CERAMIC'], ['L5', 'LABOR - HARDWOOD'], ['L6', 'LABOR - LAMINATE'], ['L7', 'LABOR - LVP'], ['L8', 'LABOR - REFINISH'], ['L9', 'LABOR - MISC']];

/** profile: { key, seed, costFactor } · laborCatalog: { L1: { NAME: catseq } … } from the copy's laborMap */
function generate(dir, profile, laborCatalog) {
  const R = rng(profile.seed || 7);
  const between = function (a, b) { return a + (b - a) * R(); };
  const pick = function (arr) { return arr[Math.floor(R() * arr.length)]; };
  const cf = profile.costFactor || 1;
  let seq = 0;
  const nextSeq = function () { seq++; return '8' + String(profile.idDigit || 1) + String(seq).padStart(11, '0'); };
  const items = [], details = {};
  let rootIdx = Math.floor(R() * ROOTS.length);
  const add = function (it, d) { items.push(it); details[it.q] = d; };
  MAKERS.forEach(function (mk) {
    mk.kinds.forEach(function (kind) {
      const K = KIND[kind];
      for (let s = 0; s < K.styles; s++) {
        const root = ROOTS[rootIdx++ % ROOTS.length];
        const style = kind === 'pad' ? PADS[s] : (root + ' ' + pick(SUFFIX[kind])).trim();
        const baseCost = r2(between(K.cost[0], K.cost[1]) * cf);
        const nColors = Math.round(between(K.colors[0], K.colors[1]));
        const width = kind === 'carpet' ? (R() < 0.2 ? '15' : '12') : '';
        const box = K.box ? r2(between(K.box[0], K.box[1])) : 0;
        const used = {};
        for (let c = 0; c < nColors; c++) {
          let color = kind === 'pad' ? 'STANDARD' : pick(COLORS); while (used[color] && kind !== 'pad') color = pick(COLORS); used[color] = 1;
          const q = nextSeq(), cost = r2(baseCost * (0.97 + R() * 0.06));
          add({ q: q, m: mk.name, s: style, sn: String(100 + s), c: color, cn: String(10 + c), pc: K.pc, u: box, uo: K.uom, p: r2(cost / 0.58), pr: kind === 'carpet' ? r2(cost * 0.92) : 0, pt: 0, w: width, a: 1, url: '' },
            { cost: cost, uom: K.uom, price: r2(cost / 0.58), rollCost: kind === 'carpet' ? r2(cost * 0.92) : null, freight: kind === 'carpet' ? 0.35 : 0, unitPerBox: box, rollSY: kind === 'pad' ? 30 : null, desc: mk.name + ' ' + style + ' ' + color });
        }
        // the collection's trims (hard surface)
        if (['lvt', 'laminate', 'hardwood'].indexOf(kind) >= 0) {
          TRIMS.forEach(function (t, ti) {
            const q = nextSeq(), cost = r2(between(14, 42) * cf);
            add({ q: q, m: mk.name, s: root + ' ' + t, sn: String(900 + ti), c: 'MATCHING', cn: '01', pc: '70', u: 0, uo: 'EA', p: r2(cost / 0.58), pr: 0, pt: 0, w: '', a: 1, url: '' },
              { cost: cost, uom: 'EA', price: r2(cost / 0.58), freight: 0, unitPerBox: 0, length: t === 'QUARTER ROUND' || t === 'SHOE MOLD' ? '8 FT' : '94 IN', desc: mk.name + ' ' + root + ' ' + t });
          });
        }
      }
    });
  });
  ACCESSORIES.forEach(function (a) { const q = nextSeq(), cost = r2(a[3] * cf); add({ q: q, m: 'Demo Supply Co.', s: a[1], sn: '1', c: a[2], cn: '1', pc: a[0], u: 0, uo: a[4], p: r2(cost / 0.6), pr: 0, pt: 0, w: '', a: 1, url: '' }, { cost: cost, uom: a[4], price: r2(cost / 0.6), freight: 0, unitPerBox: 0, desc: a[1] }); });
  SUNDRIES.forEach(function (a) { const q = nextSeq(), cost = r2(a[3] * cf); add({ q: q, m: 'Demo Supply Co.', s: a[0], sn: '1', c: a[1], cn: a[2], pc: 'S1', u: 0, uo: a[4], p: r2(cost / 0.6), pr: 0, pt: 0, w: '', a: 1, url: '' }, { cost: cost, uom: a[4], price: r2(cost / 0.6), freight: 0, unitPerBox: 0, desc: a[0] + ' ' + a[1] }); });
  const adhesiveRules = [];
  ADHESIVES.forEach(function (a, i) { const q = nextSeq(), cost = r2(a[2] * cf); add({ q: q, m: 'Demo Supply Co.', s: a[1], sn: '1', c: '', cn: '', pc: 'S1', u: 0, uo: a[3], p: r2(cost / 0.6), pr: 0, pt: 0, w: '', a: 1, url: '' }, { cost: cost, uom: a[3], price: r2(cost / 0.6), freight: 0, unitPerBox: 0, desc: a[1] });
    adhesiveRules.push({ id: 'demo' + i, kind: a[0], mfr: '', catseq: q, name: a[1], manufacturer: 'Demo Supply Co.', coverageSF: a[4] }); });
  // labor: the copy's labor list (same item numbers the app uses) + the items found by name
  const labor = [];
  Object.keys(laborCatalog || {}).forEach(function (pc) {
    Object.keys(laborCatalog[pc]).forEach(function (name) {
      const q = laborCatalog[pc][name]; if (!q || details[q]) return;
      const rule = LABOR_RULES.find(function (x) { return x[0].test(name); }) || [null, 2, 'SF'];
      const uom = rule[2] || (pc === 'L1' ? 'SY' : 'SF'), cost = r2(rule[1] * cf);
      add({ q: q, m: 'LABOR', s: name, sn: '', c: '', cn: '', pc: pc, u: 0, uo: uom, p: cost, pr: 0, pt: 0, w: '', a: 1, url: '' }, { cost: cost, uom: uom, price: cost, freight: 0, unitPerBox: 0, desc: name });
      labor.push({ pc: pc, name: name, catseq: q, cost: cost, uom: uom });
    });
  });
  NAMED_LABOR.forEach(function (n) { const q = nextSeq(), cost = r2(n[2] * cf); add({ q: q, m: 'LABOR', s: n[1], sn: '', c: '', cn: '', pc: n[0], u: 0, uo: n[3], p: cost, pr: 0, pt: 0, w: '', a: 1, url: '' }, { cost: cost, uom: n[3], price: cost, freight: 0, unitPerBox: 0, desc: n[1] }); labor.push({ pc: n[0], name: n[1], catseq: q, cost: cost, uom: n[3] }); });

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'catalog.ndjson'), items.map(function (x) { return JSON.stringify(x); }).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'catalog.meta.json'), JSON.stringify({ builtAt: new Date().toISOString(), rawCount: items.length, itemCount: items.length, dropped: 0, source: 'fictional local demo catalog' }));
  fs.writeFileSync(path.join(dir, 'local_details.json'), JSON.stringify({ productCodes: PRODUCT_CODES, details: details }));
  // the team's adhesive settings (Pricing → Adhesives): one default product per glue-down kind
  fs.writeFileSync(path.join(path.dirname(dir), 'adhesives.json'), JSON.stringify({ autoMatch: true, coverage: {}, rules: adhesiveRules }, null, 1));
  return { items: items.length, labor: labor.length, adhesives: adhesiveRules.length };
}

module.exports = { generate, MAKERS, PRODUCT_CODES };
