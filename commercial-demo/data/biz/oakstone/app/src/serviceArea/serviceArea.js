'use strict';
/**
 * Oak & Stone service area — the ONE definition of "where Oak & Stone works", shared by
 * the whole app and by every Liberty AI Skill (Realtor, Property, Mapping…).
 *
 * It is DATA, not code. The live definition is a JSON file on the persistent
 * disk (config.serviceArea.dataFile). If that file does not exist yet, the repo
 * default (config/service_area.default.json) is used — the counties an owner
 * provided. Nothing about the area lives in code.
 *
 *   area = {
 *     name,                              // e.g. "Greater Charlotte"
 *     counties: [{ name, state }],       // e.g. { name: "Mecklenburg", state: "NC" }
 *     cities:   [{ name, state }],
 *     zips:     ["28105", ...],          // most precise — listings always have a ZIP
 *     notes, updatedAt, updatedBy
 *   }
 *
 * The three lists are a UNION: a place is inside the area if it matches ANY of them.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const store = require('../ai/store'); // atomic readJSON / writeJSON
const logger = require('../logger');
const zipCounty = require('./zipCounty');

const FILE = config.serviceArea.dataFile;
const DEFAULT_FILE = config.serviceArea.defaultFile;

function lower(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
const STATES = { alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY' };
const CODES = {}; Object.keys(STATES).forEach(function (k) { CODES[STATES[k]] = 1; });
// "NC", "nc", "N.C." or "North Carolina" -> "NC". Anything unrecognised -> '' (unknown), never a guess.
function normState(s) {
  const t = String(s == null ? '' : s).trim().toLowerCase().replace(/\./g, '').replace(/\s+/g, ' ');
  if (STATES[t]) return STATES[t];
  const up = t.toUpperCase();
  return CODES[up] ? up : '';
}
function normCounty(s) { return lower(s).replace(/\s+county$/, '').replace(/\s+/g, ' '); }
function normCity(s) { return lower(s).replace(/\s+/g, ' '); }
function normZip(s) { const m = String(s == null ? '' : s).match(/\d{5}/); return m ? m[0] : ''; }
function title(s) { return String(s).replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); }); }

// Accept { name, state } objects or "Mecklenburg, NC" / "Mecklenburg County NC" strings.
function parsePlace(v, norm) {
  if (v && typeof v === 'object') {
    const n = norm(v.name || v.county || v.city);
    return n ? { name: title(n), state: normState(v.state) } : null;
  }
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  // "Union County, North Carolina" / "Durham, NC" / "Rock Hill SC"
  let name = s, state = '';
  const comma = s.lastIndexOf(',');
  if (comma > 0 && normState(s.slice(comma + 1))) { name = s.slice(0, comma); state = normState(s.slice(comma + 1)); }
  else { const m = s.match(/^(.*\S)\s+([A-Za-z]{2})$/); if (m && normState(m[2])) { name = m[1]; state = normState(m[2]); } }
  const n = norm(name.replace(/,+\s*$/, ''));
  return n ? { name: title(n), state: state } : null;
}
function uniqPlaces(arr) {
  const seen = {};
  return arr.filter(function (p) { const k = lower(p.name) + '|' + p.state; if (seen[k]) return false; seen[k] = 1; return true; });
}

function normalize(raw) {
  raw = (raw && typeof raw === 'object') ? raw : {};
  const zips = {};
  (Array.isArray(raw.zips) ? raw.zips : []).forEach(function (z) { const n = normZip(z); if (n) zips[n] = 1; });
  return {
    name: String(raw.name || '').trim().slice(0, 80),
    counties: uniqPlaces((Array.isArray(raw.counties) ? raw.counties : []).map(function (c) { return parsePlace(c, normCounty); }).filter(Boolean)),
    cities: uniqPlaces((Array.isArray(raw.cities) ? raw.cities : []).map(function (c) { return parsePlace(c, normCity); }).filter(Boolean)),
    zips: Object.keys(zips).sort(),
    notes: String(raw.notes || '').trim().slice(0, 500),
    updatedAt: raw.updatedAt || null,
    updatedBy: raw.updatedBy || null,
  };
}

function get() {
  let raw = store.readJSON(FILE, null);
  if (!raw) raw = store.readJSON(DEFAULT_FILE, null);
  return normalize(raw);
}
function isConfigured(area) {
  area = area || get();
  return !!(area.counties.length || area.cities.length || area.zips.length);
}

function save(raw, user) {
  const area = normalize(raw);
  area.updatedAt = new Date().toISOString();
  area.updatedBy = user ? String(user).slice(0, 80) : null;
  try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); } catch (e) { /* ignore */ }
  store.writeJSON(FILE, area);
  logger.info('service area saved', { counties: area.counties.length, cities: area.cities.length, zips: area.zips.length });
  return area;
}

