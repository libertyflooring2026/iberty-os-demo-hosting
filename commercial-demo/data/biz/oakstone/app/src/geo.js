'use strict';
/**
 * Small GPS helpers.
 *  - cleanLoc: validate a { lat, lng } the browser sent (read from a photo's EXIF, or the phone's location when the photo was attached).
 *  - reverse:  turn a point into a street address ("123 Maple St, Durham, NC") with OpenStreetMap; best effort, never throws.
 */
const cache = {};
let fetchImpl = null;
function setFetch(f) { fetchImpl = f; }

function cleanLoc(x) {
  if (!x || typeof x !== 'object') return null;
  const lat = Number(x.lat), lng = Number(x.lng != null ? x.lng : x.lon);
  if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  const out = { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, source: x.source === 'photo' ? 'photo' : 'phone' };
  const acc = Number(x.accuracy); if (isFinite(acc) && acc >= 0) out.accuracy = Math.round(acc);
  if (x.takenAt && !isNaN(Date.parse(x.takenAt))) out.takenAt = new Date(x.takenAt).toISOString();
  return out;
}
function mapsUrl(loc) { return loc ? 'https://www.google.com/maps?q=' + loc.lat + ',' + loc.lng : ''; }

async function reverse(lat, lng) {
  const k = lat.toFixed(5) + ',' + lng.toFixed(5);
  if (cache[k] !== undefined) return cache[k];
  let street = '';
  try {
    const f = fetchImpl || globalThis.fetch;
    const r = await f('https://nominatim.openstreetmap.org/reverse?format=jsonv2&addressdetails=1&zoom=18&lat=' + lat + '&lon=' + lng,
      { headers: { 'User-Agent': 'OakStoneDemo-OS/1.0 (hello@oakandstone.example)', 'Accept-Language': 'en' }, signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(5000) : undefined });
    const j = r && r.ok ? await r.json() : null;
    const a = j && j.address;
    if (a) {
      const road = a.road || a.pedestrian || a.footway || '';
      const line1 = [a.house_number, road].filter(Boolean).join(' ');
      const city = a.city || a.town || a.village || a.hamlet || a.suburb || '';
      const st = String(a['ISO3166-2-lvl4'] || '').replace(/^US-/, '') || a.state || '';
      street = [line1, city, st].filter(Boolean).join(', ');
      if (!road) street = '';   // a point with no street name is not worth calling an address
    }
  } catch (e) { /* offline or slow: the GPS point is still saved */ }
  cache[k] = street; return street;
}

module.exports = { cleanLoc, mapsUrl, reverse, setFetch };
