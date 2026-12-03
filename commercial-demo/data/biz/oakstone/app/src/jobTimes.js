'use strict';
/**
 * Install time tracking: when an installer gets to a job and when they leave, kept so Oak & Stone can learn how long
 * installs really take and tell a customer how long a new job will run.
 *
 * Files: <data root>/job_times/index.json   { jobs: { "<work order token>": record } }
 *
 * record = { token, eventId, installer, client, quoteNo,
 *            sessions: [ { in: ISO, out: ISO|null, crew: 1..8, by: 'installer'|'office', abandoned?: true } ],
 *            complete: boolean, completedAt: ISO|'' ,
 *            features: { "inst.lvt": 420, "rem.carpet": 420, ... } | null,   <- what the job was (from the work order, when the job was finished)
 *            excluded: boolean,                                               <- the office left it out of the estimates
 *            createdAt, updatedAt }
 *
 * One work order = one job. A job can take several visits (sessions). "Hours" are labor-hours: each visit's time on
 * site times the number of people who were working it.
 *
 * THE ESTIMATE
 *   Every finished, timed job becomes one row: its labor-hours and what the job was (feature quantities). The hours of
 *   a new job are worked out as  sum( rate_k x quantity_k )  where the rates (hours per square foot of LVP, per square
 *   foot of carpet removed, per step of stairs, ...) are learned from the finished jobs (non-negative least squares).
 *   Until there is enough to stand behind, estimate() says so instead of guessing:
 *     - at least MIN_JOBS finished jobs overall, and
 *     - every kind of work on the new job (each feature) has been seen on at least MIN_SUPPORT finished jobs.
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const store = require('./ai/store');
const workOrders = require('./workOrders');

const DIR = process.env.JOB_TIMES_DIR || path.join(path.dirname(config.ai.dataDir), 'job_times');
const FILE = path.join(DIR, 'index.json');

const MIN_JOBS = Number(process.env.JOBTIME_MIN_JOBS || 8);        // finished jobs before any estimate is given
const MIN_SUPPORT = Number(process.env.JOBTIME_MIN_SUPPORT || 3);  // finished jobs that must include each kind of work on the new job
const STALE_MS = 16 * 3600e3;                                      // a visit still "open" after this long was forgotten
const MIN_HOURS = 0.25, MAX_HOURS = 120;                           // a finished job outside this is not believable
const WORKDAY = 8;                                                 // hours in a working day, for "about N days"
const MAX_CREW = 8;

const FEATURE_LABELS = {
  job: 'Setting up and wrapping up each job',
  room: 'Rooms',
  stairs: 'Stairs (per step)',
  furn: 'Moving furniture',
  appl: 'Moving appliances',
};
const FTYPE_LABELS = {
  carpet: 'carpet', comm_carpet: 'commercial carpet tile', lvt: 'LVP / LVT', lvt_tile: 'LVT tile', laminate: 'laminate', pre_wood: 'prefinished hardwood',
  eng_wood: 'engineered wood', site_wood: 'site-finished hardwood', refinish: 'refinishing', tile: 'tile', runrug: 'rugs & runners',
};
const REM_LABELS = { carpet: 'carpet', gluecarpet: 'glue-down carpet', wood: 'hardwood', resilient: 'LVP / laminate / vinyl', tile: 'tile', other: 'other flooring' };

function label(key) {
  if (FEATURE_LABELS[key]) return FEATURE_LABELS[key];
  let m = /^inst\.(.+)$/.exec(key); if (m) return 'Installing ' + (FTYPE_LABELS[m[1]] || m[1]);
  m = /^rem\.(.+)$/.exec(key); if (m) return 'Removing ' + (REM_LABELS[m[1]] || m[1]);
  return key;
}

// ---------------------------------------------------------------- storage
function ensureDir() { try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) { /* ignore */ } }
function load() { const d = store.readJSON(FILE, null) || {}; return { jobs: (d.jobs && typeof d.jobs === 'object') ? d.jobs : {} }; }
function save(d) { ensureDir(); store.writeJSON(FILE, d); }
function nowISO() { return new Date().toISOString(); }
function str(v, max) { return (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function fail(code, friendly, status) { const e = new Error(code); e.bad = true; e.code = code; e.friendly = friendly; e.status = status || 400; return e; }
function crewOf(v) { const n = Math.round(Number(v)); return (isFinite(n) && n >= 1) ? Math.min(MAX_CREW, n) : 1; }
function isoOrNull(v) { const t = Date.parse(v); return isFinite(t) ? new Date(t).toISOString() : null; }

/** The work order a token belongs to (or an error). */
function workOrder(token) {
  const rec = workOrders.load(token);
  if (!rec) throw fail('no_job', 'This job link isn’t valid. Ask the office for a new one.', 404);
  return rec;
}
function recordFor(d, token, wo) {
  let r = d.jobs[token];
  if (!r) {
    const j = (wo && wo.data && wo.data.job) || {};
    r = d.jobs[token] = { token: token, eventId: (wo && wo.eventId) || '', installer: str(j.installer, 80), client: str(j.client, 120), quoteNo: str((wo && wo.data && wo.data.quoteNo) || j.quoteNo, 40),
      sessions: [], complete: false, completedAt: '', features: null, excluded: false, createdAt: nowISO(), updatedAt: nowISO() };
  }
  return r;
}

// ---------------------------------------------------------------- hours
function sessionMs(s, now) {
  if (!s || s.abandoned) return 0;
  const a = Date.parse(s.in), b = s.out ? Date.parse(s.out) : NaN;
  if (!isFinite(a)) return 0;
  if (!isFinite(b)) return 0;                      // still open: not counted until they leave
  return Math.max(0, b - a);
}
function openSession(r) { for (let i = r.sessions.length - 1; i >= 0; i--) { const s = r.sessions[i]; if (!s.out && !s.abandoned) return s; } return null; }
/** Labor-hours (time on site x people) of the finished visits, and plain hours on site. */
function totals(r) {
  let ms = 0, lms = 0;
  r.sessions.forEach(function (s) { const m = sessionMs(s); ms += m; lms += m * crewOf(s.crew); });
  return { siteHours: Math.round(ms / 36e5 * 100) / 100, laborHours: Math.round(lms / 36e5 * 100) / 100 };
}
function view(r) {
  const t = totals(r), open = openSession(r);
  const stale = !!(open && Date.now() - Date.parse(open.in) > STALE_MS);
  const hasAbandoned = r.sessions.some(function (s) { return s.abandoned; });
  return {
    token: r.token, eventId: r.eventId, installer: r.installer, client: r.client, quoteNo: r.quoteNo,
    sessions: r.sessions.map(function (s) { return { in: s.in, out: s.out || null, crew: crewOf(s.crew), by: s.by || 'installer', abandoned: !!s.abandoned }; }),
    onSite: !!open && !stale, openSince: open ? open.in : null, stale: stale, needsReview: stale || hasAbandoned,
    complete: !!r.complete, completedAt: r.completedAt || '', excluded: !!r.excluded,
    siteHours: t.siteHours, laborHours: t.laborHours, hasFeatures: !!r.features, counted: counts(r),
  };
}
function counts(r) {
  if (!r.complete || r.excluded || !r.features) return false;
  if (r.sessions.some(function (s) { return s.abandoned; }) || openSession(r)) return false;
  const h = totals(r).laborHours;
  return h >= MIN_HOURS && h <= MAX_HOURS;
}

// ---------------------------------------------------------------- the installer's buttons
function state(token) {
  const wo = workOrder(token);
  const r = load().jobs[token];
  return r ? view(r) : view({ token: token, eventId: wo.eventId || '', installer: str(wo.data && wo.data.job && wo.data.job.installer, 80), client: '', quoteNo: '', sessions: [], complete: false, features: null });
}
/** "I've arrived." crew = how many people are working the job. */
function arrive(token, opts) {
  opts = opts || {};
  const wo = workOrder(token); const d = load(); const r = recordFor(d, token, wo);
  const open = openSession(r);
  if (open) {
    if (Date.now() - Date.parse(open.in) <= STALE_MS) { save(d); return view(r); }   // already on site: tapping twice does nothing
    open.abandoned = true;                                                          // a forgotten visit: kept for the office to fix, left out of the numbers
  }
  r.sessions.push({ in: nowISO(), out: null, crew: crewOf(opts.crew), by: 'installer' });
  r.complete = false; r.completedAt = '';
  r.updatedAt = nowISO(); save(d);
  return view(r);
}
/** "I'm leaving." done = the job is finished (otherwise they are coming back). */
function leave(token, opts) {
  opts = opts || {};
  const wo = workOrder(token); const d = load(); const r = recordFor(d, token, wo);
  const open = openSession(r);
  if (!open) throw fail('not_on_site', 'You haven’t tapped “I’ve arrived” yet.');
  if (Date.now() - Date.parse(open.in) > STALE_MS) { open.abandoned = true; r.updatedAt = nowISO(); save(d); throw fail('stale', 'That visit was left open too long, so the office will fix the times. Tap “I’ve arrived” to start again.'); }
  open.out = nowISO();
  if (opts.done === true) {
    r.complete = true; r.completedAt = open.out;
    r.features = featuresOf(wo) || r.features;   // what the job was, kept with its hours
    r.installer = str(wo.data && wo.data.job && wo.data.job.installer, 80) || r.installer;
  }
  r.updatedAt = nowISO(); save(d);
  return view(r);
}
/** The job was marked finished by mistake. */
function reopen(token) {
  const wo = workOrder(token); const d = load(); const r = recordFor(d, token, wo);
  r.complete = false; r.completedAt = ''; r.updatedAt = nowISO(); save(d);
  return view(r);
}

function featuresOf(wo) {
  const f = wo && wo.data && wo.data.features;
  if (!f || typeof f !== 'object') return null;
  const out = {};
  Object.keys(f).forEach(function (k) { const n = Number(f[k]); if (/^[a-z_.]{1,40}$/.test(k) && isFinite(n) && n > 0) out[k] = Math.round(n * 100) / 100; });
  return Object.keys(out).length ? out : null;
}

// ---------------------------------------------------------------- the office
/** Fix a job's record: sessions (in / out / crew), finished or not, left out of the estimates or not. */
function edit(token, body) {
  const wo = workOrder(token); const d = load(); const r = recordFor(d, token, wo);
  body = body || {};
  if (Array.isArray(body.sessions)) {
    const out = [];
    body.sessions.slice(0, 40).forEach(function (s) {
      const a = isoOrNull(s && s.in); if (!a) return;
      const b = (s && s.out) ? isoOrNull(s.out) : null;
      if (b && Date.parse(b) < Date.parse(a)) throw fail('bad_times', 'A visit can’t end before it starts.');
      out.push({ in: a, out: b, crew: crewOf(s && s.crew), by: 'office' });
    });
    r.sessions = out;
  }
  if (body.complete !== undefined) r.complete = !!body.complete;
  if (r.complete) {   // finished = at the moment the last visit ended
    const outs = r.sessions.filter(function (s) { return s.out && !s.abandoned; }).map(function (s) { return Date.parse(s.out); }).filter(isFinite);
    r.completedAt = outs.length ? new Date(Math.max.apply(null, outs)).toISOString() : (r.completedAt || nowISO());
    if (!r.features) r.features = featuresOf(wo);
  } else r.completedAt = '';
  if (body.excluded !== undefined) r.excluded = !!body.excluded;
  r.updatedAt = nowISO(); save(d);
  return view(r);
}
function forEvent(eventId) {
  const token = workOrders.tokenForEvent(eventId);
  return token ? { token: token, job: state(token) } : null;
}
/** Everything timed, newest first, for the "how many jobs is this based on" list. */
function list() {
  const d = load();
  return Object.keys(d.jobs).map(function (k) { return view(d.jobs[k]); })
    .filter(function (v) { return v.sessions.length; })
    .sort(function (a, b) { return (b.sessions[b.sessions.length - 1].in || '') < (a.sessions[a.sessions.length - 1].in || '') ? -1 : 1; });
}

// ---------------------------------------------------------------- the estimate
/** Rows of the data set: finished, believable jobs. */
function dataset() {
  const d = load(), rows = [];
  Object.keys(d.jobs).forEach(function (k) {
    const r = d.jobs[k]; if (!counts(r)) return;
    const x = Object.assign({ job: 1 }, r.features);
    rows.push({ token: k, y: totals(r).laborHours, x: x });
  });
  return rows;
}
/** Non-negative least squares by cyclic coordinate descent (tiny, no libraries). rows: [{x:{key:qty}, y}] -> { key: rate } */
function fit(rows, keys) {
  const n = rows.length, p = keys.length;
  const A = rows.map(function (r) { return keys.map(function (k) { return Number(r.x[k]) || 0; }); });
  const y = rows.map(function (r) { return r.y; });
  const scale = keys.map(function (k, j) { let m = 0; for (let i = 0; i < n; i++) m = Math.max(m, A[i][j]); return m > 0 ? m : 1; });
  const B = A.map(function (row) { return row.map(function (v, j) { return v / scale[j]; }); });   // columns scaled to 0..1 so one pass of updates converges evenly
  const w = new Array(p).fill(0), res = y.slice();
  const colSq = keys.map(function (k, j) { let s = 0; for (let i = 0; i < n; i++) s += B[i][j] * B[i][j]; return s + 1e-9; });
  for (let it = 0; it < 4000; it++) {
    let moved = 0;
    for (let j = 0; j < p; j++) {
      let g = 0; for (let i = 0; i < n; i++) g += B[i][j] * res[i];
      const nw = Math.max(0, w[j] + g / colSq[j]);
      const dlt = nw - w[j];
      if (dlt !== 0) { for (let i = 0; i < n; i++) res[i] -= dlt * B[i][j]; w[j] = nw; moved = Math.max(moved, Math.abs(dlt)); }
    }
    if (moved < 1e-10) break;
  }
  const rate = {}; keys.forEach(function (k, j) { rate[k] = w[j] / scale[j]; });
  return rate;
}
function predict(rate, x) { let s = 0; Object.keys(x).forEach(function (k) { s += (rate[k] || 0) * (Number(x[k]) || 0); }); return s; }

function cleanFeatures(f) {
  const out = {};
  if (f && typeof f === 'object') Object.keys(f).forEach(function (k) { const n = Number(f[k]); if (/^[a-z_.]{1,40}$/.test(k) && isFinite(n) && n > 0) out[k] = Math.round(n * 100) / 100; });
  return out;
}
/**
 * Estimated labor-hours for a job described by features. Never guesses: returns { ok:false, ... } until there is enough data.
 * Result when ok: { ok:true, hours, low, high, days1, days2, jobs, parts:[{label,hours}] }
 */
function estimate(features) {
  const f = cleanFeatures(features);
  const keys0 = Object.keys(f).filter(function (k) { return k !== 'job'; });
  const rows = dataset();
  const out = { ok: false, jobs: rows.length, needJobs: MIN_JOBS, needSupport: MIN_SUPPORT };
  if (!keys0.length) { out.reason = 'empty'; out.message = 'Add rooms to this quote to see an estimate.'; return out; }
  if (rows.length < MIN_JOBS) {
    out.reason = 'few_jobs';
    out.message = 'Not enough data gathered yet. ' + rows.length + ' of the ' + MIN_JOBS + ' timed jobs needed so far.';
    return out;
  }
  const support = {};
  rows.forEach(function (r) { Object.keys(r.x).forEach(function (k) { if (r.x[k] > 0) support[k] = (support[k] || 0) + 1; }); });
  const lacking = keys0.filter(function (k) { return (support[k] || 0) < MIN_SUPPORT; });
  if (lacking.length) {
    out.reason = 'missing_work'; out.lacking = lacking.map(function (k) { return { key: k, label: label(k), jobs: support[k] || 0 }; });
    out.message = 'Not enough data gathered yet for: ' + out.lacking.map(function (l) { return l.label.toLowerCase() + ' (' + l.jobs + ' of ' + MIN_SUPPORT + ' jobs)'; }).join(', ') + '.';
    return out;
  }
  // learn the rates from ALL the finished jobs (every kind of work they had), then price this job's work with them
  const allKeys = {}; rows.forEach(function (r) { Object.keys(r.x).forEach(function (k) { allKeys[k] = 1; }); });
  const fitKeys = Object.keys(allKeys);
  const rate = fit(rows, fitKeys);
  let s2 = 0; rows.forEach(function (r) { const e = r.y - predict(rate, r.x); s2 += e * e; });
  const used = fitKeys.filter(function (k) { return rate[k] > 0; }).length;
  const sd = Math.sqrt(s2 / Math.max(1, rows.length - used));
  const x = Object.assign({ job: 1 }, f);
  const hours = Math.max(0.5, predict(rate, x));
  const parts = Object.keys(x).map(function (k) { return { key: k, label: label(k), hours: Math.round((rate[k] || 0) * (x[k] || 0) * 10) / 10 }; }).filter(function (p) { return p.hours > 0; });
  out.ok = true; out.hours = round1(hours); out.low = round1(Math.max(0.5, hours - sd)); out.high = round1(hours + sd);
  out.days1 = days(hours, 1); out.days2 = days(hours, 2); out.parts = parts; out.message = '';
  return out;
}
function round1(n) { return Math.round(n * 10) / 10; }
function days(hours, crew) { return Math.max(0.5, Math.round(hours / crew / WORKDAY * 2) / 2); }   // to the nearest half day

/** For the settings line: where the data collection stands. */
function status() {
  const rows = dataset();
  return { jobs: rows.length, needJobs: MIN_JOBS, needSupport: MIN_SUPPORT, timed: list().length };
}

module.exports = { state, arrive, leave, reopen, edit, forEvent, list, estimate, status, dataset, fit, predict, totals, view, label, cleanFeatures,
  MIN_JOBS, MIN_SUPPORT, STALE_MS, WORKDAY, _file: FILE, _dir: DIR };
