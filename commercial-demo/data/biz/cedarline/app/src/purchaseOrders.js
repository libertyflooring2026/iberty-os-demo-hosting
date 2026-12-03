'use strict';
/**
 * Purchase orders: ordering the materials for a sold job.
 *
 *   Needs PO  ->  PO created  ->  Ordered (reference #, delivery ETA, who we spoke to)  ->  Received, ready to pick
 *
 * The app builds a PO from the signed quote's materials (one per vendor) and sends it here; the office then works it
 * from Tools -> Orders or from the job in the client's file. Every change is kept in the PO's history (who, when, what),
 * and a changed ETA keeps the earlier one, so "the vendor pushed it a week" is visible.
 *
 * Stored on the server (not in the phone sync), in its own file, so a device that hasn't synced can never undo an order.
 *   { seq, pos: { <poId>: PO }, noOrder: { <quoteId>: { at, by, note } } }
 *
 * Vendor bills (the manufacturer's invoice, which arrives AFTER the order is placed): po.bills[], added once the PO is ordered,
 *   { id, vendorId, vendorName, invoiceNo, invoiceDate, dueDate, dueFrom ('terms' | 'typed'), materials, tax, freight, other, total,
 *     fileIds[], note, at, by, taxCharged, voidedAt, voidedBy, voidReason, paid: { date, method, ref, by, at } | null, paidHistory[] }
 *   Money records are never erased: a bill entered wrong is VOIDED (kept, with who and why), a PO is CANCELLED (kept), and a
 *   payment taken back stays in paidHistory. We buy material tax-free on our resale certificate, so a bill that charges sales
 *   tax is flagged (taxCharged) for the office to ask the vendor for a credit or send the certificate.
 */
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./ai/store');

const FILE = process.env.PURCHASE_ORDERS_FILE || path.join(path.dirname(config.ai.dataDir), 'purchase_orders.json');
const FIRST_NO = 1001;
const STATUSES = ['created', 'ordered', 'received'];
const LABEL = { created: 'PO created', ordered: 'Ordered', received: 'Received — ready to pick' };

