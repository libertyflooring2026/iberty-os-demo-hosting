'use strict';
/**
 * Encryption for financial secrets and original documents: AES-256-GCM with a key that lives ONLY in
 * the server environment (FIN_DATA_KEY — set it in Render, never in git, never in chat). The key is
 * managed separately from the backup key, so a stolen backup alone does not reveal statements, receipts,
 * the authenticator secret or (later) QuickBooks tokens.
 *
 * Format: "LFE1" | key id (4 bytes) | iv (12) | tag (16) | ciphertext. The `context` string (e.g. the
 * document id) is bound as associated data, so a file cannot be swapped for another one unnoticed.
 *
 * FIN_DATA_KEY: 32 random bytes as 64 hex characters or base64. Losing it makes the encrypted originals
 * unreadable — keep a copy somewhere safe outside Render (see FINANCE.md → "Keys").
 */
const crypto = require('crypto');

const MAGIC = Buffer.from('LFE1');

function fail(code, message, status) { const e = new Error(message || code); e.code = code; e.status = status || 500; return e; }

function parseKey(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  let b = null;
  if (/^[0-9a-f]{64}$/i.test(s)) b = Buffer.from(s, 'hex');
  else { try { b = Buffer.from(s, 'base64'); } catch (e) { b = null; } }
  return b && b.length === 32 ? b : null;
}

function key() {
  const k = parseKey(process.env.FIN_DATA_KEY);
  if (!k) throw fail('key_missing', 'Financial encryption key (FIN_DATA_KEY) is not set or not valid on the server.', 503);
  return k;
}
function keyIdOf(k) { return crypto.createHash('sha256').update(k).digest().subarray(0, 4); }
function keyId() { return keyIdOf(key()).toString('hex'); }
function configured() { return !!parseKey(process.env.FIN_DATA_KEY); }

function encrypt(plain, context) {
  const k = key();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  c.setAAD(Buffer.from('liberty-finance:' + String(context || '')));
  const body = Buffer.concat([c.update(Buffer.isBuffer(plain) ? plain : Buffer.from(String(plain), 'utf8')), c.final()]);
  return Buffer.concat([MAGIC, keyIdOf(k), iv, c.getAuthTag(), body]);
}

function decrypt(blob, context) {
  if (!Buffer.isBuffer(blob) || blob.length < 36 || !blob.subarray(0, 4).equals(MAGIC)) throw fail('bad_ciphertext', 'Encrypted file is damaged or not a Oak & Stone finance file.');
  const k = key();
  if (!blob.subarray(4, 8).equals(keyIdOf(k))) throw fail('wrong_key', 'This file was encrypted with a different FIN_DATA_KEY.');
  const d = crypto.createDecipheriv('aes-256-gcm', k, blob.subarray(8, 20));
  d.setAAD(Buffer.from('liberty-finance:' + String(context || '')));
  d.setAuthTag(blob.subarray(20, 36));
  try { return Buffer.concat([d.update(blob.subarray(36)), d.final()]); }
  catch (e) { throw fail('tampered', 'Encrypted file failed its integrity check.'); }
}

/** Small secrets stored in the database (base64 text). */
function sealText(text, context) { return encrypt(Buffer.from(String(text), 'utf8'), context).toString('base64'); }
function openText(b64, context) { return decrypt(Buffer.from(String(b64), 'base64'), context).toString('utf8'); }

/**
 * A keyed one-way fingerprint (HMAC-SHA256 with a sub-key derived from FIN_DATA_KEY). Used for full account
 * identifiers and recovery codes: equal inputs give equal fingerprints, but the input cannot be recovered or
 * brute-forced from the database without the key.
 */
function fingerprint(purpose, value) {
  const sub = crypto.createHmac('sha256', key()).update('liberty-finance-fingerprint:' + purpose).digest();
  return crypto.createHmac('sha256', sub).update(String(value)).digest('hex');
}

module.exports = { fingerprint: fingerprint, encrypt: encrypt, decrypt: decrypt, sealText: sealText, openText: openText, keyId: keyId, configured: configured, parseKey: parseKey };
