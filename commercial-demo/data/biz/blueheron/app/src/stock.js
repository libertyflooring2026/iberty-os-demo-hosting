'use strict';
/**
 * Stock: the material we keep on our own shelves (pad, carpet, carpet remnants, quarter round, shoe mold, underlay,
 * 6 mil poly, leftover laminate / LVP, and anything else the office adds).
 *
 *   on hand   = what is physically here
 *   assigned  = promised to a job (a "reservation", made when a Stock PO is created for that job)
 *   available = on hand - assigned
 *
 * Reservations come from Stock POs (purchaseOrders.create, vendor "Stock"): they take material out of what is
 * available the moment the PO is made. "Picked" takes it off the shelf (on hand goes down); "released" puts it back.
 *
 * Alerts (for admins): an item with alerts on is
 *   low      available is at or under its reorder level
 *   assigned everything that is on hand is promised to jobs
 *   out      none on hand
 * The state is worked out from the numbers every time, so it clears itself the moment stock is added or released.
 * An email goes to the admins the first time an item gets worse (ok -> low -> assigned -> out).
 *
 * Own file, own lock-free read-modify-write, like purchaseOrders.js:
 *   { items: { <id>: Item }, reservations: { <id>: Reservation } }
 */
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./ai/store');

const FILE = process.env.STOCK_FILE || path.join(path.dirname(config.ai.dataDir), 'stock.json');

// category -> { label, default unit, alerts on by default }
const CATS = {
  pad: { label: 'Pad', unit: 'SY', alert: true },
  carpet: { label: 'Carpet', unit: 'SY', alert: true },
  remnant: { label: 'Carpet remnant', unit: 'SY', alert: false },
  quarter_round: { label: 'Quarter round', unit: 'EA', alert: true },
  shoe_mold: { label: 'Shoe mold', unit: 'EA', alert: true },
  underlay: { label: 'Underlay', unit: 'SF', alert: true },
  poly: { label: '6 mil poly', unit: 'ROLL', alert: true },
  laminate: { label: 'Laminate (leftover)', unit: 'SF', alert: false },
  lvp: { label: 'LVP (leftover)', unit: 'SF', alert: false },
  other: { label: 'Other', unit: 'EA', alert: true },
};
const RANK = { ok: 0, low: 1, assigned: 2, out: 3 };
const STATE_LABEL = { ok: 'In stock', low: 'Running low', assigned: 'All assigned', out: 'Out of stock' };

function str(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function text(v, max) { return String(v == null ? '' : v).replace(/\r\n?/g, '\n').trim().slice(0, max || 1000); }
function num(v) { const n = Number(v); return isFinite(n) ? Math.round(n * 1000) / 1000 : 0; }
function fail(code, msg, status) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = status || 400; return e; }
function now() { return new Date().toISOString(); }
function signedIn(me) { if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401); return me; }
function isAdmin(me) { return !!me && me.role === 'admin'; }

function load() {
  const d = store.readJSON(FILE, null) || {};
  return { items: (d.items && typeof d.items === 'object') ? d.items : {}, reservations: (d.reservations && typeof d.reservations === 'object') ? d.reservations : {} };
}
function save(d) { store.writeJSON(FILE, d); }

function reservedOf(d, itemId) {
  let n = 0;
  Object.keys(d.reservations).forEach(function (k) { const r = d.reservations[k]; if (r.itemId === itemId && r.status === 'reserved') n += r.qty; });
  return Math.round(n * 1000) / 1000;
}
function availOf(d, it) { return Math.round((it.onHand - reservedOf(d, it.id)) * 1000) / 1000; }

/** ok | low | assigned | out, from the numbers. */
function stateOf(d, it) {
  if (!it.alert || !it.everStocked) return 'ok';
  const a = availOf(d, it);
  if (it.onHand <= 0.0005) return 'out';
  if (a <= 0.0005) return 'assigned';
  if (it.reorderAt > 0 && a <= it.reorderAt + 0.0005) return 'low';
  return 'ok';
}

function view(d, it) {
  const res = Object.keys(d.reservations).map(function (k) { return d.reservations[k]; })
    .filter(function (r) { return r.itemId === it.id && r.status === 'reserved'; })
    .sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); });
  const st = stateOf(d, it);
  const out = Object.assign({}, it);
  delete out.notified;
  return Object.assign(out, {
    categoryLabel: (CATS[it.category] || CATS.other).label,
    reserved: reservedOf(d, it.id), available: availOf(d, it),
    state: st, stateLabel: STATE_LABEL[st], assignments: res,
  });
}

function cleanCategory(c) { c = str(c, 30); return CATS[c] ? c : 'other'; }

