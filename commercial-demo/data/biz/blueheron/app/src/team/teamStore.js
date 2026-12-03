'use strict';
/**
 * The team: who works at Blue Heron and how each person signs in on a device.
 *
 *   file  = <data root>/team.json   (server only — never sent to the app as-is)
 *   shape = { secret, employees: [{ id, name, role: 'admin'|'sales', pinHash, pinSalt, pinVer,
 *                                   goalMonthly, createdAt, removed }] }
 *
 * Sign-in is "pick your name + 4-digit PIN". PINs are stored only as scrypt hashes.
 * A successful sign-in returns a signed token the app keeps on that device and sends
 * back as `x-liberty-user`. An admin (the owner) may view anyone's home page.
 * This decides WHO is using the app — it does not hide any company data: clients,
 * quotes and measurements stay shared with the whole team.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const store = require('../ai/store');
const logger = require('../logger');

const FILE = process.env.TEAM_DATA_FILE || path.join(path.dirname(config.ai.dataDir), 'team.json');
const DEFAULT_TEAM = [{ name: 'Marcus Reid', role: 'admin' }, { name: 'Hannah Cole', role: 'admin' }, { name: 'Ruth Okafor', role: 'admin' }, { name: 'Admin', role: 'admin' }];
// Work contact details customers are given with a quote ("Questions? Call or text Avery at ...").
// Added to an existing team file only where nothing is set yet, so edits made in Settings stick.
const DEFAULT_CONTACTS = {};   // demo copy: no built-in contact details
const TOKEN_DAYS = 180, MAX_TRIES = 5, LOCK_MINUTES = 5;
// What Marcus can switch on for someone (Users & permissions). He always has all of them; nobody else can change them.
// Owner-only for good, never grantable: users & permissions, backups, team usage, team conversations, 1099s, importing customers.
const PERMS = [
  { key: 'performance', label: 'Team performance', desc: 'Management → Team performance: sales, margins, win rates, the coach’s call-outs' },
  { key: 'jobProfit', label: 'Job profit', desc: 'Management → Job profit: what each finished job made — material, freight, installer pay, commission and margin' },
  { key: 'reports', label: 'Reports & financials', desc: 'Management → Reports, Customer financials and Installs done, not paid; the realtor referral report' },
  { key: 'costs', label: 'Change costs', desc: 'Edit our costs on a quote’s cost sheet (everyone can see the cost sheet)' },
  { key: 'scripts', label: 'Edit scripts', desc: 'Change the sales scripts (everyone can read them)' },
  { key: 'bankDeposits', label: 'Bank deposits', desc: 'Payments → Bank deposits to assign: see the deposits in the live bank feed and assign each to a client (admins always can)' },
  { key: 'deleteRecords', label: 'Delete realtors & installers', desc: 'Permanently delete a realtor or an installer' },
];
const PERM_KEYS = PERMS.map(function (p) { return p.key; });
function cleanPerms(p) { const out = {}; PERM_KEYS.forEach(function (k) { if (p && p[k] === true) out[k] = true; }); return out; }

function str(v) { return (v == null ? '' : String(v)).trim(); }
function nowISO() { return new Date().toISOString(); }
function fail(code, message, status) { const e = new Error(code); e.code = code; e.friendly = message; e.status = status || 400; return e; }
function slug(n) { return str(n).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'person'; }

function load() {
  let d = store.readJSON(FILE, null);
  let changed = false;
  if (!d || !Array.isArray(d.employees)) {
    d = { employees: DEFAULT_TEAM.map(function (e) { return { id: 'emp_' + slug(e.name), name: e.name, role: e.role, createdAt: nowISO() }; }) };
    changed = true;
  }
  // Top up an existing team file with anyone added to DEFAULT_TEAM later. A name that is
  // already in the file — even someone an admin removed — is left alone, so removals stick.
  DEFAULT_TEAM.forEach(function (t) {
    if (d.employees.some(function (e) { return str(e.name).toLowerCase() === t.name.toLowerCase(); })) return;
    let id = 'emp_' + slug(t.name), n = 2; while (d.employees.some(function (e) { return e.id === id; })) id = 'emp_' + slug(t.name) + '-' + (n++);
    d.employees.push({ id: id, name: t.name, role: t.role, pinVer: 1, createdAt: nowISO() });
    changed = true;
  });
  if (!d.secret) { d.secret = crypto.randomBytes(32).toString('hex'); changed = true; }
  d.employees.forEach(function (e) { if (!e.pinVer) { e.pinVer = 1; changed = true; } });
  d.employees.forEach(function (e) {
    const dc = DEFAULT_CONTACTS[str(e.name).toLowerCase().split(' ')[0]];
    if (!dc || e.contactSeeded) return;
    if (dc.email && !e.email) { e.email = dc.email; changed = true; }
    if (dc.phone && !e.phone) { e.phone = dc.phone; changed = true; }
    e.contactSeeded = true; changed = true;
  });
  if (changed) save(d);
  return d;
}
function save(d) { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); } catch (e) { /* ignore */ } store.writeJSON(FILE, d); }

