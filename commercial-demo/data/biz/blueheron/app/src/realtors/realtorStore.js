'use strict';
/**
 * Realtor Outreach store — a SHARED, file-backed JSON list for the whole team,
 * kept on the persistent disk (so Marcus and Avery see the same Realtors). Zero
 * dependencies; reuses the atomic read/write helpers from the AI store.
 *
 * Kept deliberately SEPARATE from homeowner client records (lfs_clients).
 *
 * Record shape:
 *   Realtor  { id, name, agency, phone, email, status, assignedTo, lastContactedAt,
 *              nextFollowUpAt, notes, listings[], activities[], createdAt, updatedAt }
 *   listing  { id, street, observedAt, lat?, lng?, locSource?, by? } // one Realtor, many yard signs (lat/lng = GPS of the photo)
 *   activity { id, type, content, createdAt, createdBy } // the communication timeline
 *
 * Phase 1 does NOT send email/SMS. The shape anticipates bulk messaging,
 * templates, auto-logging, reminders and referral tracking without rework.
 */
const { formatPhone } = require('../util/phone');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const store = require('../ai/store'); // reuse atomic readJSON/writeJSON (temp + rename)
const sync = require('../data/syncStore'); // shared clients/jobs → referral stats
const logger = require('../logger');
const geo = require('../geo');
const dateSvc = require('../ai/tools/dateService'); // business-timezone period boundaries
const jobberStore = require('../jobber/jobberStore'); // mirrored Imported jobs/quotes (dated)

const FILE = config.realtors.dataFile;

// Outreach statuses (order = rough funnel). Admins can rename / add / reorder them (saved in
// realtor-statuses.json next to realtors.json). Each built-in status has a ROLE the system relies on
// (e.g. 'dnc' stops all outreach) — a role keeps working whatever the status is called.
const DEFAULT_STATUSES = [
  { label: 'New Prospect', role: 'new' },
  { label: 'Initial Contact Attempted', role: 'attempted' },
  { label: 'Contact Established', role: 'established' },
  { label: 'Follow-Up Needed', role: 'followup' },
  { label: 'Meeting Scheduled', role: 'meeting' },
  { label: 'Relationship Developing', role: 'developing' },
  { label: 'Active Referral Partner', role: 'partner' },
  { label: 'Inactive', role: 'inactive' },
  { label: 'Do Not Contact', role: 'dnc' },
];
// Roles that can be renamed but never deleted (the outreach rules depend on them).
const LOCKED_ROLES = ['new', 'meeting', 'partner', 'inactive', 'dnc'];
// The names used before Oct 2026 → the role they became. Records are moved over on read; nothing is dropped.
const LEGACY_STATUS = { 'Not Contacted': 'new', 'Attempted Contact': 'attempted', 'Contacted': 'established', 'Follow Up': 'followup', 'Interested': 'developing', 'Referral Partner': 'partner', 'Not Interested': 'inactive' };
const STATUS_FILE = path.join(path.dirname(config.realtors.dataFile), 'realtor-statuses.json');
var statusCache = null;
function statusConfig() {
  if (statusCache) return statusCache;
  var saved = null; try { saved = store.readJSON(STATUS_FILE, null); } catch (e) { saved = null; }
  if (!saved && fs.existsSync(STATUS_FILE)) logger.warn('realtor-statuses.json could not be read — using the default status names (file left untouched)');
  var list = (saved && Array.isArray(saved.statuses) && saved.statuses.length) ? saved.statuses : DEFAULT_STATUSES;
  list = list.map(function (x) { return { label: String((x && x.label) || '').trim(), role: String((x && x.role) || '').trim() }; }).filter(function (x) { return x.label; });
  // a locked role that went missing from the saved list comes back with its default name
  DEFAULT_STATUSES.forEach(function (d) { if (LOCKED_ROLES.indexOf(d.role) >= 0 && !list.some(function (x) { return x.role === d.role; })) list.push({ label: d.label, role: d.role }); });
  statusCache = list; return list;
}
function statusLabels() { return statusConfig().map(function (x) { return x.label; }); }
function statusByRole(role) { var h = statusConfig().filter(function (x) { return x.role === role; })[0]; return h ? h.label : ''; }
function roleOf(label) { var h = statusConfig().filter(function (x) { return x.label === label; })[0]; return h ? (h.role || '') : (LEGACY_STATUS[label] || ''); }
function isStatus(label) { return statusLabels().indexOf(label) >= 0; }
// Old name → today's name for the same role; anything else is kept exactly as it is.
function currentStatusName(label) {
  if (!label) return statusByRole('new');
  if (isStatus(label)) return label;
  if (LEGACY_STATUS[label]) return statusByRole(LEGACY_STATUS[label]) || label;
  if (label === 'Do Not Contact') return statusByRole('dnc') || label;
  return label;
}
/** Admin: save the status list. renames = { oldLabel: newLabel } — records using a renamed status move with it. */
function saveStatuses(list, renames) {
  list = (Array.isArray(list) ? list : []).map(function (x) { return { label: String((x && x.label) || '').trim(), role: String((x && x.role) || '').trim() }; }).filter(function (x) { return x.label; });
  var seen = {}; list = list.filter(function (x) { var k = x.label.toLowerCase(); if (seen[k]) return false; seen[k] = 1; return true; });
  var missing = LOCKED_ROLES.filter(function (role) { return !list.some(function (x) { return x.role === role; }); });
  if (missing.length) { var e = new Error('locked_status'); e.code = 'locked_status'; e.roles = missing; throw e; }
  var before = statusConfig(), arr = allNormalized(), moved = 0;
  renames = renames || {};
  // a status whose label changed but kept its role: move records along automatically
  before.forEach(function (b) { if (b.role) { var now = list.filter(function (x) { return x.role === b.role; })[0]; if (now && now.label !== b.label && !renames[b.label]) renames[b.label] = now.label; } });
  arr.forEach(function (r) { if (renames[r.status]) { r.status = renames[r.status]; r.updatedAt = nowISO(); moved++; } });
  store.writeJSON(STATUS_FILE, { statuses: list, savedAt: nowISO() });
  statusCache = null;
  if (moved) writeAll(arr);
  return { statuses: statusConfig(), moved: moved };
}
// Other modules (outreach) listen for status changes, e.g. to stop all outreach on Do Not Contact.
var hooks = [], createHooks = [], removeHooks = [];
function onRemove(fn) { if (typeof fn === 'function') removeHooks.push(fn); }
function fireRemove(id) { removeHooks.forEach(function (fn) { try { fn(id); } catch (e) { logger.warn('remove hook failed', { err: e.message }); } }); }
function onStatusChange(fn) { if (typeof fn === 'function') hooks.push(fn); }
// Fired after new realtors are saved: list of records + how they came in ('person' | 'bulk').
function onCreate(fn) { if (typeof fn === 'function') createHooks.push(fn); }
function fireCreate(list, how) { if (!list.length) return; createHooks.forEach(function (fn) { try { fn(list, how); } catch (e) { logger.warn('create hook failed', { err: e.message }); } }); }
function fireStatus(r, from, by) { hooks.forEach(function (fn) { try { fn(r, from, by || ''); } catch (e) { logger.warn('status hook failed', { err: e.message }); } }); }
// Communication/activity types.
// How we first found the realtor (shown in the list, and a sort).
const PHONE_TYPES = ['Cell', 'Office'];
const SOURCES = ['Yard sign', 'Open house', 'Client referral', 'Realtor referral', 'Networking / event', 'Social media', 'Walk-in / phone call', 'Office visit', 'Lunch & Learn', 'Other'];
const ACTIVITY_TYPES = ['Phone Call', 'Voicemail', 'Email', 'Text', 'In Person', 'Open House', 'Lunch & Learn', 'Note'];
// Types that count as "we reached out" → advance lastContactedAt.
const CONTACT_TYPES = ['Phone Call', 'Voicemail', 'Email', 'Text', 'In Person', 'Open House', 'Lunch & Learn'];

