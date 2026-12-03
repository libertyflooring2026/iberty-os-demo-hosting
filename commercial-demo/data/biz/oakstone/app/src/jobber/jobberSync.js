'use strict';
/**
 * Imported FULL IMPORT (Step 1C) — read-only. Walks every page of each core
 * collection and mirrors the records into the raw store (id-keyed, so re-running
 * updates in place and never duplicates). Uses the SAME field selections proven
 * by the sample fetch, so it is reliable. Richer fields and client linkage come
 * in the matching step.
 */
const client = require('./jobberClient');
const store = require('./jobberStore');
const sync = require('../data/syncStore'); // company-wide clients collection (the app's Clients page)
const date = require('../ai/tools/dateService'); // business-timezone period boundaries
const logger = require('../logger');
const realtorStore = require('../realtors/realtorStore'); // referral partners (credit for referrals)

// Proven, conservative selections (validated by the sample fetch).
// Imported API 2025-04-16: a client/user `name` is a Name object (needs selections),
// so reference clients by firstName/lastName/companyName and users by name { full }.
const CLIENT_REF = 'client { id firstName lastName companyName }';
const SALES_REF = 'salesperson { id name { full } }';
const FIELD_SETS = {
  clients: 'id firstName lastName companyName emails { address }',
  jobs: 'id jobNumber title jobStatus startAt endAt total createdAt completedAt ' + CLIENT_REF + ' ' + SALES_REF + ' visits(first: 15) { nodes { id title startAt endAt } }',
  quotes: 'id quoteNumber quoteStatus amounts { total } ' + CLIENT_REF + ' createdAt sentAt transitionedAt ' + SALES_REF,
  invoices: 'id invoiceNumber invoiceStatus amounts { total } ' + CLIENT_REF + ' issuedDate ' + SALES_REF,
  properties: 'id address { city province } ',
};
// salesperson.name is now a Name object { full }; tolerate the old string too.
function repName(sp) {
  if (!sp || !sp.name) return null;
  var n = sp.name;
  if (typeof n === 'object') return n.full || [n.first, n.last].filter(Boolean).join(' ') || null;
  return n;
}

async function fullImport(opts) {
  opts = opts || {};
  const startedAt = store.nowISO();
  const result = { startedAt: startedAt, collections: {}, totals: { checked: 0, created: 0, updated: 0, unchanged: 0 } };

  let acct = null;
  try { acct = await client.fetchAccount(); } catch (e) { result.accountError = (e && e.friendly) || 'Account query failed.'; }
  const acctId = acct && acct.id;

  const names = Object.keys(FIELD_SETS);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    try {
      const r = await client.fetchAll(name, FIELD_SETS[name], { pageSize: 100 });
      let created = 0, updated = 0, unchanged = 0, checked = 0;
      r.nodes.forEach(function (node) {
        if (!node || !node.id) return;
        checked++;
        const res = store.rawUpsert(name, node.id, { raw: node, jobberUpdatedAt: node.updatedAt || null, jobberAccountId: acctId });
        if (res === 'created') created++; else if (res === 'updated') updated++; else unchanged++;
      });
      result.collections[name] = { ok: true, totalCount: r.totalCount, pages: r.pages, checked: checked, created: created, updated: updated, unchanged: unchanged };
      result.totals.checked += checked; result.totals.created += created; result.totals.updated += updated; result.totals.unchanged += unchanged;
      logger.info('jobber import collection', { collection: name, checked: checked, created: created, updated: updated });
    } catch (e) {
      result.collections[name] = { ok: false, error: (e && e.friendly) || 'Import failed.' };
      logger.warn('jobber import collection failed', { collection: name, msg: e && e.message });
    }
  }

  result.finishedAt = store.nowISO();
  const anyError = names.some(function (n) { return result.collections[n] && !result.collections[n].ok; });
  store.addSyncRun({
    id: 'run_' + Date.now().toString(36), type: 'full_import',
    startedAt: startedAt, finishedAt: result.finishedAt,
    checked: result.totals.checked, created: result.totals.created, updated: result.totals.updated, failed: 0,
    status: anyError ? 'partial' : 'completed',
  });
  try { const conn = store.getConnection(); if (conn) { conn.lastAttemptedSyncAt = startedAt; conn.lastSuccessfulSyncAt = result.finishedAt; store.saveConnection(conn); } } catch (e) {}
  return result;
}

