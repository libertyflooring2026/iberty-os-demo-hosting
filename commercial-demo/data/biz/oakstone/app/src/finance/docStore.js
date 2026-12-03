'use strict';
/**
 * Original financial documents (statements, exports, receipts, invoices, loan statements).
 *
 *  - Every original is kept exactly as uploaded, encrypted (fincrypt) under <finance>/docs/<xx>/<id>.lfe.
 *  - Its SHA-256 fingerprint (of the ORIGINAL bytes) is unique: uploading the same file again returns the
 *    existing document and never creates a second import.
 *  - "Saved" is reported only after the encrypted file is flushed to disk (fsync), renamed into place,
 *    the folder is flushed, and the database row is committed.
 *  - Downloads go only through the guarded finance API (no public URL exists for these files).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');
const fincrypt = require('./fincrypt');

const MAX_BYTES = 40 * 1024 * 1024;
const KINDS = ['statement', 'receipt', 'vendor_invoice', 'credit_memo', 'loan_statement', 'other'];

function fail(code, message, status) { const e = new Error(message || code); e.code = code; e.status = status || 400; e.friendly = message; return e; }
function docsDir() { return path.join(db.dataDir(), 'docs'); }

/**
 * What kind of file is this, judged by its CONTENT (the name is only a hint).
 * Returns { format, mime, supported, reason }.
 */
function detect(buf, name) {
  const head = buf.subarray(0, 2048).toString('latin1');
  const ext = String(name || '').toLowerCase().split('.').pop();
  if (head.indexOf('%PDF-') >= 0 && head.indexOf('%PDF-') < 1024) return { format: 'pdf', mime: 'application/pdf', supported: true };
  if (/OFXHEADER\s*:|<OFX>|<\?OFX/i.test(head)) return { format: 'ofx', mime: 'application/x-ofx', supported: true };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { format: 'jpeg', mime: 'image/jpeg', supported: true };
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { format: 'png', mime: 'image/png', supported: true };
  if (head.slice(4, 12) === 'ftypheic' || head.slice(4, 12) === 'ftypheix' || head.slice(4, 12) === 'ftypmif1') return { format: 'heic', mime: 'image/heic', supported: true };
  if (buf[0] === 0x50 && buf[1] === 0x4b) return { format: 'zip', mime: 'application/zip', supported: false, reason: ext === 'xlsx' || ext === 'xls' ? 'Excel files are not read yet. In Excel use File → Save As → CSV, then upload the CSV.' : 'Zip/Office files are not supported. Upload the PDF, CSV or OFX/QFX file itself.' };
  if (buf[0] === 0xd0 && buf[1] === 0xcf) return { format: 'ole', mime: 'application/octet-stream', supported: false, reason: 'Old Excel/Word files are not supported. Save as CSV or PDF and upload that.' };
  // Text: CSV / TSV
  const sample = buf.subarray(0, 65536);
  let nonText = 0; for (let i = 0; i < sample.length; i++) { const c = sample[i]; if (c === 0 || (c < 9) || (c > 13 && c < 32)) nonText++; }
  if (sample.length && nonText / sample.length < 0.001) {
    const txt = sample.toString('utf8');
    const lines = txt.split(/\r?\n/).filter(function (l) { return l.trim(); }).slice(0, 20);
    const delim = [',', '\t', ';', '|'].map(function (d) { return { d: d, n: lines.filter(function (l) { return l.split(d).length >= 3; }).length }; }).sort(function (a, b) { return b.n - a.n; })[0];
    if (lines.length >= 2 && delim.n >= Math.min(3, lines.length)) return { format: 'csv', mime: 'text/csv', supported: true };
    return { format: 'text', mime: 'text/plain', supported: false, reason: 'This text file does not look like a CSV export (no columns found).' };
  }
  return { format: 'unknown', mime: 'application/octet-stream', supported: false, reason: 'This file type is not supported. Upload PDF, CSV, OFX/QFX/QBO, or a photo (JPEG/PNG/HEIC).' };
}

/** Free space on the finance disk. Uploads are refused (nothing written) when they would leave less than the reserve. */
function minFreeBytes() { const v = Number(process.env.FIN_MIN_FREE_MB); return (isFinite(v) && v >= 0 ? v : 300) * 1048576; }
function diskSpace() {
  try { const dir = db.dataDir(); fs.mkdirSync(dir, { recursive: true }); const st = fs.statfsSync(dir); const free = st.bavail * st.bsize, total = st.blocks * st.bsize;
    return { freeBytes: free, totalBytes: total, reserveBytes: minFreeBytes(), low: free < minFreeBytes() * 2, critical: free < minFreeBytes() }; }
  catch (e) { return null; }
}
function checkSpace(incoming) {
  const s = diskSpace();
  if (s && s.freeBytes - incoming * 2 < s.reserveBytes) throw fail('disk_full', 'The server\u2019s data disk is almost full (' + Math.floor(s.freeBytes / 1048576) + ' MB free). Nothing was saved. Increase the Render disk size, then upload again.', 507);
}

function fsyncDir(dir) { try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch (e) { /* not supported on every platform */ } }

function writeDurably(file, buf) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd, buf, 0, buf.length, 0); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  fsyncDir(path.dirname(file));
}

/**
 * Store an uploaded original. Returns { document, duplicate } — duplicate=true when the same bytes
 * were uploaded before (nothing new is stored; the upload is counted on the existing document).
 */
