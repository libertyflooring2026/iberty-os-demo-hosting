'use strict';
/**
 * Vendors (manufacturers and distributors we buy material from): one record each, so a bill can be checked against the
 * vendor's terms and how we buy from them.
 *
 *   { id, name, aliases[], termsDays (null = not set), resale (true: we buy tax-free with our resale certificate),
 *     certOnFile (the vendor has our resale certificate), accountNo, contact, phone, email, reps[], notes, active, createdAt, history[] }
 *
 *   reps: the manufacturer's sales reps for us, [{ name, phone }] — a vendor can have two or more (Marcus, Nov 4 2026).
 *
 * POs name their vendor as text ("MOHAWK", "Mohawk Industries"); a vendor is found by its name or any alias, ignoring case,
 * spaces and punctuation. A vendor is never deleted: it is set inactive. Every change is kept in its history.
 * Blue Heron buys material tax-free for resale (Marcus, Nov 3 2026), so a new vendor starts as resale = true.
 */
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./ai/store');

const FILE = process.env.VENDORS_FILE || path.join(path.dirname(config.ai.dataDir), 'vendors.json');

function str(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function fail(code, msg, status) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = status || 400; return e; }
function now() { return new Date().toISOString(); }
/** The comparable form of a vendor name: "Mohawk Industries, Inc." and "MOHAWK INDUSTRIES INC" are the same vendor. */
function norm(v) { return String(v == null ? '' : v).toUpperCase().replace(/&/g, ' AND ').replace(/[^A-Z0-9]+/g, ' ').replace(/\b(INC|LLC|CO|CORP|CORPORATION|COMPANY|LTD)\b/g, ' ').replace(/\s+/g, ' ').trim(); }
function load() { const d = store.readJSON(FILE, null) || {}; return { vendors: (d.vendors && typeof d.vendors === 'object') ? d.vendors : {} }; }
function save(d) { store.writeJSON(FILE, d); }
function isAdmin(me) { return !!me && (me.role === 'admin' || me.id === 'emp_jimmy'); }

function view(v) { return v ? Object.assign({}, v, { history: (v.history || []).slice(-30) }) : null; }
function all(includeInactive) {
  const d = load();
  return Object.keys(d.vendors).map(function (k) { return d.vendors[k]; }).filter(function (v) { return !v.mergedInto && (includeInactive || v.active !== false); })
    .sort(function (a, b) { return a.name.localeCompare(b.name); }).map(view);
}
/** The vendor a PO's vendor text means, or null. A vendor merged into another is never found (the one it went into is). */
function find(name, d) {
  d = d || load(); const n = norm(name); if (!n) return null;
  const list = Object.keys(d.vendors).map(function (k) { return d.vendors[k]; }).filter(function (v) { return !v.mergedInto; });
  return list.filter(function (v) { return norm(v.name) === n || (v.aliases || []).some(function (a) { return norm(a) === n; }); })[0] || null;
}
/** A vendor whose name is the same words at the start ("MOHAWK" and "MOHAWK INDUSTRIES"): the likely same vendor. */
function near(name, d) {
  const n = norm(name); if (!n || n.length < 4) return null;
  const starts = function (a, b) { return a === b || b.indexOf(a + ' ') === 0; };
  return Object.keys(d.vendors).map(function (k) { return d.vendors[k]; }).filter(function (v) { return !v.mergedInto && v.active !== false; }).filter(function (v) {
    return [v.name].concat(v.aliases || []).some(function (a) { const m = norm(a); return m.length >= 4 && (starts(m, n) || starts(n, m)); });
  })[0] || null;
}
function get(id) { return view(load().vendors[str(id, 40)] || null); }

/** The reps list as entered: each { name, phone }; an empty row is dropped; at most 10. */
function cleanReps(list) {
  if (!Array.isArray(list)) return [];
  return list.map(function (r) { r = r || {}; return { name: str(r.name, 80), phone: str(r.phone, 40) }; })
    .filter(function (r) { return r.name || r.phone; }).slice(0, 10);
}
function repsText(reps) { return (reps || []).length ? reps.map(function (r) { return (r.name || '(no name)') + (r.phone ? ' ' + r.phone : ''); }).join('; ') : 'none'; }
function cleanTerms(v) {
  if (v === null || v === '' || v === undefined) return null;
  const n = parseInt(v, 10);
  if (!(n >= 0 && n <= 180)) throw fail('bad_terms', 'Payment terms must be between 0 and 180 days.');
  return n;
}
/** Make sure a vendor exists for this name (first bill from a new vendor): resale, no terms yet. Returns it. A name that is a
 *  longer or shorter form of a vendor already listed ("Mohawk Industries" / "MOHAWK") is that vendor: the name is added to
 *  its other names (in its history), so one vendor never becomes two. */
