'use strict';
/**
 * RECOVER SENT QUOTES (Marcus only).
 *
 * Until Nov 11, 2026 a phone whose storage was full could build a quote and send it to the customer, but the quote
 * itself was never kept on the phone or sent to the team server (the app still said "saved"). The customer's link was
 * kept on the server as usual. This finds those links and puts a quote back into the client's file from them.
 *
 * What a recovered quote has (all from the link, exactly as the customer saw it): the options with their rooms,
 * products and prices, tax, deposit and total, the quote number on the link, who sent it and when, and the link itself
 * (opens, signing and the deal work as normal). What it does not have: the measurements, costs and margin. Those were
 * only on the phone. To change one, the salesperson builds a new quote.
 *
 * Nothing is guessed. A link is listed only when the quote it was made for is not on the server (and was not deleted).
 * Recovering is a tap per link, and it only ADDS records; it never changes or removes anything.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sync = require('./data/syncStore');
const quoteShare = require('./quoteShare');
const logger = require('./logger');

const DIR = quoteShare.DIR;
const FILE_RE = /^([a-f0-9]{32}|[a-hj-km-np-z2-9]{10})\.json$/;
const QID_RE = /^q_[A-Za-z0-9_]{4,60}$/;

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } }
function allLinks() {
  let files = []; try { files = fs.readdirSync(DIR); } catch (e) { return []; }
  return files.filter(function (f) { return FILE_RE.test(f); }).map(function (f) { return readJson(path.join(DIR, f)); }).filter(Boolean);
}
function norm(s) { return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); }

// ---- which client a link belongs to, when the client it was made for never reached the server either ----
function digits10(v) { return String(v || '').replace(/\D/g, '').slice(-10); }
function words(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function clientName(c) { return (((c.firstName || '') + ' ' + (c.lastName || '')).trim() || c.companyName || '').trim(); }
function street(a) { const m = words(a).match(/^(\d+)\s+([a-z0-9]+)/); return m ? m[1] + ' ' + m[2] : ''; }
/** Clients on file who are clearly this person: same phone, email or street address (strong), or the same last name with a first
 *  name that starts the same way ("Cind Savage-Tudor" = "Cindi Savage Tudor"). Clients made by a recovery are never suggested. */
function matchesFor(info, excludeId) {
  const ph = digits10(info.phone), em = String(info.email || '').trim().toLowerCase(), st = street(info.address);
  const nm = words(info.client).split(' ').filter(Boolean), first = words(info.firstName).split(' ')[0] || nm[0] || '', last = nm.slice(1).join(' ');
  const out = [];
  sync.liveRecords('clients').forEach(function (c) {
    if (!c || !c.clientId || c.clientId === excludeId || c.archived || c.recovered) return;
    const why = [];
    if (ph.length === 10 && digits10(c.phone) === ph) why.push('same phone');
    if (em && String(c.email || '').trim().toLowerCase() === em) why.push('same email');
    if (st && street(c.propertyAddress) === st) why.push('same address');
    const cf = words(c.firstName).split(' ')[0] || '', cl = words(c.lastName);
    const nameHit = last && cl && cl === last && cf && first && (cf.indexOf(first) === 0 || first.indexOf(cf) === 0);
    const coHit = words(c.companyName) && nm.length && words(info.client).indexOf(words(c.companyName)) === 0;
    if (nameHit || coHit) why.push('same name');
    if (!why.length) return;
    out.push({ clientId: c.clientId, name: clientName(c) || '(no name)', company: c.companyName || '', address: c.propertyAddress || '', why: why, strong: why.some(function (w) { return w !== 'same name'; }) });
  });
  return out.sort(function (a, b) { return (b.strong - a.strong) || (b.why.length - a.why.length); });
}
function liveClient(id) { return id ? sync.liveRecords('clients').filter(function (c) { return c && c.clientId === id; })[0] || null : null; }

/** The app quote id(s) a link was made for, as the app recorded them when it sent it. */
function idsOf(sn) {
  const ids = [];
  (sn.options || []).forEach(function (o) { if (o && o.qid && QID_RE.test(o.qid) && ids.indexOf(o.qid) < 0) ids.push(o.qid); });
  const key = String(sn.quoteKey || ''), i = key.indexOf(':'), rest = i > 0 ? key.slice(i + 1) : '';
  if (QID_RE.test(rest) && ids.indexOf(rest) < 0) ids.push(rest);
  return ids;
}

