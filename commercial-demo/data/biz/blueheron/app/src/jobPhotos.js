'use strict';
/**
 * Job photos: pictures an installer takes on a job (before they start, while they work, when they finish).
 *
 * Files:  <dir>/index.json   { jobs: { "<work order token>": [ photo ] } }
 *         <dir>/files/<id>        the picture (JPEG, shrunk on the phone before it is sent)
 *         <dir>/files/<id>.t      a small preview
 *
 *   photo = { id, name, by, uploadedAt, takenAt, takenSrc: 'exif'|'file'|'upload', gps: {lat,lon}|null, w, h, hash,
 *             room, kind: 'before'|'progress'|'after'|'', kindSrc: 'auto'|'installer', pair: <id of its other half>|'', pairConf }
 *
 * WHICH IS WHICH ("before", "progress", "after") is worked out from the photo's own details, not from anything the installer
 * has to pick: the time the picture was taken (from the phone's EXIF data) compared with when the installer tapped
 * "I've arrived" and "I'm leaving".
 *     taken in the first BEFORE_MIN minutes after arriving (or earlier)          -> before
 *     taken in the last AFTER_MIN minutes before the job was finished (or later) -> after
 *     in between                                                                 -> progress
 *   With no arrive/finish taps to go by, the photos are sorted by time: the first fifth are "before", the last fifth "after".
 * An installer can change a label; that choice is kept (kindSrc 'installer') and never overwritten.
 *
 * PAIRING a before with its after: each picture arrives with a 64-bit "look" fingerprint (a tiny grayscale gradient hash,
 * computed on the phone) so two pictures of the same spot from about the same place look alike. Befores and afters are
 * matched one-to-one, best match first, using how alike they look, the room if one was named, the way the phone was held,
 * the GPS position if both have it, and the order they were taken in. A weak match is marked low-confidence.
 *
 * The id is 24 random hex characters; /jobphoto/<id> (open, unguessable) shows the picture. The job link token is the credential
 * for adding photos, like the work order itself.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./ai/store');
const jobTimes = require('./jobTimes');

const DIR = process.env.JOB_PHOTOS_DIR || path.join(path.dirname(config.ai.dataDir), 'job_photos');
const INDEX = path.join(DIR, 'index.json');
const FILES = path.join(DIR, 'files');
const MAX_BYTES = 6 * 1024 * 1024, MAX_THUMB = 300 * 1024, MAX_PER_JOB = 120;
const ID_RE = /^[a-f0-9]{24}$/;
const BEFORE_MIN = 30, AFTER_MIN = 60;
const KINDS = ['before', 'progress', 'after'];

function str(v, max) { return (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function fail(code, friendly, status) { const e = new Error(code); e.bad = true; e.code = code; e.friendly = friendly; e.status = status || 400; return e; }
function load() { const d = store.readJSON(INDEX, null) || {}; return { jobs: (d.jobs && typeof d.jobs === 'object') ? d.jobs : {} }; }
function save(d) { try { fs.mkdirSync(FILES, { recursive: true }); } catch (e) { /* ignore */ } store.writeJSON(INDEX, d); }
function sniff(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf.slice(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return '';
}
function fromDataUrl(s) {
  const m = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(s || ''));
  return m ? Buffer.from(m[1].replace(/\s+/g, ''), 'base64') : null;
}
function isoOrNull(v) { const t = Date.parse(v); return isFinite(t) ? new Date(t).toISOString() : null; }
function num(v) { const n = Number(v); return isFinite(n) ? n : null; }

function pub(p) {
  return { id: p.id, name: p.name, by: p.by || '', uploadedAt: p.uploadedAt, takenAt: p.takenAt, takenSrc: p.takenSrc, room: p.room || '', kind: p.kind || '', kindSrc: p.kindSrc || 'auto',
    pair: p.pair || '', pairConf: p.pairConf || '', w: p.w || 0, h: p.h || 0 };
}

