'use strict';
/**
 * Liberty OS app labor -> Catalog LABOR catalog (catseq) mapping.
 *
 * Catalog stores labor as catalog items under a LABOR product type with one
 * product code per flooring type:
 *   L1 Carpet · L2 Sheet Vinyl · L3 Paint · L4 Ceramic · L5 Hardwood
 *   L6 Laminate · L7 LVP · L8 Refinish · L9 Misc
 * Each labor line is its own quote line (ordlseq = labor catseq); Catalog
 * prices it from its own labor rates, so the app sends NO price for labor — it
 * sends the catseq + quantity only. The app's old proof-of-concept labor rates
 * are not used.
 *
 * Catseqs below were pulled live from the catalog (productstyles under each L-code)
 * and are stable identifiers. Keep this in sync if the labor catalog changes.
 */

// Full labor catalog reference (style -> catseq), by product code.
const CATALOG = {
  L1: { // CARPET
    'INSTALL - CARPET': '7000000000034',
    'INSTALL - GLUE DOWN CARPET': '7000000000035',
    'INSTALL - GLUE DOWN CARPET W/ PAD': '7000000000036',
    'INSTALL - HEAVY CARPET UPCHARGE': '7000000000032',
    'INSTALL - PATTERN MATCH UPCHARGE': '7000000000033',
    'INSTALL - STEPS': '7000000000037',
    'INSTALL - STEPS CUSTOM': '7000000000038',
    'INSTALL - WOOL CARPET': '7000000000057',
    'INSTALL COVE BASE': '7000000000060',
    'MOVE FURNITURE UPCHARGE': '7000000000002',
    'PROVIDE FELT PAD': '7000000000072',
    'REPAIR CARPET': '7000000000003',
    'RESTRETCH CARPET': '7000000000004',
    'TEAR OUT - GLUE DOWN CARPET': '7000000000040',
    'TEAR OUT - LVP/LAMINATE': '7000000000069',
    'TEAR OUT - STRETCH IN CARPET & PAD': '7000000000039',
    'TRIP FEE': '7000000000053',
  },
  L3: { // PAINT
    'CAULK AND PAINT 1/4 ROUND AND BASE BOARDS': '7000000000024',
    'CAULK AND PAINT STAIR RISERS AND STRINGERS': '7000000000025',
    'MISC PAINT LABOR': '7000000000073',
  },
  L4: { // CERAMIC
    'CERAMIC FLOOR': '7000000000005',
    'INSTALL - FLOOR': '7000000000067',
    'DEMO - CARPET': '7000000000066',
    'DEMO - FLOATING FLOOR': '7000000000062',
    'DEMO - GLUE DOWN': '7000000000063',
    'DEMO - LUAN': '7000000000065',
    'DEMO - NAIL DOWN': '7000000000064',
    'DEMO - TILE': '7000000000068',
  },
  L5: { // HARDWOOD
    'INSTALL - NAIL DOWN HARDWOOD': '7000000000041',
    'INSTALL - GLUE DOWN HARDWOOD': '7000000000042',
    'INSTALL - SHOE MOLD': '7000000000043',
    'INSTALL - STAIR TREAD AND RISER': '7000000000047',
    'DEMO - CARPET REMOVAL & DISPOSAL': '7000000000044',
    'DEMO - FLOATING FLOORING REMOVAL & DISPOSAL': '7000000000048',
    'DEMO - GLUE DOWN FLOORING REMOVAL & DISPOSAL': '7000000000046',
    'DEMO - NAIL DOWN REMOVAL & DISPOSAL': '7000000000045',
    'DEMO - TILE': '7000000000052',
    'MOISTURE BARRIER APPLICATION': '7000000000054',
    'MOVE FURNITURE': '7000000000051',
    'MOVE APPLIANCE': '7000000000058',
  },
  L6: { // LAMINATE
    'INSTALL-LAMINATE': '7000000000020',
    'INSTALL-GLUE DOWN LAMINATE': '7000000000021',
    'INSTALL-QUARTER ROUND': '7000000000022',
    'INSTALL-STAIR TREAD AND RISER': '7000000000023',
    'DEMO-CARPET REMOVAL & DISPOSAL': '7000000000016',
    'DEMO-FLOATING FLOOR REMOVAL & DISPOSAL': '7000000000017',
    'DEMO-GLUE DOWN FLOOR REMOVAL & DISPOSAL': '7000000000019',
    'DEMO-NAIL DOWN WOOD REMOVAL & DISPOSAL': '7000000000018',
    'DEMO - TILE': '7000000000071',
    'MOVE FURNITURE': '7000000000059',
  },
  L7: { // LVP
    'INSTALL-LVP': '7000000000030',
    'INSTALL GLUE DOWN LVP': '7000000000070',
    'INSTALL-QUARTER ROUND': '7000000000031',
    'INSTALL-STAIR TREAD': '7000000000029',
    'INSTALL COVE BASE': '7000000000061',
    'DEMO-CARPET REMOVAL & DISPOSAL': '7000000000026',
    'DEMO-FLOATING FLOOR REMOVAL & DISPOSAL': '7000000000027',
    'DEMO-GLUE DOWN REMOVAL & DISPOSAL': '7000000000028',
    'DEMO NAIL DOWN': '7000000000055',
    'DEMO LUAN': '7000000000056',
    'DEMO - TILE': '7000000000050',
    'MOVE FURNITURE': '7000000000015',
  },
  L8: { // REFINISH
    'REFINISH W/ OIL BASE': '7000000000010',
    'REFINISH W/ WATER BASE': '7000000000011',
    'PREFINISHED SANDING UP-CHARGE': '7000000000012',
    'HARDWOOD BLEACHING': '7000000000049',
    'INSTALL SHOE MOLD': '7000000000014',
    'STAIR TREAD': '7000000000013',
  },
  L9: { // MISC
    'INSTALL QUARTER ROUND': '7000000000009',
    'INSTALL TRANSITIONS': '7000000000006',
    'MOVE BASIC FURNITURE': '7000000000008',
    'MINIMUM CHARGE': '7000000000007',
  },
};

