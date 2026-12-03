'use strict';
/** Calendar dates as 'YYYY-MM-DD' text (no time zones, no Date-object drift). US month-first by default. */

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  january: 1, february: 2, march: 3, april: 4, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };

function pad(n) { return (n < 10 ? '0' : '') + n; }
function daysIn(y, m) { return [31, (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]; }
function make(y, m, d) {
  if (!(y >= 1990 && y <= 2100) || !(m >= 1 && m <= 12) || !(d >= 1 && d <= daysIn(y, m))) return null;
  return y + '-' + pad(m) + '-' + pad(d);
}
function fullYear(y) { y = Number(y); return y < 100 ? (y < 70 ? 2000 + y : 1900 + y) : y; }

/**
 * Parse a date. `opts.year` fills in a missing year (statement lines often show only MM/DD);
 * `opts.order` 'mdy' (default) or 'dmy'. Returns 'YYYY-MM-DD' or null.
 */
function parse(text, opts) {
  opts = opts || {};
  const s = String(text == null ? '' : text).trim();
  if (!s) return null;
  let m;
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})(?:\d{6})?(?:\.\d+)?(?:\[.*\])?$/))) return make(+m[1], +m[2], +m[3]);            // OFX 20260105120000[-5:EST]
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/))) return make(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:\s.*)?$/))) {
    const a = +m[1], b = +m[2], y = fullYear(m[3]);
    return opts.order === 'dmy' ? make(y, b, a) : make(y, a, b);
  }
  if ((m = s.match(/^(\d{1,2})[-/](\d{1,2})$/))) {
    if (!opts.year) return null;
    return opts.order === 'dmy' ? make(opts.year, +m[2], +m[1]) : make(opts.year, +m[1], +m[2]);
  }
  if ((m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/))) { const mo = MONTHS[m[1].toLowerCase()]; return mo ? make(+m[3], mo, +m[2]) : null; }
  if ((m = s.match(/^(\d{1,2})[\s-]([A-Za-z]{3,9})\.?[\s-],?(\d{2,4})$/))) { const mo = MONTHS[m[2].toLowerCase()]; return mo ? make(fullYear(m[3]), mo, +m[1]) : null; }
  if ((m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})$/))) { const mo = MONTHS[m[1].toLowerCase()]; return mo && opts.year ? make(opts.year, mo, +m[2]) : null; }
  return null;
}

function toDays(iso) { const p = iso.split('-').map(Number); return Math.floor(Date.UTC(p[0], p[1] - 1, p[2]) / 86400000); }
function fromDays(n) { const d = new Date(n * 86400000); return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()); }
function addDays(iso, n) { return fromDays(toDays(iso) + n); }
function diffDays(a, b) { return toDays(b) - toDays(a); }
function monthOf(iso) { return iso.slice(0, 7); }
function monthStart(ym) { return ym + '-01'; }
function monthEnd(ym) { const y = +ym.slice(0, 4), m = +ym.slice(5, 7); return ym + '-' + pad(daysIn(y, m)); }
function nextMonth(ym) { let y = +ym.slice(0, 4), m = +ym.slice(5, 7) + 1; if (m > 12) { m = 1; y++; } return y + '-' + pad(m); }
function today() { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function valid(iso) { return typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso) && make(+iso.slice(0, 4), +iso.slice(5, 7), +iso.slice(8, 10)) === iso; }

/**
 * A statement line "12/30" inside a statement that runs Dec 15 2025 – Jan 14 2026 belongs to 2025:
 * pick the year that places the date inside (or nearest to) the statement period.
 */
function inferYear(mmdd, periodStart, periodEnd, order) {
  if (!periodStart && !periodEnd) return null;
  const ys = []; [periodStart, periodEnd].forEach(function (p) { if (p) { const y = +p.slice(0, 4); [y - 1, y, y + 1].forEach(function (x) { if (ys.indexOf(x) < 0) ys.push(x); }); } });
  let best = null, bestDist = Infinity;
  ys.forEach(function (y) {
    const d = parse(mmdd, { year: y, order: order }); if (!d) return;
    const s = periodStart || periodEnd, e = periodEnd || periodStart;
    const dist = d < s ? diffDays(d, s) : d > e ? diffDays(e, d) : 0;
    if (dist < bestDist) { best = d; bestDist = dist; }
  });
  return bestDist <= 45 ? best : null;
}

module.exports = { parse: parse, addDays: addDays, diffDays: diffDays, monthOf: monthOf, monthStart: monthStart, monthEnd: monthEnd, nextMonth: nextMonth, today: today, valid: valid, inferYear: inferYear, MONTHS: MONTHS, toDays: toDays };
