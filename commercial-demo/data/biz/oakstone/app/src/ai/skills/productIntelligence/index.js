'use strict';
/**
 * Product Intelligence — the SPECS of the flooring Oak & Stone sells (Catalog products)
 * (overall thickness, wear layer, plank size, core, attached pad, warranty…).
 *
 * The catalog has names, codes and costs but no specs, so specs are looked up on
 * the manufacturer's public pages (spec sheets, product pages) once per COLLECTION —
 * every color of a collection shares them — and saved for 180 days. A product only
 * "meets" a requirement when a spec found on a page proves it; a spec that could not
 * be found is reported as unknown, never guessed.
 *
 * Speed: a chat turn can only wait so long, so one call checks up to NOW_LIMIT
 * collections right away and queues the rest to be checked in the background. Ask
 * again a few minutes later and those answers come from the saved results instantly.
 */
const config = require('../../../config');
const web = require('../../research/webResearch');
const intel = require('../../research/intelStore');
const date = require('../../tools/dateService');
const priceList = require('../../catalog/priceList');
const showroom = require('../../../showroom/showroomStore');
const productSearch = require('../../catalog/productSearch');
const logger = require('../../../logger');

const SKILL = 'product', SECTION = 'specs', SRC = 'MANUFACTURER SPEC SHEETS (WEB)';
const TTL = 180 * 86400000, NOW_LIMIT = 8, BG_PARALLEL = 3;

const FIELDS = [
  { key: 'official_name', label: 'Product', description: 'The manufacturer\'s official collection / product name for this item (e.g. "Pro Solutions 20 Plank").' },
  { key: 'overall_thickness', label: 'Overall thickness', description: 'Total plank thickness as published (e.g. "6.5 mm", "5 mm + 1 mm pad"). Include the unit.' },
  { key: 'wear_layer', label: 'Wear layer', description: 'Wear layer thickness as published (e.g. "20 mil", "0.5 mm"). Include the unit.' },
  { key: 'plank_size', label: 'Plank size', description: 'Plank width x length (e.g. "7 x 48 in").' },
  { key: 'core_type', label: 'Core', description: 'Core construction: SPC / rigid core, WPC, flexible / glue-down, etc.' },
  { key: 'attached_pad', label: 'Attached pad', description: 'Whether an underlayment/pad is attached, and what kind.' },
  { key: 'waterproof', label: 'Waterproof', description: 'Whether the manufacturer calls it waterproof.' },
  { key: 'residential_warranty', label: 'Residential warranty', description: 'Residential warranty length.' },
  { key: 'installation', label: 'Installation', description: 'Floating click-lock, glue-down, etc.' },
];

function str(v) { return (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim(); }
function keyOf(p) { return (str(p.manufacturer) + '|' + str(p.collection)).toLowerCase(); }
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } }

