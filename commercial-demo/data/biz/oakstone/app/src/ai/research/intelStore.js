'use strict';
/**
 * Intelligence store — where Liberty AI Skills keep what they looked up, so the
 * same Realtor / property / manufacturer is NOT researched again on every view.
 *
 * File-backed on the persistent disk (survives restarts and deploys), one small
 * JSON file per subject:   <intel dir>/<skill>/<key>.json
 *
 *   record  = { skill, key, subject, updatedAt, sections: { <name>: section } }
 *   section = { fetchedAt, status: 'ok' | 'not_found', data, sources: [{ url, title }] }
 *
 * A record is split into SECTIONS because different facts go stale at different
 * speeds (a brokerage rarely changes; active listings change daily). Each skill
 * decides the time-to-live per section when it reads.
 *
 * This store is separate from Oak & Stone's own records (realtors, clients). Nothing
 * here ever edits those — skills are read-only.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../../config');
const store = require('../store'); // atomic readJSON / writeJSON

const DIR = config.intel.dataDir;
const USAGE_FILE = path.join(DIR, '_usage.json');

function ensure(dir) { try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ } }
function safe(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'unknown';
}
// Readable slug + a short hash of the EXACT key, so two different subjects can never
// share a file (e.g. names that slug to the same letters, or very long names).
function fileFor(skill, key) {
  const h = crypto.createHash('sha1').update(String(key == null ? '' : key)).digest('hex').slice(0, 10);
  return path.join(DIR, safe(skill), safe(key).slice(0, 60) + '-' + h + '.json');
}

function get(skill, key) {
  const r = store.readJSON(fileFor(skill, key), null);
  return (r && typeof r === 'object' && r.sections) ? r : null;
}
function getSection(skill, key, section) {
  const r = get(skill, key);
  return (r && r.sections[section]) || null;
}

/** Save one section. payload = { status, data, sources }. Returns the section. */
function putSection(skill, key, section, payload, subject) {
  ensure(path.join(DIR, safe(skill)));
  const now = new Date().toISOString();
  const r = get(skill, key) || { skill: skill, key: key, subject: subject || null, sections: {} };
  if (subject) r.subject = subject;
  r.updatedAt = now;
  r.sections[section] = {
    fetchedAt: now,
    status: (payload && payload.status) || 'ok',
    data: (payload && payload.data) || {},
    sources: (payload && payload.sources) || [],
  };
  store.writeJSON(fileFor(skill, key), r);
  return r.sections[section];
}

function ageMs(section) {
  const t = section && Date.parse(section.fetchedAt);
  return isNaN(t) || !t ? Infinity : Date.now() - t;
}
function isFresh(section, ttlMs) { return !!section && ageMs(section) < ttlMs; }

// ---- company-wide daily cap on paid lookups (cost safety net) -------------
function today() { return new Date().toISOString().slice(0, 10); }
function usage() {
  const u = store.readJSON(USAGE_FILE, null);
  return (u && u.day === today()) ? u : { day: today(), lookups: 0, searches: 0 };
}
function budget() {
  const u = usage();
  const max = config.research.maxLookupsPerDay;
  return { day: u.day, lookups: u.lookups, searches: u.searches, max: max, remaining: Math.max(0, max - u.lookups) };
}
function recordLookup(searches) {
  ensure(DIR);
  const u = usage();
  u.lookups += 1;
  u.searches += Math.max(0, parseInt(searches, 10) || 0);
  try { store.writeJSON(USAGE_FILE, u); } catch (e) { /* best effort */ }
  return u;
}

module.exports = {
  get: get, getSection: getSection, putSection: putSection,
  isFresh: isFresh, ageMs: ageMs,
  budget: budget, recordLookup: recordLookup,
  _safe: safe, _fileFor: fileFor,
};
