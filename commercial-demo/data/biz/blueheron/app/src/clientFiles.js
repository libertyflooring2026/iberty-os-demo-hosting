'use strict';
/**
 * FIX CLIENT FILES (Marcus only; Tools → Management).
 *
 * A client's file shows only the quotes, jobs, appointments and notes attached to THAT client record. Before Nov 11, phones with full
 * storage left records attached to a client that no longer exists or is hidden: e.g. a quick quote is started on a hidden
 * placeholder client and later assigned to the real client; on a full phone part of that move failed (and appointments were never
 * moved), so Molly Webster's signed quote, job and installation sat in no visible file. The same problem made duplicate clients.
 *
 * check(): what needs fixing (nothing is changed):
 *   - records with no client file: attached to a client that is missing, deleted or a hidden placeholder; with the client on file
 *     who is clearly the same person (same phone / email / street address, or the same name) when there is one;
 *   - the same customer in two files: clients with the same phone, email or full name.
 * combine(from, into): moves EVERYTHING attached to `from` into `into` (quotes, jobs, appointments, notes, sample checkouts,
 *   Catalog invoices, customer links, photos, payments, Receivables invoices). `from`, if it is a client record, is ARCHIVED
 *   with a note (Unarchive brings it back), never deleted. Only by a person's tap; never automatic.
 */
const sync = require('./data/syncStore');
const quoteShare = require('./quoteShare');
const logger = require('./logger');

const COLLS = ['quotes', 'jobs', 'events', 'clientNotes', 'sampleCheckouts', 'rmInvoices'];