function pub(e) {
  const owner = e.id === 'emp_jimmy';
  return { id: e.id, name: e.name, role: e.role === 'admin' ? 'admin' : 'sales', hasPin: !!e.pinHash, goalMonthly: e.goalMonthly || null,
    email: e.email || '', phone: e.phone || '', owner: owner,
    perms: owner ? PERM_KEYS.reduce(function (o, k) { o[k] = true; return o; }, {}) : cleanPerms(e.perms), createdAt: e.createdAt || '' };
}
function active(d) { return d.employees.filter(function (e) { return !e.removed; }); }
function find(d, id) { return active(d).filter(function (e) { return e.id === id; })[0] || null; }

function hash(pin, salt) { return crypto.scryptSync(String(pin), salt, 32).toString('hex'); }
function validPin(pin) { return /^\d{4}$/.test(str(pin)); }

// ---- tokens: base64url(json).hmac ----
function b64(s) { return Buffer.from(s).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'); }
function unb64(s) { return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString(); }
function sign(d, body) { return crypto.createHmac('sha256', d.secret).update(body).digest('hex').slice(0, 40); }
function issue(d, e) { const body = b64(JSON.stringify({ e: e.id, v: e.pinVer, t: Date.now() })); return body + '.' + sign(d, body); }

/** The signed-in employee for a token, or null. */
function verify(token) {
  try {
    const parts = str(token).split('.'); if (parts.length !== 2) return null;
    const d = load();
    const want = sign(d, parts[0]);
    if (want.length !== parts[1].length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(parts[1]))) return null;
    const p = JSON.parse(unb64(parts[0]));
    const e = find(d, p.e);
    if (!e || p.v !== e.pinVer || !e.pinHash) return null;           // PIN changed / reset since: sign in again
    if (Date.now() - p.t > TOKEN_DAYS * 86400000) return null;
    return pub(e);
  } catch (err) { return null; }
}

function list() { return active(load()).map(pub); }

// Wrong-PIN lockout, in memory (resets on restart, which is fine for a 4-digit PIN on top of the access code).
const tries = {};
function locked(id) { const t = tries[id]; return t && t.until && t.until > Date.now(); }

/**
 * Sign in. The first time someone signs in (no PIN yet) the PIN they enter becomes their PIN.
 * Returns { token, employee, created }.
 */
function login(id, pin) {
  const d = load(); const e = find(d, str(id));
  if (!e) throw fail('unknown_employee', 'That name is not on the team list.', 404);
  if (!validPin(pin)) throw fail('bad_pin', 'Enter a 4-digit PIN.');
  if (locked(e.id)) throw fail('locked', 'Too many wrong tries. Wait a few minutes, then try again.', 429);
  if (!e.pinHash) {
    e.pinSalt = crypto.randomBytes(16).toString('hex'); e.pinHash = hash(pin, e.pinSalt); e.pinVer = (e.pinVer || 1) + 1; e.pinSetAt = nowISO();
    save(d); logger.info('team pin created', { id: e.id });
    return { token: issue(d, e), employee: pub(e), created: true };
  }
  const ok = crypto.timingSafeEqual(Buffer.from(hash(pin, e.pinSalt)), Buffer.from(e.pinHash));
  if (!ok) {
    const t = tries[e.id] || (tries[e.id] = { n: 0 }); t.n++;
    if (t.n >= MAX_TRIES) { t.until = Date.now() + LOCK_MINUTES * 60000; t.n = 0; }
    throw fail('wrong_pin', 'That PIN is not right.', 401);
  }
  delete tries[e.id];
  return { token: issue(d, e), employee: pub(e), created: false };
}

