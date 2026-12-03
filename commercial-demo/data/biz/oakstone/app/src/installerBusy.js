'use strict';
/**
 * Installer availability: the days our (contractor) installers are booked with their OWN work.
 *
 *   file = <data root>/installer_busy.json
 *     { installers: { <slug>: { name, url, manual:{ 'YYYY-MM-DD': true },
 *                               cal:{ days:['YYYY-MM-DD',...], at, okAt, error, events } } } }
 *
 * Two ways a day becomes "booked":
 *   1. calendar — the installer shares their own calendar's iCal/ICS link (Google, Outlook, iCloud).
 *      We read it every hour; ANY event on a day books the whole day (we keep only the dates,
 *      never their customers' names, addresses or notes).
 *   2. manual   — the installer (or the office) taps the day on the installer's page.
 *
 * Our own jobs are skipped: if an installer subscribed to our feed and their calendar hands
 * those events back, their UID ends in @oakandstone.example (see calendarFeed.js).
 * Read-only: we never write to anyone's calendar.
 */
const path = require('path');
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const config = require('./config');
const store = require('./ai/store');

const FILE = process.env.INSTALLER_BUSY_FILE || path.join(path.dirname(config.ai.dataDir), 'installer_busy.json');
const TZ = process.env.CALENDAR_TZ || 'America/New_York';
const DAYS_BACK = 7, DAYS_AHEAD = 400, MAX_SPAN_DAYS = 62, MAX_BYTES = 5 * 1024 * 1024, TIMEOUT_MS = 15000;
const OUR_UID = /@oakandstone\.com$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function str(v) { return (v == null ? '' : String(v)).trim(); }
function slug(n) { return str(n).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); }
function pad(n) { return (n < 10 ? '0' : '') + n; }
function err(code, msg) { const e = new Error(msg || code); e.code = code; return e; }

// ---------- store ----------
function load() {
  const d = store.readJSON(FILE, null) || {};
  if (!d.installers || typeof d.installers !== 'object') d.installers = {};
  return d;
}
function save(d) { store.writeJSON(FILE, d); }
function entry(d, name) {
  const s = slug(name); if (!s) return null;
  let e = d.installers[s];
  if (!e) e = d.installers[s] = { name: str(name).slice(0, 60), url: '', manual: {}, cal: null };
  if (!e.manual || typeof e.manual !== 'object') e.manual = {};
  return e;
}

// ---------- dates / time zones ----------
const dtf = {};
function validTz(z) { try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return true; } catch (e) { return false; } }
const WIN_TZ = {
  'eastern standard time': 'America/New_York', 'us eastern standard time': 'America/Indiana/Indianapolis',
  'central standard time': 'America/Chicago', 'mountain standard time': 'America/Denver',
  'us mountain standard time': 'America/Phoenix', 'pacific standard time': 'America/Los_Angeles',
  'alaskan standard time': 'America/Anchorage', 'hawaiian standard time': 'Pacific/Honolulu',
  'atlantic standard time': 'America/Halifax', 'gmt standard time': 'Europe/London', 'utc': 'UTC',
};
function normTz(z) {
  z = str(z).replace(/^"|"$/g, '');
  if (!z) return TZ;
  if (WIN_TZ[z.toLowerCase()]) return WIN_TZ[z.toLowerCase()];
  if (validTz(z)) return z;
  const m = z.match(/([A-Za-z]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?)$/);   // e.g. /mozilla.org/.../America/New_York
  if (m && validTz(m[1])) return m[1];
  return TZ;
}
function parts(ms, tz) {
  const f = dtf[tz] || (dtf[tz] = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  const o = {}; f.formatToParts(new Date(ms)).forEach(function (p) { o[p.type] = p.value; });
  return { y: +o.year, mo: +o.month, d: +o.day, h: (+o.hour) % 24, mi: +o.minute, s: +o.second };
}
/** Wall-clock time in a zone -> UTC ms. */
function zonedToUtc(c, tz) {
  const want = Date.UTC(c.y, c.mo - 1, c.d, c.h || 0, c.mi || 0, c.s || 0);
  if (tz === 'UTC') return want;
  let g = want;
  for (let i = 0; i < 3; i++) { const p = parts(g, tz); const diff = want - Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s); if (!diff) break; g += diff; }
  return g;
}
function dayNum(y, mo, d) { return Math.floor(Date.UTC(y, mo - 1, d) / 864e5); }
function numToKey(n) { const t = new Date(n * 864e5); return t.getUTCFullYear() + '-' + pad(t.getUTCMonth() + 1) + '-' + pad(t.getUTCDate()); }
function numToYmd(n) { const t = new Date(n * 864e5); return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() }; }
function localDayNum(ms) { const p = parts(ms, TZ); return dayNum(p.y, p.mo, p.d); }
function keyToNum(k) { return dayNum(+k.slice(0, 4), +k.slice(5, 7), +k.slice(8, 10)); }
function todayNum(nowMs) { return localDayNum(nowMs || Date.now()); }