// ---------------------------------------------------------------------------
// Bring Imported CLIENTS into the app's Clients page (the shared `clients`
// collection). Read from the old system, write Oak & Stone client records. Re-runnable:
// matched by jobberClientId so a second run updates in place (no duplicates).
// Reversible: every imported client carries jobberSource:true + jobberClientId.
// ---------------------------------------------------------------------------

// Tiered client selections — try full (phone + address), then phone-only, then
// name+email. A GraphQL query fails whole if any field is wrong, so this keeps
// the most detail Imported actually supports without a round-trip to fix a name.
const CLIENT_TIERS = [
  { name: 'full', fields: 'id firstName lastName companyName emails { address } phones { number } billingAddress { street1 street2 city province postalCode }' },
  { name: 'phone', fields: 'id firstName lastName companyName emails { address } phones { number }' },
  { name: 'basic', fields: 'id firstName lastName companyName emails { address }' },
];

async function fetchClientsTiered(limit) {
  var pageSize = limit ? Math.min(limit, 100) : 100;
  var maxPages = limit ? 1 : 200;
  var lastErr = null;
  for (var i = 0; i < CLIENT_TIERS.length; i++) {
    try {
      var r = await client.fetchAll('clients', CLIENT_TIERS[i].fields, { pageSize: pageSize, maxPages: maxPages });
      return { tier: CLIENT_TIERS[i].name, nodes: r.nodes, totalCount: r.totalCount, note: lastErr };
    } catch (e) { lastErr = (e && e.friendly) || 'query failed'; }
  }
  var err = new Error('clients_fetch_failed'); err.friendly = lastErr || 'Could not read clients from the old system.'; throw err;
}

