'use strict';
/**
 * Deterministic date handling for Liberty AI tools (business timezone).
 * The BACKEND owns the boundaries of "last week", "past 30 days", etc. — Claude
 * never guesses them. All day strings are 'YYYY-MM-DD' in the business timezone.
 */
const TZ = process.env.LIBERTY_TIMEZONE || 'America/New_York';

function todayYMD() {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
  catch (e) { return new Date().toISOString().slice(0, 10); }
}
// Convert any ISO timestamp OR 'YYYY-MM-DD' to a business-timezone 'YYYY-MM-DD'.
function toYMD(v) {
  if (v == null) return null;
  var s = String(v);
  var m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m && s.length <= 10) return m[1]; // already a plain day
  var d = new Date(s);
  if (isNaN(d)) return m ? m[1] : null;
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); }
  catch (e) { return d.toISOString().slice(0, 10); }
}
function dow(ymd) { return new Date(ymd + 'T12:00:00Z').getUTCDay(); } // 0=Sun..6=Sat
function addDays(ymd, n) { return new Date(Date.parse(ymd + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10); }
function firstOfMonth(ymd) { return ymd.slice(0, 8) + '01'; }
function lastOfMonth(ymd) {
  var y = +ymd.slice(0, 4), mo = +ymd.slice(5, 7);
  var last = new Date(Date.UTC(y, mo, 0)).getUTCDate(); // day 0 of next month
  return ymd.slice(0, 8) + (last < 10 ? '0' : '') + last;
}
function monthShift(ymd, n) {
  var y = +ymd.slice(0, 4), mo = +ymd.slice(5, 7) - 1 + n;
  y += Math.floor(mo / 12); mo = ((mo % 12) + 12) % 12;
  return y + '-' + (mo + 1 < 10 ? '0' : '') + (mo + 1) + '-01';
}

// Named relative period -> { start, end, label } (inclusive 'YYYY-MM-DD').
// Weeks run Sunday–Saturday (US business default).
function resolvePeriod(name) {
  var t = todayYMD();
  var n = String(name || '').toLowerCase().replace(/[\s-]+/g, '_').replace(/^the_/, '');
  var sun = addDays(t, -dow(t)); // Sunday of this week
  switch (n) {
    case 'today': return { start: t, end: t, label: 'today' };
    case 'yesterday': return { start: addDays(t, -1), end: addDays(t, -1), label: 'yesterday' };
    case 'tomorrow': return { start: addDays(t, 1), end: addDays(t, 1), label: 'tomorrow' };
    case 'this_week': return { start: sun, end: addDays(sun, 6), label: 'this week' };
    case 'last_week': return { start: addDays(sun, -7), end: addDays(sun, -1), label: 'last week' };
    case 'next_week': return { start: addDays(sun, 7), end: addDays(sun, 13), label: 'next week' };
    case 'this_month': return { start: firstOfMonth(t), end: lastOfMonth(t), label: 'this month' };
    case 'last_month': { var lm = monthShift(firstOfMonth(t), -1); return { start: lm, end: lastOfMonth(lm), label: 'last month' }; }
    case 'next_month': { var nm = monthShift(firstOfMonth(t), 1); return { start: nm, end: lastOfMonth(nm), label: 'next month' }; }
    case 'this_year': return { start: t.slice(0, 4) + '-01-01', end: t.slice(0, 4) + '-12-31', label: 'this year' };
    case 'past_7_days': case 'last_7_days': return { start: addDays(t, -7), end: t, label: 'the past 7 days' };
    case 'past_30_days': case 'last_30_days': return { start: addDays(t, -30), end: t, label: 'the past 30 days' };
    case 'past_60_days': case 'last_60_days': return { start: addDays(t, -60), end: t, label: 'the past 60 days' };
    case 'past_90_days': case 'last_90_days': return { start: addDays(t, -90), end: t, label: 'the past 90 days' };
    case 'all': case '': return { start: null, end: null, label: 'all time' };
    default: {
      var md = n.match(/past_(\d+)_days|last_(\d+)_days/);
      if (md) { var k = +(md[1] || md[2]); return { start: addDays(t, -k), end: t, label: 'the past ' + k + ' days' }; }
      return { start: null, end: null, label: 'all time' };
    }
  }
}
// Is a date (ISO or YMD) within [start,end] inclusive? Null bounds = open.
function inRange(dateVal, start, end) {
  var d = toYMD(dateVal); if (!d) return false;
  if (start && d < start) return false;
  if (end && d > end) return false;
  return true;
}
function daysBetweenYMD(a, b) { if (!a || !b) return null; return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000); }
// Resolve a natural single-date phrase to 'YYYY-MM-DD' (for follow-ups, install
// dates, etc.). Returns null if it can't tell — the caller then asks or requires
// an explicit date. Weekday names resolve to the next upcoming occurrence.
const WEEKDAYS = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
function resolveDate(phrase) {
  const t = todayYMD();
  let s = String(phrase == null ? '' : phrase).trim().toLowerCase();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (s === 'today' || s === 'now') return t;
  if (s === 'tomorrow') return addDays(t, 1);
  if (s === 'yesterday') return addDays(t, -1);
  let m = s.match(/(\d+)\s*day/); if (m) return addDays(t, parseInt(m[1], 10));
  m = s.match(/(\d+)\s*week/); if (m) return addDays(t, parseInt(m[1], 10) * 7);
  if (/\b(a|one)\s+week\b/.test(s)) return addDays(t, 7);
  if (/\b(two|a couple of|couple of|couple)\s+weeks?\b/.test(s)) return addDays(t, 14);
  if (/\b(a|one)\s+month\b/.test(s)) return addDays(t, 30);
  for (const k in WEEKDAYS) {
    if (s.indexOf(k) >= 0) { const cur = dow(t); let diff = (WEEKDAYS[k] - cur + 7) % 7; if (diff === 0) diff = 7; return addDays(t, diff); }
  }
  // Fallback only for EXPLICIT dates (a number or a month name) — never for vague
  // relative phrases like "next month", which should come back null so the AI asks.
  const hasMonth = /(january|february|march|april|may|june|july|august|september|october|november|december|jan\b|feb\b|mar\b|apr\b|jun\b|jul\b|aug\b|sep\b|sept\b|oct\b|nov\b|dec\b)/.test(s);
  if (/\d/.test(s) || hasMonth) {
    const d = new Date(s + (hasMonth && !/\d{4}/.test(s) ? ' ' + t.slice(0, 4) : '')); // bias bare "Month Day" to this year
    if (!isNaN(d)) { try { return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); } catch (e) {} }
  }
  return null;
}
// 'YYYY-MM-DD' -> 'Tuesday, October 13, 2026' for confirmations.
function niceDate(ymd) {
  if (!ymd) return null;
  try { return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(new Date(ymd + 'T12:00:00Z')); }
  catch (e) { return ymd; }
}

// Human "today is Wednesday, October 7, 2026" for the system prompt.
function todayHuman() {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(new Date()); }
  catch (e) { return todayYMD(); }
}

module.exports = {
  TZ: TZ, todayYMD: todayYMD, toYMD: toYMD, addDays: addDays, resolvePeriod: resolvePeriod,
  inRange: inRange, daysBetweenYMD: daysBetweenYMD, todayHuman: todayHuman,
  resolveDate: resolveDate, niceDate: niceDate,
};
