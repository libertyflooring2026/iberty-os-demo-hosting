'use strict';
/**
 * 1099 readiness (Marcus only): who Blue Heron pays for services, what their W-9 says, and what was paid to each of them in a
 * calendar year, so the 1099-NEC forms can be filed from accurate records.
 *
 *   <data root>/tax_1099.json  { payees: { id: payee }, links: { "<kind>|<name>": link }, payments: { id: payment }, log: [ change ] }
 *
 * Full SSN / EIN and the W-9 copy (Marcus's decision, Nov 2026: everything in the app, to replace QuickBooks): kept ONLY
 * encrypted in the tax-ID vault (src/taxVault.js, key TAX_ID_KEY in Render — never on the data disk). Without the key they
 * can't be saved (never stored in plain text). Showing a full number, opening a W-9 copy, downloading the filing file and
 * replacing or clearing a saved number each need the VAULT CODE (TAX_VAULT_CODE, set only in Render — not the sign-in PIN,
 * which an admin can reset) and are logged. Everywhere else only the TIN type and LAST 4 digits appear, and anything that looks like
 * a full SSN/EIN typed into any other field (notes, names, addresses …) is refused.
 *
 * Who a payment belongs to (never guessed):
 *   - payroll pays people by NAME (the installer's name on the calendar, the salesperson's name);
 *   - a name that is exactly a current installer's name (installer pay) or a team member's name (commission) belongs to them;
 *   - any other name (a renamed or removed installer, a nickname) waits for Marcus to link it to a payee ("unlinked").
 *
 * What counts as paid in a year (cash basis — the date the money went out):
 *   - payroll checks logged in the app (not voided), by the date written;
 *   - other payments Marcus records here (Zelle, ACH, cash … outside payroll), by their date;
 *   - card and payment-app payments (PayPal, Venmo, Cash App …) are kept but NOT counted: the processor reports those on a
 *     1099-K (IRS instructions for Forms 1099-MISC/NEC);
 *   - pay approved in a pay period before checks were logged in the app (PAYROLL_CHECKS_FROM) has no payment date: it is
 *     shown separately as "paid outside the app — date not recorded" and never added to the reportable total.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const vault = require('./taxVault');

const FILE = process.env.TAX1099_FILE || path.join(path.dirname(config.ai.dataDir), 'tax_1099.json');

const ENTITY = {
  individual: { label: 'Individual / sole proprietor / single-member LLC', exempt: false },
  partnership: { label: 'Partnership', exempt: false },
  llc_p: { label: 'LLC taxed as a partnership', exempt: false },
  c_corp: { label: 'C corporation', exempt: true },
  s_corp: { label: 'S corporation', exempt: true },
  llc_c: { label: 'LLC taxed as a C corporation', exempt: true },
  llc_s: { label: 'LLC taxed as an S corporation', exempt: true },
  trust: { label: 'Trust / estate', exempt: false },
  other: { label: 'Other', exempt: false },
};
const METHODS = {
  check: { label: 'Check', counts: true },
  ach: { label: 'ACH / bank transfer', counts: true },
  zelle: { label: 'Zelle', counts: true },
  wire: { label: 'Wire', counts: true },
  cash: { label: 'Cash', counts: true },
  card: { label: 'Credit / debit card', counts: false },
  payment_app: { label: 'PayPal / Venmo / Cash App — business payment', counts: false },
  // a personal "friends & family" transfer is not a payment-network business payment, so it is NOT left to a 1099-K: counted (confirm with the CPA)
  app_personal: { label: 'PayPal / Venmo / Cash App — personal (friends & family)', counts: true },
};
const WORKER = { contractor: 'Contractor (1099)', employee: 'Employee (W-2)' };
const STATES = 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR'.split(' ');
// a full SSN (123-45-6789, 123 45 6789, 123.45.6789, 123456789) or EIN (12-3456789, 12 3456789): never stored anywhere in this
// file. The separator must be the same in both places, so a ZIP+4 (28105-1234) or a phone number is not mistaken for one.
const FULL_TIN = /(^|[^\d])(\d{3}([-. ])\d{2}\3\d{4}|\d{9}|\d{2}[-. ]\d{7})(?![\d])/;
const FULL_TIN_SEP = /(^|[^\d])(\d{3}([-. ])\d{2}\3\d{4}|\d{2}[-. ]\d{7})(?![\d])/;   // the same, but a bare 9-digit run is allowed (references)
function dashes(v) { return String(v == null ? '' : v).replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-'); }

function str(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function money(n) { const x = Number(n); return isFinite(x) ? Math.round(x * 100) / 100 : 0; }
function norm(n) { return str(n, 120).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function fail(code, msg, status) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = status || 400; return e; }
function ymd(v) { v = str(v, 10); return /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v + 'T12:00:00Z')) ? v : ''; }
function nowISO() { return new Date().toISOString(); }
function newId(p) { return p + '_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex'); }
function owner(me) { let t = null; try { t = require('./team/teamStore'); } catch (e) { t = null; } return !!(me && t && t.isOwner(me)); }
function requireOwner(me) { if (!owner(me)) throw fail('owner_only', '1099s are for Marcus only. Sign in as Marcus on the Home page.', 403); }

// ---------- store (fails closed: a damaged file is never treated as empty and written over) ----------
function load() {
  let raw;
  try { raw = fs.readFileSync(FILE, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { payees: {}, links: {}, payments: {}, log: [] }; throw fail('tax1099_unreadable', 'The 1099 records could not be read. Nothing was changed. Restore tax_1099.json from the latest backup.', 500); }
  let d; try { d = JSON.parse(raw); } catch (e) { throw fail('tax1099_unreadable', 'The 1099 records file is damaged. Nothing was changed. Restore tax_1099.json from the latest backup.', 500); }
  return { payees: d.payees || {}, links: d.links || {}, payments: d.payments || {}, log: Array.isArray(d.log) ? d.log : [] };
}
function save(d) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = FILE + '.tmp-' + process.pid + '-' + Date.now();
  const fd = fs.openSync(tmp, 'w'); try { fs.writeSync(fd, JSON.stringify(d, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, FILE);
}
function logChange(d, me, action, payeeId, detail) { d.log.push({ at: nowISO(), by: (me && me.name) || '', action: action, payeeId: payeeId || null, detail: detail || '' }); if (d.log.length > 5000) d.log = d.log.slice(-5000); }

// ---------- who Blue Heron pays ----------
function installers() { try { return require('./installers/installerStore').list(); } catch (e) { return []; } }
function team() { try { return require('./team/teamStore').list(); } catch (e) { return []; } }
function ownerName() { try { const o = require('./team/teamStore').get('emp_jimmy'); return o ? o.name : 'Marcus'; } catch (e) { return 'Marcus'; } }
const IGNORE = '__ignore';
/** Keep a payee's own record even with no W-9 yet, so a removed installer or team member never drops out of the totals. */
function stub(d, all, id) {
  if (d.payees[id] || !all[id]) return;
  d.payees[id] = { id: id, source: all[id].source, displayName: all[id].name, createdAt: nowISO(), stub: true };
}
/** Every possible payee: installers, team members, and payees Marcus added; with their tax profile (or a blank one). */
function people(d) {
  const out = {};
  installers().forEach(function (i) { out['installer:' + i.id] = { id: 'installer:' + i.id, source: 'installer', name: i.name, company: i.company || '', address: i.address || '', active: i.active !== false }; });
  team().forEach(function (e) { if (e.id === 'emp_jimmy') return; out['team:' + e.id] = { id: 'team:' + e.id, source: 'team', name: e.name, company: '', address: '', active: true, role: e.role }; });
  Object.keys(d.payees).forEach(function (id) { const p = d.payees[id]; if (!out[id]) out[id] = { id: id, source: p.source || 'other', name: p.displayName || p.legalName || id, company: '', address: '', active: false, gone: p.source !== 'other' }; });
  Object.keys(out).forEach(function (id) { out[id].profile = d.payees[id] || null; });
  return out;
}
function linkKey(kind, name) { return kind + '|' + norm(name); }
/** payroll kind + name -> payee id (exact, or a link Marcus confirmed), or '' when it needs a person. */
function resolve(d, all, kind, name) {
  const l = d.links[linkKey(kind, name)]; if (l && l.ignore) return IGNORE; if (l && l.payeeId && all[l.payeeId]) return l.payeeId;
  if (kind === 'sales' && norm(name) && norm(name) === norm(ownerName())) return IGNORE;   // the owner's own commission: not a 1099 payee
  const n = norm(name); if (!n) return '';
  const src = kind === 'installer' ? 'installer' : 'team';
  const hits = Object.keys(all).filter(function (id) { return all[id].source === src && norm(all[id].name) === n; });
  return hits.length === 1 ? hits[0] : '';
}

