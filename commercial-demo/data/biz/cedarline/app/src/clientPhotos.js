'use strict';
/**
 * Client photos: pictures taken or added from a quote (a damaged subfloor, a threshold, a stain), kept in the client's folder.
 * A photo can also be put on the quote the customer receives, to point something out.
 *
 * Files:  <dir>/index.json   { photos: { "<clientId>": [ { id, name, caption, by, at, size } ] } }
 *         <dir>/files/<id>        the picture (JPEG, shrunk by the app before upload)
 *         <dir>/files/<id>.t      a small preview of it
 * The id is 24 random hex characters and is what the open /photo/<id> address uses (the same idea as a quote link:
 * the unguessable address is the key). Only a photo's id travels to the customer's page, and only for photos put on that quote.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./ai/store');

const DIR = process.env.CLIENT_PHOTOS_DIR || path.join(path.dirname(config.ai.dataDir), 'client_photos');
const INDEX = path.join(DIR, 'index.json');
const FILES = path.join(DIR, 'files');
const MAX_BYTES = 6 * 1024 * 1024, MAX_THUMB = 400 * 1024, MAX_PER_CLIENT = 80;
const ID_RE = /^[a-f0-9]{24}$/;

function str(v, max) { return (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function fail(code, friendly, status) { const e = new Error(code); e.bad = true; e.code = code; e.friendly = friendly; e.status = status || 400; return e; }
function load() { const d = store.readJSON(INDEX, null) || {}; return { photos: (d.photos && typeof d.photos === 'object') ? d.photos : {} }; }
function save(d) { try { fs.mkdirSync(FILES, { recursive: true }); } catch (e) { /* ignore */ } store.writeJSON(INDEX, d); }
function cid(v) { v = str(v, 80); if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(v)) throw fail('no_client', 'Open the client first.'); return v; }

/** What the picture really is, judged by its first bytes (never by what the file says it is). */
function sniff(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf.slice(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return '';
}
function fromDataUrl(s) {
  const m = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(s || ''));
  return m ? Buffer.from(m[1].replace(/\s+/g, ''), 'base64') : null;
}
function pub(p) { return { id: p.id, name: p.name, caption: p.caption || '', by: p.by || '', at: p.at, size: p.size || 0 }; }

function list(clientId) { const d = load(); return (d.photos[cid(clientId)] || []).map(pub).sort(function (a, b) { return a.at < b.at ? 1 : -1; }); }

/** Save a picture (data = data: URL of the full picture, thumb = data: URL of the preview). */
function add(clientId, meta, by) {
  meta = meta || {};
  const id0 = cid(clientId);
  const buf = fromDataUrl(meta.data);
  if (!buf || !buf.length) throw fail('empty', 'The photo didn’t come through. Try again.');
  if (buf.length > MAX_BYTES) throw fail('too_big', 'That photo is too large (6 MB max).', 413);
  const mime = sniff(buf);
  if (!mime) throw fail('bad_type', 'Add a photo (JPG or PNG).');
  let tb = fromDataUrl(meta.thumb); if (tb && (tb.length > MAX_THUMB || !sniff(tb))) tb = null;
  const d = load(); const arr = d.photos[id0] = d.photos[id0] || [];
  if (arr.length >= MAX_PER_CLIENT) throw fail('too_many', 'This client has the most photos allowed. Delete some first.');
  const id = crypto.randomBytes(12).toString('hex');
  try { fs.mkdirSync(FILES, { recursive: true }); } catch (e) { /* ignore */ }
  fs.writeFileSync(path.join(FILES, id), buf);
  if (tb) fs.writeFileSync(path.join(FILES, id + '.t'), tb);
  const rec = { id: id, name: str(meta.name, 120) || 'Photo', caption: str(meta.caption, 200), by: str(by, 60), at: new Date().toISOString(), size: buf.length, mime: mime };
  arr.push(rec); save(d);
  return pub(rec);
}
function setCaption(clientId, id, caption) {
  const d = load(); const p = (d.photos[cid(clientId)] || []).filter(function (x) { return x.id === str(id, 40); })[0];
  if (!p) return null; p.caption = str(caption, 200); save(d); return pub(p);
}
function remove(clientId, id) {
  const d = load(), c = cid(clientId); id = str(id, 40);
  const arr = d.photos[c] || [], keep = arr.filter(function (x) { return x.id !== id; });
  if (keep.length === arr.length) return false;
  d.photos[c] = keep; save(d);
  try { fs.unlinkSync(path.join(FILES, id)); } catch (e) { /* already gone */ }
  try { fs.unlinkSync(path.join(FILES, id + '.t')); } catch (e) { /* none */ }
  return true;
}
/** Delete every photo of a client (a quick quote that was thrown away). */
function purge(clientId) {
  const d = load(), c = cid(clientId), arr = d.photos[c] || [];
  arr.forEach(function (p) { try { fs.unlinkSync(path.join(FILES, p.id)); } catch (e) { /* gone */ } try { fs.unlinkSync(path.join(FILES, p.id + '.t')); } catch (e) { /* none */ } });
  delete d.photos[c]; save(d); return arr.length;
}
/** A quick quote's client is replaced by the real one: its photos go along. */
function move(fromId, toId) {
  const d = load(), a = cid(fromId), b = cid(toId); if (a === b) return 0;
  const src = d.photos[a] || []; if (!src.length) return 0;
  d.photos[b] = (d.photos[b] || []).concat(src); delete d.photos[a]; save(d); return src.length;
}
/** The bytes for the open /photo/<id> address. { buffer, mime } or null. thumb = the small preview when there is one. */
function open(id, thumb) {
  id = String(id || ''); if (!ID_RE.test(id)) return null;
  let mime = 'image/jpeg', file = path.join(FILES, id);
  if (thumb && fs.existsSync(file + '.t')) file += '.t';
  else {
    const d = load(); let rec = null;
    Object.keys(d.photos).forEach(function (k) { (d.photos[k] || []).forEach(function (p) { if (p.id === id) rec = p; }); });
    if (rec && rec.mime) mime = rec.mime;
  }
  try { return { buffer: fs.readFileSync(file), mime: file.slice(-2) === '.t' ? 'image/jpeg' : mime }; } catch (e) { return null; }
}
/** Photo ids that exist for this client (to drop stale ones from a quote). */
function existing(clientId, ids) {
  let have = {}; try { (load().photos[cid(clientId)] || []).forEach(function (p) { have[p.id] = p; }); } catch (e) { have = {}; }
  return (Array.isArray(ids) ? ids : []).filter(function (i) { return have[i]; });
}

/** Is there a picture saved under this id? (a quote drops photos that were deleted since) */
function exists(id) { id = String(id || ''); return ID_RE.test(id) && fs.existsSync(path.join(FILES, id)); }

module.exports = { purge, exists, list, add, setCaption, remove, move, open, existing, sniff, ID_RE, DIR };