function str(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function text(v, max) { return String(v == null ? '' : v).replace(/\r\n?/g, '\n').trim().slice(0, max || 1000); }
function num(v) { const n = Number(v); return isFinite(n) ? Math.round(n * 1000) / 1000 : 0; }
function money(v) { const n = Number(v); return isFinite(n) && n >= 0 ? Math.round(n * 1000000) / 1000000 : null; }   // a cost per unit keeps 6 places so SY <-> LF doesn't drift
function cents(v) { return Math.round(v * 100) / 100; }
function ymd(v) { const s = str(v, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T12:00:00Z')) ? s : ''; }
function fail(code, msg, status) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = status || 400; return e; }
function now() { return new Date().toISOString(); }

function load() {
  const d = store.readJSON(FILE, null) || {};
  return { seq: Number(d.seq) || (FIRST_NO - 1), pos: (d.pos && typeof d.pos === 'object') ? d.pos : {}, noOrder: (d.noOrder && typeof d.noOrder === 'object') ? d.noOrder : {}, auto: (d.auto && typeof d.auto === 'object') ? d.auto : {} };
}
function save(d) { store.writeJSON(FILE, d); }
function signedIn(me) { if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401); return me; }

/** Buying a whole roll of carpet instead of a cut: { on, lf (length of the roll), pricePerYd }. null when not used. */
function cleanRoll(r) {
  if (!r || typeof r !== 'object') return null;
  const lf = num(r.lf), ppy = money(r.pricePerYd);
  if (!r.on && !(lf > 0)) return null;
  return { on: !!r.on, lf: lf > 0 ? lf : 0, pricePerYd: ppy };
}
/** The notes on a line that was changed after the PO was made: who, when, what it was, and WHY. Kept on the line itself. */
function cleanChanges(list) {
  return (Array.isArray(list) ? list : []).slice(-10).map(function (c) {
    c = c || {}; const f = c.from || {};
    return { at: str(c.at, 40), by: str(c.by, 80), why: text(c.why, 500), from: { desc: str(f.desc, 200), style: str(f.style, 120), color: str(f.color, 80), sku: str(f.sku, 60), catseq: str(f.catseq, 40), mfr: str(f.mfr, 80), qty: num(f.qty), unit: str(f.unit, 12), cost: f.cost == null ? null : money(f.cost), orderCost: f.orderCost == null ? null : money(f.orderCost) } };
  }).filter(function (c) { return c.at; });
}
function cleanLines(list) {
  return (Array.isArray(list) ? list : []).slice(0, 80).map(function (l) {
    l = l || {};
    // cost = what the job was SOLD on (never changes); orderCost = what it really costs at order, when different; roll = bought as a roll
    return {
      desc: str(l.desc, 200), mfr: str(l.mfr, 80), style: str(l.style, 120), color: str(l.color, 80), sku: str(l.sku, 60), catseq: str(l.catseq, 40),
      qty: num(l.qty), unit: str(l.unit, 12), cost: money(l.cost), room: str(l.room, 120),
      stockId: str(l.stockId, 40), stockQty: num(l.stockQty) > 0 ? num(l.stockQty) : 0,   // a Stock PO line: which stock item, and how much of it (in that item's unit)
      rollW: num(l.rollW) > 0 ? num(l.rollW) : 0, orderCost: l.orderCost == null || l.orderCost === '' ? null : money(l.orderCost), roll: cleanRoll(l.roll),
      changes: cleanChanges(l.changes),
    };
  }).filter(function (l) { return (l.desc || l.style) && l.qty > 0; });
}

/** What a line really costs: the roll if one is being bought, else the cost at order, else the cost it was sold on. */
function effLine(l) {
  const rw = l.rollW > 0 ? l.rollW : 0;
  const r = l.roll;
  if (r && r.on && rw > 0 && r.lf > 0 && r.pricePerYd != null) {
    const total = r.lf * rw / 9 * r.pricePerYd;
    return { source: 'roll', qty: r.lf, unit: 'LF', unitCost: total / r.lf, total: cents(total) };
  }
  const c = l.orderCost != null ? l.orderCost : l.cost;
  return { source: l.orderCost != null ? 'order' : 'sold', qty: l.qty, unit: l.unit, unitCost: c, total: c != null ? cents(c * l.qty) : null };
}

/**
 * Carpet on a PO is counted in LF (or SY) but always COSTED PER YARD, which needs the roll width. A line made before the width
 * was kept (or a Stock PO line) gets it from its stock item (carpet / remnant) or its Catalog item (sold by the yard), else the
 * standard 12 ft. Only a hint for the screen: nothing is saved until costs are saved.
 */
const CAT_MEMO = {}; let catMemoAt = 0;
function catItem(q) { if (Date.now() - catMemoAt > 600000) { Object.keys(CAT_MEMO).forEach(function (k) { delete CAT_MEMO[k]; }); catMemoAt = Date.now(); } if (!(q in CAT_MEMO)) CAT_MEMO[q] = require('./rollmasterCatalog').getItem(q); return CAT_MEMO[q]; }
function carpetHint(l) {
  if (!l || l.rollW > 0 || !/^(LF|SY)$/i.test(String(l.unit || ''))) return null;
  try {
    if (l.stockId) {
      const it = require('./stock').getItem(l.stockId);
      if (it && (it.category === 'carpet' || it.category === 'remnant')) return { rw: it.category === 'remnant' && it.widthFt > 0 ? it.widthFt : 12 };
    }
  } catch (e) { /* stock not readable: no hint */ }
  try {
    const c = l.catseq ? catItem(l.catseq) : null;
    if (c && /^(SY|YD|YDS)$/i.test(String(c.uo || c.uom || c.unit || ''))) {
      const m = /(\d+(?:\.\d+)?)\s*'\s*(?:(\d+(?:\.\d+)?)\s*")?/.exec(String(c.w || c.width || ''));
      const w = m ? Number(m[1]) + (m[2] ? Number(m[2]) / 12 : 0) : 0;
      return { rw: w >= 6 && w <= 20 ? w : 12 };
    }
  } catch (e) { /* catalog not loaded: no hint */ }
  if (/carpet|remnant/i.test(String(l.desc || '') + ' ' + String(l.style || ''))) return { rw: 12 };
  return null;
}

/** Has the material of this PO been picked (taken for the job)? A Stock PO: every shelf assignment on it was taken off the shelf.
 *  Any other PO: someone marked it picked. Only a received PO can be picked. */
function pickedOf(po, stockUsed) {
  if (!po || po.cancelled || po.status !== 'received') return { picked: false };
  if (String(po.vendor || '').toLowerCase() === 'stock') {
    let use = stockUsed;
    if (!use) { try { use = require('./stock').forPO(po.poId); } catch (e) { use = []; } }
    const live = (use || []).filter(function (r) { return r.status !== 'released'; });
    if (live.length && live.every(function (r) { return r.status === 'picked'; })) {
      const last = live.map(function (r) { return r.pickedAt || ''; }).sort().pop();
      return { picked: true, at: last, by: live[live.length - 1].pickedBy || '', how: 'shelf' };
    }
    return { picked: false };
  }
  return po.picked && po.picked.at ? { picked: true, at: po.picked.at, by: po.picked.by || '', how: 'marked' } : { picked: false };
}
/** Pick up (or undo it). Stock PO: takes every assigned item off the shelf. Any other received PO: marks it picked. */
function markPicked(me, poId, on) {
  signedIn(me);
  const d = load(), po = find(d, poId);
  notCancelled(po);
  if (po.status !== 'received') throw fail('not_received', 'Mark it received first. Only material that is in can be picked.');
  const isStock = String(po.vendor || '').toLowerCase() === 'stock';
  if (on === false) {
    if (isStock) throw fail('stock_po', 'Material taken off the shelf can’t be un-picked here. Add it back to stock on the Stock page.');
    if (po.picked) { po.picked = null; log(po, me, 'Back to ready to pick'); save(d); }
    return view(po);
  }
  if (isStock) {
    const stock = require('./stock');
    stock.forPO(po.poId).filter(function (r) { return r.status === 'reserved'; }).forEach(function (r) { stock.pick(me, r.id); });
    log(po, me, 'Picked from the shelf'); save(d);
    return view(po);
  }
  if (!po.picked) { po.picked = { at: now(), by: me.name || '' }; log(po, me, 'Picked'); save(d); }
  return view(po);
}

/** What every screen gets: the PO plus a few worked-out fields. */
function view(po) {
  if (!po) return null;
  let total = 0, sold = 0;
  const lines = po.lines.map(function (l) {
    const e = effLine(l);
    total += e.total || 0; sold += l.cost != null ? l.cost * l.qty : 0;
    const ch = carpetHint(l);
    return Object.assign({}, l, { eff: e }, ch ? { rwHint: ch.rw } : {});
  });
  let stockUsed = null;
  if (String(po.vendor || '').toLowerCase() === 'stock') { try { stockUsed = require('./stock').forPO(po.poId); } catch (e) { stockUsed = null; } }
  // A PO the app made on its own when the job was sold was made by whichever device was signed in at that moment, which says
  // nothing about the job: show it as automatic, not as that person's.
  const auto = !!po.auto || /^Made automatically when the job was sold/.test(po.notes || '');
  const history = auto ? (po.history || []).map(function (h, i) { return i === 0 && /^Created /.test(h.what || '') ? Object.assign({}, h, { by: 'Automatic' }) : h; }) : po.history;
  // what the vendor actually billed (bills not voided), against what the PO expected
  const bl = liveBills(po), sumOf = function (k) { return cents(bl.reduce(function (t, b) { return t + (Number(b[k]) || 0); }, 0)); };
  const billed = bl.length ? { count: bl.length, materials: sumOf('materials'), tax: sumOf('tax'), freight: sumOf('freight'), other: sumOf('other'), total: sumOf('total'),
    unpaid: cents(bl.filter(function (b) { return !b.paid; }).reduce(function (t, b) { return t + (Number(b.total) || 0); }, 0)), taxCharged: bl.some(function (b) { return b.taxCharged; }) } : null;
  if (billed) billed.vsCost = cents(billed.materials + billed.freight + billed.other - cents(total));   // + : the vendor billed more than the PO expected
  const pk = pickedOf(po, stockUsed);
  return Object.assign({}, po, { picked: pk.picked ? { at: pk.at, by: pk.by, how: pk.how } : null, auto: auto, createdBy: auto ? '' : po.createdBy, history: history, stockUsed: stockUsed, lines: lines, statusLabel: po.cancelled ? 'Cancelled' : (pk.picked ? 'Picked' : (LABEL[po.status] || po.status)), costTotal: cents(total), soldTotal: cents(sold), lineCount: po.lines.length,
    bills: (po.bills || []).slice(), billed: billed, cancelled: po.cancelled || null });
}
function isAdmin(me) { return !!me && (me.role === 'admin' || me.id === 'emp_jimmy'); }
function liveBills(po) { return (po.bills || []).filter(function (b) { return !b.voidedAt; }); }
function find(d, poId) { const po = d.pos[str(poId, 40)]; if (!po) throw fail('not_found', 'That PO was not found. Refresh and try again.', 404); return po; }
function log(po, me, what) { po.history = (po.history || []).concat([{ at: now(), by: me.name || '', what: str(what, 300) }]).slice(-80); po.updatedAt = now(); }

/** New PO. body: { quoteId, jobId, clientId, client, address, salesperson, project, quoteNo, vendor, lines[], notes, shipTo } */
function create(me, body) {
  signedIn(me); body = body || {};
  const vendor = str(body.vendor, 120);
  const lines = cleanLines(body.lines);
  if (!vendor) throw fail('vendor_required', 'Enter the vendor for this PO.');
  if (!lines.length) throw fail('lines_required', 'Add at least one item with a quantity.');
  const d = load();
  const fromStock = vendor.toLowerCase() === 'stock';
  d.seq += 1;
  const po = {
    poId: 'po_' + crypto.randomBytes(6).toString('hex'), poNo: 'PO-' + d.seq, status: 'created',
    quoteId: str(body.quoteId, 60), jobId: str(body.jobId, 60), clientId: str(body.clientId, 60), client: str(body.client, 120),
    address: str(body.address, 200), salesperson: str(body.salesperson, 60), project: str(body.project, 160), quoteNo: str(body.quoteNo, 30),
    vendor: vendor, shipTo: str(body.shipTo, 200), lines: lines, notes: text(body.notes, 1500),
    createdAt: now(), createdBy: body.auto ? '' : (me.name || ''), updatedAt: now(), auto: !!body.auto,
    order: null, received: null, etaHistory: [], history: [],
  };
  log(po, me, 'Created ' + po.poNo + ' for ' + vendor + ' (' + lines.length + ' item' + (lines.length === 1 ? '' : 's') + ')');
  if (fromStock) {
    // Material from our own shelves needs no ordering: it is assigned to the job now and is ready to pick.
    po.lines = require('./stock').autoLink(po.lines);   // a line for something we keep, with no item chosen, is matched by its Catalog item
    require('./stock').reserveLines(me, po, po.lines);   // throws if the stock isn't there, before anything is saved
    po.status = 'received';
    po.received = { at: now(), by: me.name || '', note: 'From our stock', location: 'Stock' };
    log(po, me, 'Taken from stock — ready to pick');
  }
  d.pos[po.poId] = po;
  if (po.quoteId && d.noOrder[po.quoteId]) delete d.noOrder[po.quoteId];   // a PO means it did need ordering after all
  save(d);
  return view(po);
}

function notCancelled(po) { if (po.cancelled) throw fail('cancelled', po.poNo + ' was cancelled.', 409); }
/** Change the vendor, items or notes (before it is received). */
function update(me, poId, body) {
  signedIn(me); body = body || {};
  const d = load(), po = find(d, poId);
  notCancelled(po);
  if (po.status === 'received') throw fail('locked', 'This PO was already received. Reopen it first to change it.');
  const changed = [];
  if (body.vendor != null) { const v = str(body.vendor, 120); if (!v) throw fail('vendor_required', 'Enter the vendor for this PO.'); if (v !== po.vendor) { if (v.toLowerCase() === 'stock' || String(po.vendor).toLowerCase() === 'stock') throw fail('stock_po', 'Material from stock has its own PO. Create a new PO to use stock, or delete this one.'); po.vendor = v; changed.push('vendor'); } }
  if (body.lines != null) {
    const l = cleanLines(body.lines); if (!l.length) throw fail('lines_required', 'Add at least one item with a quantity.');
    l.forEach(function (n, i) { const o = po.lines[i]; if (o && (!n.changes || !n.changes.length) && o.changes && o.changes.length && o.style === n.style && o.catseq === n.catseq) n.changes = o.changes; });
    po.lines = l; changed.push('items');
  }
  if (body.notes != null) { po.notes = text(body.notes, 1500); changed.push('notes'); }
  if (body.shipTo != null) { po.shipTo = str(body.shipTo, 200); changed.push('ship to'); }
  if (!changed.length) return view(po);
  log(po, me, 'Changed ' + changed.join(', '));
  save(d);
  return view(po);
}

/**
 * Swap the item on one or more lines of a PO (for example 4-in-1 transitions to end caps), and say WHY. Allowed at any stage except
 * cancelled. A PO that was already ordered or received is changed too, and the history says the vendor has to be told. The quantity
 * and the cost the job was SOLD on stay; the cost at order can be set for the new piece. The old item is kept on the line with the reason.
 * body: { lines: [i, ...], to: { style, color, catseq, mfr, desc? }, qty? (one line only), orderCost? , reason }
 */
function changeItem(me, poId, body) {
  signedIn(me); body = body || {};
  const d = load(), po = find(d, poId);
  notCancelled(po);
  const reason = text(body.reason, 500);
  if (reason.length < 3) throw fail('reason_required', 'Write why the item is being changed. It is kept with the PO.');
  const idx = (Array.isArray(body.lines) ? body.lines : [body.i]).map(Number).filter(function (n, k, a) { return isFinite(n) && a.indexOf(n) === k; });
  if (!idx.length) throw fail('bad_request', 'Which item on the PO?');
  const to = body.to || {};
  const style = str(to.style, 120);
  if (!style) throw fail('item_required', 'Choose the item it changes to.');
  const color = str(to.color, 80), catseq = str(to.catseq, 40), mfr = str(to.mfr, 80), desc = str(to.desc, 200);
  const oc = body.orderCost == null || body.orderCost === '' ? undefined : money(body.orderCost);
  if (body.orderCost != null && body.orderCost !== '' && oc == null) throw fail('bad_cost', 'The cost for the new item is not a number.');
  let qty = null; if (body.qty != null && body.qty !== '') { qty = num(body.qty); if (!(qty > 0)) throw fail('bad_qty', 'The quantity must be more than zero.'); if (idx.length > 1) qty = null; }
  const name = function (l) { return str((l.style || l.desc) + (l.color && String(l.style || '').indexOf(l.color) < 0 ? ' ' + l.color : ''), 160); };
  const newName = str(style + (color && style.indexOf(color) < 0 ? ' ' + color : ''), 160);
  const said = [];
  idx.forEach(function (i) {
    const l = po.lines[i]; if (!l) throw fail('not_found', 'That item is no longer on the PO. Refresh and try again.', 404);
    if (l.stockId) throw fail('stock_line', 'That item is assigned from stock. Take it out of stock on the Stock page, then change it.');
    if (l.style === style && l.color === color && (l.catseq || '') === catseq) return;   // already that item
    l.changes = (l.changes || []).concat([{ at: now(), by: me.name || '', why: reason, from: { desc: l.desc, style: l.style, color: l.color, sku: l.sku, catseq: l.catseq, mfr: l.mfr, qty: l.qty, unit: l.unit, cost: l.cost, orderCost: l.orderCost } }]).slice(-10);
    said.push(name(l) + (l.room ? ' (' + l.room + ')' : '') + ' → ' + newName);
    l.style = style; l.color = color; l.catseq = catseq; l.sku = ''; if (mfr) l.mfr = mfr; if (desc) l.desc = desc;
    if (qty != null) l.qty = qty;
    l.orderCost = oc === undefined ? null : oc;   // the old piece’s order cost doesn’t apply to the new piece
    if (l.roll) l.roll = null;
  });
  if (!said.length) return view(po);
  log(po, me, 'Item changed: ' + said.join('; ') + '. Why: ' + reason + (po.status !== 'created' ? ' This PO was already ' + po.status + ' — tell the vendor.' : ''));
  save(d);
  return view(po);
}

/**
 * A Stock PO used a different item from our shelves than the one on the line (e.g. a different stock carpet). Allowed at any
 * stage (also after it was picked): the old item is released or put back on the shelf, the new one is assigned / picked, and the
 * line says what it was and why. The cost the job was SOLD on stays. body: { i, stockId, stockQty (in the item's unit), qty (line unit), reason }
 */
function changeStock(me, poId, body) {
  signedIn(me); body = body || {};
  const d = load(), po = find(d, poId);
  notCancelled(po);
  if (String(po.vendor || '').toLowerCase() !== 'stock') throw fail('not_stock', 'This PO is not from our stock. Use “Change this item”.');
  const reason = text(body.reason, 500);
  if (reason.length < 3) throw fail('reason_required', 'Write why a different item was used. It is kept with the PO.');
  const i = Math.floor(Number(body.i)), l = po.lines[i];
  if (!l) throw fail('not_found', 'That item is no longer on the PO. Refresh and try again.', 404);
  const newId = str(body.stockId, 40);
  if (!newId) throw fail('item_required', 'Choose the stock item that was used.');
  if (newId === l.stockId) throw fail('same', 'That is already the item on this line.');
  const Stock = require('./stock'), it = Stock.getItem(newId);
  if (!it) throw fail('not_found', 'That stock item was not found. Refresh and try again.', 404);
  const sq = num(body.stockQty); if (!(sq > 0)) throw fail('bad_qty', 'Enter how much of ' + it.name + ' was used.');
  const lq = body.qty == null || body.qty === '' ? null : num(body.qty);
  if (lq != null && !(lq > 0)) throw fail('bad_qty', 'The quantity must be more than zero.');
  const pk = pickedOf(po);
  Stock.swapForPO(me, po, { oldItemId: l.stockId || '', newItemId: newId, qty: sq, picked: !!(pk.picked && pk.how === 'marked') });
  const was = str((l.style || l.desc) + (l.color && String(l.style || '').indexOf(l.color) < 0 ? ' ' + l.color : ''), 160);
  l.changes = (l.changes || []).concat([{ at: now(), by: me.name || '', why: reason, from: { desc: l.desc, style: l.style, color: l.color, sku: l.sku, catseq: l.catseq, mfr: l.mfr, qty: l.qty, unit: l.unit, cost: l.cost, orderCost: l.orderCost, stockId: l.stockId, stockQty: l.stockQty } }]).slice(-10);
  l.stockId = it.id; l.stockQty = sq;
  l.style = str(it.style || it.name, 120); l.color = str(it.color, 80); l.catseq = str(it.catseq, 40); l.sku = ''; if (it.mfr) l.mfr = str(it.mfr, 80);
  if (it.category === 'remnant' && it.widthFt > 0) l.rollW = it.widthFt;
  if (lq != null) l.qty = lq;
  l.orderCost = null; if (l.roll) l.roll = null;
  log(po, me, 'Stock item changed: ' + was + ' → ' + it.name + ' (' + sq + ' ' + it.unit + '). Why: ' + reason);
  save(d);
  return view(po);
}

/**
 * The real cost at order, and/or a roll purchase, per line. body: { lines: [{ i, orderCost (null = same as sold), roll: { on, lf, pricePerYd } | null }] }
 * Allowed at any stage (an invoice can differ after the fact); every change is written to the history.
 */
function setCosts(me, poId, body) {
  signedIn(me); body = body || {};
  const d = load(), po = find(d, poId);
  notCancelled(po);
  const changes = [];
  (Array.isArray(body.lines) ? body.lines : []).forEach(function (c) {
    const l = po.lines[Number(c && c.i)]; if (!l) return;
    const name = l.style || l.desc || 'Item';
    if (!(l.rollW > 0) && num(c.rollW) > 0) l.rollW = num(c.rollW);   // an older PO: the screen read the roll width from its "12′ roll" text
    if ('orderCost' in c) {
      const oc = c.orderCost == null || c.orderCost === '' ? null : money(c.orderCost);
      if (c.orderCost != null && c.orderCost !== '' && oc == null) throw fail('bad_cost', 'The cost for ' + name + ' is not a number.');
      if (oc !== l.orderCost) { changes.push(oc == null ? name + ': back to the cost it was sold on' : name + ': cost at order ' + oc + '/' + (l.unit || 'unit') + (l.cost != null ? ' (sold at ' + l.cost + ')' : '')); l.orderCost = oc; }
    }
    if ('roll' in c) {
      const r = cleanRoll(c.roll);
      if (r && r.on) {
        if (!(l.rollW > 0)) throw fail('roll_width', name + ' has no roll width on file, so a roll can’t be priced.');
        if (!(r.lf > 0)) throw fail('roll_length', 'Enter the length of the roll in LF for ' + name + '.');
        if (r.pricePerYd == null) throw fail('roll_price', 'Enter the roll price per yard for ' + name + '.');
      }
      const before = JSON.stringify(l.roll || null), after = JSON.stringify(r);
      if (before !== after) { changes.push(r && r.on ? name + ': buying a roll, ' + r.lf + ' LF at ' + r.pricePerYd + '/yd' : name + ': not buying a roll'); l.roll = r; }
    }
  });
  if (!changes.length) return view(po);
  log(po, me, changes.join('; '));
  save(d);
  return view(po);
}

/** Placed the order with the vendor. body: { ref, eta (YYYY-MM-DD), spokeWith, note }. Again later = update the order (a new ETA keeps the old one). */
function markOrdered(me, poId, body) {
  signedIn(me); body = body || {};
  const eta = ymd(body.eta);
  if (!eta) throw fail('eta_required', 'Enter the delivery ETA the vendor gave you.');
  const ref = str(body.ref, 80), spokeWith = str(body.spokeWith, 80), note = text(body.note, 600);
  const d = load(), po = find(d, poId);
  notCancelled(po);
  if (po.status === 'received') throw fail('locked', 'This PO was already received. Reopen it first to change the order.');
  const first = !po.order;
  if (po.order && po.order.eta && po.order.eta !== eta) po.etaHistory = (po.etaHistory || []).concat([{ eta: po.order.eta, changedAt: now(), by: me.name || '' }]).slice(-20);
  po.order = { ref: ref, eta: eta, spokeWith: spokeWith, note: note, at: first ? now() : po.order.at, by: first ? (me.name || '') : po.order.by, updatedAt: now(), updatedBy: me.name || '' };
  po.status = 'ordered';
  log(po, me, (first ? 'Ordered' : 'Order updated') + ' · ETA ' + eta + (ref ? ' · ref ' + ref : '') + (spokeWith ? ' · spoke with ' + spokeWith : ''));
  save(d);
  return view(po);
}

/** Material is in. body: { note, location } */
function markReceived(me, poId, body) {
  signedIn(me); body = body || {};
  const d = load(), po = find(d, poId);
  notCancelled(po);
  if (po.status === 'created') throw fail('not_ordered', 'Mark it ordered first (reference #, ETA and who you spoke to).');
  po.received = { at: now(), by: me.name || '', note: text(body.note, 600), location: str(body.location, 120) };
  po.status = 'received';
  log(po, me, 'Received — ready to pick' + (po.received.location ? ' · ' + po.received.location : ''));
  save(d);
  return view(po);
}

/** One step back (received -> ordered, ordered -> created). */
function reopen(me, poId) {
  signedIn(me);
  const d = load(), po = find(d, poId);
  notCancelled(po);
  if (String(po.vendor || '').toLowerCase() === 'stock') throw fail('stock_po', 'A PO for stock material can’t be reopened. Delete it to put the material back on the shelf.');
  if (po.status === 'received') { po.status = 'ordered'; po.received = null; po.picked = null; log(po, me, 'Reopened: not received yet'); }
  else if (po.status === 'ordered' && liveBills(po).length) throw fail('has_bills', po.poNo + ' has a vendor invoice on it, so it was ordered. Void the invoice first if it was entered on the wrong PO.', 409);
  else if (po.status === 'ordered') { po.status = 'created'; log(po, me, 'Reopened: not ordered yet'); }
  else return view(po);
  save(d);
  return view(po);
}

/** Cancel a PO (it was "Delete PO"): kept, marked cancelled with who, when and why; it drops off the order lists and the job's
 *  materials status. A PO never ordered can be cancelled by anyone; an ordered one by an admin. A PO with a vendor bill on it
 *  can't be cancelled until the bill is voided (the bill is money owed). A stock PO puts its material back on the shelf. */
function remove(me, poId, reason, opts) {
  opts = opts || {};
  signedIn(me);
  const d = load(), po = find(d, poId);
  if (po.cancelled) return { cancelled: po.poNo, already: true };
  const fromStock = String(po.vendor || '').toLowerCase() === 'stock';
  if (po.status !== 'created' && !fromStock && !isAdmin(me)) throw fail('locked', 'Only an admin can cancel a PO that was already ordered.', 403);
  if (liveBills(po).length) throw fail('has_bills', po.poNo + ' has a vendor invoice on it. Void the invoice first (it is money owed).', 409);
  po.cancelled = { at: now(), by: me.name || '', reason: str(reason, 300) || (po.status === 'created' ? 'Not needed (never ordered)' : 'Cancelled') };
  log(po, me, 'Cancelled' + (po.cancelled.reason ? ': ' + po.cancelled.reason : ''));
  if (fromStock) { try { require('./stock').releaseForPO(me, po.poId); } catch (e) { /* the stock file is separate: never block cancelling the PO */ } }
  // nothing was ever ordered for this job (a repair, a refinish): when this was its only PO, the job says "No materials to order"
  // instead of going back to "Needs PO"
  let noOrderSet = false;
  if (opts.noOrderIfLast && po.quoteId && !d.noOrder[po.quoteId]) {
    const others = Object.keys(d.pos).map(function (k) { return d.pos[k]; }).filter(function (x) { return x.quoteId === po.quoteId && x.poId !== po.poId && !x.cancelled; });
    if (!others.length) { d.noOrder[po.quoteId] = { at: now(), by: me.name || '', note: str('Nothing to order: ' + (po.cancelled.reason || ''), 200) }; noOrderSet = true; log(po, me, 'The job is marked "No materials to order"'); }
  }
  save(d);
  return { cancelled: po.poNo, deleted: po.poNo, noOrderSet: noOrderSet };
}

// ---------------------------------------------------------------- vendor bills (the manufacturer's invoice, after ordering)
function billAmt(v, what) {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(String(v).replace(/[$,\s]/g, ''));
  if (!isFinite(n) || n < 0) throw fail('bad_amount', 'The ' + what + ' is not a dollar amount.');
  if (n > 2000000) throw fail('bad_amount', 'The ' + what + ' looks too large.');
  return cents(n);
}
function addDaysYmd(d, n) { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
// today in the business's time zone (Eastern): the server runs on UTC, and an evening entry must not land on tomorrow
function todayYmd() { try { return require('./receivables/money').today(); } catch (e) { const t = new Date(); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); } }
function findBill(po, billId) { const b = (po.bills || []).filter(function (x) { return x.id === str(billId, 40); })[0]; if (!b) throw fail('not_found', 'That invoice was not found on ' + po.poNo + '.', 404); return b; }
function money2(n) { return '$' + (Number(n) || 0).toFixed(2); }
function invKey(n) { return String(n || '').toUpperCase().replace(/[^A-Z0-9]+/g, '').replace(/^(INVOICE|INV|NO)(?=\d)/, ''); }
/** Split an amount (in cents) across POs by weight; the leftover cent goes to the largest share, so the parts add up exactly. */
function splitBy(amount, weights) {
  const n = weights.length, tw = weights.reduce(function (t, w) { return t + w; }, 0);
  const w = tw > 0 ? weights : weights.map(function () { return 1; }), sw = tw > 0 ? tw : n;
  const out = w.map(function (x) { return Math.floor(Math.round(amount * 100) * x / sw) / 100; });
  let left = cents(amount - out.reduce(function (t, x) { return t + x; }, 0)), big = 0;
  w.forEach(function (x, i) { if (x > w[big]) big = i; });
  out[big] = cents(out[big] + left);
  return out;
}
/**
 * Add the manufacturer's invoice to a PO once it arrives (the order is placed first; the invoice comes later).
 * body: { invoiceNo, invoiceDate, dueDate?, materials, tax, freight, other, total?, fileIds[], note, alsoPoIds[]?, split? }
 * The due date comes from the vendor's terms when they are on file (else it must be typed). The parts must add up to the total
 * when a total is typed. The same invoice # from the same vendor can't be entered twice.
 *
 * One invoice for several POs (e.g. adhesive on two quotes for one job, ordered on two POs, billed on one invoice):
 * alsoPoIds names the other POs it covers (same vendor, each ordered). The invoice is typed once; each PO gets its share,
 * kept together as one group: materials split by split { poId: amount } when given (must add up to the materials), else by
 * what each PO expected to cost; sales tax, freight and other charges split the same way as the materials. Paying, voiding
 * or attaching a file to one share does it to the whole invoice.
 */
function addBill(me, poId, body) {
  signedIn(me); body = body || {};
  const d = load(), po = find(d, poId);
  const others = (Array.isArray(body.alsoPoIds) ? body.alsoPoIds : []).map(function (x) { return str(x, 40); }).filter(function (x, i, a) { return x && x !== po.poId && a.indexOf(x) === i; });
  if (others.length > 9) throw fail('too_many_pos', 'One invoice can cover up to 10 POs.');
  const pos = [po].concat(others.map(function (id) { return find(d, id); }));
  pos.forEach(function (p) {
    notCancelled(p);
    if (String(p.vendor || '').toLowerCase() === 'stock') throw fail('stock_po', (pos.length > 1 ? p.poNo + ' is m' : 'M') + 'aterial from our stock' + (pos.length > 1 ? ', which' : '') + ' has no vendor invoice.');
    if (p.status === 'created') throw fail('not_ordered', pos.length > 1 ? p.poNo + ' isn’t marked ordered yet. Mark it ordered first; the vendor invoice is added after the order is placed.' : 'Mark the PO ordered first; the vendor invoice is added after the order is placed.');
  });
  const invoiceNo = str(body.invoiceNo, 60).replace(/^#\s*/, '');
  if (!invoiceNo) throw fail('invoice_no', 'Enter the invoice number from the vendor’s invoice.');
  const invoiceDate = ymd(body.invoiceDate);
  if (!invoiceDate) throw fail('invoice_date', 'Enter the invoice date.');
  if (invoiceDate > todayYmd()) throw fail('invoice_date', 'The invoice date can’t be in the future.');
  const materials = billAmt(body.materials, 'material amount'), tax = billAmt(body.tax, 'sales tax'), freight = billAmt(body.freight, 'freight'), other = billAmt(body.other, 'other charges');
  const total = cents(materials + tax + freight + other);
  if (!(total > 0)) throw fail('no_amount', 'Enter the amounts from the invoice.');
  if (body.total !== undefined && body.total !== null && body.total !== '') { const t = billAmt(body.total, 'invoice total'); if (Math.abs(t - total) > 0.005) throw fail('no_add_up', 'The parts add up to ' + money2(total) + ' but the invoice total is ' + money2(t) + '. Check the amounts.'); }
  const V = require('./vendors'), ven = V.ensure(me, po.vendor, po.poNo);
  // one invoice is from one vendor: every PO it covers must be from that vendor (any spelling the vendor list knows)
  pos.slice(1).forEach(function (p) {
    const pv = V.likely(p.vendor);
    if (!(pv && pv.id === ven.id) && V.norm(p.vendor) !== V.norm(ven.name)) throw fail('other_vendor', p.poNo + ' is from ' + (p.vendor || 'another vendor') + ', not ' + ven.name + '. One invoice can only cover POs from the same vendor.');
  });
  // The same invoice entered twice is refused. Invoice numbers are compared without punctuation or an "INV" in front
  // ("INV-5521" = "INV5521" = "5521"). The same number on any vendor's bill asks first (the vendor may be spelled two
  // ways on POs). One invoice that covers two POs is allowed when the person says so (body.sharedInvoice), each PO
  // carrying its own share.
  const key = invKey(invoiceNo), vn = V.norm(ven.name), mine = pos.map(function (p) { return p.poId; });
  const same = [], elsewhere = [];
  Object.keys(d.pos).forEach(function (k) { const p = d.pos[k]; (p.bills || []).forEach(function (b) {
    if (b.voidedAt || invKey(b.invoiceNo) !== key) return;
    if (mine.indexOf(p.poId) >= 0) { same.push({ p: p, b: b, here: true }); return; }
    (b.vendorId === ven.id || V.norm(b.vendorName) === vn ? same : elsewhere).push({ p: p, b: b });
  }); });
  const here = same.filter(function (x) { return x.here; })[0];
  if (here) throw fail('duplicate', 'Invoice ' + invoiceNo + ' is already on ' + (here.p.poId === po.poId ? 'this PO' : here.p.poNo) + '.', 409);
  if (same.length && body.sharedInvoice !== true) throw fail('duplicate', 'Invoice ' + invoiceNo + ' from ' + ven.name + ' is already on ' + same.map(function (x) { return x.p.poNo; }).join(', ') + '. If it is one invoice for both POs, say so and enter only this PO’s share.', 409);
  if (elsewhere.length && body.sharedInvoice !== true && body.otherVendorOk !== true) throw fail('duplicate_other', 'Invoice ' + invoiceNo + ' is already on ' + elsewhere.map(function (x) { return x.p.poNo + ' (' + x.b.vendorName + ')'; }).join(', ') + '. If that is the same vendor spelled differently, it is the same invoice. Is this a different vendor’s invoice?', 409);
  let dueDate = ymd(body.dueDate), dueFrom = 'typed';
  if (!dueDate && ven.termsDays != null) { dueDate = addDaysYmd(invoiceDate, ven.termsDays); dueFrom = 'terms'; }
  if (!dueDate) throw fail('due_date', 'Enter the due date (' + ven.name + ' has no payment terms on the vendor list yet).');
  if (dueDate < invoiceDate) throw fail('due_date', 'The due date can’t be before the invoice date.');
  const BF = require('./billFiles');
  const fileIds = (Array.isArray(body.fileIds) ? body.fileIds : []).map(function (x) { return str(x, 40); }).filter(function (x) { return BF.meta(x); }).slice(0, 8);
  // each PO's share of the invoice (one PO: all of it)
  let mats = [materials];
  if (pos.length > 1) {
    const sp = body.split && typeof body.split === 'object' ? body.split : null;
    if (sp && pos.every(function (p) { return sp[p.poId] !== undefined && sp[p.poId] !== null && sp[p.poId] !== ''; })) {
      mats = pos.map(function (p) { return billAmt(sp[p.poId], 'materials on ' + p.poNo); });
      const sm = cents(mats.reduce(function (t, x) { return t + x; }, 0));
      if (Math.abs(sm - materials) > 0.005) throw fail('split_no_add_up', 'The materials on each PO add up to ' + money2(sm) + ' but the invoice’s materials are ' + money2(materials) + '. Check the split.');
    } else mats = splitBy(materials, pos.map(function (p) { return Math.max(0, view(p).costTotal || 0); }));
  }
  const wts = materials > 0 ? mats : pos.map(function (p) { return Math.max(0, view(p).costTotal || 0); });
  const taxes = splitBy(tax, wts), freights = splitBy(freight, wts), otherz = splitBy(other, wts);
  const group = pos.length > 1 ? 'bg_' + crypto.randomBytes(6).toString('hex') : undefined, poNos = pos.map(function (p) { return p.poNo; });
  const note = text(body.note, 600), at = now();
  const made = pos.map(function (p, i) {
    const t = cents(mats[i] + taxes[i] + freights[i] + otherz[i]);
    const sharedWith = group ? poNos.filter(function (n) { return n !== p.poNo; }) : (same.length ? same.map(function (x) { return x.p.poNo; }) : undefined);
    const b = { id: 'bill_' + crypto.randomBytes(6).toString('hex'), vendorId: ven.id, vendorName: ven.name, invoiceNo: invoiceNo, invoiceDate: invoiceDate, dueDate: dueDate, dueFrom: dueFrom,
      materials: mats[i], tax: taxes[i], freight: freights[i], other: otherz[i], total: t, fileIds: fileIds.slice(), note: note, at: at, by: me.name || '',
      shared: sharedWith, group: group, groupPos: group ? poNos.slice() : undefined, invoiceTotal: group ? total : undefined,
      taxCharged: taxes[i] > 0 && ven.resale !== false, voidedAt: null, voidedBy: '', voidReason: '', paid: null, paidHistory: [] };
    // a file that was attached to a VOIDED invoice on this PO (the new invoice put on the old one before it was voided) moves to this one
    (p.bills || []).forEach(function (ob) { if (!ob.voidedAt || !Array.isArray(ob.fileIds)) return; const mv = ob.fileIds.filter(function (f) { return fileIds.indexOf(f) >= 0; }); if (!mv.length) return;
      ob.fileIds = ob.fileIds.filter(function (f) { return fileIds.indexOf(f) < 0; }); ob.movedFiles = (ob.movedFiles || []).concat(mv.map(function (f) { return { fileId: f, to: invoiceNo, at: at, by: me.name || '' }; })); });
    p.bills = (p.bills || []).concat([b]);
    log(p, me, 'Vendor invoice ' + invoiceNo + ' added: ' + money2(t) + ' (materials ' + money2(mats[i]) + (taxes[i] ? ', tax ' + money2(taxes[i]) : '') + (freights[i] ? ', freight ' + money2(freights[i]) : '') + (otherz[i] ? ', other ' + money2(otherz[i]) : '') + ')' +
      (group ? ' — this PO’s share of one ' + money2(total) + ' invoice for ' + poNos.join(' + ') : '') + ', due ' + dueDate + (fileIds.length ? ', ' + fileIds.length + ' file(s)' : ''));
    return b;
  });
  save(d);
  const v = view(po), warn = [];
  if (tax > 0 && ven.resale !== false) warn.push(ven.name + ' charged ' + money2(tax) + ' sales tax. We buy tax-free on our resale certificate: ask them for a credit' + (ven.certOnFile ? '' : ' and send them the certificate') + '.');
  pos.forEach(function (p) { const pv = view(p);
    if (pv.billed && Math.abs(pv.billed.vsCost) >= 1 && pv.costTotal > 0) warn.push((group ? p.poNo + ': b' : 'B') + 'illed ' + money2(Math.abs(pv.billed.vsCost)) + (pv.billed.vsCost > 0 ? ' more' : ' less') + ' than the PO expected (' + money2(pv.costTotal) + ').'); });
  if (!fileIds.length) warn.push('No copy of the invoice is attached yet.');
  return { po: v, bill: made[0], pos: group ? pos.map(view) : undefined, warnings: warn };
}
/** Every share of one invoice entered across several POs at once (the same group), with its PO. */
function groupOf(d, b) {
  if (!b.group) return [];
  const out = [];
  Object.keys(d.pos).forEach(function (k) { const p = d.pos[k]; (p.bills || []).forEach(function (x) { if (x.group === b.group) out.push({ p: p, b: x }); }); });
  return out;
}
/** Attach the invoice file(s) to a bill later (the PDF came by email after the amounts were typed). body: { billId, fileIds } */
function addBillFiles(me, poId, body) {
  signedIn(me); body = body || {};
  const d = load(), po = find(d, poId), b = findBill(po, body.billId);
  if (b.voidedAt) throw fail('void', 'That invoice was voided.', 409);
  const BF = require('./billFiles');
  const add = (Array.isArray(body.fileIds) ? body.fileIds : []).map(function (x) { return str(x, 40); }).filter(function (x) { return BF.meta(x) && b.fileIds.indexOf(x) < 0; });
  if (!add.length) return { po: view(po) };
  b.fileIds = b.fileIds.concat(add).slice(0, 12);
  log(po, me, 'Invoice ' + b.invoiceNo + ': ' + add.length + ' file(s) attached');
  // one invoice for several POs: the copy goes on every PO it covers
  groupOf(d, b).forEach(function (x) {
    if (x.b === b || x.b.voidedAt) return;
    const more = add.filter(function (f) { return (x.b.fileIds || []).indexOf(f) < 0; }); if (!more.length) return;
    x.b.fileIds = (x.b.fileIds || []).concat(more).slice(0, 12);
    log(x.p, me, 'Invoice ' + x.b.invoiceNo + ': ' + more.length + ' file(s) attached (from ' + po.poNo + ', one invoice for both)');
  });
  save(d);
  return { po: view(po) };
}
/** A bill entered wrong is voided (kept, with who and why), never erased. Admins. body: { billId, reason } */
function voidBill(me, poId, body) {
  signedIn(me); body = body || {};
  if (!isAdmin(me)) throw fail('admin_only', 'Only an admin can void a vendor invoice.', 403);
  const d = load(), po = find(d, poId), b = findBill(po, body.billId);
  if (b.voidedAt) return { po: view(po) };
  const reason = str(body.reason, 300); if (!reason) throw fail('reason_required', 'Say why the invoice is voided (e.g. entered twice, wrong PO).');
  // one invoice entered for several POs is voided on all of them together, so no PO is left with part of it
  const grp = groupOf(d, b).filter(function (x) { return !x.b.voidedAt; });
  const paidOne = (grp.length ? grp : [{ p: po, b: b }]).filter(function (x) { return x.b.paid; })[0];
  if (paidOne) throw fail('paid', 'Invoice ' + b.invoiceNo + ' is marked paid' + (paidOne.p.poId !== po.poId ? ' (on ' + paidOne.p.poNo + ')' : '') + '. Take the payment off first.', 409);
  const at = now();
  (grp.length ? grp : [{ p: po, b: b }]).forEach(function (x) {
    x.b.voidedAt = at; x.b.voidedBy = me.name || ''; x.b.voidReason = reason;
    log(x.p, me, 'Vendor invoice ' + x.b.invoiceNo + ' voided: ' + reason + (grp.length > 1 ? ' (one invoice for ' + x.b.groupPos.join(' + ') + ': voided on all of them)' : ''));
  });
  save(d);
  return { po: view(po) };
}
/** The other shares of one vendor invoice entered on several POs (same vendor, same invoice #, marked shared). */
function sharesOf(d, po, b) {
  const key = invKey(b.invoiceNo), out = [];
  Object.keys(d.pos).forEach(function (k) { const p = d.pos[k]; if (p.poId === po.poId) return; (p.bills || []).forEach(function (x) {
    if (x.voidedAt || invKey(x.invoiceNo) !== key || x.vendorId !== b.vendorId) return;
    if (!(b.shared || x.shared)) return;   // only invoices entered as one invoice for both POs
    out.push({ p: p, b: x });
  }); });
  return out;
}
/** We paid the vendor's invoice. body: { billId, date, method, ref }. Taking it back keeps the earlier record (paidHistory). */
function payBill(me, poId, body) {
  signedIn(me); body = body || {};
  if (!isAdmin(me)) throw fail('admin_only', 'Only an admin can mark a vendor invoice paid.', 403);
  const d = load(), po = find(d, poId), b = findBill(po, body.billId);
  if (b.voidedAt) throw fail('void', 'That invoice was voided.', 409);
  if (body.undo) {
    if (!b.paid) return { po: view(po) };
    b.paidHistory = (b.paidHistory || []).concat([Object.assign({}, b.paid, { undoneAt: now(), undoneBy: me.name || '', undoReason: str(body.reason, 300) })]);
    log(po, me, 'Invoice ' + b.invoiceNo + ': payment taken off' + (body.reason ? ' (' + str(body.reason, 300) + ')' : ''));
    sharesOf(d, po, b).forEach(function (x) {
      if (!x.b.paid || (x.b.paid.withPo !== po.poNo && !(b.group && x.b.group === b.group))) return;
      x.b.paidHistory = (x.b.paidHistory || []).concat([Object.assign({}, x.b.paid, { undoneAt: now(), undoneBy: me.name || '', undoReason: 'taken off ' + po.poNo })]);
      x.b.paid = null; log(x.p, me, 'Invoice ' + x.b.invoiceNo + ': payment taken off (with ' + po.poNo + ')');
    });
    b.paid = null; save(d); return { po: view(po) };
  }
  const date = ymd(body.date); if (!date) throw fail('pay_date', 'Enter the day it was paid.');
  if (date > todayYmd()) throw fail('pay_date', 'The payment date can’t be in the future.');
  const method = str(body.method, 40); if (!method) throw fail('pay_method', 'Say how it was paid (check, ACH, card …).');
  b.paid = { date: date, method: method, ref: str(body.ref, 80), by: me.name || '', at: now() };
  log(po, me, 'Invoice ' + b.invoiceNo + ' paid ' + date + ' · ' + method + (b.paid.ref ? ' #' + b.paid.ref : ''));
  // one vendor invoice split across POs (entered as a share on each): paying it pays every share, so none is left looking owed
  sharesOf(d, po, b).forEach(function (x) {
    if (x.b.paid) return;
    x.b.paid = Object.assign({}, b.paid, { withPo: po.poNo });
    log(x.p, me, 'Invoice ' + x.b.invoiceNo + ' paid ' + date + ' · ' + method + ' (with ' + po.poNo + ', one invoice for both)');
  });
  save(d);
  return { po: view(po) };
}
/**
 * Material spend from vendor invoices (not voided), by the invoice date: per month and vendor, with the materials, sales tax,
 * freight and other charges, and which invoices charged sales tax (we buy tax-free for resale). Also: POs received with no
 * invoice yet (material in, bill not entered), and what is owed to vendors (unpaid invoices).
 * opts: { from, to } (YYYY-MM-DD, by invoice date)
 */
function spend(opts) {
  opts = opts || {};
  const from = ymd(opts.from) || '0000-00-00', to = ymd(opts.to) || '9999-12-31';
  const d = load(), V = require('./vendors'), vendors = {};
  V.all(true).forEach(function (v) { vendors[v.id] = v; });
  const rows = [], months = {}, byVendor = {}, taxed = [], noBill = [], owed = [];
  const add = function (o, b) { ['materials', 'tax', 'freight', 'other', 'total'].forEach(function (k) { o[k] = cents((o[k] || 0) + (Number(b[k]) || 0)); }); o.count = (o.count || 0) + 1; };
  Object.keys(d.pos).map(function (k) { return d.pos[k]; }).forEach(function (po) {
    if (po.cancelled) return;
    const v = view(po);
    liveBills(po).forEach(function (b) {
      if (!b.paid) owed.push({ poNo: po.poNo, poId: po.poId, vendor: b.vendorName, invoiceNo: b.invoiceNo, invoiceDate: b.invoiceDate, dueDate: b.dueDate, total: b.total, client: po.client || '', fileIds: (b.fileIds || []).slice() });
      if (b.invoiceDate < from || b.invoiceDate > to) return;
      const ven = vendors[b.vendorId] || {}, m = b.invoiceDate.slice(0, 7);
      rows.push({ month: m, poNo: po.poNo, poId: po.poId, client: po.client || '', quoteNo: po.quoteNo || '', vendor: b.vendorName, invoiceNo: b.invoiceNo, invoiceDate: b.invoiceDate, dueDate: b.dueDate,
        materials: b.materials, tax: b.tax, freight: b.freight, other: b.other, total: b.total, resale: ven.resale !== false, taxCharged: !!b.taxCharged, paid: b.paid ? b.paid.date : '', files: (b.fileIds || []).length, fileIds: (b.fileIds || []).slice() });
      add(months[m] = months[m] || { month: m }, b);
      add(byVendor[b.vendorName] = byVendor[b.vendorName] || { vendor: b.vendorName, resale: ven.resale !== false, certOnFile: !!ven.certOnFile }, b);
      if (b.taxCharged) taxed.push({ poNo: po.poNo, vendor: b.vendorName, invoiceNo: b.invoiceNo, invoiceDate: b.invoiceDate, tax: b.tax });
    });
    if (po.status === 'received' && String(po.vendor || '').toLowerCase() !== 'stock' && !liveBills(po).length) noBill.push({ poNo: po.poNo, poId: po.poId, vendor: po.vendor, client: po.client || '', receivedAt: po.received ? po.received.at : '', expected: v.costTotal });
  });
  const tot = { materials: 0, tax: 0, freight: 0, other: 0, total: 0, count: 0 }; rows.forEach(function (r) { add(tot, r); });
  // vendors named on POs that are not on the vendor list yet (so their terms and resale setting can be filled in before the first bill)
  const vd = { vendors: {} }; V.all(true).forEach(function (v) { vd.vendors[v.id] = v; });
  const notListed = {}; Object.keys(d.pos).forEach(function (k) { const po = d.pos[k]; const nm = str(po.vendor, 120); if (!nm || po.cancelled || nm.toLowerCase() === 'stock' || V.find(nm, vd)) return; const key = V.norm(nm); if (!notListed[key]) notListed[key] = { name: nm, pos: 0 }; notListed[key].pos++; });
  owed.sort(function (a, b) { return String(a.dueDate).localeCompare(String(b.dueDate)); });
  return { from: opts.from || '', to: opts.to || '', rows: rows.sort(function (a, b) { return a.invoiceDate.localeCompare(b.invoiceDate) || a.vendor.localeCompare(b.vendor); }),
    months: Object.keys(months).sort().map(function (k) { return months[k]; }), vendors: Object.keys(byVendor).sort().map(function (k) { return byVendor[k]; }),
    total: tot, taxCharged: taxed, receivedNoInvoice: noBill, vendorsNotListed: Object.keys(notListed).map(function (k) { return notListed[k]; }).sort(function (a, b) { return b.pos - a.pos; }), owedToVendors: { count: owed.length, total: cents(owed.reduce(function (t, x) { return t + x.total; }, 0)), list: owed } };
}

/**
 * Accounts payable (CFO plan #10), from the vendor invoices on POs:
 *  - open: unpaid invoices (not voided, PO not cancelled), aged by due date as of a day — not due yet, 1–30, 31–60, 61–90, 90+
 *    days past due — in total and by vendor;
 *  - dueSoon: what is past due or due in the next 7 days (what to pay this week);
 *  - commitments: POs ordered or received with no vendor invoice yet, at the cost the PO expects (money we will owe);
 *  - overPO: POs whose invoices bill more than 5% (and at least $1) over the PO's expected material cost. Freight, other charges
 *    and sales tax are shown beside it, not counted in the 5% (tax is flagged on the spend report).
 * opts: { asOf: YYYY-MM-DD (default today, Eastern) }
 */
const AP_BUCKETS = [['current', 'Not due yet'], ['d1_30', '1–30 days past due'], ['d31_60', '31–60'], ['d61_90', '61–90'], ['d90p', '90+']];
const OVER_PO_PCT = 5;
function ap(opts) {
  opts = opts || {};
  let today; try { today = require('./receivables/money').today(); } catch (e) { today = todayYmd(); }
  const asOf0 = ymd(opts.asOf), asOf = asOf0 && addDaysYmd(asOf0, 0) === asOf0 ? asOf0 : today, week = addDaysYmd(asOf, 7);   // 2026-02-31 is not a day
  const dayOf = function (iso) { try { return require('./receivables/money').localDay(iso); } catch (e) { return String(iso).slice(0, 10); } };
  const days = function (a, b) { return Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400e3); };
  const bucketOf = function (n) { return n <= 0 ? 'current' : n <= 30 ? 'd1_30' : n <= 60 ? 'd31_60' : n <= 90 ? 'd61_90' : 'd90p'; };
  const zero = function () { const o = { total: 0, count: 0 }; AP_BUCKETS.forEach(function (b) { o[b[0]] = 0; }); return o; };
  const d = load(), open = [], byVendor = {}, tot = zero(), commitments = [], overPO = [];
  Object.keys(d.pos).map(function (k) { return d.pos[k]; }).forEach(function (po) {
    if (po.cancelled || String(po.vendor || '').toLowerCase() === 'stock') return;
    const v = view(po), bl = liveBills(po);
    bl.forEach(function (b) {
      // what was owed on the day: entered by then, and not paid by then
      if (b.invoiceDate > asOf || (b.paid && b.paid.date <= asOf)) return;
      const late = b.dueDate ? days(b.dueDate, asOf) : 0, k = bucketOf(late);
      const row = { poId: po.poId, poNo: po.poNo, vendor: b.vendorName, invoiceNo: b.invoiceNo, invoiceDate: b.invoiceDate, dueDate: b.dueDate, daysPastDue: Math.max(0, late), bucket: k,
        total: b.total, client: po.client || '', quoteNo: po.quoteNo || '', files: (b.fileIds || []).length, billId: b.id,
        invoiceTotal: b.invoiceTotal, groupPos: b.groupPos };
      open.push(row);
      const vb = byVendor[b.vendorName] = byVendor[b.vendorName] || Object.assign({ vendor: b.vendorName, oldestDue: '' }, zero());
      [vb, tot].forEach(function (o) { o[k] = cents(o[k] + b.total); o.total = cents(o.total + b.total); o.count++; });
      if (!vb.oldestDue || b.dueDate < vb.oldestDue) vb.oldestDue = b.dueDate;
    });
    // ordered (or received) on the day, no invoice entered by then: we will owe what the PO expects
    const orderedOn = po.order && po.order.at ? dayOf(po.order.at) : '';
    const billedBy = bl.filter(function (b) { return b.invoiceDate <= asOf; });
    if ((po.status === 'ordered' || po.status === 'received') && (!orderedOn || orderedOn <= asOf) && !billedBy.length)
      commitments.push({ poId: po.poId, poNo: po.poNo, vendor: po.vendor || '', client: po.client || '', quoteNo: po.quoteNo || '', status: po.status, orderedOn: orderedOn,
        eta: po.order && po.order.eta || '', receivedOn: po.received && po.received.at ? dayOf(po.received.at) : '', expected: v.costTotal, priced: v.lines.every(function (l) { return l.eff && l.eff.total > 0; }) });   // a line at $0 has no cost entered yet
    const unpriced = v.lines.some(function (l) { return !(l.eff && l.eff.total > 0); });
    if (v.billed && v.costTotal > 0 && !unpriced) {   // a PO with a line that has no cost would always look over
      const over = cents(v.billed.materials - v.costTotal), pct = Math.round(over / v.costTotal * 1000) / 10;
      if (over >= 1 && over / v.costTotal * 100 > OVER_PO_PCT) overPO.push({ poId: po.poId, poNo: po.poNo, vendor: po.vendor || '', client: po.client || '', expected: v.costTotal, billedMaterials: v.billed.materials,
        over: over, pct: pct, freight: v.billed.freight, other: v.billed.other, tax: v.billed.tax, invoices: bl.map(function (b) { return b.invoiceNo; }) });
    }
  });
  open.sort(function (a, b) { return String(a.dueDate).localeCompare(String(b.dueDate)) || a.vendor.localeCompare(b.vendor); });
  commitments.sort(function (a, b) { return String(a.orderedOn).localeCompare(String(b.orderedOn)); });
  overPO.sort(function (a, b) { return b.over - a.over; });
  const soon = open.filter(function (r) { return r.dueDate && r.dueDate <= week; });
  const cv = {}; commitments.forEach(function (c) { const o = cv[c.vendor] = cv[c.vendor] || { vendor: c.vendor, count: 0, expected: 0 }; o.count++; o.expected = cents(o.expected + (c.expected || 0)); });
  return { asOf: asOf, buckets: AP_BUCKETS.map(function (b) { return { key: b[0], label: b[1] }; }), total: tot,
    vendors: Object.keys(byVendor).map(function (k) { return byVendor[k]; }).sort(function (a, b) { return b.total - a.total; }), open: open,
    dueSoon: { through: week, count: soon.length, pastDue: cents(soon.filter(function (r) { return r.daysPastDue > 0; }).reduce(function (t, r) { return t + r.total; }, 0)),
      total: cents(soon.reduce(function (t, r) { return t + r.total; }, 0)), list: soon },
    commitments: { count: commitments.length, total: cents(commitments.reduce(function (t, c) { return t + (c.expected || 0); }, 0)), unpriced: commitments.filter(function (c) { return !c.priced; }).length,
      byVendor: Object.keys(cv).map(function (k) { return cv[k]; }).sort(function (a, b) { return b.expected - a.expected; }), list: commitments },
    overPO: { pct: OVER_PO_PCT, count: overPO.length, total: cents(overPO.reduce(function (t, x) { return t + x.over; }, 0)), list: overPO },
    checks: { bucketsMatchTotal: Math.abs(AP_BUCKETS.reduce(function (t, b) { return t + tot[b[0]]; }, 0) - tot.total) < 0.005,
      vendorsMatchTotal: Math.abs(Object.keys(byVendor).reduce(function (t, k) { return t + byVendor[k].total; }, 0) - tot.total) < 0.005 } };
}

/**
 * "Found it in the warehouse": a line on a PO that is not received yet is covered from our own shelves instead of being ordered.
 * The covered amount moves onto a new Stock PO (reserved from the stock item, ready to pick); the PO it came from loses that
 * amount: the line shrinks, or goes away when all of it is covered, and a PO left with nothing to order is removed.
 * body: { lineIndex, stockId, stockQty (in the stock item's unit), lineQty (how much of the line it covers, in the line's unit) }
 */
function useWarehouse(me, poId, body) {
  signedIn(me); body = body || {};
  const d = load(), po = find(d, poId);
  notCancelled(po);
  if (String(po.vendor || '').toLowerCase() === 'stock') throw fail('stock_po', 'This PO is already from our stock.');
  if (po.status === 'received') throw fail('locked', 'This PO was already received. Reopen it first to change it.');
  const idx = Math.floor(Number(body.lineIndex));
  const line = po.lines[idx];
  if (!line) throw fail('bad_request', 'That item is not on this PO any more. Refresh and try again.');
  const stockId = str(body.stockId, 40), stockQty = num(body.stockQty);
  if (!stockId || !(stockQty > 0)) throw fail('bad_request', 'Choose the stock item and how much of it to use.');
  let cover = num(body.lineQty); if (!(cover > 0) || cover > line.qty) cover = line.qty;
  const whole = cover >= line.qty - 0.0005;
  // taking the last item off would cancel the PO: not while a vendor invoice is on it (that is money owed)
  if (whole && po.lines.length === 1 && liveBills(po).length) throw fail('has_bills', po.poNo + ' has a vendor invoice on it. Void the invoice first (it is money owed), or keep the item on this PO.', 409);
  // a new Stock PO for the covered amount (reserving the stock first: it throws, before anything is changed, if it is not there)
  d.seq += 1;
  const sp = {
    poId: 'po_' + crypto.randomBytes(6).toString('hex'), poNo: 'PO-' + d.seq, status: 'received',
    quoteId: po.quoteId, jobId: po.jobId, clientId: po.clientId, client: po.client, address: po.address, salesperson: po.salesperson,
    project: po.project, quoteNo: po.quoteNo, vendor: 'Stock', shipTo: po.shipTo,
    lines: [Object.assign({}, line, { qty: cover, stockId: stockId, stockQty: stockQty, orderCost: null, roll: null })],
    notes: 'Found in the warehouse. Taken off ' + po.poNo + ' (' + po.vendor + ').',
    createdAt: now(), createdBy: me.name || '', updatedAt: now(), order: null, received: null, etaHistory: [], history: [],
  };
  log(sp, me, 'Created ' + sp.poNo + ' from our stock: found in the warehouse, taken off ' + po.poNo + ' (' + po.vendor + ')');
  require('./stock').reserveLines(me, sp, sp.lines);
  sp.received = { at: now(), by: me.name || '', note: 'Found in the warehouse', location: 'Stock' };
  log(sp, me, 'Taken from stock — ready to pick');
  d.pos[sp.poId] = sp;
  // what is left to order on the original PO
  let removedPO = false;
  const what = (line.style || line.desc || 'item');
  if (whole) po.lines.splice(idx, 1);
  else { line.qty = Math.round((line.qty - cover) * 1000) / 1000; line.roll = null; }
  if (!po.lines.length) { po.cancelled = { at: now(), by: me.name || '', reason: 'Everything on it came from our stock (' + sp.poNo + ')' }; log(po, me, 'Cancelled: everything on it came from our stock (' + sp.poNo + ')'); removedPO = true; }   // kept, not erased
  else log(po, me, (whole ? 'Took ' + what + ' off this PO' : 'Reduced ' + what + ' by ' + cover + ' ' + (line.unit || '')) + ': found in the warehouse (' + sp.poNo + ')');
  save(d);
  return { po: removedPO ? null : view(po), stockPo: view(sp), removed: removedPO ? po.poNo : '' };
}

/** "No materials to order" for a sold job (labor only, customer's own material, from stock). */
function setNoOrder(me, quoteId, on, note) {
  signedIn(me);
  quoteId = str(quoteId, 60); if (!quoteId) throw fail('bad_request', 'Which job?');
  const d = load();
  if (on === false) { delete d.noOrder[quoteId]; if (d.auto[quoteId]) d.auto[quoteId].noOrderOff = true; }   // put back on Needs PO: stays there
  else { d.noOrder[quoteId] = { at: now(), by: me.name || '', note: str(note, 200) }; if (d.auto[quoteId]) delete d.auto[quoteId].noOrderOff; }
  save(d);
  return { quoteId: quoteId, noOrder: d.noOrder[quoteId] || null };
}

function list(filter) {
  filter = filter || {};
  const d = load();
  return Object.keys(d.pos).map(function (k) { return d.pos[k]; }).filter(function (po) {
    if (filter.quoteId && po.quoteId !== filter.quoteId) return false;
    if (filter.clientId && po.clientId !== filter.clientId) return false;
    if (filter.status && po.status !== filter.status) return false;
    if (po.cancelled && !filter.includeCancelled) return false;   // a cancelled PO is kept, but off the lists
    return true;
  }).sort(function (a, b) { return String(b.createdAt).localeCompare(String(a.createdAt)); }).map(view);
}
function get(poId) { return view(find(load(), poId)); }

/**
 * Where a sold job's materials stand, from all its POs.
 *   none (no PO) | no_order (nothing to order) | created | ordered | received
 * The job is only as far along as its slowest PO; eta = the latest ETA still to come.
 */
/**
 * Nothing to order on this sold quote: someone said so, or the automatic POs looked at it and found only labor (no PO made,
 * nothing left waiting for a vendor), e.g. a refinish or a stair-sanding quote. "Back on Needs PO" (setNoOrder off) overrides it.
 */
function nothingToOrder(d, quoteId) {
  if (d.noOrder[quoteId]) return d.noOrder[quoteId];
  const a = d.auto[quoteId];
  if (a && !a.skipped && !a.noOrderOff && !(a.poNos || []).length && !(a.left || []).length) return { at: a.at, by: 'Automatic', note: 'Labor only: nothing to order', auto: true };
  return null;
}
/** quoteId -> { at, by, note } for every sold quote with nothing to order (the client file shows them as "No order needed"). */
function noOrderMap(all) {
  const d = all || load(), out = {};
  Object.keys(d.noOrder).concat(Object.keys(d.auto)).forEach(function (q) { if (out[q]) return; const n = nothingToOrder(d, q); if (n) out[q] = n; });
  return out;
}
function statusFor(quoteId, all, opts) {
  const d = all || load();
  const pos = Object.keys(d.pos).map(function (k) { return d.pos[k]; }).filter(function (p) { return p.quoteId && p.quoteId === quoteId && !p.cancelled; });
  if (!pos.length) return nothingToOrder(d, quoteId) ? { status: 'no_order', label: 'No order needed', count: 0 } : { status: 'none', label: 'Needs PO', count: 0 };
  // a PO whose material was picked is a step further than "received": picked (opts.installed: the job is done, so everything on it was used)
  const installed = !!(opts && opts.installed);
  const stat = function (p) { return p.status === 'received' && (installed || pickedOf(p).picked) ? 'picked' : p.status; };
  const rank = { created: 0, ordered: 1, received: 2, picked: 3 };
  let slow = 'picked'; pos.forEach(function (p) { if (rank[stat(p)] < rank[slow]) slow = stat(p); });
  const etas = pos.filter(function (p) { return p.status === 'ordered' && p.order && p.order.eta; }).map(function (p) { return p.order.eta; }).sort();
  const eta = etas.length ? etas[etas.length - 1] : '';
  const label = slow === 'created' ? (pos.length > 1 ? 'POs created, not all ordered' : 'PO created, not ordered') : slow === 'ordered' ? 'Ordered' + (eta ? ' · ETA ' + eta : '') : slow === 'picked' ? 'Picked' : 'Ready to pick';
  return { status: slow, label: label, eta: eta, count: pos.length, poNos: pos.map(function (p) { return p.poNo; }) };
}
function loadAll() { return load(); }

// ---- Automatic POs for a sold job ----
// The vendor of a line is the product's manufacturer: the one the quote knows, else Catalog's catalog by item #.
function vendorFor(catseq) {
  if (!catseq) return '';
  try { const it = require('./rollmasterCatalog').getItem(catseq); return it && it.manufacturer ? str(it.manufacturer, 120) : ''; } catch (e) { return ''; }
}
function vendorsFor(catseqs) { const out = {}; (Array.isArray(catseqs) ? catseqs : []).slice(0, 200).forEach(function (c) { c = str(c, 40); if (c) out[c] = vendorFor(c); }); return out; }
/**
 * Once per sold job: one PO per manufacturer, with every item of that manufacturer on it. Runs once: a job that already
 * has a PO, is marked "no order needed", or was done before is left alone. Lines with no manufacturer are kept to be
 * ordered by hand (the office picks the vendor in Create PO).
 * body: { quoteId, jobId, clientId, client, address, salesperson, project, quoteNo, lines: [{ vendor, desc, style, detail, qty, unit, cost, catseq, rw }] }
 */
// A materials line's identity for "is it already ordered": its Catalog item #, else its name.
function lineKey(l) { return (str(l && l.catseq, 40) || '') + '|' + str(l && (l.style || l.desc), 200).toLowerCase(); }
/**
 * Items added to a sold job AFTER its POs were made automatically (an adhesive, a misc item...): each new item goes on the
 * job's open PO for its vendor (one not yet ordered), or on a new PO. Only items the job didn't have the last time are added —
 * so a line someone took off a PO on purpose isn't put back — and never one already on one of the job's POs.
 */
function autoTopUp(me, quoteId, body, auto) {
  const incoming = (Array.isArray(body.lines) ? body.lines : []).slice(0, 80).filter(function (l) { return l && num(l.qty) > 0 && (str(l.style, 200) || str(l.desc, 200)); });
  const d = load();
  const onPO = {}; Object.keys(d.pos).forEach(function (k) { const po = d.pos[k]; if (po.quoteId !== quoteId || po.cancelled) return; (po.lines || []).forEach(function (l) { onPO[lineKey(l)] = 1; }); });
  const seen = Array.isArray(auto.keys) ? auto.keys.reduce(function (o, k) { o[k] = 1; return o; }, {}) : null;
  const added = [], left = [], groups = {}, order = [];
  incoming.forEach(function (l) {
    const key = lineKey(l);
    if (onPO[key] || (seen && seen[key])) return;
    // a job whose POs were made before this remembered what it had: only the kinds of things added after a sale (adhesive &
    // underlayment, miscellaneous items) are caught up, so nothing someone changed or took off its POs comes back
    if (!seen && !/^(adhesive & underlayment|miscellaneous)$/i.test(str(l.desc, 60))) return;
    if (/^refinish$/i.test(str(l.desc, 60)) || (!str(l.catseq, 40) && !(num(l.cost) > 0) && str(l.style, 200).toLowerCase() === str(l.desc, 200).toLowerCase())) return;   // labor only
    const v = str(l.vendor, 120) || vendorFor(l.catseq);
    if (!v || v.toLowerCase() === 'stock') { left.push({ desc: str(l.desc, 120), style: str(l.style, 200), qty: num(l.qty), unit: str(l.unit, 12), catseq: str(l.catseq, 40) }); return; }
    const k = v.toUpperCase().replace(/\s+/g, ' ');
    if (!groups[k]) { groups[k] = { vendor: v, lines: [] }; order.push(k); }
    groups[k].lines.push({ desc: l.desc, style: l.style, mfr: v, qty: l.qty, unit: l.unit, cost: l.cost, catseq: l.catseq, room: l.detail, rollW: l.rw || 0 });
  });
  const touched = [];
  order.forEach(function (k) {
    const g = groups[k], lines = cleanLines(g.lines); if (!lines.length) return;
    const d2 = load();
    const open = Object.keys(d2.pos).map(function (x) { return d2.pos[x]; }).filter(function (po) { return po.quoteId === quoteId && !po.cancelled && po.status === 'created' && String(po.vendor).toUpperCase().replace(/\s+/g, ' ') === k; })[0];
    if (open) {
      open.lines = (open.lines || []).concat(lines);
      log(open, me, 'Added after the job was sold: ' + lines.map(function (l) { return l.style || l.desc; }).join(', '));
      save(d2); touched.push(view(open)); lines.forEach(function (l) { added.push({ poNo: open.poNo, item: l.style || l.desc }); });
    } else {
      const po = create(me, { quoteId: quoteId, jobId: body.jobId, clientId: body.clientId, client: body.client, address: body.address, salesperson: body.salesperson,
        project: body.project, quoteNo: body.quoteNo, vendor: g.vendor, lines: lines, auto: true, shipTo: body.shipTo || '', notes: 'Made automatically: added to the job after it was sold. Check the items and quantities, then order it.' });
      touched.push(po); lines.forEach(function (l) { added.push({ poNo: po.poNo, item: l.style || l.desc }); });
    }
  });
  const d3 = load(), a = d3.auto[quoteId] || auto;
  a.keys = Object.keys(incoming.reduce(function (o, l) { o[lineKey(l)] = 1; return o; }, Object.assign({}, seen || {}, onPO))).slice(0, 400);
  if (added.length) a.topUps = (a.topUps || []).concat([{ at: now(), by: me.name || '', items: added }]).slice(-20);
  d3.auto[quoteId] = a; save(d3);
  return { pos: touched, left: left, added: added, topUp: true };
}

function autoCreate(me, body) {
  signedIn(me); body = body || {};
  const quoteId = str(body.quoteId, 60); if (!quoteId) throw fail('bad_request', 'Which job?');
  const d0 = load();
  if (d0.auto[quoteId]) return body.topUp ? autoTopUp(me, quoteId, body, d0.auto[quoteId]) : { skipped: 'done', auto: d0.auto[quoteId] };
  if (d0.noOrder[quoteId]) return { skipped: 'no_order' };
  const has = Object.keys(d0.pos).some(function (k) { return d0.pos[k].quoteId === quoteId && !d0.pos[k].cancelled; });
  if (has) { d0.auto[quoteId] = { at: now(), by: me.name || '', skipped: 'had_po', poNos: [], left: [], keys: (Array.isArray(body.lines) ? body.lines : []).slice(0, 80).map(lineKey) }; save(d0); return { skipped: 'had_po' }; }
  const groups = {}, order = [], left = []; let laborOnly = 0;
  (Array.isArray(body.lines) ? body.lines : []).slice(0, 80).forEach(function (l) {
    l = l || {}; if (!(num(l.qty) > 0) || !(str(l.style, 200) || str(l.desc, 200))) return;
    // labor only: refinishing, or a line with no product behind it (no catalog item, no cost, named only by its kind of floor, e.g. a tile repair)
    if (/^refinish$/i.test(str(l.desc, 60)) || (!str(l.catseq, 40) && !(num(l.cost) > 0) && str(l.style, 200).toLowerCase() === str(l.desc, 200).toLowerCase())) { laborOnly++; return; }
    const v = str(l.vendor, 120) || vendorFor(l.catseq);
    if (!v || v.toLowerCase() === 'stock') { left.push({ desc: str(l.desc, 120), style: str(l.style, 200), qty: num(l.qty), unit: str(l.unit, 12), catseq: str(l.catseq, 40) }); return; }
    const k = v.toUpperCase().replace(/\s+/g, ' ');
    if (!groups[k]) { groups[k] = { vendor: v, lines: [] }; order.push(k); }
    groups[k].lines.push({ desc: l.desc, style: l.style, mfr: v, qty: l.qty, unit: l.unit, cost: l.cost, catseq: l.catseq, room: l.detail, rollW: l.rw || 0 });
  });
  const made = [];
  order.forEach(function (k) {
    const g = groups[k];
    const po = create(me, { quoteId: quoteId, jobId: body.jobId, clientId: body.clientId, client: body.client, address: body.address, salesperson: body.salesperson,
      project: body.project, quoteNo: body.quoteNo, vendor: g.vendor, lines: g.lines, auto: true, shipTo: body.shipTo || '', notes: 'Made automatically when the job was sold. Check the items and quantities, then order it.' });
    made.push(po);
  });
  const d = load();
  d.auto[quoteId] = { at: now(), by: me.name || '', poNos: made.map(function (p) { return p.poNo; }), left: left,
    keys: (Array.isArray(body.lines) ? body.lines : []).slice(0, 80).map(lineKey) };   // what the job had: later additions are told apart from it
  // only labor on the job (refinishing): there is nothing to order, so it says so instead of waiting on "Needs PO"
  // only labor on the quote (refinishing, stair sanding, installing a mold the technician supplies...): nothing to order
  if (!made.length && !left.length && !d.noOrder[quoteId]) d.noOrder[quoteId] = { at: now(), by: me.name || '', note: laborOnly > 0 ? 'Labor only (refinish): nothing to order' : 'Labor only: nothing to order' };
  save(d);
  return { pos: made, left: left };
}
function autoFor(quoteId) { const a = load().auto[str(quoteId, 60)]; return a || null; }


/**
 * A color on a sold quote was wrong and has been corrected: every PO line of that job that carried the old product now
 * carries the new one. body: { quoteId, changes: [{ fromCatseq, fromStyle, toCatseq, toStyle, fromColor, toColor }] }
 * A line is matched by its Catalog item # (or by its exact name when it has none). A PO that was already ordered or
 * received is changed too, and says so, because the vendor has to be told.
 * Returns { pos: [{ poNo, vendor, status, changed }] }
 */
function recolor(me, body) {
  signedIn(me); body = body || {};
  const quoteId = str(body.quoteId, 60); if (!quoteId) throw fail('bad_request', 'Which job?');
  const changes = (Array.isArray(body.changes) ? body.changes : []).slice(0, 20).map(function (c) {
    c = c || {};
    return { fromCatseq: str(c.fromCatseq, 40), fromStyle: str(c.fromStyle, 120), toCatseq: str(c.toCatseq, 40), toStyle: str(c.toStyle, 120), fromColor: str(c.fromColor, 80), toColor: str(c.toColor, 80) };
  }).filter(function (c) { return c.toStyle && (c.fromCatseq || c.fromStyle); });
  if (!changes.length) throw fail('bad_request', 'Nothing to change.');
  const d = load(), out = [];
  Object.keys(d.pos).forEach(function (k) {
    const po = d.pos[k]; if (po.quoteId !== quoteId || po.cancelled) return;
    let n = 0; const said = [];
    po.lines.forEach(function (l) {
      changes.forEach(function (c) {
        const hit = c.fromCatseq ? (l.catseq === c.fromCatseq) : (l.style === c.fromStyle);
        if (!hit || (l.catseq === c.toCatseq && l.style === c.toStyle)) return;
        said.push((c.fromColor || l.style) + ' to ' + (c.toColor || c.toStyle));
        l.catseq = c.toCatseq; l.style = c.toStyle; if (l.color) l.color = c.toColor || l.color; n++;
      });
    });
    if (n) {
      log(po, me, 'Color corrected on the quote: ' + said.filter(function (x, i) { return said.indexOf(x) === i; }).join('; ') + (po.status !== 'created' ? '. This PO was already ' + po.status + ' — tell the vendor.' : ''));
      out.push({ poNo: po.poNo, vendor: po.vendor, status: po.status, changed: n });
    }
  });
  if (out.length) save(d);
  return { pos: out };
}

/** A vendor merged into another: its bills (on any PO) now name the vendor it went into. Returns how many moved. */
function moveVendorBills(me, fromId, into) {
  const d = load(); let n = 0;
  Object.keys(d.pos).forEach(function (k) { const po = d.pos[k]; (po.bills || []).forEach(function (b) { if (b.vendorId === fromId) { b.vendorId = into.id; b.vendorName = into.name; n++; log(po, me, 'Invoice ' + b.invoiceNo + ': vendor merged into ' + into.name); } }); });
  if (n) save(d);
  return n;
}
module.exports = { noOrderMap, nothingToOrder, changeStock, carpetHint, ap, moveVendorBills, addBill, addBillFiles, voidBill, payBill, spend, recolor, autoCreate, autoFor, vendorsFor, create, update, setCosts, effLine, markOrdered, markReceived, reopen, changeItem, markPicked, pickedOf, remove, useWarehouse, setNoOrder, list, get, statusFor, loadAll, STATUSES, LABEL, FILE };
