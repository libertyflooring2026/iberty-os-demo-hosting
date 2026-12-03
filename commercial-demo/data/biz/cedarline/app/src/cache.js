'use strict';
/** Minimal in-memory TTL cache with stats for Diagnostics. No dependency. */
const store = new Map(); // key -> { value, expires }
let hits = 0, misses = 0, sets = 0;

function get(key) {
  const e = store.get(key);
  if (!e) { misses++; return undefined; }
  if (Date.now() > e.expires) { store.delete(key); misses++; return undefined; }
  hits++;
  return e.value;
}
function set(key, value, ttlMs) {
  sets++;
  store.set(key, { value, expires: Date.now() + (ttlMs || 0) });
}
function wrap(key, ttlMs, producer) {
  const cached = get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  return Promise.resolve().then(producer).then(function (val) {
    set(key, val, ttlMs);
    return val;
  });
}
function clear() { store.clear(); }
function stats() {
  return { entries: store.size, hits, misses, sets, keys: Array.from(store.keys()) };
}
module.exports = { get, set, wrap, clear, stats };