function ensureParent() { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); } catch (e) { /* ignore */ } }
function nowISO() { return new Date().toISOString(); }
function rid(p) { return (p || 'r') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); }
function normPhone(s) { return (s == null ? '' : String(s)).replace(/\D/g, ''); }
function normLower(s) { return (s == null ? '' : String(s)).trim().toLowerCase(); }

function readAll() { ensureParent(); var a = store.readJSON(FILE, []); a = Array.isArray(a) ? a : []; migrateStatusesOnce(a); return a; }
// One time: before the first rewrite that renames old statuses, keep a full copy of the file as it was.
var migrated = false;
function migrateStatusesOnce(a) {
  if (migrated) return; migrated = true;
  var old = a.filter(function (r) { return r && r.status && (LEGACY_STATUS[r.status] && !isStatus(r.status)); });
  if (!old.length) return;
  var bak = FILE.replace(/\.json$/, '') + '.backup-before-status-rename.json';
  try { if (!fs.existsSync(bak)) fs.copyFileSync(FILE, bak); } catch (e) { logger.warn('realtor backup failed — not renaming statuses', { err: e.message }); migrated = false; return; }
  a.forEach(function (r) { if (r && r.status && LEGACY_STATUS[r.status] && !isStatus(r.status)) r.status = currentStatusName(r.status); });
  store.writeJSON(FILE, a);
  logger.info('realtor statuses renamed', { records: old.length, backup: path.basename(bak) });
}
function writeAll(arr) { ensureParent(); store.writeJSON(FILE, arr); }

// Migrate-on-read: fill any missing fields so older/partial records stay valid.
function normalizeRecord(r) {
  r = r || {};
  if (!r.id) r.id = rid('r');
  if (r.name == null) r.name = '';
  if (r.agency == null) r.agency = '';
  if (r.phone == null) r.phone = '';
  // A second number (cell or office). `phone` is always the one used for calls and texts; "use the other one" just swaps the two.
  if (PHONE_TYPES.indexOf(r.phoneType) < 0) r.phoneType = '';
  if (r.phone2 == null) r.phone2 = '';
  if (PHONE_TYPES.indexOf(r.phone2Type) < 0) r.phone2Type = '';
  if (r.email == null) r.email = '';
  r.status = currentStatusName(r.status);   // never wipes a status: old names move to their new name, anything else is kept
  if (r.optOut === undefined) r.optOut = null;            // { at, by, reason } — set when they ask not to be contacted
  if (!r.commPrefs || typeof r.commPrefs !== 'object') r.commPrefs = {};   // { preferred, noCall, noText, noEmail, bestTime }
  if (r.consentNotes == null) r.consentNotes = '';
  if (r.lastContactedAt === undefined) r.lastContactedAt = null;
  if (r.nextFollowUpAt === undefined) r.nextFollowUpAt = null;
  if (r.notes == null) r.notes = '';
  if (r.assignedTo == null) r.assignedTo = '';
  if (!Array.isArray(r.listings)) r.listings = [];
  if (!Array.isArray(r.activities)) r.activities = [];
  if (!r.createdAt) {
    // Older records without a stamp: use the earliest thing we know happened to them, rather than pretending they were added just now.
    var firsts = r.activities.map(function (a) { return a && a.createdAt; }).concat(r.listings.map(function (l) { return l && l.observedAt; })).filter(function (x) { return x && !isNaN(new Date(x)); }).sort();
    r.createdAt = firsts[0] || null;
  }
  if (r.addedBy == null) r.addedBy = '';
  if (r.source === undefined || r.source === null) r.source = r.autoAdded === true ? 'Client referral' : (r.listings.length ? 'Yard sign' : '');   // older records: a listing means we spotted their sign
  else if (r.source && SOURCES.indexOf(r.source) < 0) r.source = 'Other';
  r.referredBy = r.source === 'Realtor referral' ? String(r.referredBy || '').trim().slice(0, 120) : '';   // which realtor sent them to us
  if (!r.updatedAt) r.updatedAt = r.createdAt || nowISO();
  return r;
}

