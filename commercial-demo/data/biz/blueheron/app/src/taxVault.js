'use strict';
/**
 * The tax-ID vault: full SSNs / EINs and W-9 copies, encrypted (AES-256-GCM).
 *
 *   TAX_ID_KEY      64 hex characters (32 bytes). Seals and opens everything.
 *   TAX_VAULT_CODE  at least 10 characters. Asked for every time a full number is shown, a W-9 copy is opened, the filing
 *                   file is downloaded, or a saved number is replaced or cleared. It is NOT the sign-in PIN: nobody can reset
 *                   it inside the app, so taking over a sign-in (or guessing a 4-digit PIN) never opens the vault.
 *   TAX_ID_KEY_OLD  optional: the previous key, read-only, while records are moved to a new key ("Re-encrypt").
 *
 * All three are set ONLY in Render's environment settings (and kept in Marcus's password manager). Never on the data disk,
 * never in a .env file in the app folder (full backups include the app folder): if one is found there the vault stays off.
 * Without the key nothing is saved (never plain text); without the code nothing is shown.
 *
 * Sealed value: { v: 1, k: <key id>, iv, tag, ct } (base64). The key id is the first 12 hex of SHA-256 of the key: it
 * identifies which key sealed a record without revealing it. Each value is bound to what it is (e.g. "tin|<payee id>",
 * "w9|<file id>"), so one record can't be swapped in for another.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');

const DATA_ROOT = path.dirname(config.ai.dataDir);
const W9_DIR = process.env.TAX_W9_DIR || path.join(DATA_ROOT, 'tax_w9');
const TRIES_FILE = process.env.TAX_VAULT_TRIES_FILE || path.join(DATA_ROOT, 'tax_vault_tries.json');
const MAX_FILE = 15 * 1024 * 1024;
const MAX_TRIES = 5, LOCK_MS = 15 * 60e3, LOCK_MAX_MS = 24 * 3600e3;

function fail(code, msg, status) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = status || 400; return e; }
/** A vault secret found in a .env file in the app folder would be packed into full backups next to the data: refuse. */
function inDotEnv() {
  try { const t = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8'); return /^\s*(TAX_ID_KEY|TAX_ID_KEY_OLD|TAX_VAULT_CODE)\s*=/m.test(t); } catch (e) { return false; }
}
function hexKey(name) { const k = Buffer.from(String(process.env[name] || '').trim(), 'hex'); return k.length === 32 && /^[0-9a-f]{64}$/i.test(String(process.env[name] || '').trim()) ? k : null; }
function key() { return inDotEnv() ? null : hexKey('TAX_ID_KEY'); }
function oldKey() { return inDotEnv() ? null : hexKey('TAX_ID_KEY_OLD'); }
function keyId(k) { k = k === undefined ? key() : k; return k ? crypto.createHash('sha256').update(k).digest('hex').slice(0, 12) : ''; }
function code() { const c = String(process.env.TAX_VAULT_CODE || ''); return !inDotEnv() && c.length >= 10 ? c : ''; }
function status() {
  const ok = oldKey();
  return { keySet: !!key(), keyId: keyId(), codeSet: !!code(), oldKeyId: ok ? keyId(ok) : '', inDotEnv: inDotEnv() };
}
function need() {
  if (inDotEnv()) throw fail('vault_secret_in_file', 'A vault key or code is in the app’s .env file. Move it to Render’s environment settings and delete it from that file (backups include the app folder). Nothing was saved.', 409);
  const k = key(); if (!k) throw fail('no_tax_key', 'Saving full SSNs, EINs and W-9 copies isn’t turned on yet: TAX_ID_KEY must be set in Render first (see the 1099s screen). Nothing was saved.', 409);
  return k;
}
/** 'ok' | 'old' (readable with TAX_ID_KEY_OLD) | 'no_key' | 'other' (sealed with a key that isn't set) */
function readable(kid) { if (!key()) return 'no_key'; if (kid === keyId()) return 'ok'; const o = oldKey(); if (o && kid === keyId(o)) return 'old'; return 'other'; }

function seal(buf, aad) {
  const k = need(), iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, iv, { authTagLength: 16 });
  c.setAAD(Buffer.from(String(aad || '')));
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return { v: 1, k: keyId(k), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}
function open(s, aad) {
  need();
  if (!s || s.v !== 1) throw fail('vault_damaged', 'That record is not readable.', 500);
  const st = readable(s.k);
  if (st === 'other') throw fail('key_mismatch', 'This was saved with a different TAX_ID_KEY than the one in Render now. Put that key back (or set it as TAX_ID_KEY_OLD) to read it, or enter it again from the W-9.', 409);
  const k = st === 'old' ? oldKey() : key();
  const iv = Buffer.from(String(s.iv || ''), 'base64'), tag = Buffer.from(String(s.tag || ''), 'base64');
  if (iv.length !== 12 || tag.length !== 16) throw fail('vault_damaged', 'That record is not readable (damaged).', 500);
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', k, iv, { authTagLength: 16 }); d.setAAD(Buffer.from(String(aad || ''))); d.setAuthTag(tag);
    return Buffer.concat([d.update(Buffer.from(String(s.ct || ''), 'base64')), d.final()]);
  } catch (e) { throw fail('vault_damaged', 'That record could not be decrypted (damaged, changed, or not this record).', 500); }
}