function ensure(me, name, poNo) {
  const nm = str(name, 120); if (!nm) throw fail('vendor_required', 'The PO has no vendor.');
  const d = load(); const found = find(nm, d); if (found) return view(found);
  const nr = near(nm, d);
  if (nr) { nr.aliases = (nr.aliases || []).concat([nm]).slice(0, 12); nr.history = (nr.history || []).concat([{ at: now(), by: (me && me.name) || '', what: 'Added "' + nm + '" as another name' + (poNo ? ' (from ' + poNo + ')' : '') }]).slice(-80); save(d); return view(nr); }
  const v = { id: 'ven_' + crypto.randomBytes(5).toString('hex'), name: nm, aliases: [], termsDays: null, resale: true, certOnFile: false, accountNo: '', contact: '', phone: '', email: '', reps: [], notes: '',
    active: true, createdAt: now(), createdBy: (me && me.name) || '', history: [{ at: now(), by: (me && me.name) || '', what: 'Added (first invoice from this vendor)' }] };
  d.vendors[v.id] = v; save(d);
  return view(v);
}
/** Add or change a vendor (admins). body: { id?, name, aliases, termsDays, resale, certOnFile, accountNo, contact, phone, email, reps, notes, active } */
function upsert(me, body) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  if (!isAdmin(me)) throw fail('admin_only', 'Only an admin can change vendors.', 403);
  body = body || {};
  const d = load();
  let v = body.id ? d.vendors[str(body.id, 40)] : null;
  if (body.id && !v) throw fail('not_found', 'That vendor was not found.', 404);
  const name = body.name !== undefined ? str(body.name, 120) : (v && v.name);
  if (!name) throw fail('name_required', 'Enter the vendor name.');
  const other = find(name, d); if (other && (!v || other.id !== v.id)) throw fail('duplicate', other.name + ' is already on the vendor list.', 409);
  const aliases = body.aliases !== undefined ? (Array.isArray(body.aliases) ? body.aliases : String(body.aliases || '').split(',')).map(function (a) { return str(a, 120); }).filter(Boolean).slice(0, 12) : (v ? v.aliases : []);
  aliases.forEach(function (a) { const o = find(a, d); if (o && (!v || o.id !== v.id)) throw fail('duplicate', '"' + a + '" is its own vendor on the list (' + o.name + '). If they are the same vendor, use Merge on ' + o.name + '.', 409); });
  const before = v ? JSON.stringify(v) : '';
  if (!v) { v = { id: 'ven_' + crypto.randomBytes(5).toString('hex'), createdAt: now(), createdBy: me.name || '', history: [], resale: true, certOnFile: false, active: true, termsDays: null }; d.vendors[v.id] = v; }
  v.name = name; v.aliases = aliases;
  if (body.termsDays !== undefined) v.termsDays = cleanTerms(body.termsDays);
  if (body.resale !== undefined) v.resale = !!body.resale;
  if (body.certOnFile !== undefined) v.certOnFile = !!body.certOnFile;
  ['accountNo', 'contact', 'phone', 'email'].forEach(function (k) { if (body[k] !== undefined) v[k] = str(body[k], 120); });
  if (body.reps !== undefined) v.reps = cleanReps(body.reps);
  if (body.notes !== undefined) v.notes = String(body.notes || '').slice(0, 600);
  if (body.active !== undefined) v.active = !!body.active;
  if (JSON.stringify(v) === before) return view(v);
  const labels = { name: 'name', aliases: 'other names', termsDays: 'terms', resale: 'resale', certOnFile: 'resale certificate on file', accountNo: 'account #', contact: 'contact', phone: 'phone', email: 'email', reps: 'reps', notes: 'notes', active: 'active' };
  const old = before ? JSON.parse(before) : {};
  const what = before ? 'Changed ' + Object.keys(labels).filter(function (k) { return JSON.stringify(old[k]) !== JSON.stringify(v[k]); }).map(function (k) { return labels[k] + (k === 'termsDays' ? ' → ' + (v.termsDays == null ? 'not set' : 'Net ' + v.termsDays) : k === 'resale' || k === 'certOnFile' || k === 'active' ? ' → ' + (v[k] ? 'yes' : 'no') : k === 'reps' ? ' → ' + repsText(v.reps) : ''); }).join(', ') : 'Added';
  v.history = (v.history || []).concat([{ at: now(), by: me.name || '', what: what }]).slice(-80);
  v.updatedAt = now();
  save(d);
  return view(v);
}

/**
 * Merge a vendor into another (the same vendor entered twice, e.g. spelled two ways): its bills move to the other vendor, its name
 * becomes one of the other's names, and it is kept, marked merged. Admins. body: { fromId, intoId }
 */
function merge(me, body) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  if (!isAdmin(me)) throw fail('admin_only', 'Only an admin can merge vendors.', 403);
  body = body || {};
  const d = load(), from = d.vendors[str(body.fromId, 40)], into = d.vendors[str(body.intoId, 40)];
  if (!from || !into || from.id === into.id || from.mergedInto || into.mergedInto) throw fail('bad_request', 'Pick two different vendors to merge.');
  const names = [from.name].concat(from.aliases || []).filter(function (a) { return norm(a) !== norm(into.name) && !(into.aliases || []).some(function (b) { return norm(b) === norm(a); }); });
  into.aliases = (into.aliases || []).concat(names).slice(0, 20);
  if (into.termsDays == null && from.termsDays != null) into.termsDays = from.termsDays;
  if (from.certOnFile) into.certOnFile = true;
  // its reps come along (one already listed by the same name is not added twice)
  const have = (into.reps || []).map(function (r) { return norm(r.name); });
  into.reps = (into.reps || []).concat((from.reps || []).filter(function (r) { return !r.name || have.indexOf(norm(r.name)) < 0; })).slice(0, 10);
  into.history = (into.history || []).concat([{ at: now(), by: me.name || '', what: 'Merged in ' + from.name + ' (its invoices now count here)' }]).slice(-80);
  from.mergedInto = into.id; from.active = false; from.history = (from.history || []).concat([{ at: now(), by: me.name || '', what: 'Merged into ' + into.name }]).slice(-80);
  save(d);
  // its bills on POs now belong to the vendor it went into
  const PO = require('./purchaseOrders'); const moved = PO.moveVendorBills(me, from.id, into);
  return { vendor: view(into), moved: moved };
}

/** The vendor a name most likely means: listed under it, or the same words at the start ("MOHAWK" / "MOHAWK INDUSTRIES"). Changes nothing. */
function likely(name) { const d = load(); return find(name, d) || near(name, d); }

module.exports = { all, find, likely, get, ensure, upsert, merge, norm, FILE };