// ---------- .ics parsing ----------
function unfold(text) { return String(text || '').replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '').split(/\r?\n/); }
function splitProp(line) {
  let inQ = false, i = 0;
  for (; i < line.length; i++) { const ch = line[i]; if (ch === '"') inQ = !inQ; else if (ch === ':' && !inQ) break; }
  if (i >= line.length) return null;
  const head = line.slice(0, i).split(';');
  const params = {};
  head.slice(1).forEach(function (p) { const k = p.indexOf('='); if (k > 0) params[p.slice(0, k).toUpperCase()] = p.slice(k + 1).replace(/^"|"$/g, ''); });
  return { name: head[0].toUpperCase(), params: params, value: line.slice(i + 1) };
}
/** DTSTART/DTEND/EXDATE value -> { date:true, y,mo,d } or { date:false, c:{...}, tz } */
function parseDT(prop, rawValue) {
  const v = str(rawValue != null ? rawValue : prop.value);
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!m) return null;
  const isDate = !m[4] || String(prop.params.VALUE || '').toUpperCase() === 'DATE';
  if (isDate) return { date: true, y: +m[1], mo: +m[2], d: +m[3] };
  return { date: false, c: { y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +(m[6] || 0) }, tz: m[7] ? 'UTC' : normTz(prop.params.TZID) };
}
function parseDuration(v) {
  const m = str(v).match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return null;
  const ms = (((+(m[2] || 0) * 7 + +(m[3] || 0)) * 24 + +(m[4] || 0)) * 60 + +(m[5] || 0)) * 60e3 + +(m[6] || 0) * 1e3;
  return m[1] === '-' ? -ms : ms;
}
function parseRule(v) {
  const r = {};
  str(v).split(';').forEach(function (p) { const k = p.indexOf('='); if (k > 0) r[p.slice(0, k).toUpperCase()] = p.slice(k + 1).toUpperCase(); });
  return r;
}

/** Text of an .ics file -> the VEVENTs we care about (plain objects, nested VALARMs ignored). */
function readEvents(text) {
  const lines = unfold(text);
  const out = []; let cur = null, depth = 0;
  lines.forEach(function (raw) {
    const line = raw.trim(); if (!line) return;
    const up = line.toUpperCase();
    if (up === 'BEGIN:VEVENT') { cur = { exdates: [] }; depth = 0; return; }
    if (!cur) return;
    if (up.indexOf('BEGIN:') === 0) { depth++; return; }
    if (up.indexOf('END:') === 0) { if (depth > 0) { depth--; return; } if (up === 'END:VEVENT') { out.push(cur); cur = null; } return; }
    if (depth > 0) return;
    const p = splitProp(line); if (!p) return;
    if (p.name === 'UID') cur.uid = str(p.value);
    else if (p.name === 'DTSTART') cur.start = parseDT(p);
    else if (p.name === 'DTEND') cur.end = parseDT(p);
    else if (p.name === 'DURATION') cur.duration = parseDuration(p.value);
    else if (p.name === 'STATUS') cur.status = str(p.value).toUpperCase();
    else if (p.name === 'RRULE') cur.rrule = parseRule(p.value);
    else if (p.name === 'RECURRENCE-ID') cur.recurrenceId = parseDT(p);
    else if (p.name === 'EXDATE') p.value.split(',').forEach(function (v) { const d = parseDT(p, v); if (d) cur.exdates.push(d); });
  });
  return out;
}