function formatAddress(a) { if (!a) return ''; return [a.street1, a.street2, a.city, a.province, a.postalCode].filter(Boolean).join(', '); }
function genClientId() { return 'c_jb_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7); }
function num(v) { var n = parseFloat(v); return isNaN(n) ? 0 : n; }

// Build a per-Imported-client financial rollup from the raw mirror (jobs, quotes,
// invoices). Customer value = sum of job totals (jobs = booked work); quotes give
// quoted vs. won and what's still out. Keyed by Imported client id.
function clientFinancials() {
  var map = {};
  function ensure(cid) {
    if (!map[cid]) map[cid] = { customerValue: 0, jobCount: 0, jobs: [], quotedTotal: 0, wonTotal: 0, openQuoteCount: 0, openQuoteTotal: 0, quotes: [], invoicedTotal: 0, invoiceCount: 0, lastJobAt: null };
    return map[cid];
  }
  store.rawList('jobs').forEach(function (rec) {
    var j = (rec && rec.raw) || {}; var cid = j.client && j.client.id; if (!cid) return;
    var s = ensure(cid); var t = num(j.total);
    s.customerValue += t; s.jobCount++;
    s.jobs.push({ number: j.jobNumber, title: j.title || '', status: j.jobStatus || '', total: t, start: j.startAt || null, end: j.endAt || null, rep: repName(j.salesperson) });
    var d = j.endAt || j.startAt; if (d && (!s.lastJobAt || d > s.lastJobAt)) s.lastJobAt = d;
  });
  store.rawList('quotes').forEach(function (rec) {
    var q = (rec && rec.raw) || {}; var cid = q.client && q.client.id; if (!cid) return;
    var s = ensure(cid); var t = num(q.amounts && q.amounts.total); var st = String(q.quoteStatus || '').toLowerCase();
    s.quotedTotal += t;
    if (st === 'converted' || st === 'approved') s.wonTotal += t;
    if (st === 'awaiting_response' || st === 'sent' || st === 'changes_requested') { s.openQuoteCount++; s.openQuoteTotal += t; }
    s.quotes.push({ number: q.quoteNumber, status: q.quoteStatus || '', total: t, date: q.createdAt || null, sent: q.sentAt || null, rep: repName(q.salesperson) });
  });
  store.rawList('invoices').forEach(function (rec) {
    var inv = (rec && rec.raw) || {}; var cid = inv.client && inv.client.id; if (!cid) return;
    var s = ensure(cid); s.invoicedTotal += num(inv.amounts && inv.amounts.total); s.invoiceCount++;
  });
  Object.keys(map).forEach(function (cid) {
    var s = map[cid];
    s.jobs.sort(function (a, b) { return String(b.start || '').localeCompare(String(a.start || '')); });
    s.quotes.sort(function (a, b) { return String(b.date || '').localeCompare(String(a.date || '')); });
    s.jobs = s.jobs.slice(0, 30); s.quotes = s.quotes.slice(0, 30);
  });
  return map;
}

// ---------------------------------------------------------------------------
// Financial REPORT from the raw mirror: quotes created, quotes won, jobs sold,
// per standard period (today / this week / this month / this year), broken down
// by salesperson, plus a current "open quotes" snapshot. All read-only.
// ---------------------------------------------------------------------------
function spName(x) { return (x && repName(x.salesperson)) || 'Unassigned'; }
function isWon(status) { var st = String(status || '').toLowerCase(); return st === 'converted' || st === 'approved'; }
function isOpenQuote(status) { var st = String(status || '').toLowerCase(); return st === 'awaiting_response' || st === 'sent' || st === 'changes_requested'; }

function report() {
  var quotes = store.rawList('quotes').map(function (r) { return (r && r.raw) || {}; });
  var jobs = store.rawList('jobs').map(function (r) { return (r && r.raw) || {}; });

  var spSet = {};
  var openCount = 0, openTotal = 0;
  quotes.forEach(function (q) { spSet[spName(q)] = 1; if (isOpenQuote(q.quoteStatus)) { openCount++; openTotal += num(q.amounts && q.amounts.total); } });
  jobs.forEach(function (j) { spSet[spName(j)] = 1; });

  var out = { generatedAt: store.nowISO(), salespeople: Object.keys(spSet).sort(), openQuotes: { count: openCount, total: openTotal }, periods: {} };
  var periodNames = ['today', 'this_week', 'this_month', 'this_year'];

  periodNames.forEach(function (name) {
    var pr = date.resolvePeriod(name);
    var b = { label: pr.label, quotesCreated: { count: 0, total: 0 }, quotesWon: { count: 0, total: 0 }, jobsSold: { count: 0, total: 0 }, bySalesperson: {} };
    function sp(n) { if (!b.bySalesperson[n]) b.bySalesperson[n] = { quotesCreated: { count: 0, total: 0 }, quotesWon: { count: 0, total: 0 }, jobsSold: { count: 0, total: 0 } }; return b.bySalesperson[n]; }
    quotes.forEach(function (q) {
      var t = num(q.amounts && q.amounts.total), who = spName(q);
      if (date.inRange(q.createdAt, pr.start, pr.end)) { b.quotesCreated.count++; b.quotesCreated.total += t; var a = sp(who); a.quotesCreated.count++; a.quotesCreated.total += t; }
      var wonDate = q.transitionedAt || q.createdAt;
      if (isWon(q.quoteStatus) && date.inRange(wonDate, pr.start, pr.end)) { b.quotesWon.count++; b.quotesWon.total += t; var w = sp(who); w.quotesWon.count++; w.quotesWon.total += t; }
    });
    jobs.forEach(function (j) {
      var t = num(j.total), who = spName(j);
      var soldDate = j.createdAt || j.startAt;
      if (date.inRange(soldDate, pr.start, pr.end)) { b.jobsSold.count++; b.jobsSold.total += t; var s = sp(who); s.jobsSold.count++; s.jobsSold.total += t; }
    });
    out.periods[name] = b;
  });
  return out;
}


// ---------------------------------------------------------------------------
// Lead source / referral source from the old system. The raw values arrive in whatever
// shape Imported uses (a plain field, an object, or a custom-field list), so these
// helpers read them defensively.
// ---------------------------------------------------------------------------
var TEXT_KEYS = ['full', 'name', 'label', 'valueText', 'sourceText', 'text', 'value', 'title', 'displayName'];
function pickText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.replace(/\s+/g, ' ').trim();
  if (Array.isArray(v)) { for (var i = 0; i < v.length; i++) { var s = pickText(v[i]); if (s) return s; } return ''; }
  if (typeof v === 'object') {
    for (var k = 0; k < TEXT_KEYS.length; k++) { var s2 = pickText(v[TEXT_KEYS[k]]); if (s2) return s2; }
    var nm = [v.first, v.last].filter(Boolean).join(' ') || [v.firstName, v.lastName].filter(Boolean).join(' ');
    if (nm) return nm.trim();
  }
  return '';
}
// A custom-field entry: { label, valueText | valueNumeric | valueDropdown | valueLink | ... }.
function customEntryValue(e) {
  if (!e || typeof e !== 'object') return '';
  var keys = Object.keys(e);
  for (var i = 0; i < keys.length; i++) {
    if (!/^value/i.test(keys[i])) continue;
    var v = e[keys[i]];
    if (v == null || v === '') continue;
    var s = pickText(typeof v === 'object' ? v : String(v));
    if (s) return s;
  }
  return '';
}
function deriveReferral(raw) {
  var out = { leadSource: '', referralSource: '' };
  if (!raw) return out;
  Object.keys(raw).forEach(function (fname) {
    var val = raw[fname];
    if (val == null) return;
    var list = Array.isArray(val) ? val : null;
    // custom fields: a list of labelled entries
    if (list && list.length && list.some(function (e) { return e && typeof e === 'object' && typeof e.label === 'string'; })) {
      list.forEach(function (e) {
        if (!e || typeof e.label !== 'string') return;
        var label = e.label.toLowerCase(), v = customEntryValue(e);
        if (!v) return;
        if (/lead\s*source|how.*hear/.test(label)) { if (!out.leadSource) out.leadSource = v; }
        else if (/referr/.test(label)) { if (!out.referralSource) out.referralSource = v; }
      });
      return;
    }
    var txt = pickText(val);
    if (!txt) return;
    if (/referr/i.test(fname)) { if (!out.referralSource) out.referralSource = txt; }
    else if (/lead|source|attribut/i.test(fname)) { if (!out.leadSource) out.leadSource = txt; }
  });
  return out;
}
// Imported's lead-source labels → this app's Referral type list.
function mapLeadSource(s) {
  var x = String(s || '').toLowerCase();
  if (!x) return null;
  if (/realtor|real estate|agent/.test(x)) return 'Realtor';
  if (/past client|repeat/.test(x)) return 'Past Client';
  if (/client referral|customer referral|referral|word of mouth/.test(x)) return 'Client Referral';
  if (/builder/.test(x)) return 'Builder';
  if (/design/.test(x)) return 'Designer';
  if (/contractor/.test(x)) return 'Contractor';
  if (/google/.test(x)) return 'Google';
  if (/\bai\b|chatgpt|chat gpt|claude|gemini|perplexity|copilot/.test(x)) return 'AI';
  if (/website|web site|online/.test(x)) return 'Website';
  if (/facebook/.test(x)) return 'Facebook';
  if (/instagram/.test(x)) return 'Instagram';
  if (/nextdoor/.test(x)) return 'Nextdoor';
  if (/homeadvisor|angi/.test(x)) return 'HomeAdvisor / Angi';
  if (/walk/.test(x)) return 'Walk-In';
  if (/vendor/.test(x)) return 'Vendor';
  if (/employee/.test(x)) return 'Employee';
  return 'Other';
}