function list() {
  const d = load();
  const items = Object.keys(d.items).map(function (k) { return view(d, d.items[k]); });
  items.sort(function (a, b) { return a.categoryLabel.localeCompare(b.categoryLabel) || a.name.localeCompare(b.name); });
  return { items: items, alerts: alertsFrom(d), categories: Object.keys(CATS).map(function (k) { return { id: k, label: CATS[k].label, unit: CATS[k].unit, alert: CATS[k].alert }; }) };
}

function alertsFrom(d) {
  const out = [];
  Object.keys(d.items).forEach(function (k) {
    const it = d.items[k], st = stateOf(d, it);
    if (st === 'ok') return;
    out.push({ id: it.id, name: it.name, category: it.category, categoryLabel: (CATS[it.category] || CATS.other).label, unit: it.unit, state: st, stateLabel: STATE_LABEL[st], onHand: it.onHand, available: availOf(d, it), reorderAt: it.reorderAt });
  });
  return out.sort(function (a, b) { return RANK[b.state] - RANK[a.state] || a.name.localeCompare(b.name); });
}
/** What the admin's Home page shows. */
function alerts() { return alertsFrom(load()); }

function logEntry(it, me, delta, note) {
  it.log = (it.log || []).concat([{ at: now(), by: (me && me.name) || '', delta: delta, onHand: it.onHand, note: str(note, 200) }]).slice(-60);
  it.updatedAt = now();
}

/** body: { name, category, unit, catseq, mfr, style, color, onHand, reorderAt, alert, notes, widthFt, lengthFt } */
function createItem(me, body) {
  signedIn(me); body = body || {};
  const category = cleanCategory(body.category);
  const name = str(body.name, 140);
  const d = load();
  const it = {
    id: 'stk_' + crypto.randomBytes(5).toString('hex'), name: name, category: category,
    unit: str(body.unit, 12).toUpperCase() || CATS[category].unit,
    catseq: str(body.catseq, 40), mfr: str(body.mfr, 80), style: str(body.style, 120), color: str(body.color, 80),
    onHand: 0, reorderAt: Math.max(0, num(body.reorderAt)), alert: body.alert == null ? CATS[category].alert : !!body.alert,
    notes: text(body.notes, 400), widthFt: 0, lengthFt: 0, everStocked: false, notified: 'ok', log: [],
    createdAt: now(), createdBy: me.name || '', updatedAt: now(),
  };
  if (category === 'remnant') {
    const w = num(body.widthFt), l = num(body.lengthFt);
    if (!(w > 0) || !(l > 0)) throw fail('remnant_size', 'Enter the width and length of the remnant in feet.');
    it.widthFt = w; it.lengthFt = l; it.unit = 'SY'; it.reorderAt = 0;
    it.onHand = Math.round(w * l / 9 * 100) / 100;
    if (!it.name) it.name = (it.mfr || it.style ? [it.mfr, it.style, it.color].filter(Boolean).join(' · ') : 'Carpet') + ' remnant';
    it.everStocked = true; logEntry(it, me, it.onHand, 'Remnant added: ' + w + ' ft wide x ' + l + ' ft');
  } else {
    if (!it.name) throw fail('name_required', 'Give the item a name.');
    const q = Math.max(0, num(body.onHand));
    it.onHand = q;
    if (q > 0) { it.everStocked = true; logEntry(it, me, q, 'Starting count'); }
  }
  d.items[it.id] = it;
  save(d);
  afterChange();
  return view(d, it);
}

function findItem(d, id) { const it = d.items[str(id, 40)]; if (!it) throw fail('not_found', 'That stock item was not found. Refresh and try again.', 404); return it; }

function updateItem(me, id, body) {
  signedIn(me); body = body || {};
  const d = load(), it = findItem(d, id);
  if (body.name != null) { const n = str(body.name, 140); if (!n) throw fail('name_required', 'Give the item a name.'); it.name = n; }
  if (body.unit != null && it.category !== 'remnant') { const u = str(body.unit, 12).toUpperCase(); if (u) it.unit = u; }
  if (body.reorderAt != null && it.category !== 'remnant') it.reorderAt = Math.max(0, num(body.reorderAt));
  if (body.alert != null) it.alert = !!body.alert;
  if (body.notes != null) it.notes = text(body.notes, 400);
  ['catseq', 'mfr', 'style', 'color'].forEach(function (k) { if (body[k] != null) it[k] = str(body[k], k === 'catseq' ? 40 : 120); });
  if (it.category === 'remnant' && (body.widthFt != null || body.lengthFt != null)) {
    const w = body.widthFt != null ? num(body.widthFt) : it.widthFt, l = body.lengthFt != null ? num(body.lengthFt) : it.lengthFt;
    if (!(w > 0) || !(l > 0)) throw fail('remnant_size', 'Enter the width and length of the remnant in feet.');
    const q = Math.round(w * l / 9 * 100) / 100;
    if (q < reservedOf(d, it.id) - 0.0005) throw fail('assigned', 'This remnant is already assigned to a job, so it can’t be made smaller.');
    if (Math.abs(q - it.onHand) > 0.0005) logEntry(it, me, q - it.onHand, 'Size changed to ' + w + ' x ' + l + ' ft');
    it.widthFt = w; it.lengthFt = l; it.onHand = q;
  }
  it.updatedAt = now();
  save(d);
  afterChange();
  return view(d, it);
}

