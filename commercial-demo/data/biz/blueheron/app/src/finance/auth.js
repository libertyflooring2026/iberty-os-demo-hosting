'use strict';
/**
 * Marcus-only access to the Financial Command Center, on Finance's own origin (see origin.js).
 *
 * SIGN-IN needs all three, entered on the Finance page:
 *   1. Marcus's Liberty OS PIN (proves the employee is emp_jimmy — never a display name, role or browser claim),
 *   2. his finance passphrase (scrypt hash),
 *   3. a 6-digit code from his authenticator app (TOTP, single use), or a one-time recovery code.
 * The session is a random token in a host-only HttpOnly cookie on the finance origin; the server keeps only its
 * SHA-256. One finance session at a time. It ends after 20 idle minutes or 8 hours, on Lock / sign-out, and when
 * Marcus's PIN changes or is reset (sessions are bound to his credential version), his passphrase changes, the
 * authenticator is replaced, or a recovery code is used.
 *
 * FIRST SET-UP needs FIN_SETUP_CODE (only someone with Render access can see it) + Marcus's PIN + the new
 * authenticator. Set-up is single-use and race-safe. Replacing the authenticator later needs a live session and
 * a fresh code (a recovery code works), or the deliberate Render switch FIN_ALLOW_REENROLL.
 *
 * LOCKOUTS (persistent, survive restarts): per client address — 5 failures → 15 min, doubling up to 24 h. For the
 * owner overall (any address) — 10 failures → 15 min, doubling up to 24 h, but ONLY failures where the PIN and the
 * passphrase were both right (so a stranger with nothing cannot lock Marcus out). Set-up overall — 5 failures with the
 * right set-up code → 15 min up to 24 h (a wrong set-up code counts only against that address).
 * The Finance sign-in never touches the main app's PIN lockout, so a stranger cannot lock Marcus out of Liberty OS.
 */
const crypto = require('crypto');
const db = require('./db');
const fincrypt = require('./fincrypt');
const totp = require('./totp');
const audit = require('./audit');
const origin = require('./origin');
const team = require('../team/teamStore');

const OWNER_ID = 'emp_jimmy';
const IDLE_MS = 20 * 60e3, MAX_MS = 8 * 3600e3, RECENT_MS = 5 * 60e3, ENROLL_MS = 10 * 60e3;
const LOCK_RULES = { ip: { max: 5, base: 15 * 60e3, cap: 24 * 3600e3 }, owner: { max: 10, base: 15 * 60e3, cap: 24 * 3600e3 }, enroll: { max: 5, base: 15 * 60e3, cap: 24 * 3600e3 } };
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
const GENERIC = 'That PIN, passphrase or code is not right.';