// ---------------------------------------------------------------- before / progress / after
/** The job's arrive and finish moments, from the time record. */
function clockOf(token) {
  let v = null; try { v = jobTimes.state(token); } catch (e) { v = null; }
  const ins = (v && v.sessions || []).filter(function (s) { return !s.abandoned; }).map(function (s) { return Date.parse(s.in); }).filter(isFinite).sort(function (a, b) { return a - b; });
  const done = (v && v.complete && v.completedAt) ? Date.parse(v.completedAt) : NaN;
  return { arrived: ins.length ? ins[0] : NaN, finished: isFinite(done) ? done : NaN };
}
function classify(photos, clock) {
  const todo = photos.filter(function (p) { return p.kindSrc !== 'installer'; });
  const times = photos.map(function (p) { return Date.parse(p.takenAt); }).filter(isFinite).sort(function (a, b) { return a - b; });
  const span = times.length ? times[times.length - 1] - times[0] : 0;
  todo.forEach(function (p) {
    const t = Date.parse(p.takenAt);
    if (!isFinite(t)) { p.kind = ''; return; }
    if (isFinite(clock.arrived)) {
      if (t <= clock.arrived + BEFORE_MIN * 60e3) p.kind = 'before';
      else if (isFinite(clock.finished) && t >= clock.finished - AFTER_MIN * 60e3) p.kind = 'after';
      else p.kind = 'progress';
    } else if (photos.length >= 2 && span >= 15 * 60e3) {
      const rel = (t - times[0]) / span;
      p.kind = rel < 0.2 ? 'before' : (rel > 0.8 ? 'after' : 'progress');
    } else p.kind = '';   // nothing to go on yet
    p.kindSrc = 'auto';
  });
}
function hamming(a, b) {
  if (!/^[0-9a-f]{16}$/.test(a || '') || !/^[0-9a-f]{16}$/.test(b || '')) return null;
  let d = 0;
  for (let i = 0; i < 16; i += 4) {
    let x = (parseInt(a.slice(i, i + 4), 16) ^ parseInt(b.slice(i, i + 4), 16));
    while (x) { d += x & 1; x >>= 1; }
  }
  return d;
}
function distM(a, b) {
  if (!a || !b) return null;
  const R = 6371000, rad = Math.PI / 180, dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
/** How well a before and an after go together: { score, conf }. */
function match(b, a, rb, ra, nb, na) {
  const ham = hamming(b.hash, a.hash);
  const sim = ham == null ? 0.5 : 1 - ham / 64;
  let score = 0.6 * sim;
  let roomHit = false;
  if (b.room && a.room) { if (b.room.toLowerCase() === a.room.toLowerCase()) { score += 0.25; roomHit = true; } else score -= 0.5; }
  if (b.w && b.h && a.w && a.h) score += ((b.w >= b.h) === (a.w >= a.h)) ? 0.05 : -0.05;
  const dm = distM(b.gps, a.gps);
  if (dm != null) score += dm < 15 ? 0.1 : (dm > 60 ? -0.1 : 0);
  score += 0.1 * (1 - Math.abs(rb / Math.max(1, nb) - ra / Math.max(1, na)));
  const conf = (sim >= 0.75 || (roomHit && sim >= 0.6)) ? 'high' : (sim >= 0.62 || roomHit ? 'medium' : 'low');
  return { score: score, conf: conf };
}
function pairUp(photos) {
  photos.forEach(function (p) { p.pair = ''; p.pairConf = ''; });
  const bs = photos.filter(function (p) { return p.kind === 'before'; }).sort(byTime);
  const as = photos.filter(function (p) { return p.kind === 'after'; }).sort(byTime);
  if (!bs.length || !as.length) return;
  const cand = [];
  bs.forEach(function (b, i) { as.forEach(function (a, j) { const m = match(b, a, i, j, bs.length, as.length); cand.push({ b: b, a: a, score: m.score, conf: m.conf }); }); });
  cand.sort(function (x, y) { return y.score - x.score; });
  const usedB = {}, usedA = {};
  cand.forEach(function (c) {
    if (usedB[c.b.id] || usedA[c.a.id]) return;
    if (c.score < 0.42) return;
    usedB[c.b.id] = usedA[c.a.id] = 1;
    c.b.pair = c.a.id; c.a.pair = c.b.id; c.b.pairConf = c.a.pairConf = c.conf;
  });
}
function byTime(a, b) { return Date.parse(a.takenAt) - Date.parse(b.takenAt); }
function sort(photos) {
  const clock = clockOf(photos._token);
  classify(photos, clock);
  pairUp(photos);
}
function resort(d, token) {
  const arr = d.jobs[token] || []; arr._token = token;
  sort(arr); delete arr._token;
}

// ---------------------------------------------------------------- the installer's actions
function list(token) {
  const d = load(); const arr = d.jobs[token] || [];
  return arr.map(pub).sort(function (a, b) { return Date.parse(a.takenAt) - Date.parse(b.takenAt); });
}
/** The sheet of pairs: [{ before, after, conf }], plus the rest by kind. */
function grouped(token) {
  const all = list(token), byId = {}; all.forEach(function (p) { byId[p.id] = p; });
  const pairs = [], seen = {};
  all.forEach(function (p) {
    if (p.kind !== 'before' || !p.pair || !byId[p.pair] || seen[p.id]) return;
    seen[p.id] = seen[p.pair] = 1; pairs.push({ before: p, after: byId[p.pair], conf: p.pairConf });
  });
  const rest = all.filter(function (p) { return !seen[p.id]; });
  return {
    pairs: pairs,
    before: rest.filter(function (p) { return p.kind === 'before'; }),
    progress: rest.filter(function (p) { return p.kind === 'progress'; }),
    after: rest.filter(function (p) { return p.kind === 'after'; }),
    unsorted: rest.filter(function (p) { return !p.kind; }),
    total: all.length,
  };
}
function add(token, meta, by) {
  meta = meta || {};
  const buf = fromDataUrl(meta.data);
  if (!buf || !buf.length) throw fail('empty', 'The photo didn’t come through. Try again.');
  if (buf.length > MAX_BYTES) throw fail('too_big', 'That photo is too large (6 MB max).', 413);
  if (!sniff(buf)) throw fail('bad_type', 'Add a photo (JPG or PNG).');
  let tb = fromDataUrl(meta.thumb); if (tb && (tb.length > MAX_THUMB || !sniff(tb))) tb = null;
  const d = load(); const arr = d.jobs[token] = d.jobs[token] || [];
  if (arr.length >= MAX_PER_JOB) throw fail('too_many', 'This job has the most photos allowed.');
  const id = crypto.randomBytes(12).toString('hex');
  try { fs.mkdirSync(FILES, { recursive: true }); } catch (e) { /* ignore */ }
  fs.writeFileSync(path.join(FILES, id), buf);
  if (tb) fs.writeFileSync(path.join(FILES, id + '.t'), tb);
  const uploaded = new Date().toISOString();
  let takenAt = isoOrNull(meta.takenAt), src = ['exif', 'file'].indexOf(meta.takenSrc) >= 0 ? meta.takenSrc : 'file';
  const nowMs = Date.now();
  if (!takenAt || Date.parse(takenAt) > nowMs + 3600e3 || Date.parse(takenAt) < nowMs - 400 * 864e5) { takenAt = uploaded; src = 'upload'; }   // no believable date on the picture
  const gps = (meta.gps && num(meta.gps.lat) != null && num(meta.gps.lon) != null && Math.abs(meta.gps.lat) <= 90 && Math.abs(meta.gps.lon) <= 180) ? { lat: Number(meta.gps.lat), lon: Number(meta.gps.lon) } : null;
  const kind = KINDS.indexOf(meta.kind) >= 0 ? meta.kind : '';
  const rec = { id: id, name: str(meta.name, 120) || 'Photo', by: str(by, 60), uploadedAt: uploaded, takenAt: takenAt, takenSrc: src, gps: gps,
    w: Math.max(0, Math.min(20000, Math.round(num(meta.w) || 0))), h: Math.max(0, Math.min(20000, Math.round(num(meta.h) || 0))),
    hash: /^[0-9a-f]{16}$/.test(String(meta.hash || '')) ? String(meta.hash) : '', room: str(meta.room, 60), kind: kind, kindSrc: kind ? 'installer' : 'auto', pair: '', pairConf: '' };
  arr.push(rec);
  resort(d, token); save(d);
  return pub(rec);
}
/** Change a label by hand (before / progress / after, or '' to let the app decide again) and/or the room. */
function update(token, id, body) {
  body = body || {};
  const d = load(); const arr = d.jobs[token] || []; const p = arr.filter(function (x) { return x.id === str(id, 40); })[0];
  if (!p) return null;
  if (body.kind !== undefined) {
    if (KINDS.indexOf(body.kind) >= 0) { p.kind = body.kind; p.kindSrc = 'installer'; }
    else { p.kindSrc = 'auto'; }
  }
  if (body.room !== undefined) p.room = str(body.room, 60);
  resort(d, token); save(d);
  return pub(p);
}
function remove(token, id) {
  const d = load(); id = str(id, 40);
  const arr = d.jobs[token] || [], keep = arr.filter(function (x) { return x.id !== id; });
  if (keep.length === arr.length) return false;
  d.jobs[token] = keep; resort(d, token); save(d);
  try { fs.unlinkSync(path.join(FILES, id)); } catch (e) { /* already gone */ }
  try { fs.unlinkSync(path.join(FILES, id + '.t')); } catch (e) { /* none */ }
  return true;
}
/** The arrive / leave taps changed: label the job's photos again (hand-set labels are left alone). */
function relabel(token) {
  const d = load(); if (!(d.jobs[token] || []).length) return 0;
  resort(d, token); save(d); return d.jobs[token].length;
}
function open(id, thumb) {
  id = String(id || ''); if (!ID_RE.test(id)) return null;
  let file = path.join(FILES, id), mime = 'image/jpeg';
  if (thumb && fs.existsSync(file + '.t')) file += '.t';
  else {
    const d = load(); let rec = null;
    Object.keys(d.jobs).forEach(function (k) { (d.jobs[k] || []).forEach(function (p) { if (p.id === id) rec = p; }); });
    if (!rec) return null;
  }
  try { return { buffer: fs.readFileSync(file), mime: mime }; } catch (e) { return null; }
}

module.exports = { list, grouped, add, update, remove, relabel, open, hamming, classify, pairUp, match, sniff, ID_RE, KINDS, BEFORE_MIN, AFTER_MIN, _dir: DIR };
