'use strict';
/**
 * Money and dates for the receivables ledger.
 *  - Money is kept in whole cents (integers) so balances never drift by a fraction of a cent.
 *  - Calendar days are 'YYYY-MM-DD' in Oak & Stone's time zone (America/New_York), so "due today" and
 *    "as of Oct 31" mean the same day in Charlotte whatever the server's clock is set to.
 */
const TZ = process.env.AR_TIME_ZONE || 'America/New_York';
// The ledger's clock (tests move it forward to see due dates pass; the app always uses the real time).
let clock = function () { return Date.now(); };
function now() { return clock(); }
function setClock(fn) { clock = typeof fn === 'function' ? fn : function () { return Date.now(); }; }

function cents(v) {
  if (v === null || v === undefined || v === '') return NaN;
  const n = Number(v);
  return isFinite(n) ? Math.round(n * 100) : NaN;
}
function dollars(c) { return Math.round(Number(c) || 0) / 100; }
function isCents(c) { return typeof c === 'number' && isFinite(c) && Math.round(c) === c; }

const fmt = (function () {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }); } catch (e) { return null; }
})();
/** The calendar day (in Oak & Stone's time zone) of a moment. */
function localDay(at) {
  const d = at instanceof Date ? at : new Date(at == null ? now() : at);
  if (isNaN(d.getTime())) return '';
  if (!fmt) return d.toISOString().slice(0, 10);
  const parts = fmt.formatToParts(d), get = function (t) { const p = parts.filter(function (x) { return x.type === t; })[0]; return p ? p.value : ''; };
  return get('year') + '-' + get('month') + '-' + get('day');
}
function isDay(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + 'T12:00:00Z').getTime()) && new Date(s + 'T12:00:00Z').toISOString().slice(0, 10) === s; }
/** Whole days from day a to day b (b − a). */
function daysBetween(a, b) {
  if (!isDay(a) || !isDay(b)) return null;
  return Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000);
}
function addDays(day, n) { if (!isDay(day)) return ''; return new Date(Date.parse(day + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10); }
/** True when the moment `at` falls on or before the end of calendar day `day` (Oak & Stone's time zone). */
function onOrBefore(at, day) { const d = localDay(at); return !!d && d <= day; }
function today() { return localDay(new Date(now())); }

module.exports = { TZ, now, setClock, cents, dollars, isCents, localDay, isDay, daysBetween, addDays, onOrBefore, today };
