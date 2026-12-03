'use strict';
/**
 * Company-wide sync store — makes clients, quotes and jobs SHARED across every
 * device/employee instead of living only in each phone's local storage.
 *
 * Model (per collection, file-backed JSON on the persistent disk):
 *   { rev: <int>, items: { <id>: entry } }
 *   entry (live)    = { data:<record>, du:<record.updatedAt>, deleted:false, rev }
 *   entry (deleted) = { deleted:true, delAt:<ISO>, rev }           // tombstone
 *
 * rev is a per-collection, server-assigned, monotonically increasing revision.
 * A change only bumps rev when it actually WINS (newer than what's stored), so a
 * device pushing its full state re-propagates only records that truly changed.
 *
 * Conflict rule = "most recent save wins" (last-write-wins by the record's own
 * updatedAt / the delete's timestamp). Node serializes requests, and each
 * push/pull does a synchronous read-modify-write, so there is no interleaving.
 */
const path = require('path');
const config = require('../config');
const store = require('../ai/store'); // atomic readJSON/writeJSON
const logger = require('../logger');

// Shared data lives next to the knowledge dir (e.g. /var/data/sync_clients.json).
const DIR = path.dirname(config.ai.dataDir);

// Whitelisted collections and the id field on each record.
const COLLECTIONS = { clients: 'clientId', quotes: 'quoteId', jobs: 'jobId', events: 'eventId', sampleCheckouts: 'checkoutId', clientNotes: 'noteId', rmInvoices: 'invoiceId' };

const fs = require('fs');
function fileFor(coll) { return path.join(DIR, 'sync_' + coll + '.json'); }
// A collection file that exists but can't be read is never treated as empty for a SAVE (the save would wipe every record on
// the server): pushChanges / pull / dedupeNumbers refuse with 'data_unreadable' instead. Plain reads (liveRecords, stats …,
// used by timers and screens all over the server) still get an empty list so nothing crashes, but the damaged file is copied
// aside and reported on the Data Health page (store.incidents()), and the empty copy is never kept in memory.
function loadFresh(coll) {
  var d, bad = false;
  try { d = store.readJSONGuarded(fileFor(coll), null); } catch (e) { if (e && e.code === 'data_unreadable') { bad = true; d = null; } else throw e; }
  if (!d || typeof d !== 'object' || typeof d.items !== 'object') d = { rev: 0, items: {} };
  if (bad) Object.defineProperty(d, '_unreadable', { value: true, enumerable: false });
  if (typeof d.rev !== 'number') d.rev = 0;
  return d;
}
// Every device asks for changes every ~20 seconds, for each of the 7 collections. Reading and parsing a collection file (the quotes file holds every
// quote's measurements, many MB) on every one of those requests kept the server busy and slowed the whole app down. So the parsed collection is kept in
// memory and only re-read when the file on disk changes (checked by its size and modified time). The kept copy is used only inside this file, by pull,
// stats, isDeleted and the writers; anything handed to other code (liveRecords) is a separate fresh copy, so no caller can change it by accident.
const CACHE = {};
function stamp(f) { try { const st = fs.statSync(f); return st.mtimeMs + ':' + st.size; } catch (e) { return ''; } }
function load(coll, strict) {
  const f = fileFor(coll), st = stamp(f), c = CACHE[coll];
  if (c && st && c.st === st) return c.d;
  const d = loadFresh(coll);
  if (d._unreadable) { delete CACHE[coll]; if (strict) throw unreadableErr(coll); return d; }
  CACHE[coll] = { st: st, d: d };
  return d;
}
function unreadableErr(coll) { const e = new Error('The saved ' + coll + ' file could not be read, so nothing was saved. Restore it from the latest backup.'); e.code = 'data_unreadable'; e.friendly = e.message; e.status = 503; return e; }
function refused(coll) { return { error: 'data_unreadable', message: unreadableErr(coll).message }; }
function save(coll, d) { store.writeJSON(fileFor(coll), d); CACHE[coll] = { st: stamp(fileFor(coll)), d: d }; }
function forget(coll) { delete CACHE[coll]; }

// The "version" of an entry for last-write-wins comparison.
// A timestamp for a change the SERVER makes to a record it just read: now, but never the same millisecond as (or before) the record's own
// last change, because a change is only taken when it is strictly newer (two writes in one millisecond would silently lose the second).
function stampAfter(prev) { var p = Date.parse(prev) || 0; return new Date(Math.max(Date.now(), p + 1)).toISOString(); }
function ver(e) { return e ? (e.deleted ? (e.delAt || '') : (e.du || '')) : ''; }