/** Date (in the event's own zone) a DT value falls on, as a day number. */
function wallDayNum(dt, tz) {
  if (dt.date) return dayNum(dt.y, dt.mo, dt.d);
  if (dt.tz === tz) return dayNum(dt.c.y, dt.c.mo, dt.c.d);
  const p = parts(zonedToUtc(dt.c, dt.tz), tz);
  return dayNum(p.y, p.mo, p.d);
}

const DOW = { MO: 0, TU: 1, WE: 2, TH: 3, FR: 4, SA: 5, SU: 6 };
function dowOf(n) { return ((n % 7) + 7 + 3) % 7; }   // day 0 (1970-01-01) was a Thursday -> 3 (Mon=0)
function daysInMonth(y, mo) { return new Date(Date.UTC(y, mo, 0)).getUTCDate(); }

/** Start dates (day numbers, in the event's own zone) of every occurrence up to hiNum. */
function occurrenceDays(startNum, rule, hiNum, untilNum) {
  if (!rule || !rule.FREQ) return [startNum];
  const interval = Math.max(1, parseInt(rule.INTERVAL, 10) || 1);
  const count = parseInt(rule.COUNT, 10) || 0;
  const out = []; let n = 0, guard = 0;
  function push(d) {
    if (d < startNum) return true;
    if (untilNum != null && d > untilNum) return false;
    if (d > hiNum) return false;
    out.push(d); n++;
    return !(count && n >= count);
  }
  const byday = (rule.BYDAY || '').split(',').filter(Boolean);
  const s = numToYmd(startNum);
  if (rule.FREQ === 'DAILY') {
    for (let d = startNum; guard++ < 20000; d += interval) if (!push(d)) break;
  } else if (rule.FREQ === 'WEEKLY') {
    const days = (byday.length ? byday.map(function (b) { return DOW[b.slice(-2)]; }).filter(function (x) { return x != null; }) : [dowOf(startNum)]).sort();
    const wk0 = startNum - dowOf(startNum);
    outer: for (let w = 0; guard++ < 5000; w++) {
      for (let i = 0; i < days.length; i++) { if (!push(wk0 + w * 7 * interval + days[i])) break outer; }
    }
  } else if (rule.FREQ === 'MONTHLY' || rule.FREQ === 'YEARLY') {
    const step = rule.FREQ === 'MONTHLY' ? interval : interval * 12;
    const bymd = (rule.BYMONTHDAY || '').split(',').filter(Boolean).map(Number);
    outer2: for (let k = 0; guard++ < 2000; k++) {
      const mIdx = (s.mo - 1) + k * step, y = s.y + Math.floor(mIdx / 12), mo = (mIdx % 12) + 1;
      const dim = daysInMonth(y, mo); let cands = [];
      if (rule.FREQ === 'MONTHLY' && byday.length) {
        byday.forEach(function (b) {
          const mm = b.match(/^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/); if (!mm) return;
          const all = []; for (let d = 1; d <= dim; d++) if (dowOf(dayNum(y, mo, d)) === DOW[mm[2]]) all.push(d);
          if (!mm[1]) cands = cands.concat(all);
          else { const o = parseInt(mm[1], 10); const d = o > 0 ? all[o - 1] : all[all.length + o]; if (d) cands.push(d); }
        });
      } else if (rule.FREQ === 'MONTHLY' && bymd.length) {
        bymd.forEach(function (x) { const d = x > 0 ? x : dim + x + 1; if (d >= 1 && d <= dim) cands.push(d); });
      } else if (s.d <= dim) cands.push(s.d);
      cands.sort(function (a, b) { return a - b; });
      if (dayNum(y, mo, 1) > hiNum) break;
      for (let i = 0; i < cands.length; i++) { if (!push(dayNum(y, mo, cands[i]))) break outer2; }
    }
  } else return [startNum];
  return out;
}

