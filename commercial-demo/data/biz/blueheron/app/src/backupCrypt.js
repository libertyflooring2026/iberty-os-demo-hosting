'use strict';
/**
 * Encryption for off-site backups (AES-256-GCM), so the storage provider never sees customer data.
 * File layout: "LBK1" + 12-byte IV + ciphertext + 16-byte auth tag. The key is BACKUP_ENCRYPTION_KEY (64 hex characters),
 * kept only in Render's environment settings and in Marcus's password manager — without it a backup can't be opened.
 */
const crypto = require('crypto');
const { Transform } = require('stream');
const MAGIC = Buffer.from('LBK1');

function keyFrom(hex) { const k = Buffer.from(String(hex || ''), 'hex'); return k.length === 32 ? k : null; }

function encryptStream(key) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  let started = false;
  return new Transform({
    transform: function (chunk, enc, cb) { if (!started) { this.push(Buffer.concat([MAGIC, iv])); started = true; } cb(null, c.update(chunk)); },
    flush: function (cb) { if (!started) this.push(Buffer.concat([MAGIC, iv])); const f = c.final(); if (f.length) this.push(f); this.push(c.getAuthTag()); cb(); },
  });
}

/** Pipes `src` through decryption; the returned stream errors if the key is wrong or the file was altered. */
function decryptStream(src, key) {
  let head = Buffer.alloc(0), d = null, tail = Buffer.alloc(0);
  const t = new Transform({
    transform: function (chunk, enc, cb) {
      try {
        if (!d) {
          head = Buffer.concat([head, chunk]);
          if (head.length < 16) return cb();
          if (!head.slice(0, 4).equals(MAGIC)) return cb(new Error('not a Liberty OS encrypted backup'));
          d = crypto.createDecipheriv('aes-256-gcm', key, head.slice(4, 16));
          chunk = head.slice(16); head = null;
        }
        const all = Buffer.concat([tail, chunk]);
        const keep = Math.min(16, all.length);
        tail = all.slice(all.length - keep);
        cb(null, d.update(all.slice(0, all.length - keep)));
      } catch (e) { cb(e); }
    },
    flush: function (cb) {
      try { if (!d) return cb(new Error('backup file is too short')); d.setAuthTag(tail); const f = d.final(); if (f.length) this.push(f); cb(); }
      catch (e) { cb(new Error('the backup could not be decrypted — wrong key, or the file was changed')); }
    },
  });
  src.on('error', function (e) { t.destroy(e); });
  return src.pipe(t);
}

module.exports = { encryptStream: encryptStream, decryptStream: decryptStream, keyFrom: keyFrom };
