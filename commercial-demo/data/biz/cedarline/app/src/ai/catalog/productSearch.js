'use strict';
/**
 * One product search for Liberty AI (product_search and product_specs both use it).
 *
 * Source: Catalog — the catalog the quote builder prices from (customer price =
 * Catalog dealer unit cost / (1 - margin)). If the Catalog catalog is not available
 * yet, it falls back to the app's old built-in price list and says so.
 *
 * Scope: "showroom" (default once the showroom list has samples) = only product lines we
 * have a physical sample board of; "all" = everything.
 */
const rmIndex = require('./rmIndex');
const priceList = require('./priceList');
const showroom = require('../../showroom/showroomStore');

function resolveScope(v) { if (v === 'all') return 'all'; if (v === 'showroom') return 'showroom'; return showroom.count() ? 'showroom' : 'all'; }
function words(v) { return String(v || '').toLowerCase().split(/\s+/).filter(Boolean); }

function decorate(row, entry) {
  if (!entry) return Object.assign(row, { inShowroom: false });
  const out = showroom.outOnCheckout(entry);
  return Object.assign(row, { inShowroom: true, showroomLocation: entry.location || undefined, sampleOut: out.length ? out : undefined, specsFromName: entry.labelSpecs || row.specsFromName || undefined });
}

/** find(input) -> { source, scope, rows, total, alsoWithoutSample, samplesNotInCatalog, unpriced, basis, marginPercent } */
async function find(i) {
  i = i || {};
  const scope = resolveScope(i.scope);
  const entries = showroom.list();
  if (rmIndex.ready()) {
    const byKey = {}, notInCatalog = [];
    entries.forEach(function (e) { const k = showroom.rmKeyFor(e); if (k) { if (!byKey[k]) byKey[k] = e; } else notInCatalog.push(e); });
    const q = { category: i.category, text: i.text, manufacturer: i.manufacturer, minPrice: i.min_price, maxPrice: i.max_price,
      priceBasis: i.price_basis, marginPercent: i.margin_percent, fetchNow: i.fetchNow != null ? i.fetchNow : (scope === 'showroom' ? 20 : 8) };
    const r = await rmIndex.search(Object.assign({}, q, scope === 'showroom' ? { onlyKeys: byKey } : {}));
    const rows = r.rows.map(function (x) { return decorate(Object.assign({ source: 'Catalog' }, x), byKey[x.key]); });
    let also;
    if (scope === 'showroom') { const all = await rmIndex.search(Object.assign({}, q, { fetchNow: 0 })); also = Math.max(0, all.total - rows.length); }
    const c = i.category ? rmIndex.category(i.category) : null, w = words(i.text), mfr = String(i.manufacturer || '').toLowerCase();
    const extra = scope === 'showroom' ? notInCatalog.filter(function (e) {
      if (c && e.category !== c) return false;
      if (mfr && e.manufacturer.toLowerCase().indexOf(mfr) < 0) return false;
      const hay = (e.manufacturer + ' ' + e.collection).toLowerCase();
      return w.every(function (x) { return hay.indexOf(x) >= 0; });
    }).slice(0, 15).map(function (e) { return { manufacturer: e.manufacturer, collection: e.collection, price: 'not found in the catalog', location: e.location || undefined }; }) : [];
    return { source: 'Catalog', scope: scope, rows: rows, total: rows.length, alsoWithoutSample: also, samplesNotInCatalog: extra, unpriced: r.unpriced, basis: r.basis, marginPercent: r.marginPercent };
  }
  // Fallback: the app's old built-in price list (only while Catalog's catalog is unavailable)
  const r = priceList.search({ category: i.category, minPrice: i.min_price, maxPrice: i.max_price, priceBasis: i.price_basis, marginPercent: i.margin_percent, manufacturer: i.manufacturer, text: i.text });
  let rows = r.collections.map(function (x) { return decorate(Object.assign({ source: 'built-in price list' }, x), showroom.forCollection(x)); });
  const total = rows.length;
  if (scope === 'showroom') rows = rows.filter(function (x) { return x.inShowroom; });
  return { source: 'built-in price list (Catalog catalog not available)', scope: scope, rows: rows, total: rows.length, alsoWithoutSample: scope === 'showroom' ? total - rows.length : undefined,
    samplesNotInCatalog: [], unpriced: 0, basis: r.basis, marginPercent: r.marginPercent };
}

module.exports = { find: find, resolveScope: resolveScope };
