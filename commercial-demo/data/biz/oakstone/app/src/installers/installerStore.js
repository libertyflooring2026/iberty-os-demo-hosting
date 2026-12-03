'use strict';
/**
 * Installers — the contractors who do our installs. Shared by the whole team.
 *
 *   <data root>/installers/installers.json   { installers: [ record ] }
 *   <data root>/installers/files/<docId>      uploaded documents (insurance certificates, licenses, ...)
 *
 *   record = { id, name, company, phone, phone2, email, address, trades:[], notes, active,
 *              docs:[ { id, type, fileName, mime, size, expires:'YYYY-MM-DD'|'', uploadedAt, uploadedBy } ],
 *              createdAt, updatedAt, createdBy, updatedBy }
 *
 * The installer's NAME is what calendar events use (event.crewId), and what their calendar link
 * and booked days are keyed by, so a rename is carried through to all three (see rename()).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const store = require('../ai/store');
const { formatPhone } = require('../util/phone');

const DIR = process.env.INSTALLERS_DIR || path.join(path.dirname(config.ai.dataDir), 'installers');
const FILE = path.join(DIR, 'installers.json');
const FILES = path.join(DIR, 'files');
const TZ = process.env.CALENDAR_TZ || 'America/New_York';
const DEFAULT_NAMES = [];   // demo: each business has its own crews (installers.json)   // the app's original built-in crew list
const TRADES = ['Carpet', 'LVP / LVT', 'Laminate', 'Hardwood', 'Tile', 'Refinishing', 'Rugs & Runners', 'Paint'];
const DOC_TYPES = {
  insurance: { label: 'Liability insurance certificate', expires: true },
  workers_comp: { label: 'Workers’ comp certificate', expires: true },
  license: { label: 'License', expires: true },
  agreement: { label: 'Subcontractor agreement', expires: false },
  other: { label: 'Other document', expires: false },
};
const MIME_EXT = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic' };
const MAX_FILE = 15 * 1024 * 1024, MAX_DOCS = 40, SOON_DAYS = 30;

function str(v, max) { return (v == null ? '' : String(v)).trim().slice(0, max || 200); }
function slug(n) { return str(n).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); }
function fail(code, friendly, status) { const e = new Error(code); e.bad = true; e.code = code; e.friendly = friendly; e.status = status || 400; return e; }
function newId(p) { return p + '_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex'); }
function nowISO() { return new Date().toISOString(); }
function todayKey() { try { return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()); } catch (e) { return new Date().toISOString().slice(0, 10); } }
function addDays(k, n) { const t = Date.parse(k + 'T12:00:00Z') + n * 864e5; return new Date(t).toISOString().slice(0, 10); }
function dateOrEmpty(v) { v = str(v, 10); return /^\d{4}-\d{2}-\d{2}$/.test(v) && isFinite(Date.parse(v + 'T12:00:00Z')) ? v : ''; }

function ensureDirs() { try { fs.mkdirSync(FILES, { recursive: true }); } catch (e) { /* ignore */ } }
function load() {
  let d = store.readJSON(FILE, null);
  if (!d || !Array.isArray(d.installers)) {
    d = { installers: [] };
    if (!fs.existsSync(FILE)) {   // first run: start with the crew the app already knew about
      const at = nowISO();
      d.installers = DEFAULT_NAMES.map(function (n) { return blank(n, at, ''); });
      ensureDirs(); store.writeJSON(FILE, d);
    }
  }
  return d;
}
function save(d) { ensureDirs(); store.writeJSON(FILE, d); }
function blank(name, at, by) {
  return { id: newId('ins'), name: name, company: '', phone: '', phone2: '', email: '', address: '', trades: [], notes: '', active: true, docs: [], createdAt: at, updatedAt: at, createdBy: by || '', updatedBy: by || '' };
}
function find(d, id) { id = str(id, 80); for (let i = 0; i < d.installers.length; i++) if (d.installers[i].id === id) return d.installers[i]; return null; }
function byName(d, name, exceptId) { const s = slug(name); return d.installers.filter(function (x) { return slug(x.name) === s && x.id !== exceptId; })[0] || null; }