/** Links whose quote is missing from the server, newest first. */
function list() {
  const quotes = sync.liveRecords('quotes'), clients = {};
  sync.liveRecords('clients').forEach(function (c) { if (c && c.clientId) clients[c.clientId] = c; });
  const byId = {}, byToken = {};
  quotes.forEach(function (q) { if (!q || !q.quoteId) return; byId[q.quoteId] = q; if (q.shareToken) byToken[q.shareToken] = q; });
  const out = [];
  allLinks().forEach(function (sn) {
    if (!sn.token || sn.supersededBy) return;                       // replaced by a newer link: that one is the one that counts
    if (byToken[sn.token]) return;                                   // a quote on the server already points at this link
    const ids = idsOf(sn);
    if (ids.some(function (id) { return byId[id]; })) return;        // the quote it was made for is on the server
    if (ids.some(function (id) { return sync.isDeleted('quotes', id); })) return;   // someone deleted that quote on purpose
    if (!ids.length) {                                               // made before the quote had an id: only if the client has no quote by that name
      const pn = norm(sn.project);
      if (quotes.some(function (q) { return q && q.clientId === sn.clientId && pn && norm(q.projectName) === pn; })) return;
    }
    const c = clients[sn.clientId];
    const opts = (sn.options || []).map(function (o) { return { name: o.name || '', total: Number(o.total) || 0 }; });
    const matches = c ? [] : matchesFor(sn, '');
    out.push({ matches: matches,
      token: sn.token, quoteId: ids[0] || '', clientId: sn.clientId || '', clientOnFile: !!c,
      client: c ? ((c.firstName || '') + ' ' + (c.lastName || '')).trim() || sn.client : (sn.client || ''),
      project: sn.project || '', quoteNoOnLink: sn.qn || '', createdAt: sn.createdAt || null,
      sentAt: ((sn.sent || [])[0] || {}).at || null, sentBy: (sn.sender && sn.sender.name) || '',
      views: sn.views || 0, signed: !!sn.accepted, options: opts,
      total: opts.reduce(function (m, o) { return Math.max(m, o.total); }, 0),
    });
  });
  return out.sort(function (a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); });
}

function splitName(full, first) {
  full = String(full || '').trim(); first = String(first || '').trim();
  if (first && full.toLowerCase().indexOf(first.toLowerCase()) === 0) return { first: first, last: full.slice(first.length).trim() };
  const parts = full.split(/\s+/); return { first: first || parts[0] || '', last: first ? full : parts.slice(1).join(' ') };
}