// "6.5 mm", "6.5mm", "0.26 in", "5mm + 1mm pad" -> mm (first figure = the plank)
function toMm(v) {
  const m = str(v).toLowerCase().match(/(\d+(?:\.\d+)?)\s*(mm|millimet|in\b|inch|"|mil\b)/); if (!m) return null;
  const n = Number(m[1]);
  if (m[2] === 'mm' || m[2].indexOf('millimet') === 0) return n;
  if (m[2] === 'mil') return Math.round(n * 0.0254 * 100) / 100;
  return Math.round(n * 25.4 * 10) / 10;
}
// "20 mil", "20mil", "0.5 mm", "12MIL" -> mil
function toMil(v) {
  const m = str(v).toLowerCase().match(/(\d+(?:\.\d+)?)\s*(mil\b|mils\b|mm|millimet)/); if (!m) return null;
  const n = Number(m[1]);
  return m[2].indexOf('mil') === 0 ? n : Math.round(n / 0.0254);
}

function cached(p) { return intel.getSection(SKILL, keyOf(p), SECTION); }
function fresh(sec) { return sec && intel.isFresh(sec, sec.status === 'ok' ? TTL : config.intel.notFoundTtlMs); }

async function lookup(p) {
  const rm = /Catalog/.test(String(p.source || ''));
  // price-list rows: "Name (CODE)" -> "CODE"; Catalog rows: the examples are color names
  const codes = rm ? '' : (p.examples || []).slice(0, 4).map(function (e) { const m = String(e).match(/\(([^)]+)\)\s*$/); return m ? m[1] : String(e); }).join(', ');
  const colorNames = rm ? (p.examples || []).slice(0, 4).join(', ') : '';
  const r = await web.research({
    task: 'Find the published specifications of a flooring product so a flooring salesperson can tell whether it fits a customer\'s requirements.',
    subject: str(p.manufacturer) + ' flooring — ' + (p.type && !/^Not sure/.test(p.type) ? p.type + ' — ' : '') + (/#/.test(p.collection) ? 'item codes ' + codes : str(p.collection) + (codes ? ' (item codes ' + codes + ')' : '')),
    context: ['This product line is in a flooring dealer\'s catalog from ' + str(p.manufacturer) + ' (the brand may be written differently on the web).',
      codes ? 'Example item / color codes: ' + codes : null, colorNames ? 'Some of its color names: ' + colorNames : null].filter(Boolean),
    fields: FIELDS,
    background: true,                       // bulk spec checks share a limited part of the daily budget
    maxSearches: 2,
    rules: [
      'Use the manufacturer\'s own product page or spec sheet first; a reputable flooring retailer listing the same product is the fallback.',
      'Only report specs for THIS product line. If the codes could match more than one product, set match_confidence to "low".',
      'Report thickness and wear layer exactly as published, with their units.',
    ],
  });
  if (!r.ok) return { failure: { reason: r.error, message: r.message } };
  const ok = (r.matchConfidence === 'high' || r.matchConfidence === 'medium') && Object.keys(r.facts).length > 0;
  const sec = intel.putSection(SKILL, keyOf(p), SECTION, {
    status: ok ? 'ok' : 'not_found',
    data: { facts: ok ? r.facts : {}, matchConfidence: r.matchConfidence, matchNotes: r.matchNotes },
    sources: ok ? r.sources : [],
  }, { manufacturer: p.manufacturer, collection: p.collection });
  return { section: sec };
}

// ---- background queue: finish the rest after the reply has gone out ----
const queue = [], queued = {}; let running = 0;
function enqueue(p) { const k = keyOf(p); if (queued[k]) return; queued[k] = 1; queue.push(p); pump(); }
function pump() {
  while (running < BG_PARALLEL && queue.length) {
    const p = queue.shift(); running++;
    lookup(p).catch(function (e) { logger.warn('product spec lookup failed', { msg: e && e.message }); })
      .then(function () { running--; delete queued[keyOf(p)]; pump(); });
  }
}

function present(p, sec, criteria) {
  const out = { manufacturer: p.manufacturer, collection: p.collection, examples: p.examples, customerPrice: p.customerPrice, cost: p.cost, unit: p.unit };
  if (!sec) return Object.assign(out, { specs: 'checking', meetsRequirements: 'unknown' });
  const facts = (sec.data && sec.data.facts) || {};
  const specs = {}, sources = {};
  FIELDS.forEach(function (f) { const x = facts[f.key] && facts[f.key][0]; if (x) { specs[f.label] = x.value; sources[hostOf(x.sourceUrl)] = 1; } });
  const fromName = p.specsFromName || {};
  const mm = facts.overall_thickness ? toMm(facts.overall_thickness[0].value) : (fromName.thicknessMm || null);
  const mil = facts.wear_layer ? toMil(facts.wear_layer[0].value) : (fromName.wearLayerMil || null);
  Object.assign(out, { specs: sec.status === 'ok' ? specs : 'not found', thicknessMm: mm, wearLayerMil: mil,
    sources: Object.keys(sources), lastChecked: date.niceDate(date.toYMD(sec.fetchedAt)) });
  const checks = [];
  if (criteria.minThicknessMm != null) checks.push(mm == null ? null : mm >= criteria.minThicknessMm - 1e-9);
  if (criteria.minWearLayerMil != null) checks.push(mil == null ? null : mil >= criteria.minWearLayerMil - 1e-9);
  out.meetsRequirements = !checks.length ? undefined : checks.some(function (c) { return c === false; }) ? 'no' : checks.some(function (c) { return c === null; }) ? 'unknown' : 'yes';
  return out;
}

async function specsTool(input) {
  input = input || {};
  const av = web.available();
  const criteria = { minThicknessMm: input.min_thickness_mm != null ? Number(input.min_thickness_mm) : null, minWearLayerMil: input.min_wear_layer_mil != null ? Number(input.min_wear_layer_mil) : null };
  // What to check: collections from a price search, or the ones named.
  let products;
  if (Array.isArray(input.products) && input.products.length) {
    products = input.products.map(function (x) { return { manufacturer: str(x.manufacturer), collection: str(x.collection), examples: (x.examples || x.item_codes || []).slice(0, 4), type: x.type }; })
      .filter(function (x) { return x.manufacturer && x.collection; });
  } else {
    // Same search as product_search: Catalog (the quote builder's catalog), showroom samples only unless asked for everything.
    const r = await productSearch.find(Object.assign({}, input, { category: input.category || 'lvp' }));
    products = r.rows;
    input.__scope = r.scope;
  }
  products = products.slice(0, 60);

  const need = products.filter(function (p) { return !fresh(cached(p)); });
  const now = av.ok ? need.slice(0, NOW_LIMIT) : [];
  const later = av.ok ? need.slice(NOW_LIMIT) : [];
  const failures = [];
  if (now.length) {
    const res = await Promise.all(now.map(function (p) { return lookup(p).catch(function (e) { return { failure: { reason: 'error', message: e && e.message } }; }); }));
    res.forEach(function (r, i) { if (r.failure) failures.push({ product: now[i].manufacturer + ' ' + now[i].collection, reason: r.failure.message }); });
  }
  later.forEach(enqueue);

  const rows = products.map(function (p) { return present(p, (fresh(cached(p)) || (cached(p) && cached(p).status === 'ok')) ? cached(p) : null, criteria); });
  const yes = rows.filter(function (r) { return r.meetsRequirements === 'yes'; });
  const no = rows.filter(function (r) { return r.meetsRequirements === 'no'; });
  const unknown = rows.filter(function (r) { return r.meetsRequirements === 'unknown' || r.meetsRequirements === undefined; });
  return { content: {
    scope: input.__scope === 'showroom' ? 'ONLY products we have a physical sample of' : (input.__scope === 'all' ? 'everything in the catalog' : 'the products named'),
    requirements: { minThicknessMm: criteria.minThicknessMm, minWearLayerMil: criteria.minWearLayerMil },
    checked: rows.length, meets: yes, doesNotMeet: no.map(function (r) { return { manufacturer: r.manufacturer, collection: r.collection, thicknessMm: r.thicknessMm, wearLayerMil: r.wearLayerMil }; }),
    notYetKnown: unknown.map(function (r) { return { manufacturer: r.manufacturer, collection: r.collection, examples: r.examples, customerPrice: r.customerPrice, specs: r.specs }; }),
    stillCheckingInBackground: later.length,
    lookupProblems: failures.length ? failures : undefined,
    webResearch: av.ok ? 'available' : av.message,
    guidance: 'List the products in "meets" first: name, customer price per unit, thickness and wear layer, and where the specs came from. ' +
      (later.length ? 'Say that ' + later.length + ' more products are being checked in the background and that asking again in a few minutes will include them. ' : '') +
      'Mention any "notYetKnown" products as possible fits whose specs could not be confirmed — never assume their specs. ' +
      'Item codes like CHLHEM# mean a group of colors whose names on the price list are only codes.',
  } };
}


// ---------------------------------------------------------------------------
// Carpet PATTERN REPEAT — for any carpet the user names (it does not have to be in the showroom or
// Catalog). Looked up on the manufacturer's page / spec sheet once per carpet STYLE (all colors
// of a style share the repeat) and saved for 180 days. Never guessed from the look of a pattern.
// ---------------------------------------------------------------------------
const REPEAT_SECTION = 'repeat';
const REPEAT_FIELDS = [
  { key: 'official_name', label: 'Product', description: 'The manufacturer\'s official name of this carpet style.' },
  { key: 'pattern_repeat_length', label: 'Pattern repeat (length)', description: 'The vertical / length repeat as published, with units (e.g. "18 in", "36\""). If the manufacturer says there is no repeat, say "none".' },
  { key: 'pattern_repeat_width', label: 'Pattern repeat (width)', description: 'The horizontal / width repeat as published, with units. If the manufacturer says there is no repeat, say "none".' },
  { key: 'pattern_match', label: 'Pattern match', description: 'How the pattern matches at seams as published: straight, half-drop / drop, random, or "no match required".' },
  { key: 'roll_width', label: 'Roll width', description: 'Roll width as published (e.g. "12 ft", "13 ft 2 in").' },
  { key: 'construction', label: 'Construction', description: 'Pile / construction type as published (e.g. "tufted loop", "textured cut pile", "patterned loop").' },
];
function repeatKey(m, st) { return ('carpet|' + str(m) + '|' + str(st)).toLowerCase(); }

async function repeatLookup(m, st, colorHint) {
  const r = await web.research({
    task: 'Find the published PATTERN REPEAT of a carpet so a flooring salesperson can estimate extra material for pattern matching.',
    subject: str(m) + ' carpet — ' + str(st) + (colorHint ? ' (color: ' + str(colorHint) + ')' : ''),
    context: ['This carpet style is sold by a flooring dealer; the brand or style may be written a little differently on the manufacturer\'s website.',
      'The pattern repeat belongs to the STYLE, not the color.'],
    fields: REPEAT_FIELDS,
    maxSearches: 2,
    rules: [
      'Use the manufacturer\'s own product page or spec sheet first (look for "pattern repeat", "repeat", "pattern match", "match"); a reputable flooring retailer or distributor listing the same style is the fallback.',
      'Report the repeat exactly as published, with its units. Never work a repeat out from a picture of the pattern.',
      'If the page says the carpet has no pattern repeat or needs no pattern matching, report that (pattern_repeat_* = "none"); that is a real answer. If the page says nothing about the repeat, leave those fields out.',
      'Only report facts for THIS style. If more than one carpet could match the name, set match_confidence to "low".',
    ],
  });
  if (!r.ok) return { failure: { reason: r.error, message: r.message } };
  const ok = (r.matchConfidence === 'high' || r.matchConfidence === 'medium') && Object.keys(r.facts).length > 0;
  const sec = intel.putSection(SKILL, repeatKey(m, st), REPEAT_SECTION, {
    status: ok ? 'ok' : 'not_found',
    data: { facts: ok ? r.facts : {}, matchConfidence: r.matchConfidence, matchNotes: r.matchNotes },
    sources: ok ? r.sources : [],
  }, { manufacturer: m, collection: st });
  return { section: sec };
}

function presentRepeat(m, st, sec) {
  const out = { manufacturer: m, style: st };
  const facts = (sec.data && sec.data.facts) || {};
  const found = {}, hosts = {}, links = [];
  REPEAT_FIELDS.forEach(function (f) { const x = facts[f.key] && facts[f.key][0]; if (x) { found[f.label] = x.value; hosts[hostOf(x.sourceUrl)] = 1; if (x.sourceUrl && links.indexOf(x.sourceUrl) < 0) links.push(x.sourceUrl); } });
  const hasRepeat = !!(found['Pattern repeat (length)'] || found['Pattern repeat (width)'] || found['Pattern match']);
  return Object.assign(out, hasRepeat ? { patternRepeat: found, sources: Object.keys(hosts), sourceLinks: links.slice(0, 3) }
    : { patternRepeat: 'not published', otherFacts: Object.keys(found).length ? found : undefined, matchNotes: (sec.data && sec.data.matchNotes) || undefined },
    { lastChecked: date.niceDate(date.toYMD(sec.fetchedAt)) });
}

async function repeatTool(input) {
  input = input || {};
  const av = web.available();
  let targets = [];
  const m = str(input.manufacturer), st = str(input.style || input.collection);
  if (m && st) targets = [{ manufacturer: m, style: st }];
  else if (st || str(input.text)) {
    // Only a name: find carpet styles in the catalog (Catalog) that match it.
    const r = await productSearch.find({ category: 'carpet', text: st || str(input.text), manufacturer: m || undefined, scope: 'all', fetchNow: 0 });
    const seen = {};
    (r.rows || []).forEach(function (x) { const k = (str(x.manufacturer) + '|' + str(x.collection)).toLowerCase(); if (!seen[k] && targets.length < 3) { seen[k] = 1; targets.push({ manufacturer: str(x.manufacturer), style: str(x.collection) }); } });
    if (!targets.length) return { content: { found: false, note: 'No carpet style in the catalog matches "' + (st || str(input.text)) + '". Ask for the manufacturer (and the exact style name) and call this again with both.' } };
  } else return { isError: true, content: { error: 'missing_name', message: 'Give the carpet style name (and the manufacturer if known).' } };

  const results = [], problems = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i], k = repeatKey(t.manufacturer, t.style);
    let sec = intel.getSection(SKILL, k, REPEAT_SECTION);
    const usable = sec && !input.refresh && intel.isFresh(sec, sec.status === 'ok' ? TTL : config.intel.notFoundTtlMs);
    if (!usable) {
      if (!av.ok) { problems.push({ carpet: t.manufacturer + ' ' + t.style, reason: av.message }); continue; }
      const r = await repeatLookup(t.manufacturer, t.style, input.color).catch(function (e) { return { failure: { message: e && e.message } }; });
      if (r.failure) { problems.push({ carpet: t.manufacturer + ' ' + t.style, reason: r.failure.message || r.failure.reason }); continue; }
      sec = r.section;
    }
    results.push(sec.status === 'ok' ? presentRepeat(t.manufacturer, t.style, sec) : { manufacturer: t.manufacturer, style: t.style, patternRepeat: 'not published', lastChecked: date.niceDate(date.toYMD(sec.fetchedAt)) });
  }
  return { content: {
    carpets: results, lookupProblems: problems.length ? problems : undefined,
    guidance: 'Give the pattern repeat (length and width), the match type and roll width exactly as published, and the source. ' +
      'If it says "not published", say the manufacturer\'s pages did not list a repeat — suggest asking the rep or distributor — and never estimate one. ' +
      'A carpet with no pattern (random / textured) needing no match is a real answer. ' +
      'If several carpets matched the name, list each and ask which one is meant. A repeat means extra material is usually needed for matching at seams; do not quote an amount unless the manual or the user gives the rule.',
  } };
}