// ---------- expiry status ----------
function docStatus(doc, today) {
  if (!DOC_TYPES[doc.type] || !DOC_TYPES[doc.type].expires) return 'none';
  if (!doc.expires) return 'nodate';
  if (doc.expires < today) return 'expired';
  if (doc.expires <= addDays(today, SOON_DAYS)) return 'expiring';
  return 'ok';
}
/** Insurance standing = the liability certificate that runs the longest. */
function insurance(rec, today) {
  const certs = (rec.docs || []).filter(function (x) { return x.type === 'insurance'; });
  if (!certs.length) return { status: 'missing', expires: '' };
  const dated = certs.filter(function (x) { return x.expires; }).sort(function (a, b) { return a.expires < b.expires ? 1 : -1; });
  if (!dated.length) return { status: 'nodate', expires: '' };
  return { status: docStatus(dated[0], today), expires: dated[0].expires };
}
function pub(rec) {
  const today = todayKey();
  const docs = (rec.docs || []).map(function (x) {
    return { id: x.id, type: x.type, typeLabel: (DOC_TYPES[x.type] || DOC_TYPES.other).label, fileName: x.fileName, mime: x.mime, size: x.size, expires: x.expires || '', status: docStatus(x, today), uploadedAt: x.uploadedAt, uploadedBy: x.uploadedBy || '' };
  }).sort(function (a, b) { return a.uploadedAt < b.uploadedAt ? 1 : -1; });
  const ins = insurance(rec, today);
  const problems = docs.filter(function (x) { return x.status === 'expired' || x.status === 'expiring'; }).length;
  return { id: rec.id, name: rec.name, company: rec.company || '', phone: rec.phone || '', phone2: rec.phone2 || '', email: rec.email || '', address: rec.address || '', trades: rec.trades || [], notes: rec.notes || '',
    active: rec.active !== false, docs: docs, insurance: ins, docProblems: problems, createdAt: rec.createdAt, updatedAt: rec.updatedAt, updatedBy: rec.updatedBy || '' };
}

// ---------- reading ----------
function list() {
  return load().installers.map(pub).sort(function (a, b) {
    if (a.active !== b.active) return a.active ? -1 : 1;
    return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1;
  });
}
function get(id) { const r = find(load(), id); return r ? pub(r) : null; }
function activeNames() { return list().filter(function (x) { return x.active; }).map(function (x) { return x.name; }); }
/** For the calendar: insurance standing on a given day (YYYY-MM-DD), looked up by name. */
function insuranceOn(name, dayKey) {
  const r = byName(load(), name); if (!r) return null;
  const certs = (r.docs || []).filter(function (x) { return x.type === 'insurance' && x.expires; });
  if (!certs.length) return { status: (r.docs || []).some(function (x) { return x.type === 'insurance'; }) ? 'nodate' : 'missing' };
  const last = certs.map(function (x) { return x.expires; }).sort().pop();
  return { status: last < dayKey ? 'expired' : 'ok', expires: last };
}

// ---------- changing ----------
function clean(body, rec) {
  const out = {};
  if (body.name !== undefined) {
    const n = str(body.name, 60).replace(/\s+/g, ' ');
    if (!n) throw fail('name_required', 'Enter the installer’s name.');
    if (!slug(n)) throw fail('bad_name', 'Use letters or numbers in the name.');
    out.name = n;
  }
  ['company', 'phone', 'phone2', 'email', 'address'].forEach(function (k) { if (body[k] !== undefined) out[k] = str(body[k], k === 'address' ? 300 : 120); });
  ['phone', 'phone2'].forEach(function (k) { if (out[k]) out[k] = formatPhone(out[k]).slice(0, 60); });
  if (body.notes !== undefined) out.notes = str(body.notes, 4000);
  if (out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) throw fail('bad_email', 'That email address doesn’t look right.');
  if (body.trades !== undefined) out.trades = (Array.isArray(body.trades) ? body.trades : []).map(function (t) { return str(t, 40); }).filter(function (t) { return TRADES.indexOf(t) >= 0; });
  if (body.active !== undefined) out.active = !!body.active;
  return out;
}
function create(body, by) {
  const d = load(); const f = clean(Object.assign({ name: '' }, body || {}));
  if (byName(d, f.name)) throw fail('duplicate', 'There’s already an installer called ' + byName(d, f.name).name + '.');
  const rec = Object.assign(blank(f.name, nowISO(), by), f);
  d.installers.push(rec); save(d);
  return pub(rec);
}
/** Returns { installer, renamedFrom } so the caller can carry a new name through to the calendar. */
function update(id, body, by) {
  const d = load(); const rec = find(d, id); if (!rec) return null;
  const f = clean(body || {}, rec);
  let renamedFrom = '';
  if (f.name && f.name !== rec.name) {
    if (byName(d, f.name, rec.id)) throw fail('duplicate', 'There’s already an installer called ' + byName(d, f.name, rec.id).name + '.');
    if (slug(f.name) !== slug(rec.name)) renamedFrom = rec.name;
  }
  Object.assign(rec, f, { updatedAt: nowISO(), updatedBy: by || '' });
  save(d);
  return { installer: pub(rec), renamedFrom: renamedFrom };
}
function remove(id) {
  const d = load(); const rec = find(d, id); if (!rec) return null;
  (rec.docs || []).forEach(function (x) { try { fs.unlinkSync(path.join(FILES, x.id)); } catch (e) { /* already gone */ } });
  d.installers = d.installers.filter(function (x) { return x.id !== rec.id; });
  save(d);
  return rec.name;
}