async function importClientsToApp(opts) {
  opts = opts || {};
  var limit = opts.all ? null : Math.min(Math.max(parseInt(opts.limit, 10) || 10, 1), 500);
  var fetched = await fetchClientsTiered(limit);
  var nodes = fetched.nodes || [];
  if (limit && nodes.length > limit) nodes = nodes.slice(0, limit);

  // Index existing app clients by their Imported id so re-runs update in place.
  var existing = sync.liveRecords('clients');
  var byJobber = {};
  existing.forEach(function (c) { if (c && c.jobberClientId) byJobber[c.jobberClientId] = c; });

  // Per-client financial rollup from the imported jobs/quotes/invoices.
  var fin = clientFinancials();

  // Lead source + referral source (separate pass — never blocks the main import).
  var refMeta = { ok: false, candidates: [], used: [], errors: [] };
  var refRaw = {};
  try {
    var rr = await client.fetchClientReferralData();
    refRaw = rr.byClient || {};
    refMeta = { ok: rr.used.length > 0, candidates: rr.candidates, used: rr.used, errors: rr.errors };
  } catch (e) { refMeta.errors.push((e && (e.friendly || e.message)) || 'referral fetch failed'); }

  var now = new Date().toISOString();
  var upserts = [], created = 0, updated = 0;
  nodes.forEach(function (n) {
    if (!n || !n.id) return;
    var email = (n.emails && n.emails[0] && n.emails[0].address) || '';
    var phone = (n.phones && n.phones[0] && n.phones[0].number) || '';
    var addr = formatAddress(n.billingAddress);
    var first = n.firstName || '', last = n.lastName || '';
    if (!first && !last && n.companyName) { first = n.companyName; last = ''; }
    var ex = byJobber[n.id];
    var cid = (ex && ex.clientId) || genClientId();
    var rec = {
      clientId: cid,
      firstName: first, lastName: last, companyName: n.companyName || '',
      email: email, phone: phone,
      propertyAddress: addr || (ex && ex.propertyAddress) || '',
      referralType: (ex && ex.referralType) || null,
      referralSourceName: (ex && ex.referralSourceName) || '',
      referralRealtorId: (ex && ex.referralRealtorId) || undefined,
      assignedSalesperson: (ex && ex.assignedSalesperson) || '',
      archived: false,
      jobberClientId: n.id, jobberSource: true,
      jobberPropertyId: (ex && ex.jobberPropertyId) || null,
      primaryPropertyId: (ex && ex.primaryPropertyId) || null,
      importedFromJobberAt: (ex && ex.importedFromJobberAt) || now,
      properties: addr ? [{ propertyId: 'p_' + cid, address: addr, jobberPropertyId: null }] : ((ex && ex.properties) || []),
      createdAt: (ex && ex.createdAt) || now,
      updatedAt: now,
    };
    // Fill referral from the old system only where the app has none (never overwrites an edit).
    var rf = deriveReferral(refRaw[n.id]);
    rec.jobberCreatedAt = (refRaw[n.id] && typeof refRaw[n.id].createdAt === 'string' && refRaw[n.id].createdAt) || (ex && ex.jobberCreatedAt) || null;
    rec.jobberLeadSource = rf.leadSource || (ex && ex.jobberLeadSource) || '';
    rec.jobberReferralSource = rf.referralSource || (ex && ex.jobberReferralSource) || '';
    if (!rec.referralType) rec.referralType = mapLeadSource(rec.jobberLeadSource);
    if (!rec.referralSourceName) rec.referralSourceName = rec.jobberReferralSource;
    var f = fin[n.id];
    rec.jobberStats = f ? { customerValue: f.customerValue, jobCount: f.jobCount, quotedTotal: f.quotedTotal, wonTotal: f.wonTotal, openQuoteCount: f.openQuoteCount, openQuoteTotal: f.openQuoteTotal, invoicedTotal: f.invoicedTotal, invoiceCount: f.invoiceCount, lastJobAt: f.lastJobAt } : null;
    rec.jobberJobs = f ? f.jobs : [];
    rec.jobberQuotes = f ? f.quotes : [];
    upserts.push(rec);
    if (ex) updated++; else created++;
  });
  // Credit referral partners: link every Realtor-referred client to the Realtor on
  // the outreach list (adding anyone missing as a Referral Partner).
  var refSummary = { fieldsFound: refMeta.candidates, fieldsUsed: refMeta.used, errors: refMeta.errors,
    withLeadSource: 0, withReferralName: 0, realtorReferred: 0, linkedToRealtors: 0, partnersAdded: [] };
  var realtorNames = [];
  upserts.forEach(function (rec) {
    if (rec.jobberLeadSource) refSummary.withLeadSource++;
    if (rec.referralSourceName) refSummary.withReferralName++;
    if (rec.referralType === 'Realtor' && rec.referralSourceName) { refSummary.realtorReferred++; realtorNames.push(rec.referralSourceName); }
  });
  if (realtorNames.length) {
    try {
      var ep = realtorStore.ensureReferralPartners(realtorNames);
      refSummary.partnersAdded = ep.created;
      upserts.forEach(function (rec) {
        if (rec.referralType !== 'Realtor' || !rec.referralSourceName) return;
        var id = ep.idByName[realtorStore.nameKey(rec.referralSourceName)];
        if (id) { rec.referralRealtorId = id; refSummary.linkedToRealtors++; }
      });
    } catch (e) { refSummary.errors.push('Could not link realtors: ' + ((e && e.message) || 'error')); }
  }
  upserts.forEach(function (rec) { if (rec.referralRealtorId === undefined) delete rec.referralRealtorId; });
  if (upserts.length) sync.pushChanges('clients', upserts, []);
  logger.info('jobber clients -> app', { imported: upserts.length, created: created, updated: updated, tier: fetched.tier });
  return { ok: true, tier: fetched.tier, note: fetched.note, totalCount: fetched.totalCount, imported: upserts.length, created: created, updated: updated, referral: refSummary };
}