// A signed quote stays signed: a device that never saw the signature (its copy has no acceptedToken)
// can still save its edits, but the signed facts written by the server are kept on the record.
const SIGNED_FIELDS = ['acceptedAt', 'acceptedBy', 'acceptedToken', 'acceptedOptionName', 'acceptedOptions', 'acceptedTotal', 'acceptedPad', 'acceptedColors', 'acceptedCommission', 'acceptedTax', 'acceptedPadCatseq', 'acceptedPadName', 'closedAt', 'shareToken'];
function keepSigned(coll, rec, e) {
  if (coll !== 'quotes' || !e || e.deleted || !e.data) return rec;
  const old = e.data;
  if (!old.acceptedToken || (old.status !== 'ACCEPTED' && old.status !== 'CONVERTED_TO_JOB')) return rec;
  if (rec.acceptedToken) return rec;                      // this device knows about the signature: its copy is up to date
  if (rec.saleUndone && ((rec.saleUndone.was && rec.saleUndone.was.acceptedToken === old.acceptedToken) || (rec.saleUndone.signatures || []).some(function (x) { return x && x.token === old.acceptedToken; }))) return rec;   // an admin undid this sale (opened in error): not put back
  const out = Object.assign({}, rec);
  SIGNED_FIELDS.forEach(function (k) { if (old[k] !== undefined && (out[k] === undefined || out[k] === null || out[k] === '')) out[k] = old[k]; });
  // the pad the customer chose lives in the saved measurements: a device that missed the signature must not put the old pad back
  if (old.acceptedPadCatseq && old.snapshot && old.snapshot.padProduct && out.snapshot && typeof out.snapshot === 'object') out.snapshot = Object.assign({}, out.snapshot, { padProduct: old.snapshot.padProduct });
  if (out.status !== 'CONVERTED_TO_JOB' && out.status !== 'LOST') { out.status = old.status; if (old.status === 'ACCEPTED' && old.quoteTotal) out.quoteTotal = old.quoteTotal; }
  return out;
}

// ---- Quote and job NUMBERS are unique company-wide ----
// Each phone/computer counts numbers on its own, so two of them can hand out the same number. The server is the
// referee: a number already held by another quote (or job) is replaced with the next free one, and once the server
// has given a record its number, that number stays (a device with an older copy can't put the duplicate back).
const NUMBERED = { quotes: 'quoteNo', jobs: 'jobNo' };
function numOf(v) { const n = parseInt(v, 10); return isFinite(n) && n > 0 ? n : null; }
function numberBook(d, f) {
  const byNo = {}; let max = numOf(d.lastNo && d.lastNo[f]) || 0;
  Object.keys(d.items).forEach(function (id) { const e = d.items[id]; if (!e || e.deleted || !e.data) return; const n = numOf(e.data[f]); if (n == null) return; if (byNo[n] == null) byNo[n] = id; if (n > max) max = n; });
  return { byNo: byNo, max: max };
}
function takeNext(d, f, book) { book.max += 1; d.lastNo = d.lastNo || {}; d.lastNo[f] = book.max; return book.max; }
function settleNumber(coll, d, id, rec, e, book) {
  const f = NUMBERED[coll]; if (!f) return rec;
  const had = (e && !e.deleted && e.data) ? numOf(e.data[f]) : null;
  let n = numOf(rec[f]);
  if (had != null && book.byNo[had] === id) n = had;                               // the server's number for this record stays
  else if (n == null || (book.byNo[n] != null && book.byNo[n] !== id)) n = takeNext(d, f, book);   // missing or taken: next free
  if (n > book.max) { book.max = n; d.lastNo = d.lastNo || {}; d.lastNo[f] = n; }
  book.byNo[n] = id;
  if (numOf(rec[f]) === n) return rec;
  const out = Object.assign({}, rec); out[f] = n;
  if (coll === 'quotes' && rec[f] != null) out.renumberedFrom = numOf(rec[f]);
  return out;
}
/** Fix numbers that are already duplicated: the oldest record keeps the number, the others get new ones. Returns how many changed. */
function dedupeNumbers(coll) {
  const f = NUMBERED[coll]; if (!f) return 0;
  forget(coll); let d; try { d = load(coll, true); } catch (e) { if (e && e.code === 'data_unreadable') return 0; throw e; }
  const groups = {};
  Object.keys(d.items).forEach(function (id) { const e = d.items[id]; if (!e || e.deleted || !e.data) return; const n = numOf(e.data[f]); if (n == null) return; (groups[n] = groups[n] || []).push(id); });
  const book = numberBook(d, f); let changed = 0;
  Object.keys(groups).forEach(function (n) {
    const ids = groups[n]; if (ids.length < 2) return;
    ids.sort(function (a, b) { const x = d.items[a].data, y = d.items[b].data; return String(x.createdAt || x.updatedAt || '').localeCompare(String(y.createdAt || y.updatedAt || '')) || String(a).localeCompare(String(b)); });
    book.byNo[n] = ids[0];
    ids.slice(1).forEach(function (id) {
      const e = d.items[id], nn = takeNext(d, f, book);
      d.rev++; e.data = Object.assign({}, e.data, { [f]: nn }); if (coll === 'quotes') e.data.renumberedFrom = numOf(n); e.rev = d.rev;   // same updatedAt: every device takes the server copy
      book.byNo[nn] = id; changed++;
    });
  });
  if (changed) { save(coll, d); logger.info && logger.info('Renumbered duplicate ' + coll, { count: changed }); }
  return changed;
}