/**
 * Owner approval for things only an admin may allow (a margin under the floor, say):
 * succeeds when the 4-digit PIN belongs to any admin on the team. Returns { name } of the
 * admin who approved. Shares the wrong-PIN lockout so it can't be used to guess PINs.
 */
function approveWithAdminPin(pin) {
  if (!validPin(pin)) throw fail('bad_pin', 'Enter the owner\u2019s 4-digit PIN.');
  const key = '_approve';
  if (locked(key)) throw fail('locked', 'Too many wrong tries. Wait a few minutes, then try again.', 429);
  const d = load();
  const admins = active(d).filter(function (e) { return e.role === 'admin' && e.pinHash; });
  for (let i = 0; i < admins.length; i++) {
    const e = admins[i];
    let match = false;
    try { match = crypto.timingSafeEqual(Buffer.from(hash(pin, e.pinSalt)), Buffer.from(e.pinHash)); } catch (err) { match = false; }
    if (match) { delete tries[key]; return { name: e.name, id: e.id }; }
  }
  const t = tries[key] || (tries[key] = { n: 0 }); t.n++;
  if (t.n >= MAX_TRIES) { t.until = Date.now() + LOCK_MINUTES * 60000; t.n = 0; }
  throw fail('wrong_pin', 'That is not the owner\u2019s PIN.', 401);
}

/**
 * Finance sign-in: does `pin` match this person's PIN? Never SETS a PIN (a person without one simply fails) and does
 * not touch the app's in-memory PIN lockout — Finance has its own persistent lockout, and a stranger guessing at the
 * Finance address must not be able to lock the owner out of Liberty OS itself. Only ever used together with other secrets.
 */
function pinMatches(id, pin) {
  const e = find(load(), str(id));
  if (!e || !e.pinHash || !validPin(pin)) return false;
  try { return crypto.timingSafeEqual(Buffer.from(hash(pin, e.pinSalt)), Buffer.from(e.pinHash)); } catch (err) { return false; }
}
/** Changes whenever this person's PIN is set, changed or reset (Finance sessions are bound to it). null without a PIN. */
function credentialVersion(id) { const e = find(load(), str(id)); return e && e.pinHash ? e.pinVer : null; }
/** Like approveWithAdminPin, but only the owner’s own PIN counts (a discount on an invoice). Has its own wrong-PIN lockout. */
function approveWithOwnerPin(pin) {
  if (!validPin(pin)) throw fail('bad_pin', 'Enter Marcus\u2019s 4-digit PIN.');
  const key = '_approve_owner';
  if (locked(key)) throw fail('locked', 'Too many wrong tries. Wait a few minutes, then try again.', 429);
  const d = load();
  const admins = active(d).filter(function (e) { return isOwner(e) && e.pinHash; });
  for (let i = 0; i < admins.length; i++) {
    const e = admins[i];
    let match = false;
    try { match = crypto.timingSafeEqual(Buffer.from(hash(pin, e.pinSalt)), Buffer.from(e.pinHash)); } catch (err) { match = false; }
    if (match) { delete tries[key]; return { name: e.name, id: e.id }; }
  }
  const t = tries[key] || (tries[key] = { n: 0 }); t.n++;
  if (t.n >= MAX_TRIES) { t.until = Date.now() + LOCK_MINUTES * 60000; t.n = 0; }
  throw fail('wrong_pin', 'That is not Marcus\u2019s PIN.', 401);
}