// Refinish extras in the app's dropdown -> Catalog REFINISH labor (product code L8) style name.
// These are looked up by NAME in the cached catalog (catseqs are not hard-coded) and priced from
// Catalog dealer cost. `unit` is what the app quotes them by (LF = per linear foot, EA = each).
const REFINISH_EXTRAS = [
  { app: 'Sand Banister', style: 'BANISTER', unit: 'LF' },
  { app: 'Sand Stair Tread', style: 'STAIR TREAD', unit: 'EA' },
  { app: 'Sand Newel Post', style: 'NEWEL POST', unit: 'EA' },
  { app: 'Install Cove Mold', style: 'INSTALL - COVE MOLD', unit: 'LF' },
  { app: 'Install Oak Shoe Mold', style: 'INSTALL OAK SHOE MOLD', unit: 'LF' },
  { app: 'Sand Nosing', style: 'NOSING', unit: 'LF', anyUom: true },   // quoted per linear foot; Catalog's price is used even though its unit says each
];

// app flooring type -> Catalog labor product code
const FTYPE_LABOR_CODE = {
  carpet: 'L1', comm_carpet: 'L1', lvt: 'L7', lvt_tile: 'L7', laminate: 'L6',
  site_wood: 'L5', pre_wood: 'L5', eng_wood: 'L5', refinish: 'L8',
  tile: 'L4',
};

