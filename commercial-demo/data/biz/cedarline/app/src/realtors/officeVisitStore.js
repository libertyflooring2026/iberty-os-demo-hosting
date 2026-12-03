'use strict';
/**
 * Office visits — a shared team log of the real-estate offices we stop in at.
 *
 *   visit { id, office, location, website, note, people[], photoKey, photoIds[], createdAt, createdBy, visitedAt }
 *     createdBy = who stopped in; visitedAt = the day they stopped in (YYYY-MM-DD, today unless changed)
 *   person { realtorId|null, name, phone, email, cardPhotoId|null }   (a realtor we spoke with)
 *
 * Business-card pictures are kept by the client photo store under the key `photoKey`
 * ("office_<random>"); the visit only remembers the picture ids.
 */
const fs = require('fs');
const path = require('path');
const config = require('../config');
const store = require('../ai/store'); // atomic readJSON/writeJSON

const FILE = config.realtors.officeVisitFile;

function ensureParent() { try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); } catch (e) { /* ignore */ } }
function readAll() { ensureParent(); var a = store.readJSON(FILE, []); return Array.isArray(a) ? a : []; }
function writeAll(a) { ensureParent(); store.writeJSON(FILE, a); }
function rid() { return 'ov_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); }
function clip(s, n) { return String(s == null ? '' : s).trim().slice(0, n); }
function photoId(v) { v = clip(v, 40); return /^[a-f0-9]{24}$/.test(v) ? v : null; }
function photoKey(v) { v = clip(v, 80); return /^office_[A-Za-z0-9_-]{4,60}$/.test(v) ? v : ''; }

/** Tidy a website: pulls a link out of a message; a bare "abcrealty.com/matthews" gets https://. Anything that is not a web address comes back empty. */
function cleanWebsite(raw) {
  var s = clip(raw, 500);
  if (!s) return '';
  var m = /(https?:\/\/[^\s<>"]+)/i.exec(s);
  if (m) return m[1];
  m = /^((?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:[\/?#][^\s<>"]*)?)$/i.exec(s);
  return m ? 'https://' + m[1] : '';
}

/** The day of the stop-in as YYYY-MM-DD. Anything unreadable or in the future becomes today. */
function ymdToday() { var d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function cleanYmd(v) { v = clip(v, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(new Date(v + 'T12:00:00Z').getTime())) return ymdToday(); return v > ymdToday() ? ymdToday() : v; }
/** One office = one name, whatever the capitalisation / spacing / punctuation. Used to group visits into a tree. */
function officeKey(v) { return clip(v && v.office, 160).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() || (v && v.website ? String(v.website).toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[\/?#].*$/, '') : ''); }

function cleanPerson(p) {
  p = p || {};
  var name = clip(p.name, 120);
  if (!name) return null;
  return {
    realtorId: clip(p.realtorId, 80) || null, name: name,
    phone: clip(p.phone, 40), email: clip(p.email, 120),
    cardPhotoId: photoId(p.cardPhotoId),
    addToList: p.addToList !== false,
  };
}

function add(input, by) {
  input = input || {};
  var office = clip(input.office, 160);
  var note = clip(input.note, 1500);
  var people = (Array.isArray(input.people) ? input.people : []).map(cleanPerson).filter(Boolean).slice(0, 12);
  var website = cleanWebsite(input.website);
  var ids = (Array.isArray(input.photoIds) ? input.photoIds : []).map(photoId).filter(Boolean).slice(0, 12);
  if (!office && !people.length && !note && !website) { var e = new Error('empty'); e.bad = true; throw e; }
  var rec = {
    id: rid(), office: office, location: clip(input.location, 200), website: website, note: note, people: people, visitedAt: cleanYmd(input.visitedAt),
    photoKey: photoKey(input.photoKey), photoIds: ids,
    createdAt: new Date().toISOString(), createdBy: clip(input.createdBy || by, 80) || null,
  };
  var arr = readAll(); arr.push(rec); writeAll(arr);
  return rec;
}
function get(id) { return readAll().filter(function (r) { return r.id === id; })[0] || null; }
/** Save changes to a visit already logged (used after realtors were linked/created). */
function save(rec) { var arr = readAll(); var i = arr.findIndex(function (r) { return r.id === rec.id; }); if (i < 0) return false; arr[i] = rec; writeAll(arr); return true; }
function list() { return readAll().sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; }); }
/** Remove a visit. Returns the removed record (so its photos can be cleaned up), or null. */
function remove(id) { var arr = readAll(); var gone = arr.filter(function (r) { return r.id === id; })[0] || null; if (!gone) return null; writeAll(arr.filter(function (r) { return r.id !== id; })); return gone; }

module.exports = { cleanYmd: cleanYmd, officeKey: officeKey, add: add, get: get, save: save, list: list, remove: remove, cleanWebsite: cleanWebsite };