function allNormalized() { return readAll().map(normalizeRecord); }

// Statuses we never auto-overwrite when a referral comes in.
const NO_PROMOTE_ROLES = ['partner', 'inactive', 'dnc'];
function canPromote(r) { return NO_PROMOTE_ROLES.indexOf(roleOf(r.status)) < 0; }

// Build a one-pass index of referrals from the shared clients, with each referred
// client's (non-cancelled) job count — so referral stats are O(1) per realtor.
function buildReferralIndex() {
  var clients = sync.liveRecords('clients');
  var jobs = sync.liveRecords('jobs');
  var jobsByClient = {};
  jobs.forEach(function (j) {
    if (!j || !j.clientId || (j.status || '') === 'CANCELLED') return;
    (jobsByClient[j.clientId] = jobsByClient[j.clientId] || []).push(j);
  });
  var byName = {}, byId = {};
  clients.forEach(function (c) {
    if (!c || (c.referralType || '') !== 'Realtor') return;
    // Jobs = history imported from the old system (jobberStats) + jobs created in this app.
    // An app job already pushed to Imported (has jobberJobId) is not counted twice.
    var js = c.jobberStats || null;
    var native = (jobsByClient[c.clientId] || []).filter(function (j) { return !(js && j.jobberJobId); });
    var nativeValue = native.reduce(function (s, j) { return s + (parseFloat(j.jobTotal) || 0); }, 0);
    var entry = {
      clientId: c.clientId,
      name: ((c.firstName || '') + ' ' + (c.lastName || '')).trim() || '(unnamed)',
      jobCount: (js ? (js.jobCount || 0) : 0) + native.length,
      jobValue: (js ? (parseFloat(js.customerValue) || 0) : 0) + nativeValue,
    };
    var nm = normLower(c.referralSourceName);
    if (nm) (byName[nm] = byName[nm] || []).push(entry);
    if (c.referralRealtorId) (byId[c.referralRealtorId] = byId[c.referralRealtorId] || []).push(entry);
  });
  return { byName: byName, byId: byId };
}

function statsFor(realtor, idx) {
  var refs = idx.byId[realtor.id] || [];
  if (!refs.length) refs = idx.byName[normLower(realtor.name)] || [];
  var soldReferrals = 0, jobsLanded = 0, jobValue = 0;
  refs.forEach(function (e) { if (e.jobCount > 0) soldReferrals++; jobsLanded += e.jobCount; jobValue += (e.jobValue || 0); });
  return { referralCount: refs.length, soldReferrals: soldReferrals, jobsLanded: jobsLanded, jobValue: Math.round(jobValue * 100) / 100, referredClients: refs };
}

function list(opts) {
  opts = opts || {};
  var q = normLower(opts.q);
  var status = opts.status || '';
  var sort = opts.sort || '';
  var idx = buildReferralIndex();
  var arr = allNormalized();
  // Auto-promote to "Referral Partner" once they've referred someone.
  var promoted = false;
  arr.forEach(function (r) {
    if (statsFor(r, idx).referralCount > 0 && canPromote(r)) {
      var from = r.status; r.status = statusByRole('partner'); r.updatedAt = nowISO(); promoted = promoted || []; promoted.push([r, from]);
    }
  });
  if (promoted) { writeAll(arr); promoted.forEach(function (x) { fireStatus(x[0], x[1], 'referral'); }); }
  // Attach computed stats (not persisted) for display.
  var result = arr.map(function (r) {
    var s = statsFor(r, idx);
    return Object.assign({}, r, { referralCount: s.referralCount, soldReferrals: s.soldReferrals, jobsLanded: s.jobsLanded, jobValue: s.jobValue });
  }).filter(function (r) {
    if (status && r.status !== status) return false;
    if (!q) return true;
    var hay = [r.name, r.agency, r.phone, r.phone2, r.email, r.assignedTo].map(normLower).join(' ') + ' ' +
      r.listings.map(function (l) { return normLower(l.street); }).join(' ');
    return hay.indexOf(q) >= 0;
  });
  if (sort === 'referrals') result.sort(function (a, b) { return b.referralCount - a.referralCount || b.jobsLanded - a.jobsLanded || new Date(b.updatedAt) - new Date(a.updatedAt); });
  else if (sort === 'value') result.sort(function (a, b) { return b.jobValue - a.jobValue || b.referralCount - a.referralCount || new Date(b.updatedAt) - new Date(a.updatedAt); });
  else if (sort === 'sold') result.sort(function (a, b) { return b.jobsLanded - a.jobsLanded || b.referralCount - a.referralCount || new Date(b.updatedAt) - new Date(a.updatedAt); });
  else if (sort === 'source') result.sort(function (a, b) {
    var ia = SOURCES.indexOf(a.source), ib = SOURCES.indexOf(b.source); if (ia < 0) ia = 99; if (ib < 0) ib = 99;
    return ia - ib || new Date(b.createdAt) - new Date(a.createdAt);
  });
  else if (sort === 'newest') result.sort(function (a, b) { return new Date(b.createdAt) - new Date(a.createdAt); });
  else result.sort(function (a, b) { return new Date(b.updatedAt) - new Date(a.updatedAt); });
  return result;
}