// Reverse the above: remove app clients that came from the old system (tombstone delete).
function removeJobberClientsFromApp() {
  var existing = sync.liveRecords('clients');
  var deletes = existing.filter(function (c) { return c && c.jobberSource; }).map(function (c) { return { id: c.clientId }; });
  if (deletes.length) sync.pushChanges('clients', [], deletes);
  return { removed: deletes.length };
}

// ---------------------------------------------------------------------------
// Bring Imported scheduled work into the app CALENDAR. Each Imported visit (or, if a
// job has none, the job's own start) becomes a calendar event in the shared
// `events` collection. Re-runnable (matched by jobberVisitId / jobberJobId) and
// reversible (jobberSource:true). Run fullImport first so visits are mirrored.
// ---------------------------------------------------------------------------
function plus2h(iso) { try { return new Date(Date.parse(iso) + 2 * 3600000).toISOString(); } catch (e) { return iso; } }
function evId(prefix, id) { return prefix + String(id || '').replace(/[^A-Za-z0-9]/g, ''); }

function importCalendar() {
  var clients = sync.liveRecords('clients');
  var cidByJobber = {};
  clients.forEach(function (c) { if (c && c.jobberClientId) cidByJobber[c.jobberClientId] = c.clientId; });
  var existing = sync.liveRecords('events');
  var byVisit = {}, byJob = {};
  existing.forEach(function (e) { if (!e) return; if (e.jobberVisitId) byVisit[e.jobberVisitId] = e; else if (e.jobberJobId) byJob[e.jobberJobId] = e; });
  var now = new Date().toISOString();
  var upserts = [], created = 0, updated = 0, skipped = 0;

  function pushEvent(ex, keyFields, j, clientId, rep, completed, title, start, end) {
    var base = {
      eventId: (ex && ex.eventId) || keyFields.eventId,
      eventType: 'INSTALLATION',
      title: title || ('Job #' + (j.jobNumber || '')),
      startDateTime: start, endDateTime: end || plus2h(start), allDay: false,
      clientId: clientId || '', jobId: '', quoteId: '',
      assignedTo: rep || '', crewId: '', location: '', notes: '',
      status: completed ? 'COMPLETED' : 'SCHEDULED',
      colorOverride: '', reminderMinutesBefore: null,
      jobberSource: true,
      createdAt: (ex && ex.createdAt) || now, updatedAt: now,
    };
    if (keyFields.jobberVisitId) base.jobberVisitId = keyFields.jobberVisitId;
    if (keyFields.jobberJobId) base.jobberJobId = keyFields.jobberJobId;
    upserts.push(base);
    if (ex) updated++; else created++;
  }

  store.rawList('jobs').forEach(function (rec) {
    var j = (rec && rec.raw) || {};
    var clientId = (j.client && cidByJobber[j.client.id]) || '';
    var rep = repName(j.salesperson) || '';
    var completed = !!j.completedAt;
    var visits = (j.visits && j.visits.nodes) || [];
    if (visits.length) {
      visits.forEach(function (v) {
        if (!v || !v.id || !v.startAt) { skipped++; return; }
        pushEvent(byVisit[v.id], { eventId: evId('jbv_', v.id), jobberVisitId: v.id }, j, clientId, rep, completed, v.title || j.title, v.startAt, v.endAt);
      });
    } else if (j.startAt) {
      pushEvent(byJob[j.id], { eventId: evId('jbj_', j.id), jobberJobId: j.id }, j, clientId, rep, completed, j.title, j.startAt, j.endAt);
    } else { skipped++; }
  });
  if (upserts.length) sync.pushChanges('events', upserts, []);
  logger.info('jobber -> calendar', { imported: upserts.length, created: created, updated: updated, skipped: skipped });
  return { ok: true, imported: upserts.length, created: created, updated: updated, skipped: skipped };
}