// ---------- the vault code (persisted wrong-try count; the wait grows with each lockout; survives a restart) ----------
function readTries() { try { return JSON.parse(fs.readFileSync(TRIES_FILE, 'utf8')) || {}; } catch (e) { return {}; } }
// fails CLOSED: if the wrong-try count can't be saved, the vault refuses (otherwise a full disk would switch the lockout off)
function writeTries(t) { try { fs.mkdirSync(path.dirname(TRIES_FILE), { recursive: true }); const tmp = TRIES_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(t)); fs.renameSync(tmp, TRIES_FILE); } catch (e) { throw fail('vault_unavailable', 'The vault can’t record attempts right now (the data disk may be full), so it stays closed. Nothing was shown.', 503); } }
function checkCode(given) {
  if (inDotEnv()) throw fail('vault_secret_in_file', 'A vault key or code is in the app’s .env file. Move it to Render’s environment settings first.', 409);
  const c = code(); if (!c) throw fail('no_vault_code', 'Showing full numbers and W-9 copies isn’t turned on yet: TAX_VAULT_CODE must be set in Render first (see the 1099s screen).', 409);
  const t = readTries(), now = Date.now();
  if (t.until && now < t.until) throw fail('vault_locked', 'Too many wrong vault codes. Locked until ' + new Date(t.until).toLocaleString('en-US', { timeZone: 'America/New_York' }) + '.', 429);
  if (!given) throw fail('wrong_vault_code', 'Enter the vault code.', 401);   // nothing typed: ask, without using up a try
  const a = crypto.createHash('sha256').update(String(given)).digest(), b = crypto.createHash('sha256').update(c).digest();
  if (!crypto.timingSafeEqual(a, b)) {
    t.n = (t.n || 0) + 1; t.last = new Date(now).toISOString();
    if (t.n >= MAX_TRIES) { t.lockouts = (t.lockouts || 0) + 1; t.until = now + Math.min(LOCK_MS * Math.pow(2, t.lockouts - 1), LOCK_MAX_MS); t.n = 0; }
    writeTries(t);
    throw fail('wrong_vault_code', 'That vault code is not right.', 401);
  }
  if (t.n || t.until || t.lockouts) writeTries({});
  return true;
}
function triesState() { const t = readTries(); return { wrongSinceLast: t.n || 0, lockedUntil: t.until && t.until > Date.now() ? new Date(t.until).toISOString() : '', lockouts: t.lockouts || 0, lastWrong: t.last || '' }; }

