'use strict';
/**
 * Calendar feed: the app's calendar published as subscribable .ics links so it shows up in
 * Outlook, Gmail / Google Calendar and Apple Calendar (including installers' phones).
 *
 *   file = <data root>/calendar.json  { tokens:{ company, crew:{slug:{name,token}} } }   (only the secret links)
 *
 * The events themselves come from the company-wide sync store (src/data/syncStore.js) that the
 * app already keeps up to date from every phone/computer, so there is nothing extra to push.
 * Two kinds of link, each an unguessable token (the token IS the credential, like the customer quote link):
 *   - company link   -> every event (sales + admin)
 *   - installer link -> only the events assigned to that installer
 * One-way: app -> Outlook/Gmail. Editing in Outlook does not change the app.
 */
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./ai/store');
const sync = require('./data/syncStore');

const FILE = process.env.CALENDAR_DATA_FILE || path.join(path.dirname(config.ai.dataDir), 'calendar.json');
const TZ = process.env.CALENDAR_TZ || 'America/New_York';
const DAYS_BACK = 45, DAYS_AHEAD = 400;
const JOB_DAYS_BACK = 125;   // the installer's own page shows their jobs back about 4 months (the calendar pages back 3 months)
const TOKEN_RE = /^[a-f0-9]{32}$/;

function str(v) { return (v == null ? '' : String(v)).trim(); }
function slug(n) { return str(n).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); }
function newToken() { return crypto.randomBytes(16).toString('hex'); }
const SHORT_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
function newShort() { let t = ''; const b = crypto.randomBytes(10); for (let i = 0; i < 10; i++) t += SHORT_CHARS[b[i] % SHORT_CHARS.length]; return t; }
const SHORT_RE = /^[a-hj-km-np-z2-9]{10}$/;
function validDate(s) { const t = Date.parse(s); return isFinite(t) ? t : null; }

function load() {
  const d = store.readJSON(FILE, null) || {};
  if (!d.tokens || typeof d.tokens !== 'object') d.tokens = {};
  if (!d.tokens.crew || typeof d.tokens.crew !== 'object') d.tokens.crew = {};
  if (!d.tokens.company) d.tokens.company = newToken();
  if (!d.tokens.companyShort) d.tokens.companyShort = newShort();
  return d;
}
function save(d) { store.writeJSON(FILE, d); }

/** One synced calendar record -> the plain fields the feed needs (client details looked up). */
function shape(e, ctx) {
  e = e || {};
  const id = str(e.eventId).slice(0, 80);
  const start = validDate(e.startDateTime);
  if (!id || start == null) return null;
  const end = validDate(e.endDateTime);
  const c = e.clientId ? ctx.clients[e.clientId] : null;
  const q = e.quoteId ? ctx.quotes[e.quoteId] : null;
  const j = e.jobId ? ctx.jobs[e.jobId] : null;
  const name = c ? (str(c.firstName) + ' ' + str(c.lastName)).trim() : '';
  return {
    eventId: id,
    clientId: str(e.clientId).slice(0, 80), quoteId: str(e.quoteId).slice(0, 80), jobId: str(e.jobId).slice(0, 80),
    eventType: str(e.eventType),
    typeLabel: TYPE_LABEL[e.eventType] || str(e.eventType).replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, function (m) { return m.toUpperCase(); }),
    clientName: (name || str(e.title)).slice(0, 120),
    phone: str(c && c.phone).slice(0, 40),
    sharePhone: e.sharePhone === true,   // the salesperson chose to give the installer this customer's number
    location: str(e.location || (c && c.propertyAddress)).slice(0, 300),
    startDateTime: new Date(start).toISOString(),
    endDateTime: new Date(end != null ? end : start).toISOString(),
    allDay: !!e.allDay,
    assignedTo: str(e.assignedTo).slice(0, 60),
    alsoAttending: (Array.isArray(e.alsoAttending) ? e.alsoAttending : []).map(function (n) { return str(n).slice(0, 60); }).filter(Boolean).slice(0, 10),
    crewName: str(e.crewId).slice(0, 60),
    quoteNo: str(q && q.quoteNo).slice(0, 40),
    jobNo: str(j && j.jobNo).slice(0, 40),
    notes: str(e.notes).slice(0, 2000),
    status: str(e.status).toUpperCase() || 'SCHEDULED',
    updatedAt: new Date(validDate(e.updatedAt) != null ? validDate(e.updatedAt) : start).toISOString(),
  };
}
const TYPE_LABEL = { ESTIMATE: 'Estimate', MEASUREMENT: 'Measurement', INSTALLATION: 'Installation', PAINT: 'Paint', FOLLOW_UP: 'Follow Up', SITE_CHECK: 'Site Check', DELIVERY: 'Delivery', PICKUP: 'Pickup', INTERNAL_TASK: 'Internal Task', MEETING: 'Meeting', NETWORKING: 'Networking', OTHER: 'Other' };
function byId(list, f) { const m = {}; list.forEach(function (r) { if (r && r[f]) m[r[f]] = r; }); return m; }
function allEvents() {
  const ctx = { clients: byId(sync.liveRecords('clients'), 'clientId'), quotes: byId(sync.liveRecords('quotes'), 'quoteId'), jobs: byId(sync.liveRecords('jobs'), 'jobId') };
  return sync.liveRecords('events').map(function (e) { return shape(e, ctx); }).filter(Boolean);
}