/** Every local (Oak & Stone time zone) day an .ics file books, within [loNum, hiNum]. */
function busyDays(text, nowMs) {
  const tNum = todayNum(nowMs), lo = tNum - DAYS_BACK, hi = tNum + DAYS_AHEAD;
  const evs = readEvents(text);
  if (!evs.length && !/BEGIN:VCALENDAR/i.test(String(text || '').slice(0, 2000))) throw err('not_ics');
  const days = {}; let counted = 0;
  // Moved / edited single occurrences of a repeating event: drop the original date from the series.
  const moved = {};
  evs.forEach(function (e) { if (e.uid && e.recurrenceId) (moved[e.uid] = moved[e.uid] || []).push(e.recurrenceId); });
  function addRange(a, b) { b = Math.min(b, a + MAX_SPAN_DAYS - 1); for (let d = Math.max(a, lo); d <= Math.min(b, hi); d++) days[numToKey(d)] = true; }
  evs.forEach(function (e) {
    if (!e.start || e.status === 'CANCELLED') return;
    if (e.uid && OUR_UID.test(e.uid)) return;            // our own jobs coming back from their calendar
    const tz = e.start.date ? null : e.start.tz;
    const zoneForDates = tz || TZ;
    const startNum = e.start.date ? dayNum(e.start.y, e.start.mo, e.start.d) : dayNum(e.start.c.y, e.start.c.mo, e.start.c.d);
    let untilNum = null;
    if (e.rrule && e.rrule.UNTIL) { const u = parseDT({ params: {} }, e.rrule.UNTIL); if (u) untilNum = wallDayNum(u, zoneForDates); }
    const skip = {};
    e.exdates.concat(e.recurrenceId ? [] : (moved[e.uid] || [])).forEach(function (x) { skip[wallDayNum(x, zoneForDates)] = true; });
    const occ = e.recurrenceId ? [startNum] : occurrenceDays(startNum, e.rrule, hi + MAX_SPAN_DAYS, untilNum);
    let any = false;
    occ.forEach(function (on) {
      if (skip[on]) return;
      if (e.start.date) {
        let len = 1;
        if (e.end && e.end.date) len = Math.max(1, dayNum(e.end.y, e.end.mo, e.end.d) - startNum);
        else if (e.duration) len = Math.max(1, Math.ceil(e.duration / 864e5));
        addRange(on, on + len - 1); any = true; return;
      }
      const ymd = numToYmd(on);
      const sMs = zonedToUtc({ y: ymd.y, mo: ymd.mo, d: ymd.d, h: e.start.c.h, mi: e.start.c.mi, s: e.start.c.s }, tz);
      let durMs = 0;
      if (e.end && !e.end.date) durMs = zonedToUtc(e.end.c, e.end.tz) - zonedToUtc(e.start.c, tz);
      else if (e.end && e.end.date) durMs = (dayNum(e.end.y, e.end.mo, e.end.d) - startNum) * 864e5;
      else if (e.duration) durMs = e.duration;
      const a = localDayNum(sMs), b = localDayNum(sMs + Math.max(0, durMs - 60e3));
      addRange(a, Math.max(a, b)); any = true;
    });
    if (any) counted++;
  });
  return { days: Object.keys(days).sort(), events: counted };
}

