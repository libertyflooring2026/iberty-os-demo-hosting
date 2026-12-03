'use strict';
/**
 * Archived quotes (Tools → Archived quotes), one list for the whole company.
 *
 * "Delete" on a client's quote no longer destroys it: the full quote is kept here and the quote is taken off the
 * client's Quotes page (and everything else, exactly as a delete did). From the archive it can be put back
 * (Restore) or deleted for good (Marcus / admins only).
 *
 * The archive is one JSON file next to the other data files, so backups carry it.
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const sync = require('./data/syncStore');

const FILE = process.env.QUOTE_ARCHIVE_FILE || path.join(path.dirname(config.ai.dataDir), 'quote_archive.json');
const MAX = 5000;

function str(v, max) { return String(v == null ? '' : v).slice(0, max || 300); }
function read() { try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); return j && Array.isArray(j.items) ? j : { items: [] }; } catch (e) { return { items: [] }; } }
function write(j) { fs.mkdirSync(path.dirname(FILE), { recursive: true }); const tmp = FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(j)); fs.renameSync(tmp, FILE); }
function live(coll, idField, id) { return sync.liveRecords(coll).filter(function (r) { return r && r[idField] === id; })[0] || null; }
function clientName(c) { return c ? ([c.firstName, c.lastName].filter(Boolean).join(' ').trim() || c.company || c.ccompany || '') : ''; }
function labelOf(q) { return str(q.projectName || (q.projectDetails && q.projectDetails.jobName) || '', 120) || ('Quote #' + (q.quoteNo || '')); }
function fail(status, error, message) { return { ok: false, status: status, error: error, message: message }; }

/** Archive a quote: keep the newest copy we have (the device's or the server's), then remove it everywhere. */
function archive(me, body) {
  body = body || {};
  const sent = body.quote && typeof body.quote === 'object' ? body.quote : null;
  const id = str((sent && sent.quoteId) || body.quoteId, 120);
  if (!id) return fail(400, 'quote_required', 'Which quote?');
  const onServer = live('quotes', 'quoteId', id);
  let q = sent && sent.quoteId === id ? sent : null;
  if (onServer && (!q || String(onServer.updatedAt || '') > String(q.updatedAt || ''))) q = onServer;
  if (!q) return fail(404, 'not_found', 'That quote wasn’t found.');
  const c = q.clientId ? live('clients', 'clientId', q.clientId) : null;
  const now = new Date().toISOString();
  const entry = {
    id: id, archivedAt: now, archivedBy: str((me && me.name) || body.by || 'Someone', 80),
    clientId: str(q.clientId, 80), clientName: clientName(c) || clientName(q.clientSnapshot) || '',
    quoteNo: q.quoteNo == null ? null : q.quoteNo, name: labelOf(q), total: Number(q.quoteTotal) || 0,
    status: str(q.status, 30), salesperson: str(q.salesperson || q.createdBy, 80), sent: !!(q.sentAt || q.shareToken),
    quote: q,
  };
  const j = read();
  j.items = j.items.filter(function (x) { return x && x.id !== id; });
  j.items.unshift(entry);
  if (j.items.length > MAX) j.items = j.items.slice(0, MAX);
  write(j);
  // Gone from every device: a tombstone newer than any copy of the quote.
  if (!sync.isDeleted('quotes', id)) sync.pushChanges('quotes', [], [{ id: id, deletedAt: sync.stampAfter([sync.versionOf('quotes', id), q.updatedAt || ''].sort().pop()) }]);
  return { ok: true, entry: summary(entry) };
}

function summary(e) {
  const c = e.clientId ? live('clients', 'clientId', e.clientId) : null;
  return { id: e.id, archivedAt: e.archivedAt, archivedBy: e.archivedBy, clientId: e.clientId, clientName: clientName(c) || e.clientName,
    clientOnFile: !!c, quoteNo: e.quoteNo, name: e.name, total: e.total, status: e.status, salesperson: e.salesperson, sent: e.sent,
    jobMade: !!(e.quote && e.quote.convertedJobId) };
}
function list() { return { items: read().items.map(summary) }; }

/** Put an archived quote back in its client's Quotes page, exactly as it was. */
function restore(me, body) {
  const id = str(body && body.id, 120);
  const j = read(), e = j.items.filter(function (x) { return x && x.id === id; })[0];
  if (!e) return fail(404, 'not_found', 'That archived quote wasn’t found.');
  if (!e.clientId || !live('clients', 'clientId', e.clientId)) return fail(409, 'client_gone', 'The client this quote belongs to is no longer on file, so it can’t go back.');
  let rec = live('quotes', 'quoteId', id);
  if (!rec) {
    // newer than the delete, so every device takes it back
    const after = [sync.versionOf('quotes', id), e.quote.updatedAt || ''].sort().pop();
    rec = Object.assign({}, e.quote, { updatedAt: sync.stampAfter(after) });
    delete rec.deleted; delete rec.deletedAt;
    sync.pushChanges('quotes', [rec], []);
    rec = live('quotes', 'quoteId', id);
    if (!rec) return fail(500, 'not_saved', 'Could not put the quote back. Nothing was changed.');
  }
  j.items = j.items.filter(function (x) { return x && x.id !== id; });
  write(j);
  return { ok: true, quote: rec, by: (me && me.name) || '' };
}

/** Delete an archived quote for good (Marcus / admins). */
function purge(me, body) {
  const id = str(body && body.id, 120);
  const j = read(), e = j.items.filter(function (x) { return x && x.id === id; })[0];
  if (!e) return fail(404, 'not_found', 'That archived quote wasn’t found.');
  j.items = j.items.filter(function (x) { return x && x.id !== id; });
  write(j);
  const still = live('quotes', 'quoteId', id);   // a device that was offline saved it again since: it goes too
  if (still) sync.pushChanges('quotes', [], [{ id: id, deletedAt: sync.stampAfter(sync.versionOf('quotes', id)) }]);
  return { ok: true, id: id };
}

module.exports = { archive: archive, list: list, restore: restore, purge: purge, FILE: FILE };
