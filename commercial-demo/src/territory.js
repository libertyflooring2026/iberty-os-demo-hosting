'use strict';
/**
 * Reciprocal territory protection — the one implementation every route uses.
 *
 * Rule (approved business model, COMMERCIALIZATION_MASTER_SPEC.md §8):
 *   required separation = max(originating retailer's radius, receiving retailer's radius)
 *   access only when verified separation  >  required separation   (strictly greater)
 *
 * Distance: great-circle (haversine) distance in statute miles between verified business
 * locations, Earth radius 3958.8 mi. Multi-location retailers: the CLOSEST pair of locations
 * governs (most protective). Any unverified / missing location, unknown radius or inactive
 * membership on either side => NOT eligible (fail closed).
 */

const EARTH_RADIUS_MI = 3958.8;
const PLAN_RADII = { 'network-50': 50, 'network-100': 100, 'network-200': 200 };

function toRad(d) { return (d * Math.PI) / 180; }

function haversineMiles(a, b) {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_MI * Math.asin(Math.min(1, Math.sqrt(h)));
}

function validCoord(loc) {
  return loc && typeof loc.lat === 'number' && typeof loc.lng === 'number' &&
    isFinite(loc.lat) && isFinite(loc.lng) && Math.abs(loc.lat) <= 90 && Math.abs(loc.lng) <= 180;
}

/** Locations usable for territory math, or null when any location is unresolved (fail closed). */
function verifiedLocations(retailer) {
  const locs = (retailer && retailer.locations) || [];
  if (!locs.length) return null;
  for (const l of locs) {
    if (l.verification !== 'verified' || !validCoord(l)) return null;
  }
  return locs;
}

function membershipActive(retailer, now) {
  const m = retailer && retailer.membership;
  if (!m) return false;
  if (m.status !== 'active' && m.status !== 'complimentary') return false;
  if (m.endsAt != null && m.endsAt !== '') {
    const end = new Date(m.endsAt).getTime();
    if (!isFinite(end) || end <= now) return false; // unreadable end date fails closed
  }
  return true;
}

function radiusOf(retailer) {
  const m = retailer && retailer.membership;
  const r = m && PLAN_RADII[m.plan];
  return typeof r === 'number' ? r : null;
}

/** Closest distance between two retailers' verified locations, or null if not resolvable. */
function separationMiles(a, b) {
  const la = verifiedLocations(a), lb = verifiedLocations(b);
  if (!la || !lb) return null;
  let min = Infinity;
  for (const x of la) for (const y of lb) min = Math.min(min, haversineMiles(x, y));
  return isFinite(min) ? min : null;
}

/**
 * Can `receiver` access `origin`'s territory-protected content?
 * Returns { allowed, reason, separationMiles, requiredMiles }. `reason` is for HQ/tests only —
 * routes must never show a receiver why something is hidden (that would leak existence).
 */
function eligibility(origin, receiver, now) {
  now = now == null ? Date.now() : now;
  if (!origin || !receiver) return { allowed: false, reason: 'unknown_retailer' };
  if (origin.id === receiver.id) return { allowed: true, reason: 'same_retailer' };
  if (!membershipActive(receiver, now)) return { allowed: false, reason: 'receiver_not_member' };
  if (!membershipActive(origin, now)) return { allowed: false, reason: 'origin_not_member' };
  const rO = radiusOf(origin), rR = radiusOf(receiver);
  if (rO == null || rR == null) return { allowed: false, reason: 'radius_unknown' };
  const sep = separationMiles(origin, receiver);
  if (sep == null) return { allowed: false, reason: 'location_unverified', requiredMiles: Math.max(rO, rR) };
  const required = Math.max(rO, rR);
  const out = { separationMiles: Math.round(sep * 10) / 10, requiredMiles: required };
  if (sep > required) return Object.assign({ allowed: true, reason: 'outside_radius' }, out);
  return Object.assign({ allowed: false, reason: 'inside_radius' }, out);
}

/** Pure calculator for the "how the rule works" screen (no retailer data involved). */
function calculate(radiusA, radiusB, distance) {
  const a = Number(radiusA), b = Number(radiusB), d = Number(distance);
  if (![a, b, d].every(function (n) { return isFinite(n) && n >= 0; })) return { allowed: false, reason: 'invalid_input' };
  const required = Math.max(a, b);
  return { allowed: d > required, requiredMiles: required, separationMiles: d, reason: d > required ? 'outside_radius' : 'inside_radius' };
}

module.exports = { haversineMiles, separationMiles, eligibility, membershipActive, radiusOf, verifiedLocations, calculate, PLAN_RADII, EARTH_RADIUS_MI };
