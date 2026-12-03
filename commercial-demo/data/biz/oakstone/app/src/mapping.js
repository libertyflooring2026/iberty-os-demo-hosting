'use strict';
/**
 * Centralized mapping layer: Catalog raw product  ->  Oak & Stone internal shape.
 *
 * The exact Catalog field names are NOT yet known. This module isolates every
 * assumption in ONE place. `pick()` tries a list of candidate keys and returns the
 * first present value; unknown fields stay null (we never invent values).
 *
 * Liberty OS flooring types (must match the field app's FTYPE_CONFIG keys):
 *   carpet | lvt | laminate | site_wood | pre_wood | eng_wood | refinish | tile
 */

const LIBERTY_TYPES = ['carpet', 'comm_carpet', 'lvt', 'lvt_tile', 'laminate', 'site_wood', 'pre_wood', 'eng_wood', 'refinish', 'tile'];

// Candidate Catalog field names for each normalized field. Extend once the real
// schema is confirmed — this is the single source of truth for field names.
const FIELD_CANDIDATES = {
  productId:       ['productId', 'ProductID', 'id', 'ID', 'productNumber', 'ProductNumber', 'itemId'],
  manufacturer:    ['manufacturer', 'Manufacturer', 'mfg', 'Mfg', 'vendor', 'Vendor', 'supplier'],
  manufacturerId:  ['manufacturerId', 'ManufacturerID', 'mfgId', 'vendorId', 'VendorID'],
  style:           ['style', 'Style', 'styleName', 'StyleName', 'pattern', 'Pattern'],
  styleId:         ['styleId', 'StyleID', 'patternId'],
  color:           ['color', 'Color', 'colorName', 'ColorName', 'colour'],
  sku:             ['sku', 'SKU', 'itemNumber', 'ItemNumber', 'productCode', 'upc', 'UPC'],
  productType:     ['productType', 'ProductType', 'category', 'Category', 'type', 'Type', 'class', 'Class'],
  unit:            ['unit', 'Unit', 'uom', 'UOM', 'sellUnit', 'unitOfMeasure'],
  cost:            ['cost', 'Cost', 'unitCost', 'UnitCost', 'dealerCost', 'baseCost', 'wholesale'],
  retailPrice:     ['retailPrice', 'RetailPrice', 'retail', 'Retail', 'price', 'Price', 'msrp', 'MSRP', 'listPrice'],
  rollWidth:       ['rollWidth', 'RollWidth', 'width', 'Width', 'rollWidthFt', 'RollWidthFt'],
  patternRepeat:   ['patternRepeat', 'PatternRepeat', 'verticalRepeat', 'VerticalRepeat', 'repeat', 'Repeat'],
  horizontalRepeat:['horizontalRepeat', 'HorizontalRepeat', 'horizRepeat', 'hRepeat'],
  status:          ['status', 'Status', 'active', 'Active', 'discontinued', 'Discontinued'],
};

function pick(raw, field) {
  const keys = FIELD_CANDIDATES[field] || [field];
  for (const k of keys) {
    if (raw && raw[k] !== undefined && raw[k] !== null && raw[k] !== '') return raw[k];
  }
  return null;
}

function toNumberOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
  return isNaN(n) ? null : n;
}

/**
 * Map a Catalog product's type/category text into a Liberty OS flooring type.
 * Returns 'unknown' when not confident, with a flag for manual mapping.
 */
function mapRollMasterProductToLibertyType(raw) {
  const t = String(pick(raw, 'productType') || pick(raw, 'style') || '').toLowerCase();
  if (!t) return { flooringType: 'unknown', needsManualMapping: true };
  const has = (re) => re.test(t);

  if (has(/\bcarpet\b|broadloom|\bcpt\b|nylon|polyester|smartstrand/)) return r('carpet');
  if (has(/\blvt\b|\blvp\b|luxury vinyl|vinyl plank|vinyl tile|\bspc\b|\bwpc\b|rigid core|coretec/)) return r('lvt');
  if (has(/laminate/)) return r('laminate');
  if (has(/engineered/)) return r('eng_wood');
  if (has(/prefinish|pre-finish|pre finished/)) return r('pre_wood');
  if (has(/site\s*finish|unfinished|raw\s*wood|solid\b.*(oak|maple|hickory)/)) return r('site_wood');
  if (has(/refinish|sand\s*&?\s*finish/)) return r('refinish');
  if (has(/\btile\b|ceramic|porcelain|\bstone\b/)) return r('tile');
  // Generic wood fallback -> engineered is the most common boxed wood product.
  if (has(/\bwood\b|\bhardwood\b|\boak\b|\bmaple\b|\bhickory\b|\bwalnut\b/)) return r('eng_wood');

  return { flooringType: 'unknown', needsManualMapping: true };

  function r(ft) { return { flooringType: ft, needsManualMapping: false }; }
}

/** Normalize a raw Catalog product record into Oak & Stone's internal shape. */
function normalizeProduct(raw) {
  const mapped = mapRollMasterProductToLibertyType(raw);
  return {
    rollmasterProductId: pick(raw, 'productId'),
    manufacturer: pick(raw, 'manufacturer'),
    manufacturerId: pick(raw, 'manufacturerId'),
    style: pick(raw, 'style'),
    styleId: pick(raw, 'styleId'),
    color: pick(raw, 'color'),
    sku: pick(raw, 'sku'),
    flooringType: mapped.flooringType,
    needsManualMapping: mapped.needsManualMapping,
    unit: pick(raw, 'unit'),
    cost: toNumberOrNull(pick(raw, 'cost')),
    retailPrice: toNumberOrNull(pick(raw, 'retailPrice')),
    rollWidth: toNumberOrNull(pick(raw, 'rollWidth')),
    patternRepeat: toNumberOrNull(pick(raw, 'patternRepeat')),
    horizontalRepeat: toNumberOrNull(pick(raw, 'horizontalRepeat')),
    status: pick(raw, 'status'),
    // rawRollMasterData kept for server-side diagnostics only; never required by app code.
    rawRollMasterData: raw,
  };
}

/** Which normalized fields are actually populated across a set of products (for Diagnostics). */
function fieldAvailability(normalizedList) {
  const fields = ['manufacturer', 'style', 'color', 'sku', 'unit', 'cost', 'retailPrice', 'rollWidth', 'patternRepeat', 'horizontalRepeat', 'status', 'flooringType'];
  const avail = {};
  fields.forEach(function (f) { avail[f] = 0; });
  (normalizedList || []).forEach(function (p) {
    fields.forEach(function (f) { if (p[f] !== null && p[f] !== undefined && p[f] !== '') avail[f]++; });
  });
  return { total: (normalizedList || []).length, populated: avail };
}

module.exports = {
  LIBERTY_TYPES,
  FIELD_CANDIDATES,
  mapRollMasterProductToLibertyType,
  normalizeProduct,
  fieldAvailability,
  pick,
};