// ---------- TIN rules (IRS formats) ----------
const EIN_PREFIX = [1, 2, 3, 4, 5, 6, 10, 11, 12, 13, 14, 15, 16, 20, 21, 22, 23, 24, 25, 26, 27].concat(range(30, 48), range(50, 68), range(71, 77), range(80, 88), range(90, 95), [98, 99]);
function range(a, b) { const o = []; for (let i = a; i <= b; i++) o.push(i); return o; }
/** { digits, warning } for a valid SSN / ITIN (type 'ssn' — an ITIN goes in the SSN box of a W-9) or EIN, or throws */
function cleanTin(type, raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/[‐-―−﹘﹣－]/g, '-');
  const d = s.replace(/[\s\-.]/g, '');
  if (!/^\d{9}$/.test(d)) throw fail('bad_tin', 'An SSN or EIN has 9 digits.');
  if (type === 'ein') {
    if (/^\d{3}-\d{2}-\d{4}$/.test(s)) throw fail('bad_tin', 'That is written like an SSN (123-45-6789). Check the W-9: is it an SSN or an EIN?');
    return { digits: d, warning: EIN_PREFIX.indexOf(+d.slice(0, 2)) < 0 ? 'The first two digits (' + d.slice(0, 2) + ') are not a prefix the IRS lists for EINs. Check it against the W-9.' : '' };
  }
  if (type !== 'ssn') throw fail('bad_tin_type', 'Is the number on the W-9 an SSN or an EIN?');
  if (/^\d{2}-\d{7}$/.test(s)) throw fail('bad_tin', 'That is written like an EIN (12-3456789). Check the W-9: is it an SSN or an EIN?');
  const area = +d.slice(0, 3), group = +d.slice(3, 5), serial = +d.slice(5);
  if (area >= 900) {   // an ITIN: 9XX with the middle digits 50–65, 70–88, 90–92 or 94–99
    if ((group >= 50 && group <= 65) || (group >= 70 && group <= 88) || (group >= 90 && group <= 92) || (group >= 94 && group <= 99)) return { digits: d, warning: '' };
    throw fail('bad_tin', 'That isn’t a valid SSN or ITIN. Check the W-9.');
  }
  if (area === 0 || area === 666 || group === 0 || serial === 0) throw fail('bad_tin', 'That isn’t a valid SSN. Check the W-9.');
  return { digits: d, warning: '' };
}
function format(type, d) { return type === 'ein' ? d.slice(0, 2) + '-' + d.slice(2) : d.slice(0, 3) + '-' + d.slice(3, 5) + '-' + d.slice(5); }

// ---------- W-9 copies ----------
const EXT = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic' };
function sniff(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf.slice(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf.slice(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (buf.slice(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|hevc|mif1|msf1)$/.test(buf.slice(8, 12).toString('latin1'))) return 'image/heic';
  return '';
}
function writeSealed(id, sealed) {
  fs.mkdirSync(W9_DIR, { recursive: true });
  const file = path.join(W9_DIR, id + '.json'), tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w'); try { fs.writeSync(fd, JSON.stringify(sealed)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
/** Encrypt and store a W-9 copy; returns its record { id, mime, size, name, k }. The file name is generic (a typed name could hold the SSN). */
function putFile(buf) {
  need();
  if (!buf || !buf.length) throw fail('empty', 'The file didn’t come through. Try again.');
  if (buf.length > MAX_FILE) throw fail('too_big', 'That file is too large (15 MB max).', 413);
  const mime = sniff(buf); if (!mime) throw fail('bad_type', 'Upload the W-9 as a PDF or a photo (JPG or PNG).');
  const id = 'w9_' + Date.now().toString(36) + crypto.randomBytes(6).toString('hex');
  const sealed = seal(buf, 'w9|' + id);
  writeSealed(id, sealed);
  return { id: id, mime: mime, size: buf.length, name: 'W-9.' + EXT[mime], k: sealed.k };
}
function readSealed(id) {
  if (!/^w9_[a-z0-9]+$/.test(String(id || ''))) throw fail('not_found', 'That W-9 copy isn’t on file.', 404);
  try { return JSON.parse(fs.readFileSync(path.join(W9_DIR, id + '.json'), 'utf8')); } catch (e) { throw fail('not_found', 'That W-9 copy isn’t on file (it may have been left out of a restored backup).', 404); }
}
function getFile(id) { return open(readSealed(id), 'w9|' + id); }
/** Seal a stored W-9 copy again with the current key (after a key change). Returns the new key id. */
function resealFile(id) { const buf = getFile(id), s = seal(buf, 'w9|' + id); writeSealed(id, s); return s.k; }

module.exports = { status, seal, open, readable, checkCode, triesState, cleanTin, format, putFile, getFile, resealFile, keyId, W9_DIR, MAX_FILE, TRIES_FILE };
