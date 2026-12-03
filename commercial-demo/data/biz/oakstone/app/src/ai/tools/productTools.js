'use strict';
/** Oak & Stone's products (read-only): Catalog, the catalog the quote builder prices from. */
const priceList = require('../catalog/priceList');
const rmIndex = require('../catalog/rmIndex');
const productSearch = require('../catalog/productSearch');
if (process.env.RM_COST_WARM !== 'off') rmIndex.startBackground();   // look up Catalog dealer costs in the background
const intel = require('../research/intelStore');
const showroom = require('../../showroom/showroomStore');
let pi = null; try { pi = require('../skills/productIntelligence')._internal; } catch (e) { /* optional */ }

const SRC = 'CATALOG PRODUCTS';
function knownSpecs(c) {
  if (!pi) return undefined;
  const sec = intel.getSection('product', pi.keyOf(c), 'specs');
  if (!sec || sec.status !== 'ok') return undefined;
  const f = (sec.data && sec.data.facts) || {};
  const mm = f.overall_thickness ? pi.toMm(f.overall_thickness[0].value) : null, mil = f.wear_layer ? pi.toMil(f.wear_layer[0].value) : null;
  return { thicknessMm: mm, wearLayerMil: mil, core: f.core_type ? f.core_type[0].value : undefined };
}

exports.tools = [
  { name: 'showroom_samples', source: 'SHOWROOM SAMPLES',
    description: 'The sample boards / books Oak & Stone PHYSICALLY HAS in the showroom (one entry per product line), with each one\'s customer price when it is on the price list, where it is kept, and whether it is out with a client right now. ' +
      'Use for "what samples do we have", "do we have a sample of X", "which carpet boards do we have", "is the Shaw board here". category: lvp, laminate, hardwood, tile, carpet.',
    input_schema: { type: 'object', properties: { category: { type: 'string' }, text: { type: 'string' } } },
    handler: function (i) {
      i = i || {};
      const c = i.category ? priceList.category(i.category) : null;
      const rows = showroom.list({ category: c || undefined, q: i.text }).map(function (e) {
        const p = showroom.priceFor(e), out = showroom.outOnCheckout(e);
        return { manufacturer: e.manufacturer, collection: e.collection, type: (priceList.CATS[e.category] || { label: 'Other' }).label,
          customerPrice: p ? (p.pending ? 'Catalog price not loaded yet' : p.customerPrice) : 'not on the price list', unit: p ? p.unit : undefined, priceFrom: p ? p.source : undefined, location: e.location || undefined, out: out.length ? out : undefined };
      });
      return { content: { total: showroom.count(), found: rows.length, samples: rows.slice(0, 80),
        note: showroom.count() ? 'These are the samples we can put in front of a client.' : 'The showroom list is empty — nobody has added samples yet. They can be added under Tools → Showroom Samples (photos of the boards work).' } };
    } },
  { name: 'product_search', source: SRC,
    description: 'Search Oak & Stone\'s PRODUCTS in the catalog — the catalog the quote builder prices from — by type, price range, brand or words in the name. ' +
      'category: lvp (LVP/LVT), laminate, hardwood, tile or carpet. Prices are MATERIAL ONLY, per the product\'s unit (SF, SY…). ' +
      'price_basis "customer" (default) = Catalog dealer unit cost marked up at Oak & Stone\'s standard 40% margin, exactly how the quote builder prices (change with margin_percent); "cost" = dealer cost. ' +
      'Returns product lines (style; colors grouped) cheapest first, with cost, customer price, color names and specs already known. ' +
      'By default it returns ONLY product lines we have a physical sample board of (scope "showroom"); use scope "all" only when the user asks to include products we would have to order a sample of. ' +
      'Thickness / wear-layer specs are not in the catalog — use product_specs for those.',
    input_schema: { type: 'object', properties: {
      category: { type: 'string' }, min_price: { type: 'number' }, max_price: { type: 'number' },
      price_basis: { type: 'string', enum: ['customer', 'cost'] }, margin_percent: { type: 'number' },
      manufacturer: { type: 'string' }, text: { type: 'string' }, limit: { type: 'integer' },
      scope: { type: 'string', enum: ['showroom', 'all'], description: 'showroom (default when the showroom list has samples) = only products we have a physical sample of; all = everything in the catalog.' },
    } },
    handler: async function (i) {
      i = i || {};
      if (i.category && !rmIndex.category(i.category)) return { content: { error: 'unknown_category', message: 'Use lvp, laminate, hardwood, tile or carpet.' } };
      const r = await productSearch.find(i);
      const lim = Math.min(Math.max(parseInt(i.limit, 10) || 40, 1), 60);
      const rows = r.rows.slice(0, lim).map(function (x) { const k = knownSpecs(x); return k ? Object.assign({}, x, { knownSpecs: k }) : x; });
      const notes = [];
      notes.push(r.rows.length ? 'Material prices only (no install, no tax).' : 'Nothing matches. Say so and suggest widening the search.');
      if (r.scope === 'showroom' && r.alsoWithoutSample) notes.push(r.alsoWithoutSample + ' more Catalog products match but we have no sample board of them — mention they exist only if it helps, and offer to include them.');
      if (r.unpriced) notes.push(r.unpriced + ' matching product lines could not be checked against the price range yet because their Catalog cost is still loading — say the list may grow if they ask again later.');
      if (rows.some(function (x) { return x.sampleOut; })) notes.push('Some boards are out with a client right now (sampleOut) — say so.');
      return { content: {
        source: r.source,
        scope: r.scope === 'showroom' ? 'ONLY products we have a physical sample of (showroom list: ' + showroom.count() + ' boards)' : 'everything in the catalog (including products we have no sample of)',
        priceBasis: r.basis === 'cost' ? 'Oak & Stone dealer cost' : 'customer price at ' + r.marginPercent + '% margin (dealer cost / (1 - margin), same as the quote builder)',
        found: r.total, shown: rows.length, products: rows,
        samplesNotInCatalog: r.samplesNotInCatalog.length ? r.samplesNotInCatalog : undefined,
        alsoWithoutSample: r.alsoWithoutSample, stillLoadingPrices: r.unpriced || undefined,
        note: notes.join(' '),
      } };
    } },
];