/** First name only ("Rafael Ortiz" -> "Rafael"); last initial added when two installers share a first name. */
function crewLabel(name, known) {
  name = str(name); const parts = name.split(/\s+/); if (parts.length < 2) return name;
  const f = parts[0].toLowerCase();
  const clash = (known || []).some(function (n) { n = str(n); return n && slug(n) !== slug(name) && n.split(/\s+/)[0].toLowerCase() === f; });
  return clash ? parts[0] + ' ' + parts[parts.length - 1].charAt(0).toUpperCase() + '.' : parts[0];
}
function knownCrew() {
  let names = [];
  try { names = require('./installers/installerStore').list().map(function (x) { return x.name; }); } catch (e) { /* none yet */ }
  return names;
}

/** Links for the company and for each installer name (tokens are made the first time a name is seen). */
function links(baseUrl, names) {
  const d = load();
  let changed = false;
  const seen = {};
  allEvents().forEach(function (e) { if (e.crewName && !seen[slug(e.crewName)]) seen[slug(e.crewName)] = e.crewName; });
  (names || []).forEach(function (n) { n = str(n); if (n) seen[slug(n)] = n; });
  Object.keys(seen).forEach(function (s) {
    if (!s) return;
    if (!d.tokens.crew[s]) { d.tokens.crew[s] = { name: seen[s], token: newToken() }; changed = true; }
  });
  if (!store.readJSON(FILE, null)) changed = true;   // first time: keep the company token we just made
  if (changed) save(d);
  const installers = Object.keys(d.tokens.crew).sort().map(function (s) {
    const c = d.tokens.crew[s];
    const o = linksFor(baseUrl, c.token); o.name = c.name; o.page = baseUrl + '/cal/' + c.token; return o;
  });
  const company = linksFor(baseUrl, d.tokens.company); company.page = baseUrl + '/c/' + d.tokens.companyShort;
  return { company: company, installers: installers };
}

function linksFor(baseUrl, tok) { const u = baseUrl + '/cal/' + tok + '.ics'; return { https: u, webcal: u.replace(/^https?:/, 'webcal:') }; }