function get(id) {
  var arr = allNormalized();
  var r = arr.filter(function (x) { return x.id === id; })[0];
  if (!r) return null;
  var idx = buildReferralIndex();
  var s = statsFor(r, idx);
  if (s.referralCount > 0 && canPromote(r)) {
    var from = r.status; r.status = statusByRole('partner'); r.updatedAt = nowISO();
    writeAll(arr.map(function (x) { return x.id === id ? r : x; }));
    fireStatus(r, from, 'referral');
  }
  return Object.assign({}, r, {
    referralCount: s.referralCount, soldReferrals: s.soldReferrals, jobsLanded: s.jobsLanded, jobValue: s.jobValue,
    referredClients: s.referredClients.map(function (e) { return { clientId: e.clientId, name: e.name, jobCount: e.jobCount, jobValue: e.jobValue || 0 }; }),
  });
}

function phonesOf(x) { return [normPhone(x && x.phone), normPhone(x && x.phone2)].filter(Boolean); }
function sharesPhone(a, b) { var pa = phonesOf(a), pb = phonesOf(b); return pa.some(function (x) { return pb.indexOf(x) >= 0; }); }
function typeOf(t) { return PHONE_TYPES.indexOf(t) >= 0 ? t : ''; }

// Duplicate detection so a second yard sign doesn't create a second Realtor.
// Match priority: same phone > same email > same name+agency.
function findDuplicate(data, excludeId) {
  data = data || {};
  var em = normLower(data.email), nm = normLower(data.name), ag = normLower(data.agency);
  var arr = allNormalized();
  for (var i = 0; i < arr.length; i++) {
    var r = arr[i];
    if (excludeId && r.id === excludeId) continue;
    if (sharesPhone(data, r)) return r;
    if (em && normLower(r.email) === em) return r;
    if (nm && normLower(r.name) === nm && ag && normLower(r.agency) === ag) return r;
  }
  return null;
}

function listingOf(street, loc, by) {
  var l = { id: rid('l'), street: street || (loc ? 'GPS ' + loc.lat.toFixed(5) + ', ' + loc.lng.toFixed(5) : ''), observedAt: nowISO() };
  if (loc) { l.lat = loc.lat; l.lng = loc.lng; l.locSource = loc.source; if (loc.accuracy != null) l.accuracy = loc.accuracy; }
  if (by) l.by = String(by).trim();
  return l;
}

function create(data, opts) {
  data = data || {}; opts = opts || {};
  if (!opts.allowDuplicate) {
    var dup = findDuplicate(data);
    if (dup) return { duplicate: true, match: dup };
  }
  var arr = allNormalized();
  var r = normalizeRecord({
    id: rid('r'),
    name: (data.name || '').trim(),
    agency: (data.agency || '').trim(),
    phone: formatPhone(data.phone), phoneType: typeOf(data.phoneType), phone2: formatPhone(data.phone2), phone2Type: typeOf(data.phone2Type),
    email: (data.email || '').trim(),
    status: (data.status && isStatus(currentStatusName(data.status))) ? currentStatusName(data.status) : statusByRole('new'),
    nextFollowUpAt: data.nextFollowUpAt || null,
    notes: (data.notes || '').trim(),
    assignedTo: (data.assignedTo || '').trim(),
    listings: [], activities: [],
    addedBy: String(data.by || '').trim(),
    source: (SOURCES.indexOf(data.source) >= 0) ? data.source : (((data.street || data.listingStreet || '').trim() || data.loc) ? 'Yard sign' : ''),
    referredBy: String(data.referredBy || '').trim().slice(0, 120),
    createdAt: nowISO(), updatedAt: nowISO(),
  });
  var street = (data.street || data.listingStreet || '').trim();
  var loc = geo.cleanLoc(data.loc);
  if (street || loc) r.listings.push(listingOf(street, loc, data.by));
  arr.push(r); writeAll(arr);
  fireCreate([r], opts.bulk ? 'bulk' : 'person');
  logger.info('realtor created', { id: r.id });
  return { created: true, realtor: r };
}

function update(id, patch, by) {
  patch = patch || {};
  var arr = allNormalized();
  var idx = arr.findIndex(function (r) { return r.id === id; });
  if (idx < 0) return null;
  var r = arr[idx];
  ['name', 'agency', 'phone', 'phone2', 'email', 'notes', 'assignedTo'].forEach(function (k) { if (patch[k] !== undefined) r[k] = ('' + patch[k]).trim(); });
  if (patch.phone !== undefined) r.phone = formatPhone(r.phone);
  if (patch.phone2 !== undefined) r.phone2 = formatPhone(r.phone2);
  if (patch.phoneType !== undefined) r.phoneType = typeOf(patch.phoneType);
  if (patch.phone2Type !== undefined) r.phone2Type = typeOf(patch.phone2Type);
  if (!r.phone && r.phone2) { r.phone = r.phone2; r.phoneType = r.phone2Type; r.phone2 = ''; r.phone2Type = ''; }   // never leave the main number empty while a second one exists
  if (r.phone2 && normPhone(r.phone2) === normPhone(r.phone)) { r.phone2 = ''; r.phone2Type = ''; }
  if (!r.phone2) r.phone2Type = '';
  if (patch.source !== undefined) r.source = (SOURCES.indexOf(patch.source) >= 0) ? patch.source : '';
  if (patch.referredBy !== undefined) r.referredBy = String(patch.referredBy || '').trim().slice(0, 120);
  if (r.source !== 'Realtor referral') r.referredBy = '';
  var fromStatus = r.status;
  if (patch.status !== undefined && isStatus(currentStatusName(patch.status))) r.status = currentStatusName(patch.status);
  if (patch.commPrefs && typeof patch.commPrefs === 'object') {
    var cp = {}; ['preferred', 'bestTime'].forEach(function (k) { if (patch.commPrefs[k] != null) cp[k] = String(patch.commPrefs[k]).trim().slice(0, 120); });
    ['noCall', 'noText', 'noEmail'].forEach(function (k) { if (patch.commPrefs[k] != null) cp[k] = !!patch.commPrefs[k]; });
    r.commPrefs = Object.assign({}, r.commPrefs || {}, cp);
  }
  if (patch.consentNotes !== undefined) r.consentNotes = String(patch.consentNotes || '').trim().slice(0, 2000);
  // Do Not Contact: record the opt-out (when, who, why). Leaving it clears the flag; the timeline keeps the history.
  var nowDnc = roleOf(r.status) === 'dnc', wasDnc = roleOf(fromStatus) === 'dnc';
  if (nowDnc && !wasDnc) r.optOut = { at: nowISO(), by: String(by || '').trim() || null, reason: String(patch.optOutReason || '').trim().slice(0, 300) };
  if (!nowDnc && wasDnc) r.optOut = null;
  if (patch.nextFollowUpAt !== undefined) r.nextFollowUpAt = patch.nextFollowUpAt || null;
  if (patch.lastContactedAt !== undefined) r.lastContactedAt = patch.lastContactedAt || null;
  r.updatedAt = nowISO();
  arr[idx] = r; writeAll(arr);
  if (r.status !== fromStatus) fireStatus(r, fromStatus, by);
  return r;
}