// ---------- tax profile ----------
function noFullTin(label, v, allowBare9) { if ((allowBare9 ? FULL_TIN_SEP : FULL_TIN).test(dashes(v))) throw fail('full_tin', 'Don’t type a full SSN or EIN in “' + label + '”. It goes only in the SSN / EIN box, where it is saved encrypted.'); return v; }
function cleanProfile(body, old) {
  const p = Object.assign({}, old || {});
  const text = function (k, label, max) { if (body[k] !== undefined) p[k] = noFullTin(label, str(body[k], max)); };
  text('legalName', 'Legal name', 120); text('businessName', 'Business name', 120); text('w9KeptAt', 'Where the W-9 is kept', 160); text('notes', 'Notes', 600);
  if (body.entityType !== undefined) { const t = str(body.entityType, 20); if (t && !ENTITY[t]) throw fail('bad_entity', 'Pick the tax classification from the W-9.'); p.entityType = t; }
  if (body.tinType !== undefined) { const t = str(body.tinType, 4).toLowerCase(); if (t && t !== 'ssn' && t !== 'ein') throw fail('bad_tin_type', 'Is the number on the W-9 an SSN or an EIN?'); p.tinType = t; }
  const newTin = body.tin !== undefined && String(body.tin == null ? '' : body.tin).trim();
  if (p.tinEnc && old && old.tinType !== p.tinType && !newTin && body.clearTin !== true) throw fail('tin_conflict', 'The saved number is an ' + String(old.tinType || '').toUpperCase() + '. To change it to an ' + String(p.tinType || '?').toUpperCase() + ', enter the full number again from the W-9.');
  if (body.tin !== undefined && String(body.tin == null ? '' : body.tin).trim()) {   // the full number: validated, then sealed in the vault
    const type = p.tinType; if (!type) throw fail('bad_tin_type', 'Is the number on the W-9 an SSN or an EIN?');
    const c = vault.cleanTin(type, body.tin), digits = c.digits;
    p.tinEnc = vault.seal(Buffer.from(digits), 'tin|' + p.id); p.tinLast4 = digits.slice(-4); p.tinWarning = c.warning || '';
    return finishProfile(body, p, true);
  }
  if (body.clearTin === true) { delete p.tinEnc; delete p.tinWarning; }
  return finishProfile(body, p, false);
}
function finishProfile(body, p, fullSet) {
  if (!fullSet && body.tinLast4 !== undefined) {
    const raw = String(body.tinLast4 == null ? '' : body.tinLast4).trim(), t = raw.replace(/[\s-]/g, '');
    if (t && p.tinEnc && t !== p.tinLast4) throw fail('tin_conflict', 'The last 4 digits don’t match the full SSN/EIN saved. Enter the full number again from the W-9 to change it.');
    if (t && !/^\d{4}$/.test(t)) throw fail(/^\d{5,}$/.test(t) ? 'full_tin' : 'bad_last4', /^\d{5,}$/.test(t) ? 'Only the LAST 4 digits of the SSN or EIN are kept here. Type just those 4.' : 'Type the last 4 digits of the SSN or EIN.');
    p.tinLast4 = t;
  }
  if (body.w9ReceivedOn !== undefined) { const v = str(body.w9ReceivedOn, 10); if (v && !ymd(v)) throw fail('bad_date', 'Pick the date the W-9 was received.'); if (v && v > new Date().toISOString().slice(0, 10)) throw fail('bad_date', 'The W-9 date can’t be in the future.'); p.w9ReceivedOn = v; }
  if (body.workerType !== undefined) { const w = str(body.workerType, 20); if (w && !WORKER[w]) throw fail('bad_worker', 'Contractor or employee?'); p.workerType = w; }
  if (body.address !== undefined) {
    const a = body.address || {}, st = str(a.state, 40).toUpperCase(), zip = str(a.zip, 40);   // checked whole, never cut down to fit
    if (st && STATES.indexOf(st) < 0) throw fail('bad_state', 'Use the 2-letter state.');
    if (zip && !/^\d{5}(-\d{4})?$/.test(zip)) throw fail('bad_zip', 'The ZIP code should be 5 digits.');
    p.address = { street: noFullTin('Street', str(a.street, 120)), city: noFullTin('City', str(a.city, 60)), state: st, zip: zip };
  }
  if (body.displayName !== undefined) p.displayName = noFullTin('Name', str(body.displayName, 120));
  return p;
}
function missingFor(p) {
  const m = []; p = p || {};
  if (!p.w9ReceivedOn) m.push('W-9');
  if (!p.legalName) m.push('legal name');
  if (!p.entityType) m.push('tax classification');
  // only what the vault can actually read counts (a record sealed with a key that isn't set is as good as missing)
  const can = function (k) { const r = vault.readable(k); return r === 'ok' || r === 'old'; };
  if (!p.tinType || !p.tinEnc || !can(p.tinEnc.k)) m.push('full SSN/EIN');
  if (!(p.w9Files || []).some(function (f) { return can(f.k); })) m.push('W-9 copy');
  const a = p.address || {}; if (!a.street || !a.city || !a.state || !a.zip) m.push('address');
  return m;
}
function publicProfile(p) {
  if (!p) return null;
  return { legalName: p.legalName || '', businessName: p.businessName || '', entityType: p.entityType || '', entityLabel: p.entityType ? ENTITY[p.entityType].label : '', exempt: !!(p.entityType && ENTITY[p.entityType].exempt),
    tinType: p.tinType || '', tinLast4: p.tinLast4 || '', tinStored: !!p.tinEnc, tinState: p.tinEnc ? vault.readable(p.tinEnc.k) : '', tinWarning: p.tinWarning || '',
    w9Files: (p.w9Files || []).slice().reverse().map(function (f) { return { id: f.id, name: f.name, mime: f.mime, size: f.size, uploadedAt: f.uploadedAt, uploadedBy: f.uploadedBy, state: vault.readable(f.k) }; }), tinMasked: p.tinLast4 ? (p.tinType === 'ein' ? '••-•••' : '•••-••-') + p.tinLast4 : '', w9ReceivedOn: p.w9ReceivedOn || '', w9KeptAt: p.w9KeptAt || '',
    address: p.address || { street: '', city: '', state: '', zip: '' }, workerType: p.workerType || '', notes: p.notes || '', updatedAt: p.updatedAt || '', updatedBy: p.updatedBy || '' };
}