/** Put the quote for one link back on the server. by = the person doing it (Marcus). */
function recover(token, by, pick) {
  pick = pick || {};
  const sn = quoteShare.load(token);
  if (!sn) return { ok: false, status: 404, message: 'That link wasn’t found.' };
  const item = list().filter(function (x) { return x.token === sn.token; })[0];
  if (!item) return { ok: false, status: 409, message: 'This quote is already in the app (or was deleted there), so there is nothing to recover.' };
  const now = new Date().toISOString();
  const who = (by && by.name) || 'Marcus';

  // The client: normally still on file. If the client it was made for never reached the server either, the quote goes into the
  // client on file who is clearly the same person (the one picked on the screen, or the only strong match); only when there is
  // none is the client put back from the link.
  let clientId = sn.clientId;
  let haveClient = !!liveClient(clientId);
  if (pick.clientId && pick.clientId !== 'new') {
    const chosen = liveClient(String(pick.clientId));
    if (!chosen) return { ok: false, status: 404, message: 'That client wasn\u2019t found.' };
    clientId = chosen.clientId; haveClient = true;
  } else if (!haveClient && pick.clientId !== 'new') {
    const strong = matchesFor(sn, '').filter(function (m) { return m.strong; });
    if (strong.length === 1) { clientId = strong[0].clientId; haveClient = true; }
  }
  if (!haveClient) {
    if (!clientId || sync.isDeleted('clients', clientId)) clientId = 'c_rec_' + crypto.randomBytes(6).toString('hex');
    const nm = splitName(sn.client, sn.firstName);
    sync.pushChanges('clients', [{ clientId: clientId, firstName: nm.first, lastName: nm.last, phone: sn.phone || '', email: sn.email || '',
      propertyAddress: sn.address || '', assignedSalesperson: (sn.sender && sn.sender.name) || '', createdAt: sn.createdAt || now, updatedAt: now,
      recovered: { from: 'customer_link', token: sn.token, at: now, by: who } }], []);
  }

  // The quote number the customer saw, when it fits the app's numbering and is free; otherwise the next number.
  const nums = {}; let max = 0;
  sync.liveRecords('quotes').forEach(function (q) { const n = parseInt(q && q.quoteNo, 10); if (n > 0) { nums[n] = 1; if (n > max) max = n; } });
  const onLink = parseInt(sn.qn, 10);
  const quoteNo = (onLink > 0 && onLink <= max && !nums[onLink]) ? onLink : null;   // null: the server gives it the next free number

  const opts = sn.options || [];
  const sel = opts[Math.max(0, Math.min(opts.length - 1, sn.selectedIdx || 0))] || {};
  const firstSent = ((sn.sent || [])[0] || {}).at || null;
  const sender = (sn.sender && sn.sender.name) || '';
  const quoteId = item.quoteId || ('q_rec_' + crypto.randomBytes(6).toString('hex'));
  const rec = {
    quoteId: quoteId, quoteNo: quoteNo, clientId: clientId, createdAt: sn.createdAt || now, updatedAt: now, quoteDate: sn.createdAt || now,
    createdBy: sender, salesperson: sender, status: (firstSent || sn.views) ? 'SENT' : 'DRAFT', sentAt: firstSent || ((sn.views) ? sn.createdAt : null),
    quoteTotal: Number(sel.total) || 0, deposit: Number(sel.dep) || 0,
    quoteOptionIds: opts.map(function (o) { return o.id; }), selectedOptionId: sel.id || null,
    projectName: sn.project || '', jobSite: sn.address || '', expirationDate: null, convertedJobId: null, jobberQuoteId: null,
    shareToken: sn.token, sharedAt: Date.parse(sn.createdAt || now) || Date.now(),
    clientSnapshot: (function () { const c = liveClient(clientId); if (c) return { firstName: c.firstName || '', lastName: c.lastName || '', email: c.email || '', phone: c.phone || '', propertyAddress: c.propertyAddress || '' };
      const nm = splitName(sn.client, sn.firstName); return { firstName: nm.first, lastName: nm.last, email: sn.email || '', phone: sn.phone || '', propertyAddress: sn.address || '' }; })(),
    // What the customer was shown, so the app can show it too (there are no measurements to open in the quote builder).
    recovered: { from: 'customer_link', token: sn.token, at: now, by: who, quoteNoOnLink: sn.qn || '',
      options: opts.map(function (o) { return { id: o.id, name: o.name, total: Number(o.total) || 0, tax: Number(o.tax) || 0, dep: Number(o.dep) || 0,
        // the material quantities, when the link had them: a priced breakdown ("break down the pricing") or a materials-only list
        rooms: (o.rooms || []).map(function (r) { const x = { name: r.name || '', product: r.product || '', amount: Number(r.amount) || 0 };
          if (Array.isArray(r.items) && r.items.length) x.items = r.items.map(function (i) { return { label: i.label || '', detail: i.detail || '', qty: i.qty || '', unit: i.unit || '', amount: Number(i.amount) || 0 }; });
          return x; }),
        materials: (o.materials || []).map(function (m) { return { group: m.group || '', label: m.label || '', detail: m.detail || '', qty: m.qty || '', unit: m.unit || '' }; }),
        extras: (o.extras || []).map(function (e) { return { label: e.label || '', amount: Number(e.amount) || 0 }; }) }; }) },
  };
  if (rec.quoteNo == null) delete rec.quoteNo;
  if (!rec.sentAt) delete rec.sentAt;
  sync.pushChanges('quotes', [rec], []);
  if (clientId !== sn.clientId) { try { const s2 = quoteShare.load(sn.token); s2.clientId = clientId; quoteShare.save(s2); } catch (e) { /* the quote still points at the link */ } }
  const saved = sync.liveRecords('quotes').filter(function (q) { return q && q.quoteId === quoteId; })[0];
  if (!saved) return { ok: false, status: 500, message: 'Could not save the quote. Nothing was changed.' };
  // A link the customer already signed: mark the quote accepted the usual way (deal, commission, job).
  if (sn.accepted) { try { quoteShare.repair(quoteShare.load(sn.token)); } catch (e) { logger.warn('recover_repair_failed', { token: sn.token, msg: e && e.message }); } }
  logger.info('quote_recovered', { token: sn.token, quoteId: quoteId, quoteNo: saved.quoteNo, by: who });
  return { ok: true, quote: sync.liveRecords('quotes').filter(function (q) { return q && q.quoteId === quoteId; })[0], clientId: clientId };
}