function matchPlace(list, name, state, norm) {
  const n = norm(name), st = normState(state);
  return list.some(function (p) { return norm(p.name) === n && (!p.state || !st || p.state === st); });
}

/**
 * Is a place inside the service area?
 *   place = { zip, city, county, state }  (any subset)
 * Returns true / false / null — null means "can't tell" (area not defined, or the
 * place has no detail that can be compared against how the area is defined).
 * When the place has no county, it is worked out from the ZIP (see ./zipCounty).
 */
function contains(place, area) {
  area = area || get();
  place = place || {};
  if (!isConfigured(area)) return null;
  const zip = normZip(place.zip), city = normCity(place.city);
  let county = normCounty(place.county), state = normState(place.state);

  // An address rarely names its county — work it out from the ZIP when we can.
  if (!county && zip) {
    const hit = zipCounty.countyForZip(zip);
    if (hit) { county = normCounty(hit.county); state = hit.state; }
  }
  // No usable ZIP: fall back to the town, but only when every county that town
  // sits in gives the same answer.
  let townCounties = null;
  if (!county && city && state) {
    const list = zipCounty.countiesForCity(city, state);
    if (list.length) townCounties = list;
  }

  let compared = 0, defined = 0;
  if (area.zips.length) { defined++; if (zip) { compared++; if (area.zips.indexOf(zip) >= 0) return true; } }
  if (area.counties.length) {
    defined++;
    if (county) { compared++; if (matchPlace(area.counties, county, state, normCounty)) return true; }
    else if (townCounties) {
      const inside = townCounties.filter(function (c) { return matchPlace(area.counties, c.county, c.state, normCounty); }).length;
      if (inside === townCounties.length) return true;
      if (inside === 0) compared++; // town is wholly in other counties
    }
  }
  if (area.cities.length) { defined++; if (city) { compared++; if (matchPlace(area.cities, city, state, normCity)) return true; } }
  // "Outside" only when the place could be checked against EVERY way the area is defined.
  if (compared === defined) return false;
  // A place in a state the area never touches is outside, whatever else is unknown.
  const places = area.counties.concat(area.cities);
  if (state && !area.zips.length && places.length && places.every(function (p) { return p.state && p.state !== state; })) return false;
  return null;
}

function describe(area) {
  area = area || get();
  if (!isConfigured(area)) return 'The Oak & Stone service area has not been defined yet.';
  const parts = [];
  if (area.counties.length) parts.push('counties: ' + area.counties.map(function (c) { return c.name + (c.state ? ' (' + c.state + ')' : ''); }).join(', '));
  if (area.cities.length) parts.push('cities: ' + area.cities.map(function (c) { return c.name + (c.state ? ', ' + c.state : ''); }).join('; '));
  if (area.zips.length) parts.push(area.zips.length + ' ZIP code' + (area.zips.length === 1 ? '' : 's'));
  return (area.name ? area.name + ' — ' : '') + parts.join(' · ');
}

module.exports = { get: get, save: save, isConfigured: isConfigured, contains: contains, describe: describe, normalize: normalize };
