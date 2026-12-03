'use strict';
/**
 * Drive time between addresses.
 *  - If GOOGLE_MAPS_API_KEY is set (in Render): Google Routes API — uses the address text directly and
 *    can account for traffic (live traffic now, or typical traffic for a future time).
 *  - Otherwise, no key needed: US Census geocoder (OpenStreetMap as backup) to find the spot, and the
 *    public OSRM routing service for the drive. That estimate does NOT include traffic.
 * Addresses that were already looked up are remembered (geocode_cache.json) so repeats are instant.
 * Read-only; nothing here changes any Oak & Stone record.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');

const CACHE_FILE = process.env.GEOCODE_CACHE_FILE || path.join(path.dirname(config.ai.dataDir), 'geocode_cache.json');
const TIMEOUT_MS = 9000;
let fetchImpl = null;                       // tests swap this
function doFetch(url, opts) {
  const f = fetchImpl || globalThis.fetch;
  opts = Object.assign({}, opts || {});
  if (!opts.signal && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) opts.signal = AbortSignal.timeout(TIMEOUT_MS);
  return f(url, opts);
}
function key() { return process.env.GOOGLE_MAPS_API_KEY || ''; }

let cache = null;
function loadCache() { if (cache) return cache; try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch (e) { cache = {}; } return cache; }
function saveCache() { try { fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true }); fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch (e) { /* cache is optional */ } }
function norm(a) { return String(a || '').toLowerCase().replace(/[.,#]/g, ' ').replace(/\s+/g, ' ').trim(); }

async function geocode(addr) {
  const k = norm(addr), c = loadCache();
  if (c[k]) return c[k];
  let hit = null;
  try {
    const r = await doFetch('https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?benchmark=Public_AR_Current&format=json&address=' + encodeURIComponent(addr));
    const j = r.ok ? await r.json() : null;
    const m = j && j.result && j.result.addressMatches && j.result.addressMatches[0];
    if (m && m.coordinates) hit = { lat: m.coordinates.y, lon: m.coordinates.x };
  } catch (e) { /* try the backup */ }
  if (!hit) {
    try {
      const r = await doFetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=us&q=' + encodeURIComponent(addr), { headers: { 'User-Agent': 'OakStoneDemo-OS/1.0 (hello@oakandstone.example)' } });
      const j = r.ok ? await r.json() : null;
      if (j && j[0]) hit = { lat: Number(j[0].lat), lon: Number(j[0].lon) };
    } catch (e) { /* nothing found */ }
  }
  if (hit && isFinite(hit.lat) && isFinite(hit.lon)) { c[k] = hit; saveCache(); return hit; }
  return null;
}

async function googleLeg(from, to, departAt) {
  const body = { origin: { address: from }, destination: { address: to }, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE' };
  if (departAt && Date.parse(departAt) > Date.now() + 60000) body.departureTime = new Date(departAt).toISOString();
  const r = await doFetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key(), 'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(function () { return null; });
  if (!r.ok) throw Object.assign(new Error('google_' + r.status), { detail: j && j.error && j.error.message });
  const rt = j && j.routes && j.routes[0];
  if (!rt) return null;
  return { minutes: Math.round(parseInt(String(rt.duration || '0'), 10) / 60), miles: Math.round((rt.distanceMeters || 0) / 1609.344 * 10) / 10, source: 'Google Maps', trafficAware: true };
}

async function osrmLeg(from, to) {
  const a = await geocode(from), b = await geocode(to);
  if (!a || !b) return { notFound: !a ? from : to };
  const r = await doFetch('https://router.project-osrm.org/route/v1/driving/' + a.lon + ',' + a.lat + ';' + b.lon + ',' + b.lat + '?overview=false');
  const j = r.ok ? await r.json() : null;
  const rt = j && j.routes && j.routes[0];
  if (!rt) throw new Error('route_unavailable');
  return { minutes: Math.round(rt.duration / 60), miles: Math.round(rt.distance / 1609.344 * 10) / 10, source: 'OpenStreetMap routing', trafficAware: false };
}

/** One leg. Returns { minutes, miles, source, trafficAware } or { error }. */
async function leg(from, to, departAt) {
  from = String(from || '').trim(); to = String(to || '').trim();
  if (!from || !to) return { error: 'missing_address' };
  let note = null;
  if (key()) {
    try { const g = await googleLeg(from, to, departAt); if (g) return g; return { error: 'no_route', note: 'Google could not find a driving route between those two addresses.' }; }
    catch (e) { note = 'Google Maps was unavailable (' + e.message + (e.detail ? ': ' + e.detail : '') + '), so this uses the free service without traffic.'; }
  }
  try {
    const o = await osrmLeg(from, to);
    if (o.notFound) return { error: 'address_not_found', note: 'Could not find "' + o.notFound + '" on the map. A full street address with city (and ZIP) works best.' };
    if (note) o.note = note;
    return o;
  } catch (e) { return { error: 'route_unavailable', note: 'The route service did not answer. Try again in a moment.' }; }
}

/** Ordered stops -> legs between each pair, plus the total. */
async function drive(stops, departAt) {
  const legs = [];
  for (let i = 0; i + 1 < stops.length; i++) {
    const r = await leg(stops[i], stops[i + 1], departAt);
    legs.push(Object.assign({ from: stops[i], to: stops[i + 1] }, r));
  }
  return legs;
}

exports.leg = leg;
exports.drive = drive;
exports.usingGoogle = function () { return !!key(); };
exports._setFetch = function (f) { fetchImpl = f; };
exports._resetCache = function () { cache = null; };