function save(buf, meta, actor) {
  meta = meta || {};
  if (!Buffer.isBuffer(buf) || !buf.length) throw fail('empty', 'The file was empty or did not arrive. Try again.');
  if (buf.length > MAX_BYTES) throw fail('too_large', 'That file is larger than 40 MB.', 413);
  const kind = KINDS.indexOf(meta.kind) >= 0 ? meta.kind : 'statement';
  const det = detect(buf, meta.name);
  if (!det.supported) throw fail('unsupported', det.reason, 415);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (!db.one('SELECT id FROM documents WHERE sha256 = ?', [sha])) checkSpace(buf.length);
  const existing = db.one('SELECT * FROM documents WHERE sha256 = ?', [sha]);
  if (existing) {
    db.run('UPDATE documents SET upload_count = upload_count + 1, last_uploaded_at = ? WHERE id = ?', [db.nowISO(), existing.id]);
    return { document: pub(db.one('SELECT * FROM documents WHERE id = ?', [existing.id])), duplicate: true };
  }
  if (meta.accountId && !db.one('SELECT id FROM accounts WHERE id = ?', [meta.accountId])) throw fail('bad_account', 'That account was not found.');
  const id = db.id('doc');
  const rel = path.join(id.slice(4, 6).replace(/[^A-Za-z0-9]/g, '_'), id + '.lfe');
  const file = path.join(docsDir(), rel);
  const enc = fincrypt.encrypt(buf, id);
  writeDurably(file, enc);
  try {
    const ts = db.nowISO();
    db.run('INSERT INTO documents (id, sha256, kind, original_name, mime, detected_format, size_bytes, storage_path, key_id, account_id, uploaded_at, uploaded_by, status, status_detail, upload_count, last_uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)',
      [id, sha, kind, String(meta.name || '').slice(0, 200) || null, det.mime, det.format, buf.length, rel.split(path.sep).join('/'), fincrypt.keyId(), meta.accountId || null, ts, String(actor || ''), 'stored', null, ts]);
  } catch (e) {
    try { fs.rmSync(file, { force: true }); } catch (x) { /* ignore */ }
    if (/UNIQUE/.test(e.message)) { const again = db.one('SELECT * FROM documents WHERE sha256 = ?', [sha]); if (again) return { document: pub(again), duplicate: true }; }
    throw e;
  }
  return { document: pub(db.one('SELECT * FROM documents WHERE id = ?', [id])), duplicate: false };
}

/** The original bytes (decrypted) and their fingerprint check. */
function read(id) {
  const d = db.one('SELECT * FROM documents WHERE id = ?', [id]);
  if (!d) throw fail('not_found', 'Document not found.', 404);
  const blob = fs.readFileSync(path.join(docsDir(), d.storage_path));
  const buf = fincrypt.decrypt(blob, d.id);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (sha !== d.sha256) throw fail('integrity', 'The stored document does not match its fingerprint.', 500);
  return { doc: d, buffer: buf };
}

function pub(d) {
  if (!d) return null;
  return { id: d.id, kind: d.kind, name: d.original_name, format: d.detected_format, mime: d.mime, sizeBytes: d.size_bytes, sha256: d.sha256, accountId: d.account_id,
    uploadedAt: d.uploaded_at, uploadedBy: d.uploaded_by, status: d.status, statusDetail: d.status_detail, uploadCount: d.upload_count, lastUploadedAt: d.last_uploaded_at };
}

function list(filter) {
  filter = filter || {};
  const where = [], p = [];
  if (filter.kind) { where.push('kind = ?'); p.push(filter.kind); }
  if (filter.accountId) { where.push('account_id = ?'); p.push(filter.accountId); }
  if (filter.q) { where.push('(original_name LIKE ? OR sha256 = ?)'); p.push('%' + String(filter.q).replace(/[%_]/g, '') + '%', String(filter.q)); }
  return db.all('SELECT * FROM documents' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY uploaded_at DESC LIMIT ?', p.concat([Math.min(Number(filter.limit) || 200, 1000)])).map(pub);
}

/** Check every stored original can be decrypted and still matches its fingerprint (used by tests and the restore check). */
function verifyAll() {
  const out = { checked: 0, ok: 0, problems: [] };
  db.all('SELECT id FROM documents').forEach(function (r) {
    out.checked++;
    try { read(r.id); out.ok++; } catch (e) { out.problems.push({ id: r.id, problem: e.code || e.message }); }
  });
  return out;
}

/**
 * Original files on disk that the database does not reference (e.g. after rolling the database back to a
 * pre-migration copy, files uploaded later remain). They are reported, never deleted automatically.
 */
function orphans() {
  const known = new Set(db.all('SELECT storage_path FROM documents').map(function (r) { return r.storage_path; }));
  const out = []; const root = docsDir();
  (function walk(dir) {
    let names = []; try { names = fs.readdirSync(dir); } catch (e) { return; }
    names.forEach(function (n) { const p = path.join(dir, n); const st = fs.statSync(p); if (st.isDirectory()) walk(p); else if (/\.lfe$/.test(n)) { const rel = path.relative(root, p).split(path.sep).join('/'); if (!known.has(rel)) out.push(rel); } });
  })(root);
  return out;
}

module.exports = { orphans: orphans, diskSpace: diskSpace, save: save, read: read, list: list, pub: pub, detect: detect, verifyAll: verifyAll, docsDir: docsDir, KINDS: KINDS, MAX_BYTES: MAX_BYTES };