/** A realtor record without the referral stats (fast — for internal use). */
/** Set many realtors' next follow-up dates in one write: { id: ISO|null }. */
function setFollowUps(map) {
  var arr = allNormalized(), n = 0;
  arr.forEach(function (r) { if (Object.prototype.hasOwnProperty.call(map, r.id) && (r.nextFollowUpAt || null) !== (map[r.id] || null)) { r.nextFollowUpAt = map[r.id] || null; n++; } });
  if (n) writeAll(arr); return n;
}
function peek(id) { return allNormalized().filter(function (x) { return x.id === id; })[0] || null; }

function remove(id) {
  var arr = allNormalized();
  var next = arr.filter(function (r) { return r.id !== id; });
  if (next.length === arr.length) return false;
  writeAll(next); fireRemove(id); return true;
}

// Append a communication/activity entry to a Realtor's timeline.
function addActivity(id, act) {
  act = act || {};
  if (ACTIVITY_TYPES.indexOf(act.type) < 0) { var e = new Error('bad_activity_type'); e.bad = true; throw e; }
  var arr = allNormalized();
  var idx = arr.findIndex(function (r) { return r.id === id; });
  if (idx < 0) return null;
  var r = arr[idx];
  var entry = {
    id: rid('a'), type: act.type, content: (act.content || '').trim(),
    createdAt: act.createdAt || nowISO(),
    createdBy: (act.createdBy || '').trim() || null,
  };
  r.activities.push(entry);
  if (CONTACT_TYPES.indexOf(act.type) >= 0) r.lastContactedAt = entry.createdAt; // auto-log "last contacted"
  r.updatedAt = nowISO();
  arr[idx] = r; writeAll(arr);
  return r;
}

// Record another observed yard sign for an existing Realtor (dedupes exact street).
function addListing(id, street, loc, by) {
  street = (street || '').trim(); loc = geo.cleanLoc(loc);
  var arr = allNormalized();
  var idx = arr.findIndex(function (r) { return r.id === id; });
  if (idx < 0) return null;
  var r = arr[idx];
  if (!street && !loc) return r;
  var same = street ? r.listings.filter(function (l) { return normLower(l.street) === normLower(street); })[0] : null;
  if (same) {
    if (loc && same.lat == null) { same.lat = loc.lat; same.lng = loc.lng; same.locSource = loc.source; if (loc.accuracy != null) same.accuracy = loc.accuracy; r.updatedAt = nowISO(); arr[idx] = r; writeAll(arr); }
    return r;
  }
  r.listings.push(listingOf(street, loc, by));
  r.updatedAt = nowISO();
  arr[idx] = r; writeAll(arr);
  return r;
}

// ---- Referral partners found in the old system ------------------------------------------
// names: referral-source names from imported clients whose lead source is Realtor.
// Each name is matched to an existing Realtor (case/spacing-insensitive); anyone
// not on the list is ADDED as a Referral Partner so their referrals are credited.
// Returns { idByName: { normalizedName: realtorId }, matched, created: [names] }.
var AUTO_NOTE = 'Added automatically from the Imported referral source (not on the original list).';
function isAuto(r) { return !r.reviewed && (r.autoAdded === true || (r.notes || '').indexOf('Added automatically from the Imported referral source') === 0); }
function nameKey(s) { return normLower(s).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim(); }
function ensureReferralPartners(names) {
  var arr = allNormalized();
  var byKey = {};
  arr.forEach(function (r) { var k = nameKey(r.name); if (k && !byKey[k]) byKey[k] = r; });
  var out = { idByName: {}, matched: 0, created: [] };
  var wrote = false;
  var seen = {};
  (names || []).forEach(function (nm) {
    var display = ('' + (nm || '')).replace(/\s+/g, ' ').trim();
    var k = nameKey(display);
    if (!k || seen[k]) return;
    seen[k] = true;
    var r = byKey[k];
    if (r) { out.matched++; }
    else {
      r = normalizeRecord({
        id: rid('r'), name: display, status: statusByRole('partner'),
        notes: AUTO_NOTE,
        autoAdded: true,
        createdAt: nowISO(), updatedAt: nowISO(),
      });
      arr.push(r); byKey[k] = r; wrote = true; out.created.push(display); (out._new = out._new || []).push(r);
    }
    out.idByName[k] = r.id;
  });
  if (wrote) writeAll(arr);
  var made = out._new || []; delete out._new; fireCreate(made, 'bulk');
  return out;
}