/** Local dates (YYYY-MM-DD) an installer has Oak & Stone jobs on, from today on (for their own page). */
function jobDays(name, nowMs) {
  const out = {}, orders = {};
  const wo = require('./workOrders');
  const evs = eventsFor({ kind: 'installer', name: name }, nowMs, JOB_DAYS_BACK);
  let fin = {}; try { fin = require('./payroll').installerFinished(); } catch (e) { fin = {}; }   // jobs the installer marked "Yes, the job is finished"
  const own = {}; evs.forEach(function (e) { if (e.eventId && (e.eventType === 'INSTALLATION' || e.eventType === 'PAINT')) own[e.eventId] = wo.tokenForEvent(e.eventId); });
  // A job booked as several install events (e.g. day 1 and day 2 entered separately): a day without its own work order
  // uses the work order the office published for another day of the same job (same job, quote, or client).
  function sameJobToken(e) {
    const hit = evs.filter(function (x) {
      return x !== e && x.eventType === 'INSTALLATION' && own[x.eventId] &&
        ((e.jobId && x.jobId === e.jobId) || (e.quoteId && x.quoteId === e.quoteId) || (!e.jobId && !e.quoteId && e.clientId && x.clientId === e.clientId));
    }).sort(function (a, b) { return Math.abs(Date.parse(a.startDateTime) - Date.parse(e.startDateTime)) - Math.abs(Date.parse(b.startDateTime) - Date.parse(e.startDateTime)); })[0];
    return hit ? own[hit.eventId] : '';
  }
  evs.forEach(function (e) {
    const s = Date.parse(e.startDateTime), en = Math.max(s, Date.parse(e.endDateTime) - (e.allDay ? 0 : 60e3));
    const token = e.eventId && e.eventType === 'INSTALLATION' ? (own[e.eventId] || sameJobToken(e)) : (e.eventType === 'PAINT' ? (own[e.eventId] || '') : '');   // a paint job has its own work order   // the work order for this job, once the office has published it
    const done = e.status === 'COMPLETED' || !!fin[e.eventId];   // finished: marked done in the office, or by the installer on the work order
    let d = localDate(s); const last = localDate(en);
    for (let i = 0; i < 62 && d <= last; i++) {
      {   // past days stay on the calendar too (finished jobs show as done)
        const k = d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8);
        out[k] = e.typeLabel || 'Oak & Stone job';
        (orders[k] = orders[k] || []).push({ token: token, label: e.typeLabel || 'Oak & Stone job', client: e.clientName || '', done: done,
          address: e.location || '', start: e.startDateTime, end: e.endDateTime, allDay: !!e.allDay,
          phone: e.sharePhone ? (e.phone || '') : '' });   // the customer's number only when the salesperson shared it
      }
      d = addDay(d);
    }
  });
  return Object.keys(out).sort().map(function (k) {
    const o = orders[k] || [];
    return { date: k, label: out[k], orders: o, done: o.length > 0 && o.every(function (x) { return x.done; }) };
  });
}

/** Make a new link (the old one stops working). which = 'company' or an installer's name. */
function rotate(which) {
  const d = load(); which = str(which);
  if (!which || which === 'company') { d.tokens.company = newToken(); d.tokens.companyShort = newShort(); }
  else {
    const s = slug(which);
    if (!d.tokens.crew[s]) return false;
    d.tokens.crew[s].token = newToken();
  }
  save(d);
  return true;
}

/** An installer was renamed: keep their link (same token) under the new name. */
function renameCrew(oldName, newName) {
  const d = load(); const a = slug(oldName), b = slug(newName);
  if (!a || !b || !d.tokens.crew[a]) return false;
  if (a !== b) { if (!d.tokens.crew[b]) d.tokens.crew[b] = d.tokens.crew[a]; delete d.tokens.crew[a]; }
  d.tokens.crew[b].name = str(newName);
  save(d); return true;
}
/** An installer was deleted: their link stops working. */
function removeCrew(name) {
  const d = load(); const s = slug(name);
  if (!d.tokens.crew[s]) return false;
  delete d.tokens.crew[s]; save(d); return true;
}

/** Short office page code (/c/<code>) -> the office feed token, or null. */
function officeTokenForShort(code) {
  code = str(code).toLowerCase(); if (!SHORT_RE.test(code)) return null;
  const d = load();
  try { return crypto.timingSafeEqual(Buffer.from(code), Buffer.from(String(d.tokens.companyShort))) ? d.tokens.company : null; } catch (e) { return null; }
}

function resolve(token) {
  token = str(token).toLowerCase();
  if (!TOKEN_RE.test(token)) return null;
  const d = load();
  function same(a, b) { try { return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b)); } catch (e) { return false; } }
  if (d.tokens.company && same(token, d.tokens.company)) return { kind: 'company' };
  const keys = Object.keys(d.tokens.crew);
  for (let i = 0; i < keys.length; i++) {
    const c = d.tokens.crew[keys[i]];
    if (c && c.token && same(token, c.token)) return { kind: 'installer', name: c.name };
  }
  return null;
}

// ---------- .ics ----------
function esc(s) { return String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n'); }
function fold(line) {
  // Lines over 75 bytes are folded with CRLF + space; never split a multi-byte character.
  const out = []; let cur = '', bytes = 0, limit = 75;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > limit) { out.push(cur); cur = ' '; bytes = 1; limit = 75; }
    cur += ch; bytes += b;
  }
  out.push(cur);
  return out.join('\r\n');
}
function utc(ms) { return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); }
function localDate(ms) {
  try {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
    return p.replace(/-/g, '');
  } catch (e) { return new Date(ms).toISOString().slice(0, 10).replace(/-/g, ''); }
}
function addDay(yyyymmdd) {
  const t = Date.UTC(+yyyymmdd.slice(0, 4), +yyyymmdd.slice(4, 6) - 1, +yyyymmdd.slice(6, 8)) + 864e5;
  return new Date(t).toISOString().slice(0, 10).replace(/-/g, '');
}