function fail(code, message, status, extra) { const e = new Error(message || code); e.code = code; e.status = status || 400; e.friendly = message; if (extra) Object.assign(e, extra); return e; }
function sha(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function now() { return Date.now(); }
function eq(a, b) { const x = Buffer.from(sha(a)), y = Buffer.from(sha(b)); return crypto.timingSafeEqual(x, y) && String(a) === String(b); }

function owner() { try { return team.get(OWNER_ID); } catch (e) { return null; } }
function ownerName() { const o = owner(); return o ? o.name : 'Marcus'; }

function setupCode() { const v = String(process.env.FIN_SETUP_CODE || ''); return v.length >= 16 ? v : ''; }
function reenrollAllowed() { return /^(1|true|yes)$/i.test(String(process.env.FIN_ALLOW_REENROLL || '')); }

// ---------- lockouts (persistent) ----------
function ruleOf(k) { return k === 'owner' ? LOCK_RULES.owner : k === 'enroll' ? LOCK_RULES.enroll : LOCK_RULES.ip; }
function ipKey(ip) { return 'ip:' + sha('liberty-fin-ip:' + String(ip || 'unknown')).slice(0, 24); }
/** Keys CHECKED on every attempt. Failures are counted against 'owner' / 'enroll' only when the attempt got past the first
 *  secrets (see login / enrollStart), so an anonymous client can only ever lock its own address. */
function lockKeys(ip) { return ['owner', ipKey(ip)]; }
function checkLock(keys) {
  keys.forEach(function (k) {
    const r = db.one('SELECT locked_until FROM auth_failures WHERE key = ?', [k]);
    if (r && r.locked_until > now()) {
      const mins = Math.ceil((r.locked_until - now()) / 60000);
      throw fail('locked', 'Too many unsuccessful attempts. Finance sign-in is locked for about ' + mins + ' more minute' + (mins === 1 ? '' : 's') + '.', 429);
    }
  });
}
function registerFailure(keys) {
  db.tx(function (d) {
    keys.forEach(function (k) {
      const rule = ruleOf(k);
      const r = d.prepare('SELECT * FROM auth_failures WHERE key = ?').get(k) || { count: 0, locks: 0, locked_until: 0 };
      let count = r.count + 1, locks = r.locks, until = r.locked_until;
      if (count >= rule.max) { locks++; until = now() + Math.min(rule.base * Math.pow(2, locks - 1), rule.cap); count = 0; }
      d.prepare('INSERT INTO auth_failures (key, count, locks, locked_until, last_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET count = excluded.count, locks = excluded.locks, locked_until = excluded.locked_until, last_at = excluded.last_at')
        .run(k, count, locks, until, now());
    });
  });
}
function clearFailures(keys) { db.tx(function (d) { keys.forEach(function (k) { d.prepare('DELETE FROM auth_failures WHERE key = ?').run(k); }); }); }

// ---------- secrets ----------
function hashPass(pass, saltHex) { return crypto.scryptSync(String(pass).normalize('NFKC'), Buffer.from(saltHex, 'hex'), 64, SCRYPT).toString('hex'); }
function checkPassphraseRules(p) {
  p = String(p || '');
  if (p.length < 12) throw fail('weak_passphrase', 'Use a passphrase of at least 12 characters (a short sentence works well).');
  if (p.length > 200) throw fail('weak_passphrase', 'That passphrase is too long (200 characters at most).');
  if (new Set(p.toLowerCase()).size < 6) throw fail('weak_passphrase', 'That passphrase is too repetitive. Use a short sentence or several unrelated words.');
  if (/^\d+$/.test(p)) throw fail('weak_passphrase', 'Use words, not only digits.');
}
function newRecoveryCodes() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const codes = [];
  for (let i = 0; i < 10; i++) {
    const b = crypto.randomBytes(12); let s = '';
    for (let j = 0; j < 12; j++) { s += A[b[j] % A.length]; if (j === 3 || j === 7) s += '-'; }
    codes.push(s);
  }
  return codes;
}
function normRecovery(c) { return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
/** Recovery codes are stored only as keyed one-way fingerprints (HMAC with a sub-key of FIN_DATA_KEY). */
function recoveryHash(c) { return fincrypt.fingerprint('recovery-code', normRecovery(c)); }
function ownerAuth() { return db.one('SELECT * FROM owner_auth WHERE id = 1'); }
function enrolled() { return !!ownerAuth(); }
function generation() { const a = ownerAuth(); return a ? 'g:' + a.enrolled_at : 'none'; }
function passOk(a, pass) { try { return crypto.timingSafeEqual(Buffer.from(hashPass(pass || '', a.pass_salt), 'hex'), Buffer.from(a.pass_hash, 'hex')); } catch (e) { return false; } }
/** A 6-digit code or a recovery code: { step, recoveryIdx } (both -1 when neither matches). */
function secondFactor(a, raw) {
  raw = String(raw || '');
  let step = -1, recoveryIdx = -1;
  if (/^\s*\d{3}\s?\d{3}\s*$/.test(raw)) step = totp.verify(fincrypt.openText(a.totp_secret_enc, 'owner-totp'), raw.replace(/\s/g, ''), a.totp_last_step);
  else if (raw.trim()) { const h = recoveryHash(raw); JSON.parse(a.recovery_json).forEach(function (r, i) { if (!r.usedAt && crypto.timingSafeEqual(Buffer.from(r.h), Buffer.from(h))) recoveryIdx = i; }); }
  return { step: step, recoveryIdx: recoveryIdx };
}
function useFactor(d, a, f) {
  if (f.step >= 0) d.prepare('UPDATE owner_auth SET totp_last_step = ?, updated_at = ? WHERE id = 1').run(f.step, db.nowISO());
  if (f.recoveryIdx >= 0) { const list = JSON.parse(a.recovery_json); list[f.recoveryIdx].usedAt = db.nowISO(); d.prepare('UPDATE owner_auth SET recovery_json = ?, updated_at = ? WHERE id = 1').run(JSON.stringify(list), db.nowISO()); }
}

// ---------- sessions (host-only cookie on the finance origin) ----------
/** Creates the ONLY live session (every other one ends in the same transaction). Returns the cookie token. */
function createSession() {
  const token = crypto.randomBytes(32).toString('base64url');
  const t = now(), ver = team.credentialVersion(OWNER_ID);
  if (ver == null) throw fail('no_pin', 'Set your Liberty OS PIN first (sign in once on the Home page).', 409);
  db.tx(function (d) {
    d.prepare('UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL').run(t);
    d.prepare('INSERT INTO sessions (id_hash, emp_id, user_token_hash, created_at, last_seen_at, recent_auth_at, expires_at, cred_ver) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(sha(token), OWNER_ID, 'cookie', t, t, t, t + MAX_MS, ver);
    d.prepare('DELETE FROM sessions WHERE (expires_at < ? OR revoked_at < ?)').run(t - 86400e3, t - 86400e3);
  });
  return token;
}

/**
 * THE GUARD: every finance data route goes through this. Returns { me, session } or throws 401 finance_locked.
 * Valid only with the cookie of a live, unexpired, non-idle session of emp_jimmy whose PIN has not changed since.
 */
function guard(req) {
  const tok = origin.readCookie(req);
  if (!tok) throw fail('finance_locked', 'Unlock Finance to continue.', 401);
  const s = db.one('SELECT * FROM sessions WHERE id_hash = ?', [sha(tok)]);
  const t = now();
  if (!s || s.revoked_at || s.expires_at <= t || t - s.last_seen_at > IDLE_MS) throw fail('finance_locked', 'Your finance session ended. Unlock Finance to continue.', 401);
  const me = owner();
  if (s.emp_id !== OWNER_ID || !me || s.cred_ver == null || s.cred_ver !== team.credentialVersion(OWNER_ID)) throw fail('finance_locked', 'Unlock Finance to continue.', 401);
  if (!enrolled()) throw fail('finance_locked', 'Finance is not set up.', 401);
  if (t - s.last_seen_at > 15000) db.run('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?', [t, s.id_hash]);
  return { me: me, session: { idHash: s.id_hash, recentAuthAt: s.recent_auth_at, expiresAt: s.expires_at } };
}
function sessionOk(req) { try { guard(req); return true; } catch (e) { return false; } }

/** For exports, settings and other sensitive actions: a code (or recovery code) entered in the last 5 minutes. */
function requireRecent(ctx) {
  if (now() - ctx.session.recentAuthAt > RECENT_MS) throw fail('reauth_required', 'For this action, enter a fresh code from your authenticator app.', 401);
}

// ---------- flows ----------
/** Anyone may ask; it reveals only whether Finance is set up (and, before set-up, which server settings are missing). */
function status(req) {
  const st = db.status();
  let isEnrolled = false;
  if (st.available) { try { db.get(); isEnrolled = enrolled(); } catch (e) { /* storage problem: reported below */ } }
  const out = { enrolled: isEnrolled, sessionValid: isEnrolled && sessionOk(req), idleMinutes: IDLE_MS / 60000, appUrl: String(process.env.PUBLIC_BASE_URL || '').trim() || null };
  if (!isEnrolled) Object.assign(out, { storage: st, keyConfigured: fincrypt.configured(), setupCodeConfigured: !!setupCode() });
  if (isEnrolled && reenrollAllowed()) out.reenrollAllowed = true;
  return out;
}

function enrollStart(req, body, ip) {
  if (!fincrypt.configured()) throw fail('key_missing', 'Add FIN_DATA_KEY in Render first (see the set-up steps).', 503);
  if (!setupCode()) throw fail('setup_code_missing', 'Add FIN_SETUP_CODE (16+ characters) in Render first (see the set-up steps).', 503);
  const keys = lockKeys(ip).concat(['enroll']);
  checkLock(keys);
  let resetting = false;
  if (enrolled()) {
    let ctx = null; try { ctx = guard(req); } catch (e) { ctx = null; }
    if (ctx) { requireRecent(ctx); resetting = true; }
    else if (!reenrollAllowed()) throw fail('already_enrolled', 'Finance is already set up. Unlock it with your PIN, passphrase and code. (Lost your authenticator? Use a recovery code.)', 409);
    else resetting = true;
  }
  body = body || {};
  const codeOk = eq(String(body.setupCode || ''), setupCode());
  const pinOk = codeOk && team.pinMatches(OWNER_ID, body.pin);   // the PIN is only checked with the right set-up code (no PIN oracle)
  if (!codeOk || !pinOk) { registerFailure(codeOk ? keys : [ipKey(ip)]); audit.record('unknown', 'enroll_failed', 'auth', null, { reason: codeOk ? 'pin' : 'setup' }); throw fail('bad_setup', 'That set-up code or PIN is not right.', 401); }
  clearFailures(['enroll']);
  const secret = totp.newSecret();
  const id = db.id('enr');
  db.run('DELETE FROM auth_pending WHERE expires_at < ?', [now()]);
  db.run('INSERT INTO auth_pending (id, emp_id, totp_secret_enc, reset, created_at, expires_at, generation) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, OWNER_ID, fincrypt.sealText(secret, 'pending:' + id), resetting ? 1 : 0, now(), now() + ENROLL_MS, generation()]);
  audit.record(ownerName(), resetting ? 'mfa_reset_started' : 'enroll_started', 'auth', null, null);
  return { enrollId: id, secret: secret, otpauthUri: totp.uri(secret, ownerName()), expiresInMinutes: ENROLL_MS / 60000 };
}

function enrollFinish(req, body, ip) {
  body = body || {};
  const keys = lockKeys(ip).concat(['enroll']);
  checkLock(keys);
  const p = db.one('SELECT * FROM auth_pending WHERE id = ?', [String(body.enrollId || '')]);
  if (!p || p.emp_id !== OWNER_ID || p.expires_at < now()) throw fail('enroll_expired', 'This set-up expired. Start again.', 410);
  checkPassphraseRules(body.passphrase);
  const secret = fincrypt.openText(p.totp_secret_enc, 'pending:' + p.id);
  const step = totp.verify(secret, body.code, null);
  if (step < 0) { registerFailure(keys); throw fail('bad_code', 'That code did not match. Check the time on your phone and enter the newest code.', 401); }
  const salt = crypto.randomBytes(16).toString('hex');
  const codes = newRecoveryCodes();
  db.tx(function (d) {
    // SINGLE USE: completes only against the enrollment it started from (a concurrent or older set-up is refused).
    const still = d.prepare('SELECT generation FROM auth_pending WHERE id = ?').get(p.id);
    if (!still || still.generation !== generation()) throw fail('enroll_superseded', 'Finance was set up from somewhere else while this set-up was open. Start again.', 409);
    const ts = new Date(Math.max(Date.now(), (function () { const a = ownerAuth(); return a ? Date.parse(a.enrolled_at) + 1 : 0; })())).toISOString();
    d.prepare('DELETE FROM owner_auth').run();
    d.prepare('INSERT INTO owner_auth (id, emp_id, pass_hash, pass_salt, totp_secret_enc, totp_last_step, recovery_json, enrolled_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(OWNER_ID, hashPass(body.passphrase, salt), salt, fincrypt.sealText(secret, 'owner-totp'), step, JSON.stringify(codes.map(function (c) { return { h: recoveryHash(c), usedAt: null }; })), ts, ts);
    d.prepare('DELETE FROM auth_pending').run();
  });
  clearFailures(keys);
  audit.record(ownerName(), p.reset ? 'mfa_reset' : 'enrolled', 'auth', null, null);
  return { setCookie: createSession(), body: { ok: true, recoveryCodes: codes, idleMinutes: IDLE_MS / 60000 } };
}

function login(req, body, ip) {
  if (!enrolled()) throw fail('not_enrolled', 'Finance is not set up yet.', 409);
  const keys = lockKeys(ip);
  checkLock(keys);
  body = body || {};
  const a = ownerAuth();
  const pinOk = team.pinMatches(OWNER_ID, body.pin);
  const pOk = passOk(a, body.passphrase);
  const f = secondFactor(a, body.code);
  if (!pinOk || !pOk || (f.step < 0 && f.recoveryIdx < 0)) {
    registerFailure(pinOk && pOk ? keys : [ipKey(ip)]);   // the owner-wide count needs the PIN AND passphrase right
    audit.record('unknown', 'login_failed', 'auth', null, null);
    throw fail('bad_credentials', GENERIC, 401);
  }
  db.tx(function (d) { useFactor(d, a, f); });
  clearFailures(keys);
  const left = JSON.parse(ownerAuth().recovery_json).filter(function (r) { return !r.usedAt; }).length;
  audit.record(ownerName(), f.recoveryIdx >= 0 ? 'login_recovery_code' : 'login', 'auth', null, f.recoveryIdx >= 0 ? { recoveryCodesLeft: left } : null);
  // createSession ends every other session (one at a time; a recovery-code sign-in therefore also ends the others).
  return { setCookie: createSession(), body: { ok: true, usedRecoveryCode: f.recoveryIdx >= 0, recoveryCodesLeft: left, idleMinutes: IDLE_MS / 60000 } };
}

function reauth(req, body, ip) {
  const ctx = guard(req);
  const keys = lockKeys(ip);
  checkLock(keys);
  const a = ownerAuth();
  const f = secondFactor(a, (body || {}).code);   // lost phone: a recovery code also works (and is used up)
  if (f.step < 0 && f.recoveryIdx < 0) { registerFailure(keys); audit.record(ctx.me.name, 'reauth_failed', 'auth', null, null); throw fail('bad_code', 'That code is not right.', 401); }
  db.tx(function (d) {
    useFactor(d, a, f);
    d.prepare('UPDATE sessions SET recent_auth_at = ?, last_seen_at = ? WHERE id_hash = ?').run(now(), now(), ctx.session.idHash);
  });
  if (f.recoveryIdx >= 0) audit.record(ctx.me.name, 'reauth_recovery_code', 'auth', null, null);
  clearFailures(keys);
  return { ok: true };
}

function changePassphrase(req, body, ip) {
  const ctx = guard(req); requireRecent(ctx);
  body = body || {};
  const keys = lockKeys(ip);
  checkLock(keys);
  const a = ownerAuth();
  if (!passOk(a, body.current)) { registerFailure(keys); audit.record(ctx.me.name, 'passphrase_change_failed', 'auth', null, null); throw fail('bad_credentials', 'Your current passphrase is not right.', 401); }
  checkPassphraseRules(body.next);
  const salt = crypto.randomBytes(16).toString('hex');
  db.tx(function (d) {
    d.prepare('UPDATE owner_auth SET pass_hash = ?, pass_salt = ?, updated_at = ? WHERE id = 1').run(hashPass(body.next, salt), salt, db.nowISO());
    d.prepare('UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL AND id_hash <> ?').run(now(), ctx.session.idHash);
  });
  audit.record(ctx.me.name, 'passphrase_changed', 'auth', null, null);
  return { ok: true };
}

function logout(req, all) {
  let ctx = null; try { ctx = guard(req); } catch (e) { ctx = null; }
  const tok = origin.readCookie(req);
  if (all && ctx) db.run('UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL', [now()]);
  else if (tok) db.run('UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL', [now(), sha(tok)]);
  if (ctx) audit.record(ctx.me.name, all ? 'logout_all' : 'logout', 'auth', null, null);
  return { clearCookie: true, body: { ok: true } };
}

function recoveryLeft() { const a = ownerAuth(); return a ? JSON.parse(a.recovery_json).filter(function (r) { return !r.usedAt; }).length : 0; }

module.exports = { OWNER_ID: OWNER_ID, IDLE_MS: IDLE_MS, LOCK_RULES: LOCK_RULES, guard: guard, requireRecent: requireRecent, status: status, enrollStart: enrollStart, enrollFinish: enrollFinish,
  login: login, reauth: reauth, logout: logout, changePassphrase: changePassphrase, recoveryLeft: recoveryLeft, _sha: sha };