/** Quotes already recovered: the client file each is in, and (when that client was made by a recovery or is missing) the clients
 *  on file that are clearly the same person, so it can be moved into the file the team actually uses. */
function recovered() {
  return sync.liveRecords('quotes').filter(function (q) { return q && q.recovered && q.recovered.from === 'customer_link'; }).map(function (q) {
    const c = liveClient(q.clientId), sn = quoteShare.load(q.shareToken || q.recovered.token) || {};
    const madeByRecovery = !c || !!c.recovered;
    const info = { client: sn.client || (c ? clientName(c) : ''), firstName: sn.firstName || (c && c.firstName) || '', phone: sn.phone || (c && c.phone) || '', email: sn.email || (c && c.email) || '', address: sn.address || (c && c.propertyAddress) || '' };
    return { quoteId: q.quoteId, quoteNo: q.quoteNo, project: q.projectName || '', total: Number(q.quoteTotal) || 0, recoveredAt: q.recovered.at,
      client: { clientId: q.clientId, name: c ? clientName(c) : (info.client || ''), onFile: !!c, madeByRecovery: madeByRecovery },
      matches: madeByRecovery ? matchesFor(info, q.clientId) : [] };
  }).sort(function (a, b) { return String(b.recoveredAt || '').localeCompare(String(a.recoveredAt || '')); });
}
/** Move a recovered quote into another client's file. A client the recovery made, left with nothing in it, is archived (not deleted;
 *  Unarchive brings it back). Only ever touches recovered quotes. */
function move(quoteId, clientId, by) {
  const q = sync.liveRecords('quotes').filter(function (x) { return x && x.quoteId === String(quoteId || ''); })[0];
  if (!q || !q.recovered) return { ok: false, status: 404, message: 'That recovered quote wasn\u2019t found.' };
  const to = liveClient(String(clientId || ''));
  if (!to) return { ok: false, status: 404, message: 'That client wasn\u2019t found.' };
  if (to.clientId === q.clientId) return { ok: true, quote: q, unchanged: true };
  const from = q.clientId, now = new Date().toISOString(), who = (by && by.name) || 'Marcus';
  const nq = Object.assign({}, q, { clientId: to.clientId, updatedAt: now,
    clientSnapshot: { firstName: to.firstName || '', lastName: to.lastName || '', email: to.email || '', phone: to.phone || '', propertyAddress: to.propertyAddress || '' },
    recovered: Object.assign({}, q.recovered, { movedFrom: from, movedAt: now, movedBy: who }) });
  sync.pushChanges('quotes', [nq], []);
  try { const sn = quoteShare.load(q.shareToken || q.recovered.token); if (sn) { sn.clientId = to.clientId; quoteShare.save(sn); } } catch (e) { /* the quote still points at the link */ }
  let archived = false;
  const old = liveClient(from);
  if (old && old.recovered) {
    const inUse = ['quotes', 'jobs', 'clientNotes', 'events'].some(function (coll) { return sync.liveRecords(coll).some(function (r) { return r && r.clientId === from; }); });
    if (!inUse) { sync.pushChanges('clients', [Object.assign({}, old, { archived: true, updatedAt: now, archivedNote: 'Made by a quote recovery; its quote was moved to ' + clientName(to) + ' (' + who + ')' })], []); archived = true; }
  }
  logger.info('recovered_quote_moved', { quoteId: q.quoteId, from: from, to: to.clientId, by: who, archivedDuplicate: archived });
  return { ok: true, quote: sync.liveRecords('quotes').filter(function (x) { return x && x.quoteId === q.quoteId; })[0], archivedDuplicate: archived };
}

module.exports = { list: list, recover: recover, recovered: recovered, move: move, matchesFor: matchesFor, allLinks: allLinks };