// ---------- documents ----------
function sniff(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf.slice(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf[0] === 0x89 && buf.slice(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.slice(4, 8).toString('latin1') === 'ftyp' && /^(heic|heix|hevc|mif1|msf1)$/.test(buf.slice(8, 12).toString('latin1'))) return 'image/heic';
  return '';
}
function safeName(n, mime) {
  let s = str(n, 120).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const ext = MIME_EXT[mime];
  if (!s) s = 'document';
  if (!new RegExp('\\.' + ext + '$', 'i').test(s) && !(ext === 'jpg' && /\.jpe?g$/i.test(s))) s = s.replace(/\.[a-z0-9]{1,5}$/i, '') + '.' + ext;
  return s;
}
function addDoc(id, buf, meta, by) {
  meta = meta || {};
  if (!buf || !buf.length) throw fail('empty', 'The file didn’t come through. Try again.');
  if (buf.length > MAX_FILE) throw fail('too_big', 'That file is too large (15 MB max).', 413);
  const mime = sniff(buf);
  if (!mime) throw fail('bad_type', 'Upload a PDF or a photo (JPG or PNG).');
  const type = DOC_TYPES[meta.type] ? meta.type : 'other';
  const d = load(); const rec = find(d, id); if (!rec) return null;
  rec.docs = rec.docs || [];
  if (rec.docs.length >= MAX_DOCS) throw fail('too_many', 'This installer has the most documents allowed. Remove an old one first.');
  const doc = { id: newId('doc'), type: type, fileName: safeName(meta.name, mime), mime: mime, size: buf.length, expires: DOC_TYPES[type].expires ? dateOrEmpty(meta.expires) : '', uploadedAt: nowISO(), uploadedBy: by || '' };
  ensureDirs();
  const tmp = path.join(FILES, doc.id + '.tmp');
  fs.writeFileSync(tmp, buf); fs.renameSync(tmp, path.join(FILES, doc.id));
  rec.docs.push(doc); rec.updatedAt = nowISO(); rec.updatedBy = by || '';
  save(d);
  return pub(rec);
}
function updateDoc(id, docId, meta, by) {
  const d = load(); const rec = find(d, id); if (!rec) return null;
  const doc = (rec.docs || []).filter(function (x) { return x.id === str(docId, 80); })[0]; if (!doc) return null;
  if (meta.type !== undefined && DOC_TYPES[meta.type]) doc.type = meta.type;
  if (meta.expires !== undefined) doc.expires = dateOrEmpty(meta.expires);
  if (!DOC_TYPES[doc.type].expires) doc.expires = '';
  rec.updatedAt = nowISO(); rec.updatedBy = by || '';
  save(d);
  return pub(rec);
}
function removeDoc(id, docId) {
  const d = load(); const rec = find(d, id); if (!rec) return null;
  const before = (rec.docs || []).length;
  rec.docs = (rec.docs || []).filter(function (x) { return x.id !== str(docId, 80); });
  if (rec.docs.length === before) return null;
  try { fs.unlinkSync(path.join(FILES, str(docId, 80))); } catch (e) { /* already gone */ }
  rec.updatedAt = nowISO(); save(d);
  return pub(rec);
}

// Short-lived links for opening a document in a new tab (the access code never goes in a URL).
const links = {};
const LINK_MS = 10 * 60e3;
function docLink(id, docId) {
  const r = find(load(), id); if (!r) return null;
  const doc = (r.docs || []).filter(function (x) { return x.id === str(docId, 80); })[0]; if (!doc) return null;
  const now = Date.now();
  Object.keys(links).forEach(function (k) { if (links[k].exp < now) delete links[k]; });
  const tok = crypto.randomBytes(16).toString('hex');
  links[tok] = { id: r.id, docId: doc.id, exp: now + LINK_MS };
  return '/files/installer/' + tok + '/' + encodeURIComponent(doc.fileName);
}
/** Resolve a link token -> { buffer, mime, fileName } or null. */
function openLink(tok) {
  const l = links[str(tok, 64).toLowerCase()];
  if (!l || l.exp < Date.now()) return null;
  const r = find(load(), l.id); if (!r) return null;
  const doc = (r.docs || []).filter(function (x) { return x.id === l.docId; })[0]; if (!doc) return null;
  let buf; try { buf = fs.readFileSync(path.join(FILES, doc.id)); } catch (e) { return null; }
  return { buffer: buf, mime: doc.mime, fileName: doc.fileName };
}

module.exports = { list, get, create, update, remove, addDoc, updateDoc, removeDoc, docLink, openLink, activeNames, insuranceOn, slug,
  TRADES, DOC_TYPES, MAX_FILE, _file: FILE, _dir: DIR };
