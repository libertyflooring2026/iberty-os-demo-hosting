'use strict';
/**
 * Demo state: one JSON file in the demo's own data folder (never the Liberty production disk).
 * Atomic writes (temp file -> fsync -> rename). An unreadable state file is never treated as
 * empty: it is copied aside and the server refuses to start until the demo is reset on purpose.
 */
const fs = require('fs');
const path = require('path');
const seed = require('./seed');

const DATA_DIR = process.env.DEMO_DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'demo-state.json');
const HQ_KEY_FILE = path.join(DATA_DIR, 'hq-signing-key.pem'); // HQ side only; never shipped to a retailer install
let hqKey = null;

let state = null;

function ensureDir() { fs.mkdirSync(DATA_DIR, { recursive: true }); }

function splitKey(obj) {
  if (obj && obj.__hqPrivateKeyPem) {
    ensureDir();
    fs.writeFileSync(HQ_KEY_FILE, obj.__hqPrivateKeyPem, { mode: 0o600 });
    hqKey = obj.__hqPrivateKeyPem;
    delete obj.__hqPrivateKeyPem;
  }
  return obj;
}
function hqPrivateKey() {
  if (!hqKey) { try { hqKey = fs.readFileSync(HQ_KEY_FILE, 'utf8'); } catch (e) { throw new Error('HQ signing key is missing; reset the demo to regenerate it.'); } }
  return hqKey;
}
function writeAtomic(obj) {
  ensureDir();
  const tmp = FILE + '.tmp-' + process.pid;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, JSON.stringify(obj)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, FILE);
}

function load() {
  ensureDir();
  if (!fs.existsSync(FILE)) { state = splitKey(seed.build(Date.now())); writeAtomic(state); return state; }
  const raw = fs.readFileSync(FILE, 'utf8');
  try {
    state = JSON.parse(raw);
  } catch (e) {
    const copy = FILE + '.unreadable-' + Date.now();
    fs.copyFileSync(FILE, copy);
    throw new Error('Demo state file is unreadable (copy kept at ' + copy + '). Run `node scripts/reset-demo.js` to rebuild the fictional dataset.');
  }
  if (!state || state.marker !== seed.MARKER) throw new Error('Demo state file is not a Liberty OS demo dataset; refusing to use it.');
  return state;
}

function get() { return state || load(); }
function save() { writeAtomic(state); }
function reset(now) { hqKey = null; state = splitKey(seed.build(now == null ? Date.now() : now)); writeAtomic(state); return state; }
function mutate(fn) { const s = get(); const r = fn(s); save(); return r; }

module.exports = { get, save, reset, mutate, load, hqPrivateKey, FILE, HQ_KEY_FILE, DATA_DIR };
