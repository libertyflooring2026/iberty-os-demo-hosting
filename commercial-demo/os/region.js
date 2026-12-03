'use strict';
/**
 * Sales-tax region of the demo copies: the counties the three demo businesses work in (Durham, Orange, Wake,
 * Chatham, New Hanover, Brunswick, Pender, Onslow — North Carolina) replace the operating business's own service
 * area in the app's tax table, ZIP table, city table and service-area setting.
 * Rates are combined state + county rates as published by the NC Department of Revenue (demo values: check NCDOR
 * before relying on them for anything real).
 */
const fs = require('fs');
const path = require('path');

const RATES = { DURHAM: 0.075, ORANGE: 0.075, WAKE: 0.0725, CHATHAM: 0.0725, 'NEW HANOVER': 0.07, BRUNSWICK: 0.0675, PENDER: 0.0675, ONSLOW: 0.07 };
const ZIPS = {
  27701: 'Durham', 27703: 'Durham', 27704: 'Durham', 27705: 'Durham', 27707: 'Durham', 27712: 'Durham', 27713: 'Durham',
  27514: 'Orange', 27516: 'Orange', 27517: 'Orange', 27278: 'Orange', 27510: 'Orange', 27312: 'Chatham',
  27560: 'Wake', 27609: 'Wake', 27612: 'Wake', 27613: 'Wake', 27614: 'Wake', 27615: 'Wake', 27511: 'Wake', 27513: 'Wake', 27518: 'Wake', 27519: 'Wake',
  27502: 'Wake', 27539: 'Wake', 27540: 'Wake', 27587: 'Wake', 27606: 'Wake', 27607: 'Wake', 27608: 'Wake', 27610: 'Wake',
  28401: 'New Hanover', 28403: 'New Hanover', 28405: 'New Hanover', 28409: 'New Hanover', 28411: 'New Hanover', 28412: 'New Hanover', 28428: 'New Hanover', 28449: 'New Hanover',
  28451: 'Brunswick', 28461: 'Brunswick', 28443: 'Pender', 28457: 'Pender', 28540: 'Onslow', 28546: 'Onslow', 28547: 'Onslow',
};
const CITIES = { DURHAM: 'Durham', 'CHAPEL HILL': 'Orange', HILLSBOROUGH: 'Orange', CARRBORO: 'Orange', PITTSBORO: 'Chatham', MORRISVILLE: 'Wake', RALEIGH: 'Wake', CARY: 'Wake', APEX: 'Wake',
  'WAKE FOREST': 'Wake', 'HOLLY SPRINGS': 'Wake', 'FUQUAY-VARINA': 'Wake', WILMINGTON: 'New Hanover', 'WRIGHTSVILLE BEACH': 'New Hanover', LELAND: 'Brunswick', SOUTHPORT: 'Brunswick',
  HAMPSTEAD: 'Pender', BURGAW: 'Pender', JACKSONVILLE: 'Onslow' };

function title(c) { return c.split(' ').map(function (w) { return w.charAt(0) + w.slice(1).toLowerCase(); }).join(' '); }
function replaceObject(src, decl, value) {
  const at = src.indexOf(decl); if (at < 0) throw new Error('region: ' + decl + ' not found — update os/region.js');
  let i = src.indexOf('{', at), depth = 0, j = i;
  for (; j < src.length; j++) { const ch = src[j]; if (ch === '{') depth++; else if (ch === '}') { depth--; if (depth === 0) break; } else if (ch === '/' && src[j + 1] === '/') { j = src.indexOf('\n', j); } }
  return src.slice(0, i) + value + src.slice(j + 1);
}

function apply(app) {
  const idx = path.join(app, 'public', 'index.html');
  let h = fs.readFileSync(idx, 'utf8');
  const nc = {}; Object.keys(RATES).forEach(function (k) { nc[k] = RATES[k]; });
  h = replaceObject(h, 'const TAX_TABLE=', JSON.stringify({ NC: nc }).replace(/"/g, "'"));
  const z = {}; Object.keys(ZIPS).forEach(function (k) { if (ZIPS[k] && /^\d{5}$/.test(k)) z[k] = [ZIPS[k], 'NC']; });
  h = replaceObject(h, 'const TAX_ZIP=', JSON.stringify(z).replace(/"/g, "'"));
  const c = {}; Object.keys(CITIES).forEach(function (k) { c[k] = [CITIES[k], 'NC']; });
  h = replaceObject(h, 'const CITY_COUNTY=', JSON.stringify(c).replace(/"/g, "'"));
  fs.writeFileSync(idx, h);
  const sa = path.join(app, 'config', 'service_area.default.json');
  fs.writeFileSync(sa, JSON.stringify({ name: '', counties: Object.keys(RATES).map(function (k) { return { name: title(k), state: 'NC' }; }), cities: [], zips: [],
    notes: 'Demo service area: the counties the demo businesses work in (fictional businesses, real public counties).' }, null, 2));
  return { counties: Object.keys(RATES).length, zips: Object.keys(z).length };
}

module.exports = { apply, RATES };