function savePayee(me, body) {
  requireOwner(me); body = body || {};
  const d = load(), all = people(d);
  let id = str(body.id, 80);
  if (!id) {   // a payee who is not an installer or team member (e.g. a removed installer, a one-off contractor)
    const name = noFullTin('Name', str(body.displayName || body.legalName, 120)); if (!name) throw fail('name_required', 'Type the payee’s name.');
    id = 'other:' + newId('p');
    d.payees[id] = { id: id, source: 'other', displayName: name, createdAt: nowISO(), createdBy: me.name || '' };
  } else if (!all[id]) throw fail('not_found', 'That payee isn’t in the list.', 404);
  const old = d.payees[id] || { id: id, source: all[id].source, displayName: all[id].name, createdAt: nowISO(), createdBy: me.name || '' };
  // replacing or clearing a saved full number destroys the only copy: the vault code is needed
  if (old.tinEnc && ((body.tin !== undefined && String(body.tin == null ? '' : body.tin).trim()) || body.clearTin === true)) vault.checkCode(body.code);
  const next = cleanProfile(body, old);
  next.id = id; next.source = old.source || all[id].source; if (!next.displayName) next.displayName = all[id] ? all[id].name : '';
  if (next.source === 'installer' && !next.workerType) next.workerType = 'contractor';   // installers are subcontractors
  if (next.source === 'team' && !next.workerType) next.workerType = 'employee';          // salespeople and admin are W-2 (Marcus, Nov 2026)
  const changed = Object.keys(Object.assign({}, old, next)).filter(function (k) { return k !== 'updatedAt' && k !== 'updatedBy' && JSON.stringify(old[k]) !== JSON.stringify(next[k]); });
  next.updatedAt = nowISO(); next.updatedBy = me.name || '';
  d.payees[id] = next;
  if (changed.length) logChange(d, me, 'profile', id, changed.map(function (k) { return k === 'tinEnc' ? 'full SSN/EIN' : k; }).join(', '));   // which fields changed, not their values
  save(d);
  return { payee: Object.assign({}, people(d)[id], { profile: publicProfile(next) }) };
}

