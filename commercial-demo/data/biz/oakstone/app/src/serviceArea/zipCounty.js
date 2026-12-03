'use strict';
/**
 * ZIP code -> county reference table (config/zip_county.json).
 *
 * A listing address has a ZIP and a town but no county, while Oak & Stone's service
 * area is defined by counties. This table bridges the two. It is reference DATA
 * (not the service area itself) and currently covers North and South Carolina.
 *
 * Each ZIP maps to ONE main county, so a ZIP that straddles a county line is
 * counted by its main county. A ZIP that is not in the table is simply unknown.
 */
const path = require('path');
const store = require('../ai/store');

const FILE = path.join(__dirname, '..', '..', 'config', 'zip_county.json');
let byZip = null, byCity = null;

function norm(s) { return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' '); }

function load() {
  if (byZip) return;
  byZip = {}; byCity = {};
  const raw = store.readJSON(FILE, null);
  const zips = (raw && raw.zips) || {};
  Object.keys(zips).forEach(function (z) {
    const v = zips[z];
    if (!Array.isArray(v) || !v[0] || !v[1]) return;
    byZip[z] = { county: v[0], state: v[1] };
    if (v[2]) {
      const k = norm(v[2]) + '|' + v[1];
      const list = (byCity[k] = byCity[k] || []);
      if (!list.some(function (c) { return c.county === v[0]; })) list.push({ county: v[0], state: v[1] });
    }
  });
}

/** '28105' -> { county: 'Mecklenburg', state: 'NC' } or null when unknown. */
function countyForZip(zip) {
  load();
  const m = String(zip == null ? '' : zip).match(/\d{5}/);
  return (m && byZip[m[0]]) || null;
}
/** ('Fort Mill', 'SC') -> every county that town's ZIPs fall in ([] when unknown). */
function countiesForCity(city, state) {
  load();
  return byCity[norm(city) + '|' + String(state || '').toUpperCase()] || [];
}
function size() { load(); return Object.keys(byZip).length; }

module.exports = { countyForZip: countyForZip, countiesForCity: countiesForCity, size: size };