// ---------- fetching (with a guard so a pasted link can't make the server read private/internal addresses) ----------
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    return p[0] === 0 || p[0] === 10 || p[0] === 127 || (p[0] === 169 && p[1] === 254) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || p[0] >= 224;
  }
  const v = String(ip).toLowerCase();
  const m = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/); if (m) return privateIp(m[1]);
  return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || /^ff/.test(v);
}
function allowPrivate() { return process.env.INSTALLER_CAL_ALLOW_PRIVATE === '1'; }
function safeLookup(host, opts, cb) {
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  dns.lookup(host, { all: true }, function (e, addrs) {
    if (e) return cb(e);
    if (!addrs || !addrs.length) return cb(err('dns'));
    if (!allowPrivate() && addrs.some(function (a) { return privateIp(a.address); })) return cb(err('blocked_host'));
    if (opts && opts.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  });
}
function cleanUrl(u) {
  u = str(u).replace(/^webcals?:\/\//i, 'https://');
  let x; try { x = new URL(u); } catch (e) { return null; }
  if (x.protocol !== 'https:' && x.protocol !== 'http:') return null;
  if (x.username || x.password) return null;
  if (!allowPrivate() && (net.isIP(x.hostname.replace(/^\[|\]$/g, '')) && privateIp(x.hostname.replace(/^\[|\]$/g, '')))) return null;
  if (!allowPrivate() && /^(localhost|.*\.local|.*\.internal)$/i.test(x.hostname)) return null;
  return x.toString().slice(0, 2000);
}
function fetchText(url, left) {
  if (left == null) left = 4;
  return new Promise(function (resolve, reject) {
    const u = cleanUrl(url); if (!u) return reject(err('bad_url'));
    const x = new URL(u);
    const mod = x.protocol === 'https:' ? https : http;
    const req = mod.request(x, { method: 'GET', lookup: safeLookup, timeout: TIMEOUT_MS, headers: { 'User-Agent': 'OakStoneDemo-Calendar/1.0', Accept: 'text/calendar, text/plain, */*' } }, function (res) {
      if ([301, 302, 303, 307, 308].indexOf(res.statusCode) >= 0 && res.headers.location) {
        res.resume();
        if (left <= 0) return reject(err('too_many_redirects'));
        let next; try { next = new URL(res.headers.location, x).toString(); } catch (e) { return reject(err('bad_url')); }
        return resolve(fetchText(next, left - 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(err('http_' + res.statusCode)); }
      const chunks = []; let size = 0;
      res.on('data', function (c) { size += c.length; if (size > MAX_BYTES) req.destroy(err('too_big')); else chunks.push(c); });
      res.on('end', function () { resolve(Buffer.concat(chunks).toString('utf8')); });
      res.on('error', reject);
    });
    req.on('timeout', function () { req.destroy(err('timeout')); });
    req.on('error', reject);
    req.end();
  });
}
function friendly(e) {
  const c = String((e && e.code) || '');
  if (c === 'bad_url' || c === 'blocked_host') return 'That doesn’t look like a calendar link. Copy the iCal / ICS link (it usually ends in .ics).';
  if (c === 'not_ics') return 'The link opened, but it isn’t a calendar file. Copy the iCal / ICS link, not the web address of the calendar page.';
  if (/^http_(401|403|404|410)$/.test(c)) return 'The calendar service says this link isn’t available. It may have been turned off or reset. Copy a fresh link.';
  if (/^http_/.test(c)) return 'The calendar service had a problem (' + c.slice(5) + '). We’ll try again within the hour.';
  if (c === 'timeout' || c === 'ETIMEDOUT' || c === 'ECONNRESET' || c === 'ECONNREFUSED') return 'The calendar service didn’t answer. We’ll try again within the hour.';
  if (c === 'ENOTFOUND' || c === 'dns') return 'That web address doesn’t exist. Check the link.';
  if (c === 'too_big') return 'That calendar is too large to read.';
  return 'Couldn’t read that calendar. Check the link.';
}

// ---------- refreshing ----------
const inFlight = {};
function refresh(name, nowMs) {
  const s = slug(name);
  if (inFlight[s]) return inFlight[s];
  const d0 = load(); const e0 = d0.installers[s];
  if (!e0 || !e0.url) return Promise.resolve(status(name));
  const url = e0.url;
  const p = fetchText(url).then(function (text) { return busyDays(text, nowMs); }).then(function (r) {
    const d = load(); const e = d.installers[s]; if (!e || e.url !== url) return;
    const at = new Date().toISOString();
    e.cal = { days: r.days, events: r.events, at: at, okAt: at, error: '' };
    save(d);
  }, function (x) {
    const d = load(); const e = d.installers[s]; if (!e || e.url !== url) return;
    const prev = e.cal || {};
    e.cal = { days: prev.days || [], events: prev.events || 0, at: new Date().toISOString(), okAt: prev.okAt || '', error: friendly(x) };
    save(d);
  }).then(function () { delete inFlight[s]; return status(name); }, function () { delete inFlight[s]; return status(name); });
  inFlight[s] = p;
  return p;
}
/** Refresh every installer whose calendar is older than olderThanMs (all of them when 0). One at a time. */
function refreshAll(olderThanMs) {
  const d = load(); const now = Date.now();
  const names = Object.keys(d.installers).filter(function (s) {
    const e = d.installers[s]; if (!e || !e.url) return false;
    const at = e.cal && Date.parse(e.cal.at); return !olderThanMs || !at || now - at >= olderThanMs;
  }).map(function (s) { return d.installers[s].name; });
  return names.reduce(function (p, n) { return p.then(function () { return refresh(n); }); }, Promise.resolve()).then(function () { return names.length; });
}
let timers = null;
function startAutoRefresh() {
  if (timers || process.env.INSTALLER_CAL_AUTO === '0') return;
  const run = function () { refreshAll(50 * 60e3).catch(function () {}); };
  timers = [setTimeout(run, 20000), setInterval(run, 60 * 60e3)];
  timers.forEach(function (t) { if (t && t.unref) t.unref(); });
}

// ---------- reading / changing ----------
function hostOf(u) { try { return new URL(u).hostname; } catch (e) { return ''; } }
function status(name) {
  const e = load().installers[slug(name)] || {};
  const c = e.cal || {};
  return { name: e.name || str(name), hasCalendar: !!e.url, calendarHost: hostOf(e.url), checkedAt: c.at || '', okAt: c.okAt || '', error: e.url ? (c.error || '') : '', calendarEvents: c.events || 0 };
}
function setCalendar(name, url) {
  const d = load(); const e = entry(d, name); if (!e) return Promise.resolve({ ok: false, message: 'Unknown installer.' });
  url = str(url);
  if (!url) { e.url = ''; e.cal = null; save(d); return Promise.resolve({ ok: true, status: status(name) }); }
  const clean = cleanUrl(url);
  if (!clean) return Promise.resolve({ ok: false, message: friendly(err('bad_url')) });
  if (e.url !== clean) { e.url = clean; e.cal = null; }
  save(d);
  return refresh(name).then(function (st) { return { ok: !st.error, message: st.error || '', status: st }; });
}
function setManualDay(name, date, booked) {
  date = str(date); if (!DATE_RE.test(date)) return false;
  const n = keyToNum(date), t = todayNum();
  if (n < t - 1 || n > t + DAYS_AHEAD) return false;
  const d = load(); const e = entry(d, name); if (!e) return false;
  if (booked) e.manual[date] = true; else delete e.manual[date];
  Object.keys(e.manual).forEach(function (k) { if (keyToNum(k) < t - 60) delete e.manual[k]; });   // forget old taps
  save(d);
  return true;
}
/** Booked days per installer between from and to (YYYY-MM-DD, inclusive). value: 'calendar' | 'manual' | 'both'. */
function daysFor(e, fromK, toK) {
  const out = {};
  const inRange = function (k) { return (!fromK || k >= fromK) && (!toK || k <= toK); };
  ((e.url && e.cal && e.cal.days) || []).forEach(function (k) { if (inRange(k)) out[k] = 'calendar'; });
  Object.keys(e.manual || {}).forEach(function (k) { if (inRange(k)) out[k] = out[k] ? 'both' : 'manual'; });
  return out;
}
function busy(fromK, toK) {
  fromK = DATE_RE.test(str(fromK)) ? str(fromK) : numToKey(todayNum() - DAYS_BACK);
  toK = DATE_RE.test(str(toK)) ? str(toK) : numToKey(todayNum() + 120);
  const d = load();
  return Object.keys(d.installers).sort().map(function (s) {
    const e = d.installers[s];
    return Object.assign(status(e.name), { days: daysFor(e, fromK, toK) });
  });
}
/** What the installer's own page shows: their booked days (by source) for the next weeks. */
function page(name, ourJobDays) {
  const e = load().installers[slug(name)] || { name: name, manual: {} };
  const t = todayNum();
  const fromK = numToKey(t - 1), toK = numToKey(t + 120);
  return Object.assign(status(name), { url: e.url || '', today: numToKey(t), days: daysFor(e, fromK, toK), ourJobs: ourJobDays || [] });
}

/** An installer was renamed: their shared calendar and tapped days move with them. */
function rename(oldName, newName) {
  const d = load(); const a = slug(oldName), b = slug(newName);
  if (!a || !b || !d.installers[a]) return false;
  if (a !== b) { if (!d.installers[b]) d.installers[b] = d.installers[a]; delete d.installers[a]; }
  d.installers[b].name = str(newName).slice(0, 60);
  save(d); return true;
}
function remove(name) { const d = load(); const s = slug(name); if (!d.installers[s]) return false; delete d.installers[s]; save(d); return true; }

module.exports = { rename, remove, busy, page, status, setCalendar, setManualDay, refresh, refreshAll, startAutoRefresh, busyDays, readEvents, cleanUrl, privateIp, dayKeyOf: function (ms) { return numToKey(localDayNum(ms)); }, _file: FILE };