// ---------- links (payroll name -> payee) ----------
function link(me, body) {
  requireOwner(me); body = body || {};
  const kind = str(body.kind, 12); if (kind !== 'installer' && kind !== 'sales') throw fail('bad_request', 'Installer pay or commission?');
  const name = noFullTin('Name', str(body.name, 120)); if (!norm(name)) throw fail('bad_request', 'Which name?');
  const d = load(), all = people(d), key = linkKey(kind, name), payeeId = str(body.payeeId, 80);
  if (!payeeId) { if (d.links[key]) { logChange(d, me, 'unlink', d.links[key].payeeId, kind + ' “' + name + '”'); delete d.links[key]; save(d); } return { ok: true }; }
  if (payeeId === IGNORE) {   // not a 1099 payee (e.g. the owner, a test entry): kept out of the payee totals, with the reason
    const why = noFullTin('Reason', str(body.reason, 200)); if (!why) throw fail('reason_required', 'Say why this name is not a 1099 payee.');
    d.links[key] = { kind: kind, name: name, ignore: true, reason: why, by: me.name || '', at: nowISO() };
    logChange(d, me, 'ignore', null, kind + ' “' + name + '”: ' + why); save(d); return { ok: true, link: d.links[key] };
  }
  if (!all[payeeId]) throw fail('not_found', 'That payee isn’t in the list.', 404);
  stub(d, all, payeeId);
  d.links[key] = { kind: kind, name: name, payeeId: payeeId, by: me.name || '', at: nowISO() };
  logChange(d, me, 'link', payeeId, kind + ' “' + name + '”');
  save(d);
  return { ok: true, link: d.links[key] };
}

