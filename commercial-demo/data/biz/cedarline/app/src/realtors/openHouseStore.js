'use strict';
/**
 * Open house visits — a shared team log of the open houses we stop by.
 * Not tied to a Realtor (the host is often not the listing agent): just the
 * Zillow link (or an address), who stopped by, when, and an optional note.
 *
 *   visit { id, link, address, note, people[], photoKey, createdAt, createdBy }
 *   person { realtorId|null, name, agency, phone, email, cardPhotoId|null }   (a realtor we met there, from a business card or typed in)
 *
 * Business-card pictures are kept by the client photo store under `photoKey` ("openhouse_<random>").
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const store = require('../ai/store'); // atomic readJSON/writeJSON

const FILE = config.realtors.openHouseFile;

function ensureParent() { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); } catch (e) { /* ignore */ } }
function readAll() { ensureParent(); var a = store.readJSON(FILE, []); return Array.isArray(a) ? a : []; }
function writeAll(a) { ensureParent(); store.writeJSON(FILE, a); }
function rid() { return 'oh_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); }
function clip(s, n) { return String(s == null ? '' : s).trim().slice(0, n); }

/** A readable address from a Zillow listing link: /homedetails/123-Main-St-Durham-NC-28105/12345_zpid/ -> "123 Main St Durham NC 28105". */
function addressFromLink(link) {
  var m = /\/homedetails\/([^/?#]+)/i.exec(link || '');
  if (!m) return '';
  try { return decodeURIComponent(m[1]).replace(/-/g, ' ').replace(/\s+/g, ' ').trim(); } catch (e) { return m[1].replace(/-/g, ' '); }
}

/** Tidy what was pasted: a bare "zillow.com/..." gets https://, and a link buried in a message is pulled out. */
function cleanLink(raw) {
  var s = clip(raw, 1000);
  var m = /(https?:\/\/[^\s<>"]+)/i.exec(s);
  if (m) return m[1];
  m = /((?:www\.)?zillow\.com\/[^\s<>"]+)/i.exec(s);
  return m ? 'https://' + m[1] : '';
}

function photoId(v) { v = clip(v, 40); return /^[a-f0-9]{24}$/.test(v) ? v : null; }
function photoKey(v) { v = clip(v, 80); return /^openhouse_[A-Za-z0-9_-]{4,60}$/.test(v) ? v : ''; }
function cleanPerson(p) {
  p = p || {};
  var name = clip(p.name, 120);
  if (!name) return null;
  return { realtorId: clip(p.realtorId, 80) || null, name: name, agency: clip(p.agency, 160), phone: clip(p.phone, 40), email: clip(p.email, 120),
    cardPhotoId: photoId(p.cardPhotoId), addToList: p.addToList !== false };
}

function add(input, by) {
  input = input || {};
  var link = cleanLink(input.link);
  var address = clip(input.address, 200) || addressFromLink(link);
  var note = clip(input.note, 1000);
  var people = (Array.isArray(input.people) ? input.people : []).map(cleanPerson).filter(Boolean).slice(0, 6);
  if (!link && !address && !note && !people.length) { var e = new Error('empty'); e.bad = true; throw e; }
  var rec = { id: rid(), link: link, address: address, note: note, people: people, photoKey: photoKey(input.photoKey), createdAt: new Date().toISOString(), createdBy: clip(input.createdBy || by, 80) || null };
  var arr = readAll(); arr.push(rec); writeAll(arr);
  return rec;
}
function save(rec) { var arr = readAll(); var i = arr.findIndex(function (r) { return r.id === rec.id; }); if (i < 0) return false; arr[i] = rec; writeAll(arr); return true; }
function list() { return readAll().sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; }); }
/** Remove a visit. Returns the removed record (so its card photos can be cleaned up), or null. */
function remove(id) { var arr = readAll(); var gone = arr.filter(function (r) { return r.id === id; })[0] || null; if (!gone) return null; writeAll(arr.filter(function (r) { return r.id !== id; })); return gone; }

module.exports = { add: add, save: save, list: list, remove: remove, addressFromLink: addressFromLink, cleanLink: cleanLink };