function pushChanges(coll, upserts, deletes) {
  try { return pushChangesInner(coll, upserts, deletes); }
  catch (e) { forget(coll); if (e && e.code === 'data_unreadable') return refused(coll); throw e; }   // a half-applied change must not stay in the kept copy
}
function pushChangesInner(coll, upserts, deletes) {
  if (!COLLECTIONS[coll]) return { error: 'unknown_collection' };
  var idField = COLLECTIONS[coll];
  var d = load(coll, true);
  var applied = 0;
  var book = NUMBERED[coll] ? numberBook(d, NUMBERED[coll]) : null;
  (upserts || []).forEach(function (rec) {
    if (!rec || typeof rec !== 'object') return;
    var id = rec[idField];
    if (!id) return;
    var du = rec.updatedAt || rec.createdAt || new Date().toISOString();
    var e = d.items[id];
    if (!e || du > ver(e)) {
      var data = keepSigned(coll, rec, e);
      if (book) data = settleNumber(coll, d, id, data, e, book);
      d.rev++; d.items[id] = { data: data, du: du, deleted: false, rev: d.rev }; applied++;
    }
  });
  (deletes || []).forEach(function (del) {
    if (!del) return;
    var id = del.id;
    if (!id) return;
    var delAt = del.deletedAt || new Date().toISOString();
    var e = d.items[id];
    if (!e || delAt > ver(e)) { d.rev++; d.items[id] = { deleted: true, delAt: delAt, rev: d.rev }; applied++; }
  });
  if (applied) save(coll, d);
  return { rev: d.rev, applied: applied };
}

function pull(coll, sinceRev) {
  if (!COLLECTIONS[coll]) return { rev: 0, upserts: [], deletes: [] };
  var d; try { d = load(coll, true); } catch (e) { if (e && e.code === 'data_unreadable') return Object.assign(refused(coll), { rev: parseInt(sinceRev, 10) || 0, upserts: [], deletes: [] }); throw e; }
  sinceRev = parseInt(sinceRev, 10) || 0;
  if (sinceRev >= d.rev) return { rev: d.rev, upserts: [], deletes: [] };   // nothing newer than what this device has
  var up = [], del = [];
  Object.keys(d.items).forEach(function (id) {
    var e = d.items[id];
    if (!e || e.rev <= sinceRev) return;
    if (e.deleted) del.push({ id: id, deletedAt: e.delAt });
    else up.push(e.data);
  });
  return { rev: d.rev, upserts: up, deletes: del };
}

// Live (non-deleted) records of a collection — used by referral stats.
function liveRecords(coll) {
  if (!COLLECTIONS[coll]) return [];
  var d = loadFresh(coll);   // a separate copy: callers may change what they get
  var out = [];
  Object.keys(d.items).forEach(function (id) { var e = d.items[id]; if (e && !e.deleted && e.data) out.push(e.data); });
  return out;
}

// True when the record was deleted (a tombstone exists). A record the server has never seen is NOT "deleted".
function isDeleted(coll, id) {
  if (!COLLECTIONS[coll] || !id) return false;
  var e = load(coll).items[id];
  return !!(e && e.deleted);
}

// The time a record was last saved or deleted ('' when the server has never seen it): a restore must be newer than this.
function versionOf(coll, id) {
  if (!COLLECTIONS[coll] || !id) return '';
  return ver(load(coll).items[id]);
}

function stats() {
  var out = {};
  Object.keys(COLLECTIONS).forEach(function (coll) {
    var d = load(coll);
    var live = 0, dead = 0;
    Object.keys(d.items).forEach(function (id) { if (d.items[id].deleted) dead++; else live++; });
    out[coll] = { rev: d.rev, live: live, deleted: dead };
  });
  return out;
}

module.exports = { stampAfter: stampAfter, COLLECTIONS: COLLECTIONS, dedupeNumbers: dedupeNumbers, pushChanges: pushChanges, pull: pull, stats: stats, liveRecords: liveRecords, isDeleted: isDeleted, versionOf: versionOf };