function requireAdmin(me) { if (!me || me.role !== 'admin') throw fail('admin_only', 'Only an admin can do that.', 403); }

/** Change your own PIN (needs the current one). */
function changePin(me, currentPin, newPin) {
  if (!me) throw fail('sign_in', 'Sign in first.', 401);
  if (!validPin(newPin)) throw fail('bad_pin', 'The new PIN must be 4 digits.');
  login(me.id, currentPin);                                          // checks the current PIN (and the lockout)
  const d = load(); const e = find(d, me.id);
  e.pinSalt = crypto.randomBytes(16).toString('hex'); e.pinHash = hash(newPin, e.pinSalt); e.pinVer++; e.pinSetAt = nowISO();
  save(d);
  return { token: issue(d, e), employee: pub(e) };
}

/** Admin: clear someone's PIN so they choose a new one at their next sign-in. */
function resetPin(me, id) {
  requireAdmin(me);
  // Resetting the owner's PIN would let the next person who signs in as "Marcus" choose it — only Marcus may do that.
  if (str(id) === 'emp_jimmy' && !isOwner(me)) throw fail('owner_only', 'Only Marcus can reset Marcus’s PIN.', 403);
  const d = load(); const e = find(d, str(id)); if (!e) throw fail('unknown_employee', 'That person is not on the team list.', 404);
  // nobody else can reset the owner's PIN (that would hand over his sign-in, and everything only he may see)
  if (isOwner(e) && !isOwner(me)) throw fail('owner_only', 'Only Marcus can reset Marcus’s PIN.', 403);
  e.pinHash = null; e.pinSalt = null; e.pinVer++; save(d); delete tries[e.id];
  logger.info('team pin reset', { id: e.id, by: me.id });
  return pub(e);
}

function fmtPhone(v) {
  const d = String(v == null ? '' : v).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (!d) return '';
  if (d.length !== 10) throw fail('bad_phone', 'Enter a 10-digit phone number.');
  return d.slice(0, 3) + '-' + d.slice(3, 6) + '-' + d.slice(6);
}
/** Admin: set someone's work email and phone (blank clears it). */
function setContact(me, id, email, phone) {
  requireAdmin(me);
  const d = load(); const e = find(d, str(id)); if (!e) throw fail('unknown_employee', 'That person is not on the team list.', 404);
  email = str(email).slice(0, 120);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw fail('bad_email', 'That email address does not look right.');
  e.email = email; e.phone = fmtPhone(phone); e.contactSeeded = true; save(d);
  return pub(e);
}
/** Work contact for a salesperson named in a quote ("Avery", "josh smith"): first-name match. */
function contactFor(name) {
  const key = str(name).toLowerCase().split(/\s+/)[0]; if (!key) return null;
  const e = active(load()).filter(function (x) { return str(x.name).toLowerCase().split(/\s+/)[0] === key; })[0];
  return e ? { name: e.name, email: e.email || '', phone: e.phone || '' } : null;
}

/**
 * Add someone to the team. They pick their own 4-digit PIN the first time they sign in.
 * Marcus may give them admin access and permissions as he adds them; another admin can only add a plain salesperson.
 */
function addEmployee(me, name, role, extra) {
  requireAdmin(me);
  extra = extra || {};
  name = str(name).slice(0, 40); if (!name) throw fail('name_required', 'Enter a name.');
  const owner = isOwner(me);
  if (!owner && (role === 'admin' || (extra.perms && Object.keys(cleanPerms(extra.perms)).length))) throw fail('owner_only', 'Only Marcus can give someone admin access or permissions.', 403);
  const d = load();
  if (active(d).some(function (e) { return e.name.toLowerCase() === name.toLowerCase(); })) throw fail('duplicate', name + ' is already on the team.');
  let id = 'emp_' + slug(name), n = 2; while (d.employees.some(function (e) { return e.id === id; })) id = 'emp_' + slug(name) + '-' + (n++);
  const e = { id: id, name: name, role: owner && role === 'admin' ? 'admin' : 'sales', pinVer: 1, createdAt: nowISO(), createdBy: me.id };
  if (owner) e.perms = cleanPerms(extra.perms);
  const email = str(extra.email).slice(0, 120);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw fail('bad_email', 'That email address does not look right.');
  if (email) e.email = email;
  if (extra.phone) e.phone = fmtPhone(extra.phone);
  if (email || e.phone) e.contactSeeded = true;
  d.employees.push(e); save(d);
  logger.info('team member added', { id: e.id, by: me.id });
  return pub(e);
}