function removeJobberEventsFromApp() {
  var existing = sync.liveRecords('events');
  var deletes = existing.filter(function (e) { return e && e.jobberSource; }).map(function (e) { return { id: e.eventId }; });
  if (deletes.length) sync.pushChanges('events', [], deletes);
  return { removed: deletes.length };
}

// ---------------------------------------------------------------------------
// Full one-shot refresh for automation: mirror everything, push all clients, and
// rebuild the calendar. Runs in the background (guarded) so a GET can trigger it.
// ---------------------------------------------------------------------------
let refreshRunning = false, lastRefresh = null;
async function refreshAll() {
  var r = { startedAt: store.nowISO() };
  r.import = await fullImport();
  r.clients = await importClientsToApp({ all: true });
  r.calendar = importCalendar();
  r.finishedAt = store.nowISO();
  return r;
}
function startRefresh() {
  if (refreshRunning) return { started: false, running: true, message: 'A Imported refresh is already running.' };
  refreshRunning = true;
  refreshAll().then(function (r) { refreshRunning = false; lastRefresh = r; }, function (e) { refreshRunning = false; lastRefresh = { error: (e && e.message) || 'error', at: store.nowISO() }; logger.error && logger.error('jobber refresh failed', { error: (e && e.message) }); });
  return { started: true, running: true, message: 'Imported refresh started in the background.' };
}
function refreshState() { return { running: refreshRunning, last: lastRefresh }; }

module.exports = {
  fullImport: fullImport, importClientsToApp: importClientsToApp, removeJobberClientsFromApp: removeJobberClientsFromApp,
  importCalendar: importCalendar, removeJobberEventsFromApp: removeJobberEventsFromApp,
  startRefresh: startRefresh, refreshState: refreshState, refreshAll: refreshAll,
  report: report, clientFinancials: clientFinancials, FIELD_SETS: FIELD_SETS,
  deriveReferral: deriveReferral, mapLeadSource: mapLeadSource,
};