// ---- Review of auto-added referral partners -------------------------------------
// Imported referral names are typed by hand, so the same realtor can arrive spelled a
// few ways. These helpers suggest likely matches and let a person merge or keep.
function lev(a, b) {
  var m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  var prev = [], cur = [], i, j;
  for (j = 0; j <= n; j++) prev[j] = j;
  for (i = 1; i <= m; i++) {
    cur[0] = i;
    for (j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    var tmp = prev; prev = cur; cur = tmp;
  }
  return prev[n];
}
function simTok(a, b) {
  if (a === b) return 1; if (!a || !b) return 0;
  if (a.length === 1 || b.length === 1) return a[0] === b[0] ? 0.8 : 0;   // "Erin R" ~ "Erin Robbins"
  return Math.max(0, 1 - lev(a, b) / Math.max(a.length, b.length));
}
function nameTokens(s) {
  return nameKey(s).split(' ').filter(function (w) { return w && ['group', 'team', 'realty', 'realtor', 'real', 'estate', 'the'].indexOf(w) < 0; });
}
function nameScore(pn, qn) {
  if (!pn.length || !qn.length) return 0;
  if (pn.length === 1 || qn.length === 1) {                                 // one-word names: exact word only
    var one = pn.length === 1 ? pn[0] : qn[0], other = pn.length === 1 ? qn : pn;
    return (one.length >= 4 && other.indexOf(one) >= 0) ? 0.82 : 0;
  }
  var best = 0;
  [[pn[0], pn[pn.length - 1]], [pn[0], pn[1]]].forEach(function (pp) {
    [[qn[0], qn[qn.length - 1]], [qn[0], qn[1]]].forEach(function (qq) {
      var f = simTok(pp[0], qq[0]), l = simTok(pp[1], qq[1]);
      if (f >= 0.6 && l >= 0.7) { var sc = f * 0.45 + l * 0.55; if (sc > best) best = sc; }
    });
  });
  return best;
}
function reviewCount() { return allNormalized().filter(isAuto).length; }
function reviewList() {
  var arr = allNormalized(), idx = buildReferralIndex();
  var items = [];
  arr.filter(isAuto).forEach(function (p) {
    var pn = nameTokens(p.name);
    var cands = arr.filter(function (q) { return q.id !== p.id; }).map(function (q) {
      var s = statsFor(q, idx);
      return { id: q.id, name: q.name, agency: q.agency, phone: q.phone, auto: isAuto(q), referrals: s.referralCount, score: nameScore(pn, nameTokens(q.name)) };
    }).filter(function (c) { return c.score >= 0.8; });
    cands.sort(function (a, b) { return b.score - a.score || (a.auto ? 1 : 0) - (b.auto ? 1 : 0) || b.referrals - a.referrals; });
    if (pn.length === 1 && cands.length > 3) cands = [];                    // too ambiguous to suggest
    var st = statsFor(p, idx);
    items.push({
      id: p.id, name: p.name, referralCount: st.referralCount, jobValue: st.jobValue,
      clients: st.referredClients.slice(0, 6).map(function (c) { return c.name; }),
      candidates: cands.slice(0, 3).map(function (c) { return { id: c.id, name: c.name, agency: c.agency, phone: c.phone, referrals: c.referrals }; }),
    });
  });
  items.sort(function (a, b) { return (b.candidates.length ? 1 : 0) - (a.candidates.length ? 1 : 0) || b.referralCount - a.referralCount; });
  return { items: items, names: arr.map(function (r) { return { id: r.id, name: r.name }; }) };
}
// Merge one Realtor into another: referred clients move over, blank fields fill in,
// history is combined, and the duplicate record is removed.
function merge(fromId, intoId) {
  if (!fromId || !intoId || fromId === intoId) return null;
  var arr = allNormalized();
  var from = arr.filter(function (r) { return r.id === fromId; })[0];
  var into = arr.filter(function (r) { return r.id === intoId; })[0];
  if (!from || !into) return null;
  ['agency', 'phone', 'email', 'assignedTo'].forEach(function (k) { if (!into[k] && from[k]) into[k] = from[k]; });
  if (!into.phoneType && from.phone === into.phone && from.phoneType) into.phoneType = from.phoneType;
  if (!into.phone2 && from.phone2 && normPhone(from.phone2) !== normPhone(into.phone)) { into.phone2 = from.phone2; into.phone2Type = from.phone2Type || ''; }
  else if (!into.phone2 && from.phone && normPhone(from.phone) !== normPhone(into.phone)) { into.phone2 = from.phone; into.phone2Type = from.phoneType || ''; }
  var fn = (from.notes || '').trim();
  if (fn && fn !== AUTO_NOTE && (into.notes || '').indexOf(fn) < 0) into.notes = into.notes ? into.notes + '\n' + fn : fn;
  from.activities.forEach(function (a) { into.activities.push(a); });
  from.listings.forEach(function (l) { if (!into.listings.some(function (x) { return normLower(x.street) === normLower(l.street); })) into.listings.push(l); });
  if (from.lastContactedAt && (!into.lastContactedAt || from.lastContactedAt > into.lastContactedAt)) into.lastContactedAt = from.lastContactedAt;
  into.updatedAt = nowISO();
  // Re-point the referred clients (by id, or by the old name) to the surviving Realtor.
  var fk = nameKey(from.name), moved = [];
  sync.liveRecords('clients').forEach(function (c) {
    if (!c) return;
    var byId = c.referralRealtorId === fromId;
    var byName = !c.referralRealtorId && c.referralType === 'Realtor' && nameKey(c.referralSourceName) === fk;
    if (!byId && !byName) return;
    var u = Object.assign({}, c, { referralRealtorId: intoId, referralSourceName: into.name, updatedAt: nowISO() });
    moved.push(u);
  });
  if (moved.length) sync.pushChanges('clients', moved, []);
  writeAll(arr.filter(function (r) { return r.id !== fromId; }));
  fireRemove(fromId);
  logger.info('realtor merged', { from: fromId, into: intoId, clients: moved.length });
  return { into: into.name, clientsMoved: moved.length };
}
// "Keep as its own partner": stop flagging it for review.
function keepPartner(id) {
  var arr = allNormalized();
  var r = arr.filter(function (x) { return x.id === id; })[0];
  if (!r) return null;
  r.reviewed = true; r.autoAdded = false;
  if ((r.notes || '').trim() === AUTO_NOTE) r.notes = '';
  r.updatedAt = nowISO();
  writeAll(arr);
  return r;
}

// ---- Referral report: realtor-referred $ for a period ------------------------------
// period: this_week | last_week | this_month | last_month | this_year | all | custom (from/to YYYY-MM-DD).
// A job counts in the period it was SOLD (created); a referral counts in the period the
// referred client came in. Jobs come from the mirrored Imported jobs plus jobs made in this app.
function validYMD(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s || '') ? s : null; }
function referralReport(opts) {
  opts = opts || {};
  var pr;
  if (opts.period === 'custom') {
    pr = { start: validYMD(opts.from), end: validYMD(opts.to), label: 'custom range' };
    if (pr.start && pr.end && pr.start > pr.end) { var sw = pr.start; pr.start = pr.end; pr.end = sw; }
  } else pr = dateSvc.resolvePeriod(opts.period || 'this_month');
  var inP = function (d) { return !!d && (pr.start == null && pr.end == null ? true : dateSvc.inRange(d, pr.start, pr.end)); };

  var arr = allNormalized();
  var byId = {}, byName = {};
  arr.forEach(function (r) { byId[r.id] = r; var k = normLower(r.name); if (k && !byName[k]) byName[k] = r; });

  // Imported mirror: jobs per Imported client, and each client's earliest quote/job date.
  var rawJobs = {}, firstSeen = {}, haveJobber = false;
  try {
    jobberStore.rawList('jobs').forEach(function (rec) {
      var j = (rec && rec.raw) || {}; var cid = j.client && j.client.id; if (!cid) return;
      haveJobber = true;
      var d = j.createdAt || j.startAt || null;
      (rawJobs[cid] = rawJobs[cid] || []).push({ date: d, total: parseFloat(j.total) || 0, number: j.jobNumber });
      if (d && (!firstSeen[cid] || d < firstSeen[cid])) firstSeen[cid] = d;
    });
    jobberStore.rawList('quotes').forEach(function (rec) {
      var q = (rec && rec.raw) || {}; var cid = q.client && q.client.id; var d = q.createdAt;
      if (cid && d && (!firstSeen[cid] || d < firstSeen[cid])) firstSeen[cid] = d;
    });
  } catch (e) { /* no Imported mirror on this server */ }

  var nativeJobs = {};
  sync.liveRecords('jobs').forEach(function (j) {
    if (!j || !j.clientId || (j.status || '') === 'CANCELLED') return;
    (nativeJobs[j.clientId] = nativeJobs[j.clientId] || []).push(j);
  });

  var rows = {};
  function rowFor(r) {
    return rows[r.id] || (rows[r.id] = { id: r.id, name: r.name, agency: r.agency, referred: 0, referredTotal: 0, sold: 0, jobs: 0, value: 0, clients: [] });
  }
  sync.liveRecords('clients').forEach(function (c) {
    if (!c || c.referralType !== 'Realtor') return;
    var r = (c.referralRealtorId && byId[c.referralRealtorId]) || byName[normLower(c.referralSourceName)];
    if (!r) return;
    var row = rowFor(r);
    var refDate = c.jobberCreatedAt || (!c.jobberSource ? c.createdAt : null) || (c.jobberClientId ? firstSeen[c.jobberClientId] : null) || null;
    var referredNow = inP(refDate);
    row.referredTotal++;
    if (referredNow) row.referred++;
    var jobs = [];
    if (c.jobberClientId && rawJobs[c.jobberClientId]) jobs = jobs.concat(rawJobs[c.jobberClientId]);
    (nativeJobs[c.clientId] || []).forEach(function (j) {
      if (c.jobberClientId && j.jobberJobId) return; // already counted from the old system
      jobs.push({ date: j.createdAt || null, total: parseFloat(j.jobTotal) || 0, number: j.jobNo });
    });
    var cj = 0, cv = 0;
    jobs.forEach(function (j) { if (inP(j.date)) { cj++; cv += j.total; } });
    if (cj) { row.sold++; row.jobs += cj; row.value += cv; }
    if (referredNow || cj) row.clients.push({ clientId: c.clientId, name: ((c.firstName || '') + ' ' + (c.lastName || '')).trim() || '(unnamed)', referred: referredNow, jobs: cj, value: Math.round(cv * 100) / 100 });
  });

  var out = Object.keys(rows).map(function (k) { var x = rows[k]; x.value = Math.round(x.value * 100) / 100; x.clients.sort(function (a, b) { return b.value - a.value; }); return x; })
    .filter(function (x) { return x.referred > 0 || x.sold > 0; });
  var totals = { value: 0, jobs: 0, referred: 0, sold: 0, realtors: out.length };
  out.forEach(function (x) { totals.value += x.value; totals.jobs += x.jobs; totals.referred += x.referred; totals.sold += x.sold; });
  totals.value = Math.round(totals.value * 100) / 100;
  return { period: opts.period || 'this_month', label: pr.label, from: pr.start, to: pr.end, totals: totals, rows: out, jobberJobs: haveJobber };
}