module.exports = {
  id: 'product_intelligence',
  name: 'Product Intelligence',
  description: 'Looks up the published specs (thickness, wear layer, size, core, warranty) of Oak & Stone\'s products and checks them against a customer\'s requirements.',
  tools: [
    { name: 'product_specs', source: SRC,
      description: 'Published SPECS for Oak & Stone\'s products — overall thickness, wear layer, plank size, core type, attached pad, waterproof, warranty — looked up on manufacturer spec sheets and saved. ' +
        'Use for requirements the catalog cannot answer, e.g. "at least 5 mm thick and a 20 mil wear layer". Either pass the same filters as product_search (category, min_price, max_price, price_basis, manufacturer, text) ' +
        'to check every collection in that price range, or pass specific products [{manufacturer, collection}]. Give min_thickness_mm / min_wear_layer_mil to have each product marked yes / no / unknown. ' +
        'Checks up to 8 new collections immediately and the rest in the background (saved results are instant).',
      input_schema: { type: 'object', properties: {
        category: { type: 'string', description: 'lvp, laminate, hardwood, tile or carpet' },
        min_price: { type: 'number' }, max_price: { type: 'number' },
        price_basis: { type: 'string', enum: ['customer', 'cost'] }, margin_percent: { type: 'number' },
        manufacturer: { type: 'string' }, text: { type: 'string' },
        products: { type: 'array', items: { type: 'object', properties: { manufacturer: { type: 'string' }, collection: { type: 'string' } } } },
        scope: { type: 'string', enum: ['showroom', 'all'], description: 'showroom (default) = only products we have a physical sample of; all = everything in the catalog.' },
        min_thickness_mm: { type: 'number' }, min_wear_layer_mil: { type: 'number' },
      } },
      handler: specsTool },
    { name: 'carpet_pattern_repeat', source: SRC,
      description: 'Look up the published PATTERN REPEAT (length and width repeat, match type, roll width) of ANY carpet the user names — it does not need to be in the showroom or the catalog. ' +
        'Pass manufacturer + style when known; if only a style name is given it finds matching carpets in the Catalog catalog. Looked up on the manufacturer\'s page / spec sheet, saved, and cited. ' +
        'Use for "what is the pattern repeat on <carpet>", "does this carpet need pattern matching", "what is the roll width".',
      input_schema: { type: 'object', properties: {
        manufacturer: { type: 'string' }, style: { type: 'string', description: 'The carpet style / collection name' },
        color: { type: 'string', description: 'Optional color name (the repeat is per style)' },
        refresh: { type: 'boolean', description: 'Look it up again instead of using the saved result' } } },
      handler: repeatTool },
  ],
  promptGuidance: function () {
    return [
      '  • Product questions ("an LVP between $3.50 and $4.50", "something waterproof under $3", "what do we have from Shaw"): call product_search',
      '    first — it searches Catalog, the catalog the quote builder prices from. When the request also has SPEC',
      '    requirements (thickness, wear layer, core, plank size, warranty), call product_specs with the same filters plus the',
      '    requirements, and recommend only products it marks "meets". Never state a spec from memory.',
      '  • SIZE requests ("3/8 x 3 inch engineered hardwood", "7 inch wide LVP"): product names write sizes many ways (3/8", 3/8x3,',
      '    3-1/4", 9.5mm), so do NOT put the size in the text filter. Search the category (and brand if given), then check each line\'s',
      '    size from its name / specsFromName, and call product_specs for lines whose size is not in the name. List every line that',
      '    matches (thickness and width), with price; say which ones you could not confirm. Always finish with a written list.',
      '  • Carpet pattern repeats ("what is the pattern repeat on <carpet>", "does it need matching"): call carpet_pattern_repeat for',
      '    ANY carpet the user names (showroom or not). Quote only what it returns, with the source; "not published" means we do not know.',
      '  • SHOWROOM FIRST: recommend only products we have a physical sample of (the tools do this by default — scope "showroom").',
      '    Say the results are from our showroom samples. Only search everything (scope "all") when the user asks for',
      '    products we would have to order a sample of, and then say clearly which ones we have no sample of. If a board is out',
      '    with a client (sampleOut), say who has it and when it is due back. If the showroom list is empty, say so and point to',
      '    Tools → Showroom Samples. For "what samples do we have" use showroom_samples.',
      '  • Prices: a price someone wants "to show a client" is the CUSTOMER price (material only, at Oak & Stone\'s standard 40% margin).',
      '    If it is unclear whether they mean our cost or the customer price, use the customer price and say so in one line.',
      '    Prices are material only — never present them as installed prices.',
    ];
  },
  status: function () {
    const av = web.available();
    const st = require('../../catalog/rmIndex').status();
    return { ready: true, notes: [av.ok ? 'Specs are looked up on manufacturer pages and saved for 180 days.' : av.message,
      st.ready ? ('Catalog: ' + st.flooringStyles + ' flooring product lines, ' + st.priced + ' with dealer cost loaded' + (st.warmUp.running ? ' (loading the rest)' : '') + '.') : 'Catalog catalog not available — using the built-in price list.'] };
  },
  _internal: { repeatKey: repeatKey, toMm: toMm, toMil: toMil, present: present, keyOf: keyOf, queue: queue },
};