// INSTALL: (ftype, app install-option label) -> catseq
const INSTALL = {
  carpet: {
    'Standard install': CATALOG.L1['INSTALL - CARPET'],
    'Glue down install': CATALOG.L1['INSTALL - GLUE DOWN CARPET'],
    'Wool carpet install': CATALOG.L1['INSTALL - WOOL CARPET'],
  },
  comm_carpet: {   // commercial carpet tile: always glued down, so Carpet Labor "INSTALL - GLUE DOWN CARPET"
    'Glue down install': CATALOG.L1['INSTALL - GLUE DOWN CARPET'],
  },
  lvt: {
    'Floating install': CATALOG.L7['INSTALL-LVP'],
    'Glue down install': CATALOG.L7['INSTALL GLUE DOWN LVP'],
  },
  laminate: {
    'Floating install': CATALOG.L6['INSTALL-LAMINATE'],
    'Glue down install': CATALOG.L6['INSTALL-GLUE DOWN LAMINATE'],
  },
  tile: {
    'Floating install': CATALOG.L4['INSTALL - FLOOR'],
    'Glue down install': CATALOG.L4['INSTALL - FLOOR'],
  },
  hardwood: { // site/pre/eng wood share these; refinish options route to L8
    'Nail down install': CATALOG.L5['INSTALL - NAIL DOWN HARDWOOD'],
    'Glue down install': CATALOG.L5['INSTALL - GLUE DOWN HARDWOOD'],
    'Refinish - oil base': CATALOG.L8['REFINISH W/ OIL BASE'],
    'Refinish - water base': CATALOG.L8['REFINISH W/ WATER BASE'],
  },
};

// Carpet jobs can also take up other kinds of old flooring. Each of those is priced from the labor of
// THAT flooring type in the catalog (hardwood demo from Hardwood labor, tile demo from Ceramic labor).
// Those hard-surface demo items are priced per SQUARE FOOT, while a carpet quote is billed per SQUARE
// YARD, so a carpet quote converts them (1 SY = 9 SF): the rate x 9 in the app, the quantity x 9 on the
// Catalog line. Same dollars either way.
const SF_DEMO_ON_CARPET = {
  'Remove hardwood (nail down)': CATALOG.L5['DEMO - NAIL DOWN REMOVAL & DISPOSAL'],
  'Remove hardwood (glue down)': CATALOG.L5['DEMO - GLUE DOWN FLOORING REMOVAL & DISPOSAL'],
  'Remove tile': CATALOG.L4['DEMO - TILE'],
  'Remove luan': CATALOG.L4['DEMO - LUAN'],
};
const SF_PER_SY = 9;

// DEMO / tear-out: (ftype group, app demo-option label) -> catseq. 'None' => no line.
const DEMO = {
  carpet: Object.assign({
    'Remove carpet & pad': CATALOG.L1['TEAR OUT - STRETCH IN CARPET & PAD'],
    'Remove glue down carpet': CATALOG.L1['TEAR OUT - GLUE DOWN CARPET'],
    'Remove LVP/Laminate': CATALOG.L1['TEAR OUT - LVP/LAMINATE'],
  }, SF_DEMO_ON_CARPET),
  lvt: {
    'Demo carpet': CATALOG.L7['DEMO-CARPET REMOVAL & DISPOSAL'],
    'Demo floating': CATALOG.L7['DEMO-FLOATING FLOOR REMOVAL & DISPOSAL'],
    'Demo glue down': CATALOG.L7['DEMO-GLUE DOWN REMOVAL & DISPOSAL'],
    'Demo nail down': CATALOG.L7['DEMO NAIL DOWN'],
    'Demo tile': CATALOG.L7['DEMO - TILE'],
    'Demo luan': CATALOG.L7['DEMO LUAN'],
  },
  laminate: {
    'Demo carpet': CATALOG.L6['DEMO-CARPET REMOVAL & DISPOSAL'],
    'Demo floating': CATALOG.L6['DEMO-FLOATING FLOOR REMOVAL & DISPOSAL'],
    'Demo glue down': CATALOG.L6['DEMO-GLUE DOWN FLOOR REMOVAL & DISPOSAL'],
    'Demo nail down': CATALOG.L6['DEMO-NAIL DOWN WOOD REMOVAL & DISPOSAL'],
    'Demo tile': CATALOG.L6['DEMO - TILE'],
    'Demo luan': CATALOG.L6['DEMO-FLOATING FLOOR REMOVAL & DISPOSAL'],
  },
  hardwood: {
    'Demo carpet': CATALOG.L5['DEMO - CARPET REMOVAL & DISPOSAL'],
    'Demo floating': CATALOG.L5['DEMO - FLOATING FLOORING REMOVAL & DISPOSAL'],
    'Demo glue down': CATALOG.L5['DEMO - GLUE DOWN FLOORING REMOVAL & DISPOSAL'],
    'Demo nail down': CATALOG.L5['DEMO - NAIL DOWN REMOVAL & DISPOSAL'],
    'Demo tile': CATALOG.L5['DEMO - TILE'],
  },
  tile: {
    'Demo carpet': CATALOG.L4['DEMO - CARPET'],
    'Demo floating': CATALOG.L4['DEMO - FLOATING FLOOR'],
    'Demo glue down': CATALOG.L4['DEMO - GLUE DOWN'],
    'Demo nail down': CATALOG.L4['DEMO - NAIL DOWN'],
    'Demo tile': CATALOG.L4['DEMO - TILE'],
    'Demo luan': CATALOG.L4['DEMO - LUAN'],
  },
};