// ---- Bulk import (spreadsheet migration) ----------------------------------------
// records: [{ name, agency, phone, email, status, assignedTo, notes, lastContactedAt,
//             activities:[{type, content, createdAt, createdBy}] }]
// A record that matches someone already on the list (same phone, email, or
// name+agency) is MERGED: blank fields are filled in, missing history is added,
// nothing already there is overwritten. Everyone else is added. Safe to re-run.
function importMany(records) {
  var arr = allNormalized();
  var res = { added: 0, merged: 0, unchanged: 0, skipped: 0, total: 0, errors: [] };
  function match(rec) {
    var em = normLower(rec.email), nm = normLower(rec.name), ag = normLower(rec.agency);
    for (var i = 0; i < arr.length; i++) {
      var r = arr[i];
      if (sharesPhone(rec, r)) return r;
      if (em && normLower(r.email) === em) return r;
      if (nm && normLower(r.name) === nm && ag && normLower(r.agency) === ag) return r;
    }
    return null;
  }
  function cleanActs(list) {
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (a) {
      if (!a || ACTIVITY_TYPES.indexOf(a.type) < 0) return;
      var when = a.createdAt && !isNaN(new Date(a.createdAt)) ? new Date(a.createdAt).toISOString() : null;
      if (!when) return;
      out.push({ id: rid('a'), type: a.type, content: ('' + (a.content || '')).trim(), createdAt: when, createdBy: ('' + (a.createdBy || '')).trim() || null });
    });
    return out;
  }
  function latest(acts) {
    var best = null;
    acts.forEach(function (a) { if (CONTACT_TYPES.indexOf(a.type) >= 0 && (!best || a.createdAt > best)) best = a.createdAt; });
    return best;
  }
  (Array.isArray(records) ? records : []).forEach(function (rec, i) {
    res.total++;
    rec = rec || {};
    if (!('' + (rec.name || '')).trim() && !('' + (rec.phone || '')).trim() && !('' + (rec.agency || '')).trim()) { res.skipped++; res.errors.push('row ' + (i + 1) + ': no name, phone or agency'); return; }
    var acts = cleanActs(rec.activities);
    var existing = match(rec);
    if (!existing) {
      var nr = normalizeRecord({
        id: rid('r'),
        name: ('' + (rec.name || '')).trim(), agency: ('' + (rec.agency || '')).trim(),
        phone: formatPhone(rec.phone), phoneType: typeOf(rec.phoneType), phone2: formatPhone(rec.phone2), phone2Type: typeOf(rec.phone2Type), email: ('' + (rec.email || '')).trim(),
        status: isStatus(currentStatusName(rec.status)) ? currentStatusName(rec.status) : statusByRole('new'),
        optOut: roleOf(currentStatusName(rec.status)) === 'dnc' ? { at: nowISO(), by: 'import', reason: 'Imported as Do Not Contact' } : null,
        assignedTo: ('' + (rec.assignedTo || '')).trim(),
        notes: ('' + (rec.notes || '')).trim(),
        activities: acts, listings: [],
        lastContactedAt: latest(acts),
        createdAt: nowISO(), updatedAt: nowISO(),
      });
      arr.push(nr); res.added++; (res._new = res._new || []).push(nr); return;
    }
    var changed = false;
    ['agency', 'email', 'assignedTo'].forEach(function (k) {
      if (!existing[k] && rec[k]) { existing[k] = ('' + rec[k]).trim(); changed = true; }
    });
    if (!existing.phone && rec.phone) { existing.phone = formatPhone(rec.phone); existing.phoneType = typeOf(rec.phoneType); changed = true; }
    if (!existing.phone2 && rec.phone2 && normPhone(rec.phone2) !== normPhone(existing.phone)) { existing.phone2 = formatPhone(rec.phone2); existing.phone2Type = typeOf(rec.phone2Type); changed = true; }
    var note = ('' + (rec.notes || '')).trim();
    if (note && (existing.notes || '').indexOf(note) < 0) { existing.notes = existing.notes ? existing.notes + '\n' + note : note; changed = true; }
    // Only move a record forward from "Not Contacted"; never override a status someone set.
    var incoming = currentStatusName(rec.status);
    if (roleOf(existing.status) === 'new' && rec.status && isStatus(incoming) && roleOf(incoming) !== 'new') {
      var fromS = existing.status; existing.status = incoming; changed = true;
      if (roleOf(incoming) === 'dnc' && !existing.optOut) existing.optOut = { at: nowISO(), by: 'import', reason: 'Imported as Do Not Contact' };
      (res._status = res._status || []).push([existing, fromS]);
    }
    acts.forEach(function (a) {
      var has = existing.activities.some(function (x) { return x.type === a.type && x.createdAt === a.createdAt && (x.content || '') === a.content; });
      if (!has) { existing.activities.push(a); changed = true; }
    });
    var l = latest(existing.activities);
    if (l && (!existing.lastContactedAt || l > existing.lastContactedAt)) { existing.lastContactedAt = l; changed = true; }
    if (changed) { existing.updatedAt = nowISO(); res.merged++; } else res.unchanged++;
  });
  if (res.added || res.merged) writeAll(arr);
  var madeI = res._new || []; delete res._new; fireCreate(madeI, 'bulk');
  var stI = res._status || []; delete res._status; stI.forEach(function (x) { fireStatus(x[0], x[1], 'import'); });
  logger.info('realtors imported', { added: res.added, merged: res.merged, unchanged: res.unchanged, skipped: res.skipped });
  return res;
}

module.exports = {
  list: list, get: get, peek: peek, all: allNormalized, setFollowUps: setFollowUps, onCreate: onCreate, create: create, update: update, remove: remove,
  addActivity: addActivity, addListing: addListing, findDuplicate: findDuplicate, importMany: importMany, ensureReferralPartners: ensureReferralPartners, nameKey: nameKey,
  referralReport: referralReport, reviewCount: reviewCount, reviewList: reviewList, merge: merge, keepPartner: keepPartner,
  ACTIVITY_TYPES: ACTIVITY_TYPES, SOURCES: SOURCES,
  statusConfig: statusConfig, statusByRole: statusByRole, roleOf: roleOf, saveStatuses: saveStatuses, onStatusChange: onStatusChange, onRemove: onRemove,
  currentStatusName: currentStatusName, isStatus: isStatus,
  LOCKED_ROLES: LOCKED_ROLES, LEGACY_STATUS: LEGACY_STATUS,
};
// live list of status names (admins can change it)
Object.defineProperty(module.exports, 'STATUSES', { enumerable: true, get: statusLabels });
