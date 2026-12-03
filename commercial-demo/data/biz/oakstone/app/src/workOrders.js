'use strict';
/**
 * Installer work orders.
 *
 *   App (calendar event -> Work order)  ->  POST /api/workorders/publish   saves the work order, returns a link
 *   Installer taps the link in their    ->  /wo/<token>   (read-only page; open — the unguessable token is the credential,
 *   calendar event (or email later)         like the customer quote link and the calendar feed links)
 *
 * One work order per calendar event: publishing again replaces the content and keeps the same link.
 *
 * What is stored is ONLY what an installer needs: the job, rooms, materials to pick up, extra work, notes and what the
 * job pays. Customer prices, margins, costs and Catalog identifiers are never sent here (the app does not include them
 * and this module only keeps the fields below, coerced to text/numbers).
 *
 * The carpet cut sheet and room layouts are drawn by the app as small pieces of HTML (boxes, lines, text). They are
 * cleaned here before they are stored: only a few harmless tags and style properties survive, so nothing can run.
 *
 * Files: <data root>/work_orders/<token>.json and _index.json (eventId -> token).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');

const DIR = process.env.WORK_ORDER_DIR || path.join(path.dirname(config.ai.dataDir), 'work_orders');
const INDEX_FILE = path.join(DIR, '_index.json');
const SHORT_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
const TOKEN_RE = /^[a-hj-km-np-z2-9]{10}$/;
const MAX_HTML = 300000;

function newToken() { let t = ''; const b = crypto.randomBytes(10); for (let i = 0; i < 10; i++) t += SHORT_CHARS[b[i] % SHORT_CHARS.length]; return t; }
function ensureDir() { try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) { /* best effort */ } }
function readJson(file, dflt) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return dflt; } }
function writeJson(file, obj) { ensureDir(); const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(obj)); fs.renameSync(tmp, file); }
function fileFor(t) { return path.join(DIR, t + '.json'); }

function str(v, max) { return String(v == null ? '' : v).slice(0, max || 300); }
function num(v) { const n = Number(v); return isFinite(n) ? Math.round(n * 100) / 100 : 0; }
function list(v, max) { return Array.isArray(v) ? v.slice(0, max || 60) : []; }