/** Add or take away (delta), or set the count (set). body: { delta | set, note } */
function adjust(me, id, body) {
  signedIn(me); body = body || {};
  const d = load(), it = findItem(d, id);
  if (it.category === 'remnant') throw fail('remnant', 'A remnant is one piece: edit its size, or take it off the list when it is gone.');
  let next;
  if (body.set != null && body.set !== '') next = num(body.set);
  else if (body.delta != null && body.delta !== '') next = Math.round((it.onHand + num(body.delta)) * 1000) / 1000;
  else throw fail('bad_request', 'Enter how many to add, or the new count.');
  if (next < 0) throw fail('negative', 'That would take the count below zero.');
  const reserved = reservedOf(d, it.id);
  if (next < reserved - 0.0005) throw fail('assigned', reserved + ' ' + it.unit + ' of this is assigned to jobs, so the count can’t go below that. Release or pick the job first.');
  const delta = Math.round((next - it.onHand) * 1000) / 1000;
  if (!delta) return view(d, it);
  it.onHand = next; if (next > 0) it.everStocked = true;
  logEntry(it, me, delta, body.note || (delta > 0 ? 'Added' : 'Taken off'));
  save(d);
  afterChange();
  return view(d, it);
}

function removeItem(me, id) {
  signedIn(me);
  if (!isAdmin(me)) throw fail('admin_only', 'Only an admin can take an item off the stock list.', 403);
  const d = load(), it = findItem(d, id);
  if (reservedOf(d, it.id) > 0) throw fail('assigned', 'This item is assigned to a job. Release it first.');
  delete d.items[it.id];
  Object.keys(d.reservations).forEach(function (k) { if (d.reservations[k].itemId === it.id) delete d.reservations[k]; });
  save(d);
  return { deleted: it.name };
}

/**
 * Assign stock to the lines of a Stock PO. lines: [{ stockId, stockQty }]. Everything is checked first, then taken
 * (all or nothing), so a PO is never made with stock that is not there.
 */
function reserveLines(me, po, lines) {
  const want = (lines || []).filter(function (l) { return l && l.stockId && num(l.stockQty) > 0; });
  if (!want.length) return [];
  const d = load();
  const need = {};
  want.forEach(function (l) { need[l.stockId] = (need[l.stockId] || 0) + num(l.stockQty); });
  Object.keys(need).forEach(function (id) {
    const it = findItem(d, id), a = availOf(d, it);
    if (need[id] > a + 0.0005) throw fail('not_enough_stock', 'Only ' + a + ' ' + it.unit + ' of ' + it.name + ' is available (you asked for ' + need[id] + ').');
  });
  const made = [];
  want.forEach(function (l) {
    const it = d.items[l.stockId];
    const r = { id: 'res_' + crypto.randomBytes(5).toString('hex'), itemId: it.id, qty: num(l.stockQty), unit: it.unit, status: 'reserved',
      poId: po.poId, poNo: po.poNo, quoteId: po.quoteId || '', client: po.client || '', quoteNo: po.quoteNo || '', project: po.project || '',
      by: (me && me.name) || '', at: now() };
    d.reservations[r.id] = r; made.push(r);
    logEntry(it, me, 0, 'Assigned ' + r.qty + ' ' + it.unit + ' to ' + (po.client || 'a job') + (po.poNo ? ' (' + po.poNo + ')' : ''));
  });
  save(d);
  afterChange();
  return made;
}

/**
 * A Stock PO line that names no stock item but is the same Catalog item as one on the shelf (same unit, enough of it)
 * is taken from that item, so choosing "Stock" for something we have never leaves it unassigned.
 */