function digits10(v) { return String(v || '').replace(/\D/g, '').slice(-10); }
function words(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function nameOf(c) { return (((c.firstName || '') + ' ' + (c.lastName || '')).trim() || c.companyName || '').trim(); }
function money(n) { return '$' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function day(iso) { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' }); }

/** Everything attached to each client id, from the team server. */
function byClient() {
  const out = {};
  COLLS.forEach(function (coll) {
    sync.liveRecords(coll).forEach(function (r) {
      if (!r || !r.clientId) return;
      const g = out[r.clientId] || (out[r.clientId] = { quotes: [], jobs: [], events: [], clientNotes: [], sampleCheckouts: [], rmInvoices: [] });
      g[coll].push(r);
    });
  });
  return out;
}
function describe(g) {
  const lines = [];
  g.quotes.slice().sort(function (a, b) { return String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')); }).forEach(function (q) {
    lines.push('Quote #' + (q.quoteNo || '?') + (q.projectName ? ' ' + q.projectName : '') + ' · ' + String(q.status || '').toLowerCase().replace(/_/g, ' ') + (q.acceptedTotal || q.quoteTotal ? ' · ' + money(q.acceptedTotal || q.quoteTotal) : ''));
  });
  g.jobs.forEach(function (j) { lines.push('Job #' + (j.jobNo || '?') + ' · ' + String(j.status || '').toLowerCase().replace(/_/g, ' ')); });
  g.events.slice().sort(function (a, b) { return String(a.startDateTime || '').localeCompare(String(b.startDateTime || '')); }).forEach(function (e) {
    lines.push(String(e.eventType || 'Appointment').charAt(0) + String(e.eventType || 'appointment').slice(1).toLowerCase().replace(/_/g, ' ') + (e.startDateTime ? ' ' + day(e.startDateTime) : '') + (e.title ? ' · ' + e.title : ''));
  });
  if (g.clientNotes.length) lines.push(g.clientNotes.length + ' note' + (g.clientNotes.length > 1 ? 's' : ''));
  if (g.sampleCheckouts.length) lines.push(g.sampleCheckouts.length + ' sample checkout' + (g.sampleCheckouts.length > 1 ? 's' : ''));
  if (g.rmInvoices.length) lines.push(g.rmInvoices.length + ' Catalog invoice' + (g.rmInvoices.length > 1 ? 's' : ''));
  return lines;
}
function count(g) { return g ? COLLS.reduce(function (t, c) { return t + g[c].length; }, 0) : 0; }
/** Who records belong to, from what they carry (quotes keep the client's details; links keep name and phone). */
function identity(clientId, g, links) {
  const id = { client: '', firstName: '', phone: '', email: '', address: '' };
  g.quotes.forEach(function (q) { const s = q.clientSnapshot || {}; if (!id.client && (s.firstName || s.lastName)) { id.client = ((s.firstName || '') + ' ' + (s.lastName || '')).trim(); id.firstName = s.firstName || ''; }
    id.phone = id.phone || s.phone || ''; id.email = id.email || s.email || ''; id.address = id.address || s.propertyAddress || q.jobSite || ''; });
  (links[clientId] || []).forEach(function (sn) { if (!id.client && sn.client) { id.client = sn.client; id.firstName = sn.firstName || ''; } id.phone = id.phone || sn.phone || ''; id.email = id.email || sn.email || ''; id.address = id.address || sn.address || ''; });
  if (!id.client) g.events.forEach(function (e) { if (!id.client && e.clientName) id.client = e.clientName; });
  return id;
}
function linksByClient() {
  const out = {};
  require('./quoteRecovery').allLinks().forEach(function (sn) { if (sn && sn.clientId) (out[sn.clientId] = out[sn.clientId] || []).push(sn); });
  return out;
}

function check() {
  const clients = {}; sync.liveRecords('clients').forEach(function (c) { if (c && c.clientId) clients[c.clientId] = c; });
  const groups = byClient(), links = linksByClient(), matchesFor = require('./quoteRecovery').matchesFor;
  // 1. records with no visible client file
  const orphans = [];
  Object.keys(groups).forEach(function (cid) {
    const c = clients[cid], g = groups[cid];
    if (c && !c.unassigned && !c.archived) return;
    if (!count(g)) return;
    const who = identity(cid, g, links);
    orphans.push({ clientId: cid, why: !c ? (sync.isDeleted('clients', cid) ? 'Its client was deleted' : 'Its client never reached the team server') : c.unassigned ? 'Its client is a hidden quick-quote placeholder' : 'Its client is archived',
      archived: !!(c && c.archived), name: who.client || (c ? nameOf(c) : ''), phone: who.phone, email: who.email, address: who.address,
      items: describe(g), count: count(g), matches: matchesFor(who, cid).filter(function (m) { return !clients[m.clientId] || !clients[m.clientId].unassigned; }),
      latest: g.quotes.concat(g.jobs, g.events).reduce(function (m, r) { return String(r.updatedAt || r.createdAt || '') > m ? String(r.updatedAt || r.createdAt) : m; }, '') });
  });
  orphans.sort(function (a, b) { return b.latest.localeCompare(a.latest); });
  // 2. the same customer in two (or more) visible files
  const live = Object.keys(clients).map(function (k) { return clients[k]; }).filter(function (c) { return !c.archived && !c.unassigned && nameOf(c); });
  const parent = {}; function root(x) { while (parent[x] && parent[x] !== x) x = parent[x]; return x; } function join(a, b) { const ra = root(a), rb = root(b); if (ra !== rb) parent[ra] = rb; }
  const seen = {}, why = {};
  live.forEach(function (c) {
    parent[c.clientId] = parent[c.clientId] || c.clientId;
    [['phone', digits10(c.phone).length === 10 ? digits10(c.phone) : ''], ['email', String(c.email || '').trim().toLowerCase()], ['name', words(nameOf(c)).split(' ').length >= 2 ? words(nameOf(c)) : '']].forEach(function (kv) {
      if (!kv[1]) return; const k = kv[0] + ':' + kv[1];
      if (seen[k]) { join(c.clientId, seen[k]); const r = seen[k]; why[c.clientId + '|' + r] = kv[0]; } else seen[k] = c.clientId;
    });
  });
  const sets = {};
  live.forEach(function (c) { const r = root(c.clientId); (sets[r] = sets[r] || []).push(c); });
  const duplicates = [];
  Object.keys(sets).forEach(function (r) {
    const members = sets[r]; if (members.length < 2) return;
    const reasons = {}; Object.keys(why).forEach(function (k) { const ids = k.split('|'); if (members.some(function (m) { return m.clientId === ids[0]; })) reasons['same ' + why[k]] = 1; });
    const rows = members.map(function (c) { const g = groups[c.clientId]; return { clientId: c.clientId, name: nameOf(c), company: c.companyName || '', phone: c.phone || '', email: c.email || '', address: c.propertyAddress || '',
      createdAt: c.createdAt || '', items: g ? describe(g) : [], count: count(g) }; })
      .sort(function (a, b) { return (b.count - a.count) || String(a.createdAt).localeCompare(String(b.createdAt)); });
    duplicates.push({ why: Object.keys(reasons), clients: rows, keep: rows[0].clientId });
  });
  duplicates.sort(function (a, b) { return a.clients[0].name.localeCompare(b.clients[0].name); });
  return { orphans: orphans, duplicates: duplicates, checkedAt: new Date().toISOString() };
}

/** Move everything attached to `fromId` into client `intoId`. me = the signed-in owner. */
function combine(fromId, intoId, me) {
  fromId = String(fromId || ''); intoId = String(intoId || '');
  const into = sync.liveRecords('clients').filter(function (c) { return c && c.clientId === intoId; })[0];
  if (!into || into.archived || into.unassigned) return { ok: false, status: 404, message: 'That client file wasn’t found.' };
  if (!fromId || fromId === intoId) return { ok: false, status: 400, message: 'Pick a different client to move these into.' };
  const now = new Date().toISOString(), who = (me && me.name) || 'Marcus', moved = {};
  const snap = { firstName: into.firstName || '', lastName: into.lastName || '', email: into.email || '', phone: into.phone || '', propertyAddress: into.propertyAddress || '' };
  COLLS.forEach(function (coll) {
    const recs = sync.liveRecords(coll).filter(function (r) { return r && r.clientId === fromId; });
    if (!recs.length) return;
    sync.pushChanges(coll, recs.map(function (r) { const n = Object.assign({}, r, { clientId: intoId, updatedAt: now }); if (coll === 'quotes') n.clientSnapshot = Object.assign({}, snap); return n; }), []);
    moved[coll] = recs.length;
  });
  let links = 0;
  require('./quoteRecovery').allLinks().forEach(function (sn) { if (sn && sn.clientId === fromId) { const s2 = quoteShare.load(sn.token); if (s2) { s2.clientId = intoId; quoteShare.save(s2); links++; } } });
  if (links) moved.links = links;
  try { const n = require('./clientPhotos').move(fromId, intoId); if (n) moved.photos = n; } catch (e) { /* no photos */ }
  try { const n = require('./payrilla').reassignClient(fromId, intoId); if (n) moved.payments = n; } catch (e) { logger.warn('combine_payments_failed', { msg: e && e.message }); }
  try { const n = require('./receivables/ledger').reassignClient(me, fromId, intoId); if (n) moved.invoices = n; } catch (e) { logger.warn('combine_invoices_failed', { msg: e && e.message }); }
  const from = sync.liveRecords('clients').filter(function (c) { return c && c.clientId === fromId; })[0];
  if (from) sync.pushChanges('clients', [Object.assign({}, from, { archived: true, updatedAt: now, archivedNote: 'Combined into ' + nameOf(into) + ' on ' + day(now) + ' by ' + who + '; everything in it was moved there' })], []);
  logger.info('client_files_combined', { from: fromId, into: intoId, by: who, moved: moved });
  return { ok: true, moved: moved, archived: !!from, into: { clientId: intoId, name: nameOf(into) } };
}

module.exports = { check: check, combine: combine };