// MOVE FURNITURE, by ftype group
const FURNITURE = {
  carpet: CATALOG.L1['MOVE FURNITURE UPCHARGE'],
  lvt: CATALOG.L7['MOVE FURNITURE'],
  laminate: CATALOG.L6['MOVE FURNITURE'],
  hardwood: CATALOG.L5['MOVE FURNITURE'],
  tile: CATALOG.L9['MOVE BASIC FURNITURE'],
};

// STAIRS install, by ftype group
const STAIRS = {
  carpet: CATALOG.L1['INSTALL - STEPS'],
  lvt: CATALOG.L7['INSTALL-STAIR TREAD'],
  laminate: CATALOG.L6['INSTALL-STAIR TREAD AND RISER'],
  hardwood: CATALOG.L5['INSTALL - STAIR TREAD AND RISER'],
};

// Named extras (molding / finishing labor) -> catseq
const EXTRA = {
  quarterRound: CATALOG.L9['INSTALL QUARTER ROUND'],
  patternMatch: CATALOG.L1['INSTALL - PATTERN MATCH UPCHARGE'],   // patterned carpet: per yard, on the same yards as the carpet install
  coveBase: CATALOG.L1['INSTALL COVE BASE'],   // commercial carpet's optional cove base, per linear foot
  shoeMold: CATALOG.L5['INSTALL - SHOE MOLD'],
  caulkPaintBase: CATALOG.L3['CAULK AND PAINT 1/4 ROUND AND BASE BOARDS'],
  caulkPaintStairs: CATALOG.L3['CAULK AND PAINT STAIR RISERS AND STRINGERS'],
  moistureBarrier: CATALOG.L5['MOISTURE BARRIER APPLICATION'],
  bleach: CATALOG.L8['HARDWOOD BLEACHING'],
  prefinishSanding: CATALOG.L8['PREFINISHED SANDING UP-CHARGE'],
  siteFinishWater: CATALOG.L8['REFINISH W/ WATER BASE'],   // site-finished wood: sand & finish after install, on the installed SF
  siteFinishOil: CATALOG.L8['REFINISH W/ OIL BASE'],
  minimumCharge: CATALOG.L9['MINIMUM CHARGE'],   // misc labor top-up when a flooring type's labor is under its minimum
};

// app ftype -> the DEMO/FURNITURE/STAIRS group key (wood variants collapse to 'hardwood')
function groupOf(ftype) {
  if (ftype === 'carpet' || ftype === 'comm_carpet') return 'carpet';   // commercial carpet uses the Carpet Labor tear-out / furniture / stairs items
  if (ftype === 'lvt' || ftype === 'lvt_tile') return 'lvt';
  if (ftype === 'laminate') return 'laminate';
  if (ftype === 'tile') return 'tile';
  if (ftype === 'refinish') return 'hardwood'; // refinish demo uses hardwood demo items
  return 'hardwood'; // site/pre/eng wood
}