function eventsFor(who, nowMs, daysBack) {
  const lo = (nowMs || Date.now()) - (daysBack || DAYS_BACK) * 864e5, hi = (nowMs || Date.now()) + DAYS_AHEAD * 864e5;
  return allEvents().filter(function (e) {
    if (e.status === 'CANCELLED') return false;
    const s = Date.parse(e.startDateTime); if (s < lo || s > hi) return false;
    if (who.kind === 'installer') return slug(e.crewName) === slug(who.name);
    return true;
  }).sort(function (a, b) { return Date.parse(a.startDateTime) - Date.parse(b.startDateTime); });
}

function build(who, nowMs, baseUrl) {
  const wo = baseUrl ? require('./workOrders') : null;
  const evs = eventsFor(who, nowMs);
  const known = knownCrew().concat(evs.map(function (e) { return e.crewName; }));
  const name = who.kind === 'installer' ? 'Oak & Stone Flooring - ' + crewLabel(who.name, known) : 'Oak & Stone Flooring - All Jobs';
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Oak & Stone Flooring Co.//Liberty OS//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:' + esc(name), 'NAME:' + esc(name), 'X-PUBLISHED-TTL:PT1H', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H'];
  evs.forEach(function (e) {
    const s = Date.parse(e.startDateTime); let en = Date.parse(e.endDateTime);
    const type = e.typeLabel || e.eventType || 'Appointment';
    const who2 = e.clientName || '';
    let summary = type + (who2 ? ' - ' + who2 : '');
    if (who.kind !== 'installer' && e.crewName) summary += ' (' + crewLabel(e.crewName, known) + ')';
    if (e.status === 'COMPLETED') summary = '[Done] ' + summary;
    if (e.status === 'NO_SHOW') summary = '[No show] ' + summary;
    const desc = [];
    if (who2) desc.push('Customer: ' + who2);
    if (e.phone && (who.kind !== 'installer' || e.sharePhone)) desc.push('Phone: ' + e.phone);   // installers only get the customer's number when the salesperson shares it
    if (e.location) desc.push('Address: ' + e.location);
    if (who.kind !== 'installer' && e.assignedTo) desc.push((e.alsoAttending && e.alsoAttending.length ? 'Team: ' : 'Salesperson: ') + [e.assignedTo].concat(e.alsoAttending || []).join(', '));
    if (e.crewName) desc.push('Installer: ' + crewLabel(e.crewName, known));
    if (e.jobNo) desc.push('Job #' + e.jobNo);
    if (e.quoteNo) desc.push('Quote #' + e.quoteNo);
    let woUrl = '';
    if (wo && (e.eventType === 'INSTALLATION' || e.eventType === 'PAINT')) { const t = wo.tokenForEvent(e.eventId); if (t) woUrl = wo.linkFor(baseUrl, t); }
    if (woUrl) desc.push('WORK ORDER (tap to open): ' + woUrl);
    if (e.notes) desc.push('Notes: ' + e.notes);
    L.push('BEGIN:VEVENT', 'UID:' + e.eventId + '@oakandstone.example', 'DTSTAMP:' + utc(Date.parse(e.updatedAt)), 'LAST-MODIFIED:' + utc(Date.parse(e.updatedAt)));
    if (e.allDay) {
      const a = localDate(s); let b = localDate(Math.max(en, s));
      if (b <= a) b = addDay(a); else b = addDay(b);   // DTEND for all-day is the day AFTER the last day
      L.push('DTSTART;VALUE=DATE:' + a, 'DTEND;VALUE=DATE:' + b, 'TRANSP:TRANSPARENT');
    } else {
      if (!(en > s)) en = s + 3600e3;
      L.push('DTSTART:' + utc(s), 'DTEND:' + utc(en));
    }
    L.push('SUMMARY:' + esc(summary));
    if (e.location) L.push('LOCATION:' + esc(e.location));
    if (desc.length) L.push('DESCRIPTION:' + esc(desc.join('\n')));
    if (woUrl) L.push('URL:' + woUrl);
    L.push('STATUS:CONFIRMED', 'END:VEVENT');
  });
  L.push('END:VCALENDAR');
  return L.map(fold).join('\r\n') + '\r\n';
}

module.exports = { officeTokenForShort, crewLabel, links, linksFor, jobDays, rotate, renameCrew, removeCrew, resolve, build, eventsFor, TOKEN_RE, _file: FILE };
