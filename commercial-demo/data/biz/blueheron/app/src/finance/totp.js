'use strict';
/**
 * Time-based one-time codes (RFC 6238, the 6-digit codes from Google Authenticator, Microsoft
 * Authenticator, 1Password, iPhone Passwords …). SHA-1, 30-second steps, 6 digits — the defaults
 * every authenticator app supports. No dependency.
 */
const crypto = require('crypto');

const ALPH = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i]; bits += 8;
    while (bits >= 5) { out += ALPH[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPH[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(s) {
  const clean = String(s).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0, value = 0; const out = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = ALPH.indexOf(clean[i]); if (idx < 0) throw new Error('bad base32');
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

function newSecret() { return base32Encode(crypto.randomBytes(20)); }

function hotp(secretB32, counter) {
  const key = base32Decode(secretB32);
  const msg = Buffer.alloc(8);
  msg.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  msg.writeUInt32BE(counter >>> 0, 4);
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1000000).padStart(6, '0');
}

function stepAt(ms) { return Math.floor((ms == null ? Date.now() : ms) / 30000); }
function codeAt(secretB32, ms) { return hotp(secretB32, stepAt(ms)); }

/**
 * Check a code, allowing one step of clock drift either way. A step at or before `lastStep` is refused
 * (a code can be used only once). Returns the matched step, or -1.
 */
function verify(secretB32, code, lastStep, ms) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return -1;
  const now = stepAt(ms);
  for (let d = -1; d <= 1; d++) {
    const step = now + d;
    if (lastStep != null && step <= lastStep) continue;
    const want = hotp(secretB32, step);
    if (crypto.timingSafeEqual(Buffer.from(want), Buffer.from(c))) return step;
  }
  return -1;
}

function uri(secretB32, account, issuer) {
  issuer = issuer || 'Liberty OS Finance';
  return 'otpauth://totp/' + encodeURIComponent(issuer) + ':' + encodeURIComponent(account || 'Marcus') +
    '?secret=' + secretB32 + '&issuer=' + encodeURIComponent(issuer) + '&algorithm=SHA1&digits=6&period=30';
}

module.exports = { newSecret: newSecret, hotp: hotp, codeAt: codeAt, verify: verify, uri: uri, stepAt: stepAt, base32Encode: base32Encode, base32Decode: base32Decode };