/** Marcus only: someone's admin access and permissions. body = { role: 'admin'|'sales', perms: { key: true } } */
function setAccess(me, id, body) {
  if (!isOwner(me)) throw fail('owner_only', 'Only Marcus can change permissions.', 403);
  body = body || {};
  const d = load(); const e = find(d, str(id)); if (!e) throw fail('unknown_employee', 'That person is not on the team list.', 404);
  if (isOwner(e)) throw fail('owner_only', 'Marcus always has every permission.', 400);
  if (body.role !== undefined) e.role = body.role === 'admin' ? 'admin' : 'sales';
  if (body.perms !== undefined) e.perms = cleanPerms(body.perms);
  e.accessChangedAt = nowISO(); save(d);
  logger.info('team access changed', { id: e.id, role: e.role, perms: Object.keys(e.perms || {}) });
  return pub(e);
}

/** Marcus only: take someone off the team. Their clients, quotes and history stay. */
function removeEmployee(me, id) {
  if (!isOwner(me)) throw fail('owner_only', 'Only Marcus can delete users.', 403);
  if (me.id === id) throw fail('self', 'You cannot remove yourself.');
  if (str(id) === 'emp_jimmy') throw fail('owner_only', 'The owner cannot be removed from the team.', 403);
  const d = load(); const e = find(d, str(id)); if (!e) throw fail('unknown_employee', 'That person is not on the team list.', 404);
  if (isOwner(e)) throw fail('owner_only', 'Marcus can’t be removed from the team.', 403);
  e.removed = nowISO(); e.pinVer++; save(d);
  return true;
}

/** Monthly closed-business goal: your own, or anyone's for an admin. 0/empty clears it. */
function setGoal(me, id, amount) {
  if (!me) throw fail('sign_in', 'Sign in first.', 401);
  id = str(id) || me.id;
  if (id !== me.id) requireAdmin(me);
  const n = Math.round(Number(String(amount == null ? '' : amount).replace(/[$,\s]/g, '')) || 0);
  if (n < 0 || n > 100000000) throw fail('bad_goal', 'Enter a dollar amount.');
  const d = load(); const e = find(d, id); if (!e) throw fail('unknown_employee', 'That person is not on the team list.', 404);
  e.goalMonthly = n || null; save(d);
  return pub(e);
}

/** Whose page may `me` open? Their own; an admin may open anyone's. */
// The owner (Marcus) is the only person who sees company-wide reports. Judged by the verified sign-in, never by anything the browser claims.
function isOwner(me) { return !!me && me.id === 'emp_jimmy'; }
/** May `me` do this? Marcus always; anyone else only with the permission Marcus gave them. Judged by the verified sign-in. */
function can(me, key) { return isOwner(me) || !!(me && me.perms && me.perms[key] === true && PERM_KEYS.indexOf(key) >= 0); }
function canView(me, id) { return !!me && (me.id === id || me.role === 'admin'); }
function get(id) { const e = find(load(), str(id)); return e ? pub(e) : null; }

module.exports = { pinMatches: pinMatches, credentialVersion: credentialVersion, PERMS: PERMS, can: can, setAccess: setAccess, setContact: setContact, contactFor: contactFor, approveWithAdminPin: approveWithAdminPin, approveWithOwnerPin: approveWithOwnerPin, list: list, get: get, login: login, verify: verify, changePin: changePin, resetPin: resetPin,
  addEmployee: addEmployee, removeEmployee: removeEmployee, setGoal: setGoal, canView: canView, isOwner: isOwner, FILE: FILE };