// ---- HTML cleaning for the carpet drawings ----
const TAGS = { div: 1, span: 1, br: 1, b: 1, i: 1, small: 1 };
const STYLE_PROPS = /^(position|left|right|top|bottom|width|height|min-width|min-height|max-width|max-height|margin|margin-left|margin-right|margin-top|margin-bottom|padding|padding-left|padding-right|padding-top|padding-bottom|border|border-left|border-right|border-top|border-bottom|border-radius|border-left-color|border-top-color|border-right-color|border-bottom-color|border-left-width|border-top-width|border-right-width|border-bottom-width|border-left-style|border-top-style|border-right-style|border-bottom-style|background|background-color|color|font-size|font-weight|text-align|text-shadow|display|vertical-align|box-sizing|overflow|line-height|flex-wrap|align-items|opacity)$/;
function cleanStyle(s) {
  return String(s || '').split(';').map(function (d) {
    const i = d.indexOf(':'); if (i < 0) return '';
    const k = d.slice(0, i).trim().toLowerCase(), v = d.slice(i + 1).trim();
    if (!STYLE_PROPS.test(k)) return '';
    if (/url\s*\(|expression|javascript|@import|<|>|\\/i.test(v)) return '';
    return k + ':' + v.replace(/"/g, "'");
  }).filter(Boolean).join(';');
}
function escText(s) { return String(s).replace(/&(?!(amp|lt|gt|quot|#\d+);)/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function cleanHtml(html) {
  html = String(html == null ? '' : html).slice(0, MAX_HTML);
  let out = '', pos = 0;
  const re = /<\/?([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let m;
  while ((m = re.exec(html))) {
    out += escText(html.slice(pos, m.index));
    pos = m.index + m[0].length;
    const name = m[1].toLowerCase();
    if (!TAGS[name]) continue;
    if (m[0].charAt(1) === '/') { out += '</' + name + '>'; continue; }
    let attrs = '';
    const ar = /([a-zA-Z-]+)\s*=\s*("([^"]*)"|'([^']*)')/g; let a;
    while ((a = ar.exec(m[2]))) {
      const an = a[1].toLowerCase(), av = a[3] != null ? a[3] : a[4];
      if (an === 'style') { const cs = cleanStyle(av); if (cs) attrs += ' style="' + cs + '"'; }
      else if (an === 'class' && /^[\w -]{1,40}$/.test(av)) attrs += ' class="' + av + '"';
      else if (an === 'title') attrs += ' title="' + escText(av).replace(/"/g, '&quot;').slice(0, 120) + '"';
    }
    out += '<' + name + attrs + (name === 'br' ? '/' : '') + '>';
  }
  out += escText(html.slice(pos));
  return out;
}

function cleanFeatures(f) {
  const out = {};
  if (f && typeof f === 'object') Object.keys(f).slice(0, 60).forEach(function (k) { const n = Number(f[k]); if (/^[a-z_.]{1,40}$/.test(k) && isFinite(n) && n > 0) out[k] = Math.round(n * 100) / 100; });
  return out;
}

/** Keep only the fields the page uses; coerce everything. */
function sanitize(d) {
  d = d || {};
  const job = d.job || {};
  const pay = d.pay || {};
  const carpet = d.carpet || null;
  return {
    v: 1,
    manual: !!d.manual,   // typed in by hand (a job sold before the app, or one with no saved quote)
    kind: d.kind === 'paint' ? 'paint' : '',   // 'paint': a caulk & paint job (its own work order, no materials to pull)
    builtAt: str(d.builtAt, 40),
    quoteNo: str(d.quoteNo, 40),
    optionName: str(d.optionName, 80),
    job: {
      client: str(job.client, 120), sharePhone: job.sharePhone === true, phone: job.sharePhone === true ? str(job.phone, 40) : '',   // the customer's number only goes to the installer when the salesperson shares it
      address: str(job.address, 300),   // the job-site address (this used to sit inside the comment above, so it was never saved)
      start: str(job.start, 40), end: str(job.end, 40), allDay: !!job.allDay,
      installer: str(job.installer, 80), jobNo: str(job.jobNo, 40), quoteNo: str(job.quoteNo, 40),
      salesperson: str(job.salesperson, 80), notes: str(job.notes, 2000),
    },
    pay: {
      total: num(pay.total), overridden: !!pay.overridden,
      lines: list(pay.lines, 40).map(function (l) { return { label: str(l && l.label, 160), amount: num(l && l.amount) }; }),
      note: str(pay.note, 300),
    },
    materials: list(d.materials, 80).map(function (m) {
      return { group: str(m && m.group, 60), label: str(m && m.label, 200), detail: str(m && m.detail, 200), qty: str(m && m.qty, 60), unit: str(m && m.unit, 30) };
    }),
    rooms: list(d.rooms, 60).map(function (r) {
      r = r || {};
      return {
        name: str(r.name, 80), dims: str(r.dims, 60), sf: str(r.sf, 30), sy: str(r.sy, 30), flooring: str(r.flooring, 200),
        install: str(r.install, 80), removal: str(r.removal, 120), furniture: str(r.furniture, 80), appliances: str(r.appliances, 80),
        subfloor: str(r.subfloor, 80), existing: str(r.existing, 200),
        notes: str(r.notes, 1500), trims: list(r.trims, 20).map(function (t) { return str(t, 160); }),
        conditions: list(r.conditions, 20).map(function (t) { return str(t, 200); }),
      };
    }),
    stairs: list(d.stairs, 10).map(function (s) { return { type: str(s && s.type, 80), steps: num(s && s.steps), detail: str(s && s.detail, 300) }; }),
    other: list(d.other, 30).map(function (t) { return str(t, 240); }),
    notes: str(d.notes, 3000),
    // what the job is made of, as numbers (square feet installed per flooring type, feet removed per kind, stairs, furniture ...):
    // kept with the job's hours so Oak & Stone can learn how long installs take (src/jobTimes.js). Never shown to the installer.
    features: cleanFeatures(d.features),
    carpet: carpet ? {
      summary: list(carpet.summary, 12).map(function (t) { return str(t, 160); }),
      cutHtml: cleanHtml(carpet.cutHtml),
      layoutHtml: cleanHtml(carpet.layoutHtml),
    } : null,
  };
}

/** Save (or replace) the work order of one calendar event. Returns { token, updatedAt }. */
function publish(body) {
  body = body || {};
  const eventId = str(body.eventId, 80).trim();
  if (!eventId) { const e = new Error('eventId is required'); e.status = 400; throw e; }
  if (!body.data || typeof body.data !== 'object') { const e = new Error('data is required'); e.status = 400; throw e; }
  const idx = readJson(INDEX_FILE, {});
  let token = idx[eventId];
  if (!token || !TOKEN_RE.test(token)) { token = newToken(); idx[eventId] = token; writeJson(INDEX_FILE, idx); }
  const rec = { token: token, eventId: eventId, updatedAt: new Date().toISOString(), data: sanitize(body.data) };
  writeJson(fileFor(token), rec);
  return { token: token, updatedAt: rec.updatedAt };
}

function load(token) {
  token = str(token, 20).toLowerCase();
  if (!TOKEN_RE.test(token)) return null;
  const rec = readJson(fileFor(token), null);
  // work orders saved before the phone was opt-in: never hand the number out unless it was shared on purpose
  if (rec && rec.data && rec.data.job && rec.data.job.sharePhone !== true) rec.data.job.phone = '';
  // who sold the job: work orders built before it was always filled in (or with no salesperson on the quote) look it up now
  if (rec && rec.data && rec.data.job && !str(rec.data.job.salesperson).trim()) { const s = sellerForEvent(rec.eventId); if (s) rec.data.job.salesperson = s; }
  return rec;
}
/** The salesperson who sold the job behind a calendar event: the quote's salesperson, else the job's, else the client's, else who made the quote. */
function sellerForEvent(eventId) {
  try {
    const sync = require('./data/syncStore');
    const ev = sync.liveRecords('events').filter(function (e) { return e && e.eventId === eventId; })[0];
    if (!ev) return '';
    const job = ev.jobId ? sync.liveRecords('jobs').filter(function (j) { return j && j.jobId === ev.jobId; })[0] : null;
    const qid = ev.quoteId || (job && job.sourceQuoteId) || '';
    const q = qid ? sync.liveRecords('quotes').filter(function (x) { return x && x.quoteId === qid; })[0] : null;
    const cid = ev.clientId || (job && job.clientId) || (q && q.clientId) || '';
    const c = cid ? sync.liveRecords('clients').filter(function (x) { return x && x.clientId === cid; })[0] : null;
    return str((q && q.salesperson) || (job && job.salesperson) || (c && c.assignedSalesperson) || (q && q.createdBy), 80).trim();
  } catch (e) { return ''; }
}
function tokenForEvent(eventId) {
  const t = readJson(INDEX_FILE, {})[str(eventId, 80)];
  return (t && TOKEN_RE.test(t)) ? t : '';
}
function linkFor(baseUrl, token) { return String(baseUrl || '').replace(/\/+$/, '') + '/wo/' + token; }

module.exports = { sellerForEvent, publish, load, tokenForEvent, linkFor, sanitize, cleanHtml, TOKEN_RE, _dir: DIR };