function autoLink(lines) {
  const d = load(), spoken = {};
  return (lines || []).map(function (l) {
    if (!l || l.stockId || !l.catseq) return l;
    const it = Object.keys(d.items).map(function (k) { return d.items[k]; }).filter(function (x) {
      return x.catseq && x.catseq === String(l.catseq) && String(x.unit).toUpperCase() === String(l.unit || '').toUpperCase().replace(/^YDS?$/, 'SY') && x.category !== 'remnant';
    }).filter(function (x) { return availOf(d, x) - (spoken[x.id] || 0) >= num(l.qty) - 0.0005; })[0];
    if (!it) return l;
    spoken[it.id] = (spoken[it.id] || 0) + num(l.qty);
    return Object.assign({}, l, { stockId: it.id, stockQty: num(l.qty) });
  });
}

function setStatus(me, resId, status) {
  signedIn(me);
  const d = load(), r = d.reservations[str(resId, 40)];
  if (!r) throw fail('not_found', 'That assignment was not found. Refresh and try again.', 404);
  if (r.status !== 'reserved') throw fail('done', 'That one was already ' + r.status + '.');
  const it = d.items[r.itemId];
  r.status = status; r[status + 'At'] = now(); r[status + 'By'] = (me && me.name) || '';
  if (it) {
    if (status === 'picked') { it.onHand = Math.max(0, Math.round((it.onHand - r.qty) * 1000) / 1000); logEntry(it, me, -r.qty, 'Picked for ' + (r.client || 'a job')); }
    else logEntry(it, me, 0, 'Released ' + r.qty + ' ' + it.unit + ' from ' + (r.client || 'a job'));
  }
  save(d);
  afterChange();
  return it ? view(d, it) : null;
}
function pick(me, resId) { return setStatus(me, resId, 'picked'); }
function release(me, resId) { return setStatus(me, resId, 'released'); }

/** A Stock PO was deleted: everything it was holding goes back on the shelf (unpicked ones only). */
function releaseForPO(me, poId) {
  const d = load(); let n = 0;
  Object.keys(d.reservations).forEach(function (k) {
    const r = d.reservations[k];
    if (r.poId !== poId || r.status !== 'reserved') return;
    r.status = 'released'; r.releasedAt = now(); r.releasedBy = (me && me.name) || ''; n++;
    const it = d.items[r.itemId]; if (it) logEntry(it, me, 0, 'Released ' + r.qty + ' ' + it.unit + ' (' + (r.poNo || 'PO') + ' deleted)');
  });
  if (n) { save(d); afterChange(); }
  return n;
}

/**
 * A Stock PO used a different item from the shelf than the one assigned (e.g. a different stock carpet). The old item's
 * assignment comes off: not taken yet -> released; already picked -> put back on the shelf (on hand goes back up).
 * The new item is assigned the same way: picked if the old one had been picked (or the PO was marked picked), else reserved.
 * All checked first, then done in one save. opts: { oldItemId, newItemId, qty, picked }
 */
