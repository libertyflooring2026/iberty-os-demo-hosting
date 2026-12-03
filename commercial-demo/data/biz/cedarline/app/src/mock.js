'use strict';
/**
 * Development mock data. Returns a few sample products shaped loosely like a
 * Catalog payload (intentionally mixed field-name casing) so the mapping /
 * normalization layer is exercised. Enabled with ROLLMASTER_MOCK=true.
 *
 * A visible "mock: true" flag is returned by /diagnostics so mock data can never
 * be mistaken for live data.
 */
const RAW_PRODUCTS = [
  // Carpet — Demo Mills / Affinity
  { ProductID: 'RM-CPT-1001', Manufacturer: 'Demo Mills', ManufacturerID: 'MFG-EF', Style: 'Affinity', StyleID: 'STY-AFF', Color: 'Sand', SKU: 'EF-AFF-SAND', ProductType: 'Carpet', Unit: 'SY', Cost: 11.25, RetailPrice: 24.99, RollWidth: 12, PatternRepeat: 0, Status: 'Active' },
  { ProductID: 'RM-CPT-1002', Manufacturer: 'Demo Mills', ManufacturerID: 'MFG-EF', Style: 'Affinity', StyleID: 'STY-AFF', Color: 'Gray', SKU: 'EF-AFF-GRAY', ProductType: 'Carpet', Unit: 'SY', Cost: 11.25, RetailPrice: 24.99, RollWidth: 12, PatternRepeat: 0, Status: 'Active' },
  { ProductID: 'RM-CPT-1003', Manufacturer: 'Demo Mills', ManufacturerID: 'MFG-EF', Style: 'Cascade', StyleID: 'STY-CAS', Color: 'Driftwood', SKU: 'EF-CAS-DRIFT', ProductType: 'Carpet', Unit: 'SY', Cost: 13.10, RetailPrice: 28.50, RollWidth: 15, PatternRepeat: 18, Status: 'Active' },
  // Carpet — Mohawk
  { ProductID: 'RM-CPT-2001', Manufacturer: 'Mohawk', ManufacturerID: 'MFG-MOH', Style: 'SmartStrand Silk', StyleID: 'STY-SSS', Color: 'Ivory Sand', SKU: 'MOH-SSS-IVS', ProductType: 'Carpet', Unit: 'SY', Cost: 15.75, RetailPrice: 33.00, RollWidth: 12, PatternRepeat: 0, Status: 'Active' },
  // LVP — Shaw
  { ProductID: 'RM-LVP-3001', Manufacturer: 'Shaw', ManufacturerID: 'MFG-SHAW', Style: 'Infinite 20', StyleID: 'STY-INF20', Color: 'Driftwood Oak', SKU: 'SHAW-INF20-DWO', ProductType: 'Luxury Vinyl Plank', Unit: 'SF', Cost: 2.65, RetailPrice: 5.49, Status: 'Active' },
  { ProductID: 'RM-LVP-3002', Manufacturer: 'Shaw', ManufacturerID: 'MFG-SHAW', Style: 'Infinite 20', StyleID: 'STY-INF20', Color: 'Smoked Hickory', SKU: 'SHAW-INF20-SMH', ProductType: 'Luxury Vinyl Plank', Unit: 'SF', Cost: 2.65, RetailPrice: 5.49, Status: 'Active' },
  // LVP — COREtec
  { ProductID: 'RM-LVP-4001', Manufacturer: 'COREtec', ManufacturerID: 'MFG-CORE', Style: 'Pro Plus', StyleID: 'STY-PP', Color: 'Cairo Oak', SKU: 'CORE-PP-CAIRO', ProductType: 'Rigid Core LVT', Unit: 'SF', Cost: 3.10, RetailPrice: 6.25, Status: 'Active' },
  // Engineered hardwood — Mullican
  { ProductID: 'RM-ENG-5001', Manufacturer: 'Mullican', ManufacturerID: 'MFG-MUL', Style: 'Nature', StyleID: 'STY-NAT', Color: 'Red Oak Natural', SKU: 'MUL-NAT- RON', ProductType: 'Engineered Hardwood', Unit: 'SF', Cost: 4.20, RetailPrice: 8.75, Status: 'Active' },
  // Laminate — discontinued (should be hidden where status is filtered)
  { ProductID: 'RM-LAM-6001', Manufacturer: 'Create Flooring', ManufacturerID: 'MFG-CRE', Style: 'Timberline', StyleID: 'STY-TMB', Color: 'Weathered Barn', SKU: 'CRE-TMB-WB', ProductType: 'Laminate', Unit: 'SF', Cost: 1.40, RetailPrice: 3.49, Status: 'Discontinued' },
  // Tile
  { ProductID: 'RM-TIL-7001', Manufacturer: 'Dal-Tile', ManufacturerID: 'MFG-DAL', Style: 'Marissa', StyleID: 'STY-MAR', Color: 'Carrara', SKU: 'DAL-MAR-CAR', ProductType: 'Porcelain Tile', Unit: 'SF', Cost: 1.95, RetailPrice: 4.25, Status: 'Active' },
  // Intentionally ambiguous type -> should map to "unknown"
  { ProductID: 'RM-UNK-9001', Manufacturer: 'Generic Co', ManufacturerID: 'MFG-GEN', Style: 'MysteryLine', StyleID: 'STY-MYS', Color: 'Beige', SKU: 'GEN-MYS-BGE', ProductType: 'Specialty Surface', Unit: 'SF', Cost: 2.00, RetailPrice: 4.00, Status: 'Active' },
];

/** Simulate a paginated product listing. */
function listRaw(opts) {
  opts = opts || {};
  let items = RAW_PRODUCTS.slice();
  if (opts.manufacturerId) items = items.filter((p) => p.ManufacturerID === opts.manufacturerId);
  if (opts.styleId) items = items.filter((p) => p.StyleID === opts.styleId);
  if (opts.search) {
    const q = String(opts.search).toLowerCase();
    items = items.filter((p) => [p.Manufacturer, p.Style, p.Color, p.SKU, p.ProductID]
      .some((v) => String(v || '').toLowerCase().includes(q)));
  }
  return items;
}

module.exports = { RAW_PRODUCTS, listRaw };
