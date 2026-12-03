'use strict';
/**
 * The manufacturer's invoice (PDF or photo) attached to a vendor bill on a PO. Kept private: unlike client photos there is no
 * open address — a file is only given to a signed-in team member (it shows our cost). Files are never erased; taking one off a
 * bill only unlinks it there (the bill's history says so).
 *
 *   <dir>/index.json   { files: { <id>: { id, name, mime, size, by, at, sha256 } } }
 *   <dir>/files/<id>   the file
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./ai/store');

const DIR = process.env.BILL_FILES_DIR || path.join(path.dirname(config.ai.dataDir), 'vendor_bill_files');
const INDEX = path.join(DIR, 'index.json');
const FILES = path.join(DIR, 'files');
const MAX_BYTES = 10 * 1024 * 1024;   // sent as base64 in a JSON body, which the server caps at 16 MB
const ID_RE = /^bf_[a-f0-9]{20}$/;

function str(v, max) { return (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function fail(code, msg, status) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = status || 400; return e; }
function load() { const d = store.readJSON(INDEX, null) || {}; return { files: (d.files && typeof d.files === 'object') ? d.files : {} }; }
/** What the file really is, by its first bytes (never by its name). */
function sniff(buf) {
  if (!buf || buf.length < 8) return '';
  if (buf.slice(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf.slice(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (buf.length >= 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return '';
}
/** Keep a file. data: a data: URL or plain base64. Returns its record. */
function add(me, data, name) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  const m = /^data:[a-z0-9.+\/-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(data || '')) || /^([A-Za-z0-9+/=\s]+)$/.exec(String(data || ''));
  if (!m) throw fail('bad_file', 'Add the invoice as a PDF or a photo.');
  const buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
  if (buf.length > MAX_BYTES) throw fail('too_large', 'That file is over 10 MB. Use a smaller photo or the PDF the vendor emailed.');
  const mime = sniff(buf); if (!mime) throw fail('bad_type', 'Add the invoice as a PDF, JPG or PNG.');
  // a cap per person per day, so the disk can't be filled by uploads that never end up on a bill
  const d0 = load(), since = Date.now() - 86400000, mine = Object.keys(d0.files).filter(function (k) { const f = d0.files[k]; return f.by === (me.name || '') && Date.parse(f.at) > since; }).length;
  if (mine >= 300) throw fail('too_many', 'Too many invoice files added today. Try again tomorrow, or ask Marcus.', 429);
  const id = 'bf_' + crypto.randomBytes(10).toString('hex');
  fs.mkdirSync(FILES, { recursive: true });
  fs.writeFileSync(path.join(FILES, id), buf);
  const d = load();
  d.files[id] = { id: id, name: str(name, 120) || (mime === 'application/pdf' ? 'Invoice.pdf' : 'Invoice photo'), mime: mime, size: buf.length, by: me.name || '', at: new Date().toISOString(), sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  store.writeJSON(INDEX, d);
  return d.files[id];
}
function meta(id) { return ID_RE.test(String(id || '')) ? (load().files[id] || null) : null; }
/** { buffer, mime, name } for a signed-in team member, or null. */
function read(id) {
  const m = meta(id); if (!m) return null;
  try { return { buffer: fs.readFileSync(path.join(FILES, m.id)), mime: m.mime, name: m.name }; } catch (e) { return null; }
}

module.exports = { add, meta, read, ID_RE, DIR };