function swapForPO(me, po, opts) {
  opts = opts || {};
  const d = load(), nu = findItem(d, opts.newItemId), qty = num(opts.qty);
  if (!(qty > 0)) throw fail('bad_qty', 'Enter how much of ' + nu.name + ' this job used.');
  const old = Object.keys(d.reservations).map(function (k) { return d.reservations[k]; })
    .filter(function (r) { return r.poId === po.poId && opts.oldItemId && r.itemId === opts.oldItemId && (r.status === 'reserved' || r.status === 'picked'); });
  const freed = old.filter(function (r) { return r.status === 'reserved' && r.itemId === nu.id; }).reduce(function (t, r) { return t + r.qty; }, 0);
  const avail = availOf(d, nu) + freed + (old.some(function (r) { return r.status === 'picked' && r.itemId === nu.id; }) ? old.filter(function (r) { return r.itemId === nu.id && r.status === 'picked'; }).reduce(function (t, r) { return t + r.qty; }, 0) : 0);
  if (qty > avail + 0.0005) throw fail('not_enough_stock', 'Only ' + Math.round(avail * 1000) / 1000 + ' ' + nu.unit + ' of ' + nu.name + ' is available.');
  let wasPicked = !!opts.picked;
  old.forEach(function (r) {
    const it = d.items[r.itemId];
    if (r.status === 'picked') {
      wasPicked = true;
      if (it) { it.onHand = Math.round((it.onHand + r.qty) * 1000) / 1000; logEntry(it, me, r.qty, 'Put back on the shelf: ' + (po.client || 'a job') + ' (' + (po.poNo || 'PO') + ') used ' + nu.name + ' instead'); }
      r.returnedAt = now(); r.returnedBy = (me && me.name) || '';
    } else if (it) logEntry(it, me, 0, 'Released ' + r.qty + ' ' + it.unit + ': ' + (po.client || 'a job') + ' (' + (po.poNo || 'PO') + ') used ' + nu.name + ' instead');
    r.status = 'released'; r.releasedAt = now(); r.releasedBy = (me && me.name) || ''; r.swappedTo = nu.id;
  });
  const r = { id: 'res_' + crypto.randomBytes(5).toString('hex'), itemId: nu.id, qty: qty, unit: nu.unit, status: wasPicked ? 'picked' : 'reserved',
    poId: po.poId, poNo: po.poNo, quoteId: po.quoteId || '', client: po.client || '', quoteNo: po.quoteNo || '', project: po.project || '', by: (me && me.name) || '', at: now() };
  if (wasPicked) { r.pickedAt = now(); r.pickedBy = (me && me.name) || ''; nu.onHand = Math.max(0, Math.round((nu.onHand - qty) * 1000) / 1000); logEntry(nu, me, -qty, 'Picked for ' + (po.client || 'a job') + ' (' + (po.poNo || 'PO') + ', used instead of what was assigned)'); }
  else logEntry(nu, me, 0, 'Assigned ' + qty + ' ' + nu.unit + ' to ' + (po.client || 'a job') + ' (' + (po.poNo || 'PO') + ', instead of what was assigned)');
  d.reservations[r.id] = r;
  save(d);
  afterChange();
  return { item: Object.assign({}, nu), reservation: r, picked: wasPicked };
}
/** A stock item, as it is (for a PO line). */
function getItem(id) { const d = load(); const it = d.items[str(id, 40)]; return it ? Object.assign({}, it) : null; }
/** Stock this PO is holding, for showing on the PO. */
function forPO(poId) {
  const d = load();
  return Object.keys(d.reservations).map(function (k) { return d.reservations[k]; }).filter(function (r) { return r.poId === poId; })
    .map(function (r) { const it = d.items[r.itemId]; return Object.assign({}, r, { name: it ? it.name : '(removed item)' }); });
}

// ---- alert emails ----
let notifyTimer = null;
/** After any change: update each item's remembered state, and email the admins about anything that just got worse. */
function afterChange() {
  if (notifyTimer) return;
  notifyTimer = setTimeout(function () { notifyTimer = null; try { notifyNow(); } catch (e) { /* alerts must never break stock changes */ } }, 1500);
  if (notifyTimer.unref) notifyTimer.unref();
}
function notifyNow() {
  const d = load(); const worse = []; let changed = false;
  Object.keys(d.items).forEach(function (k) {
    const it = d.items[k], st = stateOf(d, it), was = it.notified || 'ok';
    if (st !== was) { if (RANK[st] > RANK[was]) worse.push({ it: it, st: st }); it.notified = st; changed = true; }
  });
  if (changed) save(d);
  if (!worse.length) return Promise.resolve(0);
  return sendAlertEmail(d, worse);
}
function sendAlertEmail(d, worse) {
  let team, qs;
  try { team = require('./team/teamStore'); qs = require('./quoteShare'); } catch (e) { return Promise.resolve(0); }
  const to = team.list().filter(function (p) { return p.role === 'admin' && p.email; }).map(function (p) { return p.email; });
  if (!to.length) return Promise.resolve(0);
  const lines = worse.map(function (w) {
    const a = availOf(d, w.it);
    return w.it.name + ' — ' + STATE_LABEL[w.st] + ' (' + a + ' ' + w.it.unit + ' available' + (w.it.onHand !== a ? ', ' + w.it.onHand + ' on hand' : '') + (w.it.reorderAt > 0 ? ', reorder at ' + w.it.reorderAt : '') + ')';
  });
  const subject = 'Stock alert: ' + (worse.length === 1 ? worse[0].it.name + ' — ' + STATE_LABEL[worse[0].st].toLowerCase() : worse.length + ' items need attention');
  const body = lines.join('\n') + '\n\nOpen Tools → Admin → Stock in the Liberty OS app to see what is assigned and to reorder.';
  const html = '<p><b>Stock alert</b></p><ul>' + lines.map(function (l) { return '<li>' + String(l).replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</li>'; }).join('') + '</ul><p>Open Tools → Admin → Stock in the Liberty OS app to see what is assigned and to reorder.</p>';
  return Promise.all(to.map(function (addr) { return qs.sendEmail(addr, subject, html, body).catch(function () { return null; }); })).then(function () { return to.length; });
}

module.exports = { swapForPO, getItem, list, alerts, autoLink, createItem, updateItem, adjust, removeItem, reserveLines, pick, release, releaseForPO, forPO, notifyNow, CATS, FILE, _internal: { load: load, stateOf: stateOf, availOf: availOf } };