function installCatseq(ftype, option) {
  if (ftype === 'lvt_tile') ftype = 'lvt';   // LVT (tile) uses the same labor items as LVP
  const g = (ftype === 'site_wood' || ftype === 'pre_wood' || ftype === 'eng_wood' || ftype === 'refinish') ? 'hardwood' : ftype;
  const m = INSTALL[g] || {};
  return m[option] || null;
}
function demoCatseq(ftype, option) {
  if (!option || option === 'None') return null;
  if (ftype === 'comm_carpet' && SF_DEMO_ON_CARPET[option]) return null;   // commercial carpet keeps its own three removal choices
  const m = DEMO[groupOf(ftype)] || {};
  return m[option] || null;
}
// How many Catalog units one billed unit of this room's demo line is: 9 when a carpet quote (billed per
// square yard) uses a per-square-foot hard-surface demo item, otherwise 1.
function demoQtyFactor(ftype, option) { return (ftype === 'carpet' && option && SF_DEMO_ON_CARPET[option]) ? SF_PER_SY : 1; }
// MOVE APPLIANCE (Catalog LABOR, priced each) — hard surface only; carpet has no appliance charge.
function applianceCatseq(ftype) { return (ftype === 'carpet' || ftype === 'comm_carpet' || ftype === 'undecided' || !FT_GROUP[ftype]) ? null : CATALOG.L5['MOVE APPLIANCE']; }
function furnitureCatseq(ftype) { return FURNITURE[groupOf(ftype)] || FURNITURE.carpet; }
function stairsCatseq(ftype) { const g = groupOf(ftype); return STAIRS[g] || STAIRS.carpet; }

// The app's install/demo option labels per flooring-type group (mirrors the app's
// LABOR object), so we can resolve every option to a catseq for the pricebook.
const OPTIONS = {
  carpet: { installs: ['Standard install', 'Glue down install', 'Wool carpet install'], demos: ['Remove carpet & pad', 'Remove glue down carpet', 'Remove LVP/Laminate'].concat(Object.keys(SF_DEMO_ON_CARPET)) },
  comm_carpet: { installs: ['Glue down install'], demos: ['Remove glue down carpet', 'Remove carpet & pad', 'Remove LVP/Laminate'] },
  lvp: { installs: ['Floating install', 'Glue down install'], demos: ['Demo carpet', 'Demo floating', 'Demo glue down', 'Demo nail down', 'Demo tile', 'Demo luan'] },
  hardwood: { installs: ['Nail down install', 'Glue down install', 'Refinish - oil base', 'Refinish - water base'], demos: ['Demo carpet', 'Demo floating', 'Demo glue down', 'Demo nail down', 'Demo tile'] },
};
// app flooring type -> which option group it uses
const FT_GROUP = { carpet: 'carpet', comm_carpet: 'comm_carpet', lvt: 'lvp', lvt_tile: 'lvp', laminate: 'lvp', tile: 'lvp', site_wood: 'hardwood', pre_wood: 'hardwood', eng_wood: 'hardwood', refinish: 'hardwood' };

// Build the catseq pricebook spec: { ftype: { install:{label:catseq}, demo:{label:catseq}, furniture:catseq, stairs:catseq } }.
function pricebookSpec() {
  const out = {};
  Object.keys(FT_GROUP).forEach(function (ft) {
    const grp = OPTIONS[FT_GROUP[ft]];
    const o = { install: {}, demo: {}, furniture: furnitureCatseq(ft), stairs: stairsCatseq(ft), appliance: applianceCatseq(ft) };
    grp.installs.forEach(function (opt) { const cs = installCatseq(ft, opt); if (cs) o.install[opt] = cs; });
    grp.demos.forEach(function (opt) { const cs = demoCatseq(ft, opt); if (cs) o.demo[opt] = cs; });
    out[ft] = o;
  });
  return out;
}

module.exports = {
  CATALOG, FTYPE_LABOR_CODE, EXTRA, REFINISH_EXTRAS, OPTIONS, FT_GROUP,
  installCatseq, demoCatseq, demoQtyFactor, SF_DEMO_ON_CARPET, SF_PER_SY, furnitureCatseq, applianceCatseq, stairsCatseq, groupOf, pricebookSpec,
};