// ---------- payments made outside payroll checks ----------
function recordPayment(me, body) {
  requireOwner(me); body = body || {};
  const d = load(), all = people(d), payeeId = str(body.payeeId, 80);
  if (!all[payeeId]) throw fail('not_found', 'Pick who was paid.', 404);
  const date = ymd(body.date); if (!date) throw fail('bad_date', 'Pick the date the money went out.');
  if (date > new Date().toISOString().slice(0, 10)) throw fail('bad_date', 'The payment date can’t be in the future.');
  const amount = money(body.amount); if (!(amount > 0)) throw fail('bad_amount', 'Type the amount paid.');
  const method = str(body.method, 20); if (!METHODS[method]) throw fail('bad_method', 'How was it paid?');
  const what = noFullTin('What it was for', str(body.note, 200)); if (!what) throw fail('note_required', 'Say what it was for (e.g. “install, Smith job — paid by Zelle, not on a payroll check”).');
  const ref = noFullTin('Reference', str(body.ref, 60), true);
  const payroll = require('./payroll');
  if (method === 'check' && ref) {   // a payroll check is already counted by its own date: never count it twice
    const same = payroll.checkList('', 'all', '').filter(function (c) { return !c.voided && String(c.checkNo).replace(/^#\s*/, '') === ref.replace(/^#\s*/, ''); })[0];
    if (same) throw fail('dup_check', 'Check #' + ref + ' is already logged in payroll (' + same.person + ', ' + same.date + ') and counted from there.', 409);
  }
  // pay approved in payroll before checks were logged, that this payment paid: it then counts on this payment's date, not twice
  const covers = (Array.isArray(body.covers) ? body.covers : []).map(function (x) { return str(x, 100); }).filter(Boolean);
  if (covers.length) {
    const ents = payroll.entries(), taken = coveredMap(d);
    covers.forEach(function (eid) {
      const e = ents[eid];
      if (!e || payroll.paidHow(e) !== 'before') throw fail('bad_cover', 'Only pay approved before checks were logged (and not on a check) can be covered by a payment recorded here.');
      if (resolve(d, all, e.kind, e.person) !== payeeId) throw fail('bad_cover', '“' + e.client + '” was approved for ' + e.person + ', not this payee.');
      if (taken[eid]) throw fail('bad_cover', '“' + e.client + '” is already covered by another payment recorded here.', 409);
    });
  }
  stub(d, all, payeeId);
  const id = newId('pay');
  d.payments[id] = { id: id, payeeId: payeeId, date: date, amount: amount, method: method, ref: ref, note: what, covers: covers, by: me.name || '', at: nowISO() };
  logChange(d, me, 'payment', payeeId, money(amount).toFixed(2) + ' ' + METHODS[method].label + ' ' + date);
  save(d);
  return { payment: d.payments[id] };
}
/** entry id -> payment id, for live payments recorded here that cover pay from before check logging */
function coveredMap(d) { const out = {}; Object.keys(d.payments).forEach(function (k) { const p = d.payments[k]; if (p && !p.voidedAt) (p.covers || []).forEach(function (e) { out[e] = p.id; }); }); return out; }
function voidPayment(me, body) {
  requireOwner(me); body = body || {};
  const d = load(), p = d.payments[str(body.id, 80)];
  if (!p || p.voidedAt) throw fail('not_found', 'That payment isn’t recorded.', 404);
  const why = noFullTin('Reason', str(body.reason, 200)); if (!why) throw fail('reason_required', 'Say why it is being voided.');
  p.voidedAt = nowISO(); p.voidedBy = me.name || ''; p.voidReason = why;
  logChange(d, me, 'payment_void', p.payeeId, why);
  save(d);
  return { payment: p };
}

// ---------- the report ----------
// ---------- the vault: full numbers and W-9 copies (Marcus's PIN each time, logged) ----------
/** Marcus's session AND the vault code (set only in Render; a sign-in PIN can be reset by an admin, the code can't). */
function requireVault(me, code) { requireOwner(me); vault.checkCode(code); }
function reveal(me, body) {
  body = body || {}; requireVault(me, body.code);
  const d = load(), id = str(body.payeeId, 80), p = d.payees[id];
  if (!p || !p.tinEnc) throw fail('not_found', 'No full SSN/EIN is saved for that payee.', 404);
  const digits = vault.open(p.tinEnc, 'tin|' + id).toString();
  logChange(d, me, 'reveal', id, 'full ' + String(p.tinType || '').toUpperCase() + ' shown'); save(d);
  return { tin: vault.format(p.tinType, digits), tinType: p.tinType };
}
function w9Upload(me, payeeId, buf, name) {
  requireOwner(me);
  const d = load(), all = people(d), id = str(payeeId, 80);
  if (!all[id]) throw fail('not_found', 'That payee isn’t in the list.', 404);
  const f = vault.putFile(buf);   // the name is generic: a typed file name could hold the SSN
  stub(d, all, id);
  const p = d.payees[id]; p.w9Files = (p.w9Files || []).concat([Object.assign(f, { uploadedAt: nowISO(), uploadedBy: me.name || '' })]);   // older copies are kept
  if (!p.w9ReceivedOn) p.w9ReceivedOn = nowISO().slice(0, 10);
  if (!p.w9KeptAt) p.w9KeptAt = 'Liberty OS (encrypted copy)';
  p.updatedAt = nowISO(); p.updatedBy = me.name || '';
  logChange(d, me, 'w9_upload', id, f.mime + ', ' + f.size + ' bytes'); save(d);
  return { payee: Object.assign({}, people(d)[id], { profile: publicProfile(p) }) };
}
function w9Open(me, body) {
  body = body || {}; requireVault(me, body.code);
  const d = load(), id = str(body.payeeId, 80), p = d.payees[id];
  const f = p && (p.w9Files || []).filter(function (x) { return x.id === str(body.fileId, 60); })[0];
  if (!f) throw fail('not_found', 'That W-9 copy isn’t on file.', 404);
  const buf = vault.getFile(f.id);
  logChange(d, me, 'w9_open', id, 'W-9 copy opened'); save(d);
  return { name: f.name, mime: f.mime, data: buf.toString('base64') };
}
/** The filing file: everyone who needs a 1099-NEC for the year, with full TINs. Marcus's PIN; logged. */
function filingExport(me, body) {
  body = body || {}; requireVault(me, body.code);
  const R = report(me, body.year), d = load();
  const rows = R.payees.filter(function (r) { return r.status === 'file' || r.status === 'missing_info'; }).map(function (r) {
    const p = d.payees[r.payeeId] || {}, a = p.address || {};
    let tin = '';
    if (p.tinEnc) { try { tin = vault.format(p.tinType, vault.open(p.tinEnc, 'tin|' + r.payeeId).toString()); } catch (e) { tin = ''; } }   // unreadable: already "Needs W-9 details" (missingFor)
    return { payeeId: r.payeeId, legalName: p.legalName || '', businessName: p.businessName || '', tinType: (p.tinType || '').toUpperCase(), tin: tin,
      street: a.street || '', city: a.city || '', state: a.state || '', zip: a.zip || '', box1a: r.reportable, status: r.status, missing: r.missing };
  });
  logChange(d, me, 'filing_export', null, R.year + ': ' + rows.length + ' payee(s) with full TINs'); save(d);
  return { year: R.year, dueDate: R.dueDate, rows: rows };
}

/** After a key change: seal everything readable with TAX_ID_KEY_OLD again with the current TAX_ID_KEY. */
function rekey(me, body) {
  body = body || {}; requireVault(me, body.code);
  const d = load(); let n = 0, f = 0;
  Object.keys(d.payees).forEach(function (id) {
    const p = d.payees[id];
    if (p.tinEnc && vault.readable(p.tinEnc.k) === 'old') { p.tinEnc = vault.seal(vault.open(p.tinEnc, 'tin|' + id), 'tin|' + id); n++; }
    (p.w9Files || []).forEach(function (x) { if (vault.readable(x.k) === 'old') { x.k = vault.resealFile(x.id); f++; } });
  });
  logChange(d, me, 'rekey', null, n + ' number(s), ' + f + ' W-9 copy(ies) moved to the current key'); save(d);
  return { numbers: n, files: f };
}

function thresholdFor(year) { return year >= 2026 ? 2000 : 600; }   // $2,000 for tax years beginning after 2025 (IRS i1099mec 2026)
/** Forms go to recipients and the IRS by Jan 31 of the next year; a Saturday/Sunday moves it to the Monday. */
function dueDate(year) {
  const d = new Date(Date.UTC(year + 1, 0, 31)); const w = d.getUTCDay();
  if (w === 6) d.setUTCDate(d.getUTCDate() + 2); else if (w === 0) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
function report(me, yearIn) {
  requireOwner(me);
  const payroll = require('./payroll');
  const year = /^\d{4}$/.test(String(yearIn)) ? +yearIn : +new Date().toISOString().slice(0, 4);
  const d = load(), all = people(d), threshold = thresholdFor(year), covered = coveredMap(d);
  const rows = {}, unlinked = {}, ignored = {};
  function rowFor(payeeId) {
    if (!rows[payeeId]) { const pp = all[payeeId] || { name: payeeId, source: 'other', active: false, gone: true, missingPayee: true }; rows[payeeId] = { missingPayee: !!pp.missingPayee, payeeId: payeeId, name: pp.name, source: pp.source, active: pp.active, gone: !!pp.gone, names: [], logged: 0, other: 0, excluded: 0, before: 0, waiting: 0, checks: [], payments: [], beforeItems: [] }; }
    return rows[payeeId];
  }
  function target(kind, person) {
    const id = resolve(d, all, kind, person);
    if (id === IGNORE) { const k0 = linkKey(kind, person), l = d.links[k0]; return ignored[k0] || (ignored[k0] = { kind: kind, name: person, reason: l && l.ignore ? l.reason : 'The owner (' + ownerName() + '): not a 1099 payee', logged: 0, before: 0, waiting: 0, checks: 0 }); }
    if (id) { const r = rowFor(id); const tag = (kind === 'installer' ? 'installer pay' : 'commission') + ' as “' + person + '”'; if (r.names.indexOf(tag) < 0) r.names.push(tag); return r; }
    const k = linkKey(kind, person); return unlinked[k] || (unlinked[k] = { kind: kind, name: person, logged: 0, before: 0, waiting: 0, checks: 0 });
  }
  // payroll checks, by the date written
  payroll.checkList('', 'all', year).forEach(function (c) {
    if (c.voided) return;
    const r = target(c.kind, c.person); r.logged = money(r.logged + c.amount);
    if (Array.isArray(r.checks)) r.checks.push({ checkNo: c.checkNo, date: c.date, amount: c.amount, kind: c.kind }); else r.checks++;
  });
  // approved pay: before check logging (no payment date) and approved-not-paid-yet
  const ents = payroll.entries();
  let earliest = '';
  Object.keys(ents).forEach(function (k) {
    const e = ents[k]; if (!e) return; const p = payroll.periodByKey(e.periodKey); if (!p) return;
    if (!earliest || p.start < earliest) earliest = p.start;
    if (p.year !== year) return;
    const how = payroll.paidHow(e);
    if (how === 'check') return;   // counted by its check's date
    if (how === 'before' && covered[e.id]) return;   // paid by a payment recorded here: counted on that payment's date
    const r = target(e.kind, e.person);
    if (how === 'before') { r.before = money(r.before + e.amount); if (r.beforeItems) r.beforeItems.push({ id: e.id, period: p.label, client: e.client, label: e.label, amount: money(e.amount) }); }
    else r.waiting = money(r.waiting + e.amount);
  });
  // payments recorded here
  Object.keys(d.payments).forEach(function (k) {
    const p = d.payments[k]; if (!p || p.voidedAt || String(p.date).slice(0, 4) !== String(year)) return;   // a payee who is gone still counts (rowFor marks it)
    const r = rowFor(p.payeeId), m = METHODS[p.method] || METHODS.check;
    if (m.counts) r.other = money(r.other + p.amount); else r.excluded = money(r.excluded + p.amount);
    r.payments.push({ id: p.id, date: p.date, amount: p.amount, method: p.method, methodLabel: m.label, counts: m.counts, ref: p.ref, note: p.note, covers: (p.covers || []).length });
  });
  const out = Object.keys(rows).map(function (id) {
    const r = rows[id], prof = d.payees[id] || null, pub = publicProfile(prof), miss = missingFor(prof);
    const reportable = money(r.logged + r.other);
    const worker = (prof && prof.workerType) || (r.source === 'installer' ? 'contractor' : r.source === 'team' ? 'employee' : '');   // team = salespeople and admin: W-2
    let status;
    if (worker === 'employee') status = 'employee';
    else if (!worker) status = 'worker_unknown';
    else if (pub && pub.exempt) status = 'exempt_corp';
    else if (reportable >= threshold) status = miss.length ? 'missing_info' : 'file';
    else if (reportable + r.before >= threshold) status = 'confirm_dates';
    else status = 'below';
    return Object.assign(r, { reportable: reportable, possible: money(reportable + r.before), status: status, missing: miss, workerType: worker, profile: pub });
  });
  // the same person under two payees (same TIN last 4 + type, or the same legal name): their pay is added up for the threshold
  const groups = {};
  out.forEach(function (r) { const p = r.profile || {}; const keys = []; if (p.tinType && p.tinLast4) keys.push('tin:' + p.tinType + p.tinLast4); if (p.legalName) keys.push('name:' + norm(p.legalName)); keys.forEach(function (k) { (groups[k] = groups[k] || []).push(r); }); });
  Object.keys(groups).forEach(function (k) {
    const g = groups[k]; if (g.length < 2) return;
    const sum = money(g.reduce(function (t, r) { return t + r.reportable; }, 0)), sumP = money(g.reduce(function (t, r) { return t + r.possible; }, 0));
    g.forEach(function (r) {
      r.sameAs = (r.sameAs || []).concat(g.filter(function (x) { return x !== r; }).map(function (x) { return x.name; })).filter(function (v, i, a) { return a.indexOf(v) === i; });
      r.combined = Math.max(r.combined || 0, sum); r.combinedPossible = Math.max(r.combinedPossible || 0, sumP);
      if ((r.status === 'below' || r.status === 'confirm_dates') && sumP >= threshold) r.status = 'possible_duplicate';
    });
  });
  out.forEach(function (r) { if (r.missingPayee) r.status = 'payee_missing'; });
  out.sort(function (a, b) { return b.possible - a.possible || String(a.name).localeCompare(String(b.name)); });
  const un = Object.keys(unlinked).map(function (k) { const u = unlinked[k]; u.possible = money(u.logged + u.before); return u; }).sort(function (a, b) { return b.possible - a.possible; });
  const counts = {}; out.forEach(function (r) { counts[r.status] = (counts[r.status] || 0) + 1; });
  return {
    year: year, threshold: threshold, dueDate: dueDate(year), generatedAt: nowISO(), vault: vault.status(), checksFrom: payroll.CHECKS_FROM, earliestPayroll: earliest,
    payees: out, unlinked: un, counts: counts,
    ignored: Object.keys(ignored).map(function (k) { const u = ignored[k]; u.possible = money(u.logged + u.before); return u; }),
    thresholdNote: year >= 2027 ? 'The $2,000 threshold may be adjusted for inflation from 2027 — check the IRS instructions for ' + year + '.' : '',
    totals: { reportable: money(out.reduce(function (t, r) { return t + r.reportable; }, 0)), before: money(out.reduce(function (t, r) { return t + r.before; }, 0) + un.reduce(function (t, u) { return t + u.before; }, 0)),
      excluded: money(out.reduce(function (t, r) { return t + r.excluded; }, 0)), unlinked: money(un.reduce(function (t, u) { return t + u.possible; }, 0)) },
    coverage: 'Liberty OS only knows pay approved in its payroll' + (earliest ? ' (from the pay period starting ' + earliest + ')' : '') + ', checks logged here (from ' + payroll.CHECKS_FROM + '), and payments recorded on this screen. Pay made any other way is not here. Pay approved before ' + payroll.CHECKS_FROM + ' is grouped by its pay period’s year, not the day it was paid (a late-December period paid in January belongs to the next year). Check the totals against QuickBooks vendor payments and the bank before filing.',
    entityTypes: Object.keys(ENTITY).map(function (k) { return { key: k, label: ENTITY[k].label, exempt: ENTITY[k].exempt }; }),
    methods: Object.keys(METHODS).map(function (k) { return { key: k, label: METHODS[k].label, counts: METHODS[k].counts }; }),
  };
}
/** Everyone who could be paid, with their profile, and every payroll name with what it is linked to. */
function payees(me) {
  requireOwner(me);
  const d = load(), all = people(d);
  const names = {};
  try {
    const payroll = require('./payroll'), ents = payroll.entries();
    Object.keys(ents).forEach(function (k) { const e = ents[k]; if (e && e.person) names[linkKey(e.kind, e.person)] = { kind: e.kind, name: e.person }; });
    payroll.checkList('', 'all', '').forEach(function (c) { names[linkKey(c.kind, c.person)] = { kind: c.kind, name: c.person }; });
  } catch (e) { /* no payroll */ }
  return {
    payees: Object.keys(all).map(function (id) { return Object.assign({}, all[id], { profile: publicProfile(all[id].profile), missing: missingFor(all[id].profile) }); }).sort(function (a, b) { return (a.active === b.active ? 0 : a.active ? -1 : 1) || String(a.name).localeCompare(String(b.name)); }),
    names: Object.keys(names).map(function (k) { const n = names[k], l = d.links[k]; return Object.assign(n, { payeeId: resolve(d, all, n.kind, n.name), confirmed: !!l, linkedBy: l ? l.by : '', linkedAt: l ? l.at : '' }); }),
    payments: Object.keys(d.payments).map(function (k) { return d.payments[k]; }).sort(function (a, b) { return String(b.date).localeCompare(String(a.date)); }),
    entityTypes: Object.keys(ENTITY).map(function (k) { return { key: k, label: ENTITY[k].label, exempt: ENTITY[k].exempt }; }),
    methods: Object.keys(METHODS).map(function (k) { return { key: k, label: METHODS[k].label, counts: METHODS[k].counts }; }),
    log: d.log.slice(-200).reverse(),
    vault: Object.assign(vault.status(), { tries: vault.triesState(), access: d.log.filter(function (l) { return ['reveal', 'w9_open', 'filing_export', 'rekey'].indexOf(l.action) >= 0; }).slice(-20).reverse() }),
  };
}

module.exports = { rekey, reveal, w9Upload, w9Open, filingExport, report, payees, savePayee, link, recordPayment, voidPayment, thresholdFor, dueDate, missingFor, FULL_TIN, ENTITY, METHODS, FILE };
