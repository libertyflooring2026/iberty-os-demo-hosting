'use strict';
/**
 * Full backup (Marcus only): one .tar.gz with
 *   data/          — every file on the server's data disk (clients, quotes, jobs, calendar, realtors, outreach, team,
 *                    payments, photos, signed quote pages, Liberty AI knowledge, Catalog catalog …)
 *   app/           — the app itself as it is running (server, pages, settings files), without the data
 *   MANIFEST.json  — every file with its size and SHA-256 fingerprint, the record counts, the app version, how the
 *                    snapshot was taken and whether it was verified consistent
 *   MANIFEST.txt   — the same, readable
 *
 * CONSISTENCY (a backup is one moment in time, not files from different moments):
 *   Every write the app makes to its data is synchronous (writeFileSync / renameSync), so while one synchronous
 *   block of code runs, nothing else in the app can change a file. The snapshot is taken in ONE such block:
 *   small text/JSON records are copied, everything else (photos, PDFs, uploads, large files) is hard-linked (instant, and a hard link keeps the file
 *   exactly as it was even if the app later replaces or deletes it). That is the only moment the app waits — the
 *   manifest records how long (pausedMs). The archive is then packed from that private snapshot while the app runs
 *   normally. Afterwards each hard-linked file is checked unchanged; if one was edited in place during packing the
 *   backup is NOT accepted: a file backup is retried, a download is cut off (the browser shows it failed).
 *   Every .json file in the snapshot is parsed; one that can't be parsed was already damaged on the server — it is
 *   kept as found and reported as a warning (never silently).
 *   The snapshot folder lives on the data disk (hard links need the same disk), is never itself backed up or
 *   counted, and is always removed afterwards (a leftover from a crash is removed by the next backup).
 *
 * TEST COPIES (opts.redact): the same backup with the saved sign-in secrets left out — the Imported connection
 * tokens, the Google sign-in tokens, and the secret that signs team sign-ins — so it can be handed to someone for a
 * restore test. What was left out is listed in the manifest ("redacted"). A real recovery uses a full backup.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { counts } = require('./backupCounts');
const crypt = require('./backupCrypt');

/*
 * ENCRYPTION RULE (Financial Command Center): a FULL backup of a data folder that holds Finance data is made only
 * when it is encrypted (opts.encryptKey = the 32-byte BACKUP_ENCRYPTION_KEY). Without a key it is refused with
 * code 'encryption_required' — never written in plaintext. Test copies (opts.redact) contain no Finance files at
 * all (checked after redaction), so they may stay unencrypted as before.
 */
const ENCRYPTION_REQUIRED_MSG = 'This server holds Finance records, so full backups must be encrypted, and BACKUP_ENCRYPTION_KEY is not set (or is not 64 hex characters). Nothing was written. In Render → Environment add BACKUP_ENCRYPTION_KEY (save a copy in your password manager first), then try again. The test copy (no Finance data) still works.';
function financePresent(dataRoot) { const fin = financeHook(); return !!(fin && fin.present && fin.present(dataRoot)); }
function keyOk(k) { return Buffer.isBuffer(k) && k.length === 32; }
function encryptionCheck(opts) {
  // Finance data kept inside the APP folder (a mis-set FIN_DATA_DIR) would be packed with the code, unencrypted and
  // undetected — refuse every backup, test copies included, until it is moved.
  const fin = financeHook();
  if (fin && fin.insideApp && opts.appRoot && fin.insideApp(opts.appRoot, opts.dataRoot)) throw err('unsafe', 'The Finance folder (FIN_DATA_DIR) is inside the app folder, so a backup would include it unprotected. Nothing was written. Remove FIN_DATA_DIR (or point it inside the data disk) and try again.');
  if (opts.redact) return;
  // A caller-supplied output stream is never combined with encryption (it would silently write plaintext).
  if (opts.makeStream && opts.encryptKey) throw err('unsafe', 'A backup cannot use both a custom output and encryption.');
  if (financePresent(opts.dataRoot) && !keyOk(opts.encryptKey)) throw err('encryption_required', ENCRYPTION_REQUIRED_MSG);
}

const FORMAT = 3;
const SNAP_PREFIX = '.backup-snapshot-';
// Only small text/JSON records are COPIED during the frozen moment; everything else (photos — stored without an
// extension —, PDFs, uploads, anything big) is HARD-LINKED, which takes no time and no extra disk space.
const COPY_TYPES = /\.(json|jsonl|ndjson|txt|csv|tsv|md|log|xml|html?)$/i;
const COPY_MAX_BYTES = 8 * 1048576;          // text/JSON files up to this size are copied; bigger ones are hard-linked
const JSON_CHECK_MAX_BYTES = 64 * 1048576;   // parse-check every .json up to this size
// Append-only logs (they only ever grow): copied up to this size; bigger ones are linked and may GROW while being
// packed — only the bytes that existed at the snapshot are read, so growth is fine (shrinking is not).
const APPEND_TYPES = /\.(jsonl|ndjson|log|building)$/i;
const APPEND_COPY_MAX_BYTES = 64 * 1048576;
// App files that the running app changes (everything else in the app folder only changes on a deploy, which restarts the app)
const APP_MUTABLE = ['.google-tokens.json'];
const STALE_ACTIVE_MS = 6 * 3600e3;
// A file is hard-linked only if it was last changed at least this long BEFORE the snapshot. Any later in-place write
// then gets a modification time at least this much newer, so it is always detected — whatever the disk's timestamp
// granularity (a few ms) and even if the size stays the same. Files changed more recently are copied instead.
const HOT_MS = 2000;
// Never let a snapshot eat into the space the app needs for its own saves: after the snapshot at least this much
// must still be free (the larger of 100 MB or 5% of the disk).
const RESERVE_MIN_BYTES = 100 * 1048576, RESERVE_FRACTION = 0.05;
// Saved sign-in secrets left out of a TEST copy (paths inside the archive). Keep this list complete.
const SECRET_FILES = ['data/jobber/connection.json', 'data/jobber/oauth_pending.json', 'app/.google-tokens.json', 'data/tax_1099.json'];
// why each one is left out of a test copy (the manifest says so)
const SECRET_WHY = { 'data/tax_1099.json': 'contractors’ W-9 details (legal names, addresses, last 4 of TINs)' };
const SECRET_FILE_RE = /^app\/(?:.+\/)?\.env(?!\.example$)(\..+)?$/;   // any .env anywhere in the app folder (.env.example has no secrets)
// Sign-in material inside files that must stay (the team list is needed): the token-signing secret and every PIN hash.
const SECRET_FIELDS = {
  'data/team.json': function (j) {
    const gone = [];
    if (j && Object.prototype.hasOwnProperty.call(j, 'secret')) { delete j.secret; gone.push('secret'); }
    let pins = 0;
    ((j && j.employees) || []).forEach(function (e) { ['pinHash', 'pinSalt'].forEach(function (k) { if (e && Object.prototype.hasOwnProperty.call(e, k)) { delete e[k]; pins++; } }); });
    if (pins) gone.push('every PIN hash + salt');
    return gone;
  },
  // calendar feed links (company / office / each installer crew): the app makes new ones when they are missing
  'data/calendar.json': function (j) { if (j && j.tokens) { delete j.tokens; return ['calendar feed link codes']; } return []; },
  // installers' own private calendar (iCal) addresses
  'data/installer_busy.json': function (j) {
    let n = 0; const ins = (j && j.installers) || {};
    Object.keys(ins).forEach(function (k) { if (ins[k] && Object.prototype.hasOwnProperty.call(ins[k], 'url')) { delete ins[k].url; n++; } });
    return n ? ['installers’ private calendar links'] : [];
  },
};
const CONFIDENTIAL = 'CONFIDENTIAL — this test copy still contains customer names, addresses, phone numbers, quotes, signed quotes, payments and photos, and the customer-facing link codes of quotes, photos and work orders (which open those pages on the live site). Sign-in material and contractors’ W-9 details (the 1099 records) are removed. Keep it private and delete it after the test.';
let snapLock = null;
const STALL_MS = 60e3, MAX_DOWNLOAD_MS = 30 * 60e3;   // one snapshot at a time (downloads and the nightly backup share it)
const active = {};   // snapshot folders this process is using right now → when they were made
let downloading = 0; // downloads being made right now (one at a time)

function isTemp(n) { return /\.tmp-\d+-\d+$/.test(n) || /\.tmp$/.test(n); }
function walk(root, skip, skipped) {
  const out = [];
  const note = function (abs, why) { if (skipped) skipped.push({ path: path.relative(root, abs).split(path.sep).join('/') || '.', why: why }); };
  (function go(dir) {
    let names = []; try { names = fs.readdirSync(dir); } catch (e) { note(dir, 'folder could not be read (' + e.code + ')'); return; }
    names.sort().forEach(function (n) {
      const abs = path.join(dir, n);
      if (skip && skip(abs, n)) return;
      let st; try { st = fs.lstatSync(abs); } catch (e) { note(abs, 'could not be read (' + e.code + ')'); return; }
      if (st.isSymbolicLink()) { note(abs, 'is a shortcut (symlink), not a file'); return; }
      if (st.isDirectory()) go(abs);
      else if (!st.isFile()) note(abs, 'is not a regular file');
      else out.push({ abs: abs, rel: path.relative(root, abs).split(path.sep).join('/'), size: st.size, mtime: st.mtime, mtimeMs: st.mtimeMs });
    });
  })(root);
  return out;
}

function octal(n, len) { const s = n.toString(8); return ('7000000000001'.slice(0, len - 1 - s.length) + s + '\0'); }
// One 512-byte tar (ustar) header. Long names use the 155-byte prefix field; null when even that can't fit.
function header(name, size, mtime, type) {
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', name.length - 2);
    let i = cut;
    while (i > 0 && (Buffer.byteLength(name.slice(i + 1)) > 100 || Buffer.byteLength(name.slice(0, i)) > 155)) i = name.lastIndexOf('/', i - 1);
    if (i <= 0) return null;
    prefix = name.slice(0, i); name = name.slice(i + 1);
  }
  const b = Buffer.alloc(512, 0);
  b.write(name, 0, 100, 'utf8');
  b.write(octal(0o644, 8), 100, 8, 'ascii');
  b.write(octal(0, 8), 108, 8, 'ascii'); b.write(octal(0, 8), 116, 8, 'ascii');
  b.write(octal(size, 12), 124, 12, 'ascii');
  b.write(octal(Math.floor((mtime ? mtime.getTime() : Date.now()) / 1000), 12), 136, 12, 'ascii');
  b.write('        ', 148, 8, 'ascii');
  b.write(type || '0', 156, 1, 'ascii');
  b.write('ustar\0', 257, 6, 'ascii'); b.write('00', 263, 2, 'ascii');
  b.write(prefix, 345, 155, 'utf8');
  let sum = 0; for (let k = 0; k < 512; k++) sum += b[k];
  b.write(octal(sum, 7) + ' ', 148, 8, 'ascii');
  return b;
}

function stampOf(d) { return d.toISOString().slice(0, 19).replace(/[:T]/g, '-'); }
function err(code, message) { return Object.assign(new Error(message), { code: code }); }

/** Remove snapshot folders left behind by a crash (never one in use). */
function cleanStale(dataRoot) {
  let names = []; try { names = fs.readdirSync(dataRoot); } catch (e) { return 0; }
  let n = 0;
  names.forEach(function (x) {
    if (x.indexOf(SNAP_PREFIX) !== 0) return;
    const abs = path.join(dataRoot, x);
    if (active[abs] && Date.now() - active[abs] < STALE_ACTIVE_MS) return;   // in use (a backup never takes hours)
    delete active[abs]; if (snapLock === abs) snapLock = null;
    try { fs.rmSync(abs, { recursive: true, force: true }); n++; } catch (e) { /* next time */ }
  });
  return n;
}

/**
 * Take the point-in-time snapshot. Everything between `t0` and `pausedMs` is ONE synchronous block: no other
 * code in the app runs, so no file can change in the middle of it.
 */
function snapshot(opts) {
  const dataRoot = path.resolve(opts.dataRoot), appRoot = opts.appRoot ? path.resolve(opts.appRoot) : null;
  const copyMax = opts.copyMaxBytes != null ? opts.copyMaxBytes : COPY_MAX_BYTES;
  const appendMax = opts.appendCopyMaxBytes != null ? opts.appendCopyMaxBytes : APPEND_COPY_MAX_BYTES;
  const skipped = []; let excludedTemp = 0;
  const removedStale = cleanStale(dataRoot);   // also frees the lock of a snapshot stuck for hours
  if (snapLock) throw err('busy', 'Another backup is being made right now — try again in a minute.');
  const dir = path.join(dataRoot, SNAP_PREFIX + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'));
  const t0 = process.hrtime.bigint(), at = new Date(), hotSince = at.getTime() - (opts.hotMs != null ? opts.hotMs : HOT_MS);
  // ---- frozen moment starts ----
  const dataSkipped = [];
  const fin = financeHook();
  const dataFiles = walk(dataRoot, function (abs, n) { if (n.indexOf(SNAP_PREFIX) === 0) return true;
    if (n === 'lost+found' && path.dirname(abs) === dataRoot) return true;   // the disk's own system folder, not app data
    if (isTemp(n)) { excludedTemp++; return true; }
    if (fin && fin.exclude(dataRoot, abs)) return true;   // the live finance database is captured consistently below (VACUUM INTO), its OCR scratch never
    return !!(opts.excludeData && opts.excludeData(abs, n)); }, dataSkipped);
  const appSkipped = [];
  const appFiles = appRoot ? walk(appRoot, function (abs, n) {
    if (isTemp(n)) return true;
    const r = path.resolve(abs);
    return n === 'node_modules' || n === '.git' || r === dataRoot || r.indexOf(dataRoot + path.sep) === 0 || r === path.join(appRoot, 'data');
  }, appSkipped) : [];
  appSkipped.forEach(function (x) { skipped.push({ path: 'app/' + x.path, why: x.why }); });
  dataSkipped.forEach(function (x) { skipped.push({ path: 'data/' + x.path, why: x.why }); });
  const all = dataFiles.map(function (f) { f.part = 'data'; return f; }).concat(appFiles.map(function (f) { f.part = 'app'; return f; }));
  all.forEach(function (f) {
    f.path = f.part + '/' + f.rel;
    if (f.part === 'app') { f.direct = APP_MUTABLE.indexOf(f.rel) < 0; return; }   // app code: read straight from the app folder later
    f.append = APPEND_TYPES.test(f.rel);
    f.link = (!COPY_TYPES.test(f.rel) || f.size > (f.append ? appendMax : copyMax)) && f.mtimeMs < hotSince;   // recently changed → copied
    if (!f.link && !COPY_TYPES.test(f.rel)) f.hot = true;
  });
  const copyBytes = all.reduce(function (s, f) { return s + (f.link || f.direct ? 0 : f.size); }, 0) + (fin ? fin.estimateBytes(dataRoot) : 0);
  let free = null, total = null;
  if (opts.freeBytes != null) { free = opts.freeBytes; total = opts.totalBytes != null ? opts.totalBytes : free * 4; }
  else if (fs.statfsSync) { try { const s = fs.statfsSync(dataRoot); free = s.bavail * s.bsize; total = s.blocks * s.bsize; } catch (e) { free = null; } }
  if (free == null) throw err('no_space', 'Could not measure free space on the data disk, so the backup was not started (fails safe). Nothing was changed.');
  const reserve = Math.max(RESERVE_MIN_BYTES, RESERVE_FRACTION * total), need = copyBytes * 1.1 + reserve;
  if (need > free) {
    throw err('no_space', 'Not enough free space on the data disk for the backup snapshot (needs ' + Math.ceil(copyBytes * 1.1 / 1048576) + ' MB plus ' + Math.ceil(reserve / 1048576) + ' MB always kept free for the app; ' + Math.floor(free / 1048576) + ' MB free). Nothing was changed.');
  }
  snapLock = dir;
  active[dir] = Date.now();
  let linked = 0, copied = 0, linkFallback = 0;
  const made = {};
  try {
    fs.mkdirSync(dir);
    // Financial database: one consistent copy written straight into the snapshot (still inside the frozen moment).
    if (fin) fin.capture(dataRoot, dir).forEach(function (x) { all.push({ part: 'data', rel: x.rel, path: 'data/' + x.rel, size: x.size, mtime: x.mtime, mtimeMs: x.mtimeMs, staged: x.staged, link: false, captured: true }); copied++; made[path.dirname(x.staged)] = 1; });
    all.forEach(function (f) {
      if (f.captured) return;
      if (f.direct) { f.staged = f.abs; return; }
      const dest = path.join(dir, f.part, f.rel), parent = path.dirname(dest);
      if (!made[parent]) { fs.mkdirSync(parent, { recursive: true }); made[parent] = 1; }
      // f.size / f.mtimeMs come from the walk above — still exact, since nothing can write during this block
      if (f.link) {
        try { fs.linkSync(f.abs, dest); linked++; }
        catch (e) { if (e.code === 'ENOENT') { f.gone = true; return; } fs.copyFileSync(f.abs, dest); f.link = false; linkFallback++; copied++; }
      } else {
        try { fs.copyFileSync(f.abs, dest); copied++; } catch (e) { if (e.code === 'ENOENT') { f.gone = true; return; } throw e; }
      }
      f.staged = dest;
    });
  } catch (e) {
    delete active[dir]; snapLock = null; try { fs.rmSync(dir, { recursive: true, force: true }); } catch (x) { /* ignore */ }
    throw err(e.code === 'ENOSPC' ? 'no_space' : 'snapshot_failed', 'The backup snapshot could not be taken: ' + e.message + '. Nothing was changed.');
  }
  const pausedMs = Number(process.hrtime.bigint() - t0) / 1e6;
  // ---- frozen moment ends: the app carries on; everything below reads only the private snapshot ----
  all.forEach(function (f) { if (f.gone) skipped.push({ path: f.path, why: 'removed while the snapshot was being taken' }); });
  const files = all.filter(function (f) { return !f.gone; });
  return { dir: dir, dataRoot: dataRoot, at: at, files: files, pausedMs: Math.round(pausedMs * 10) / 10, copied: copied, linked: linked, linkFallback: linkFallback,
    copiedBytes: copyBytes, invalidJson: [], removedStale: removedStale, skipped: skipped, excludedTemp: excludedTemp,
    hotCopied: all.filter(function (f) { return f.hot && !f.gone; }).length, freeAfterMB: Math.floor((free - copyBytes) / 1048576), reserveMB: Math.ceil(reserve / 1048576) };
}

/** Parse-check every data .json in the snapshot, a few at a time, so the app stays responsive while it runs. */
function checkJson(snap) {
  const list = snap.files.filter(function (f) { return f.part === 'data' && /\.json$/i.test(f.rel) && f.size <= JSON_CHECK_MAX_BYTES; });
  let i = 0, busiest = 0;
  return new Promise(function (resolve) {
    (function slice() {
      const t = Date.now();
      while (i < list.length && Date.now() - t < 15) {
        const f = list[i++];
        try { JSON.parse(fs.readFileSync(f.staged, 'utf8')); } catch (e) { snap.invalidJson.push(f.path); }
      }
      busiest = Math.max(busiest, Date.now() - t);
      if (i < list.length) setImmediate(slice); else { snap.jsonChecked = list.length; snap.checkSliceMs = busiest; resolve(snap); }
    })();
  });
}

/** Leave saved sign-in secrets out of a TEST copy (only the private snapshot is changed). */
function financeHook() { try { return require('./finance/backupHook'); } catch (e) { return null; } }

function inSnap(snap, p) { const r = path.resolve(p); if (r.indexOf(path.resolve(snap.dir) + path.sep) !== 0) throw err('unsafe', 'Refusing to change a file outside the backup snapshot: ' + p); return r; }
function redact(snap) {
  const out = [];
  // Financial records (statements, transactions, the finance sign-in) are never put in a test copy.
  const fin = financeHook(); let finLeft = 0;
  if (fin && snap.dataRoot) {
    snap.files = snap.files.filter(function (f) {
      if (!fin.isFinancePath(snap.dataRoot, f.path)) return true;
      if (!f.direct) { try { fs.unlinkSync(inSnap(snap, f.staged)); } catch (e) { if (e.code === 'unsafe') throw e; } }
      finLeft++; return false;
    });
    if (finLeft) out.push({ path: 'data/finance/', action: 'left out (' + finLeft + ' files)', why: 'financial records are never included in a test copy' });
  }
  snap.files = snap.files.filter(function (f) {
    if (f.path.indexOf('data/tax_w9/') === 0) {   // W-9 copies (encrypted, but they are tax records): never in a copy handed out for a test
      try { fs.unlinkSync(inSnap(snap, f.staged)); } catch (e) { if (e.code === 'unsafe') throw e; }
      out.push({ path: f.path, action: 'left out', why: 'W-9 copy (tax record)' }); return false;
    }
    if (SECRET_FILES.indexOf(f.path) < 0 && !SECRET_FILE_RE.test(f.path)) return true;
    if (f.direct) { out.push({ path: f.path, action: 'left out', why: 'settings file with keys' }); return false; }   // never staged: simply not packed
    try { fs.unlinkSync(inSnap(snap, f.staged)); } catch (e) { if (e.code === 'unsafe') throw e; /* only the snapshot's copy/link — never the live file */ }
    out.push({ path: f.path, action: 'left out', why: SECRET_WHY[f.path] || 'saved sign-in tokens' });
    return false;
  });
  snap.files.forEach(function (f) {
    const clean = SECRET_FIELDS[f.path]; if (!clean) return;
    if (f.direct) throw err('unsafe', 'Secret field file was not staged: ' + f.path);
    inSnap(snap, f.staged);
    let j; try { j = JSON.parse(fs.readFileSync(f.staged, 'utf8')); } catch (e) { throw err('unsafe', 'Could not read ' + f.path + ' to remove its sign-in material, so no test copy was made.'); }
    const removed = clean(j);
    if (!removed.length) return;
    // a copy, not the hard link — never write through to the live file
    const tmp = f.staged + '.redacted'; fs.writeFileSync(tmp, JSON.stringify(j, null, 2)); fs.unlinkSync(f.staged); fs.renameSync(tmp, f.staged);
    const st = fs.statSync(f.staged); f.size = st.size; f.mtime = st.mtime; f.mtimeMs = st.mtimeMs; f.link = false;
    out.push({ path: f.path, action: 'removed: ' + removed.join(', '), why: 'team sign-in material (a restored copy makes a new secret; PINs are set again)' });
  });
  return out;
}

function release(snap) { if (!snap) return; delete active[snap.dir]; if (snapLock === snap.dir) snapLock = null; try { fs.rmSync(snap.dir, { recursive: true, force: true }); } catch (e) { /* removed by the next backup */ } }

/**
 * Take a snapshot (and, for a test copy, leave the secrets out) and count the records in it. Throws if the
 * snapshot can't be taken. The caller must hand the result to packSnapshot (which always removes it).
 */
function prepare(opts) {
  opts = opts || {};
  try { encryptionCheck(opts); } catch (e) { return Promise.reject(e); }
  const until = Date.now() + (opts.waitMs || 0);
  function take() {
    try { return Promise.resolve(snapshot(opts)); }
    catch (e) { if (e.code === 'busy' && Date.now() < until) return new Promise(function (r) { setTimeout(r, 2000); }).then(take); return Promise.reject(e); }
  }
  return take().then(function (snap) { return prepared(snap, opts); });
}
function prepared(snap, opts) {
  return checkJson(snap).then(function () {
    snap.redacted = opts.redact ? redact(snap) : [];
    const finFile = function (f) { const fin = financeHook(); return /^data\/finance(\/|$)/.test(f.path) || !!(fin && fin.isFinancePath(snap.dataRoot, f.path)); };
    // A test copy must not contain one Finance file; a full backup with Finance must be encrypted (re-checked on the actual snapshot).
    if (opts.redact && snap.files.some(finFile)) throw err('unsafe', 'Finance files were still in the test copy after redaction, so no test copy was made.');
    if (!opts.redact && snap.files.some(finFile) && !keyOk(opts.encryptKey)) throw err('encryption_required', ENCRYPTION_REQUIRED_MSG);
    const t = Date.now();
    try { snap.counts = counts(path.join(snap.dir, 'data')); } catch (e) { snap.counts = { error: e.message }; }
    snap.countsMs = Date.now() - t;
    return snap;
  }).catch(function (e) { release(snap); throw e; });
}

/**
 * Write the archive of a prepared snapshot into `out`. Resolves with { manifest, archive:{ bytes, sha256, md5 } };
 * rejects with code 'inconsistent' if a hard-linked file was edited in place while it was being packed.
 * The snapshot folder is always removed.
 */
function packSnapshot(out, snap, opts) {
  opts = opts || {};
  const started = snap.at;
  const top = 'liberty-backup-' + stampOf(started) + (opts.redact ? '-TEST-COPY-CONFIDENTIAL' : '') + '/';
  const listed = [], changed = [], unreadable = [];
  const gz = zlib.createGzip({ level: 6 });
  const sha = crypto.createHash('sha256'), md5 = crypto.createHash('md5'); let archiveBytes = 0;
  gz.on('data', function (c) { sha.update(c); md5.update(c); archiveBytes += c.length; if (opts.onProgress) opts.onProgress(archiveBytes); });
  gz.pipe(out);

  const p = new Promise(function (resolve, reject) {
    let i = 0, settled = false, curRs = null;
    const ok = function (v) { if (!settled) { settled = true; resolve(v); } };
    const fail = function (e) { if (!settled) { settled = true; reject(e); } };
    // Stop everything if the download is cancelled, the file can't be written, or compression fails —
    // the snapshot is then released (never left on the disk).
    function abort(e) {
      if (settled) return;
      try { if (curRs) curRs.destroy(); } catch (x) { /* ignore */ }
      try { gz.unpipe(out); gz.destroy(); } catch (x) { /* ignore */ }
      fail(e || err('aborted', 'The backup was stopped before it finished (download cancelled or the file could not be written).'));
    }
    out.on('error', function (e) { abort(err('aborted', 'The backup could not be written: ' + (e && e.message))); });
    out.on('close', function () { abort(); });
    gz.on('error', function (e) { abort(err('aborted', 'Compression failed: ' + (e && e.message))); });
    function pad(n) { const r = n % 512; if (r) gz.write(Buffer.alloc(512 - r, 0)); }
    function addBuffer(name, buf) { gz.write(header(name, buf.length, new Date())); gz.write(buf); pad(buf.length); }
    function finish() {
      const finished = new Date();
      if (unreadable.length) { gz.end(); return fail(Object.assign(err('unreadable', 'File(s) could not be read for the backup: ' + unreadable.join(', ')), { files: unreadable })); }
      if (changed.length) { gz.end(); return fail(Object.assign(err('inconsistent', 'File(s) were changed in place while the backup was being packed: ' + changed.join(', ')), { changed: changed })); }
      const skipped = snap.skipped || [];
      const warnings = (snap.invalidJson.length ? [snap.invalidJson.length + ' file(s) were already damaged on the server (not readable as JSON) and were copied exactly as found: ' + snap.invalidJson.join(', ')] : [])
        .concat(skipped.length ? [skipped.length + ' item(s) on the data disk could not be included: ' + skipped.map(function (x) { return x.path + ' (' + x.why + ')'; }).join('; ')] : []);
      const manifest = { format: FORMAT, app: 'Liberty OS', appVersion: process.env.RENDER_GIT_COMMIT || opts.appVersion || null, madeBy: opts.by || '', reason: opts.reason || 'manual',
        testCopy: !!opts.redact, confidential: opts.redact ? CONFIDENTIAL : undefined, snapshotAt: started.toISOString(), startedAt: started.toISOString(), finishedAt: finished.toISOString(), root: top.slice(0, -1),
        consistency: { method: 'point-in-time snapshot (one synchronous capture; small records copied, everything else hard-linked)', pausedMs: snap.pausedMs, copiedFiles: snap.copied, linkedFiles: snap.linked,
          copiedMB: Math.round(snap.copiedBytes / 104857.6) / 10, linkedFilesVerifiedUnchanged: true, jsonFilesChecked: snap.jsonChecked || 0, damagedJson: snap.invalidJson,
          busyAfterSnapshotMs: { jsonCheckLongestSlice: snap.checkSliceMs || 0, recordCount: snap.countsMs || 0 }, tempFilesExcluded: snap.excludedTemp || 0, recentlyChangedCopied: snap.hotCopied || 0, diskFreeAfterSnapshotMB: snap.freeAfterMB, diskReserveMB: snap.reserveMB, attempts: opts.attempt || 1 },
        warnings: warnings, redacted: snap.redacted || [],
        dataFiles: listed.filter(function (f) { return f.part === 'data'; }).length, appFiles: listed.filter(function (f) { return f.part === 'app'; }).length,
        bytes: listed.reduce(function (s, f) { return s + f.size; }, 0), counts: snap.counts, skipped: skipped, changedDuringBackup: [],
        files: listed.map(function (f) { return { path: f.path, size: f.size, sha256: f.sha256 }; }) };
      const c = manifest.consistency;
      const txt = (manifest.testCopy ? [CONFIDENTIAL, ''] : []).concat(['Liberty OS backup (format ' + FORMAT + ')' + (manifest.testCopy ? ' — TEST COPY: sign-in material left out' : ''), 'Snapshot taken: ' + started.toString() + ' (packed by ' + finished.toString() + ')', 'App version: ' + (manifest.appVersion || 'unknown'), 'Made by: ' + manifest.madeBy + ' (' + manifest.reason + ')', '',
        'Consistency: every file is from the same moment. The app paused ' + c.pausedMs + ' ms while ' + c.copiedFiles + ' files were copied and ' + c.linkedFiles + ' were hard-linked; linked files were checked unchanged after packing; ' + c.jsonFilesChecked + ' data files checked readable.',
        'data/ = everything on the data disk (' + manifest.dataFiles + ' files)', 'app/  = the app as it is running (' + manifest.appFiles + ' files)', 'Total: ' + (manifest.bytes / 1048576).toFixed(1) + ' MB before compression', '',
        'Record counts at the snapshot:'].concat(Object.keys(snap.counts || {}).map(function (k) { return '  ' + k + ': ' + snap.counts[k]; }))
        .concat(warnings.length ? ['', 'WARNINGS:'].concat(warnings.map(function (w) { return '  ' + w; })) : [])
        .concat((snap.redacted || []).length ? ['', 'Left out of this TEST copy:'].concat(snap.redacted.map(function (r) { return '  ' + r.path + ' — ' + r.action + ' (' + r.why + ')'; })) : [])
        .concat(['', 'Files (size, SHA-256, path):']).concat(listed.map(function (f) { return f.size + '\t' + f.sha256 + '\t' + f.path; })));
      if (manifest.testCopy) addBuffer(top + 'CONFIDENTIAL.txt', Buffer.from(CONFIDENTIAL + '\n'));
      addBuffer(top + 'MANIFEST.json', Buffer.from(JSON.stringify(manifest, null, 1)));
      addBuffer(top + 'MANIFEST.txt', Buffer.from(txt.join('\n') + '\n'));
      gz.on('end', function () { ok({ manifest: manifest, archive: { bytes: archiveBytes, sha256: sha.digest('hex'), md5: md5.digest('hex') } }); });
      gz.end(Buffer.alloc(1024, 0));
    }
    // A file is accepted only if it is still exactly as it was at the snapshot (an append-only log may have GROWN —
    // only its first `size` bytes, the snapshot part, were read).
    function unchanged(f) {
      if (!f.link && !f.direct) return true;   // a private copy in the snapshot: can't change
      let st; try { st = fs.statSync(f.staged); } catch (e) { return false; }
      if (f.append) return st.size >= f.size;
      return st.size === f.size && st.mtimeMs === f.mtimeMs;
    }
    function next() {
      if (settled) return;
      if (i >= snap.files.length) return finish();
      const f = snap.files[i++];
      const name = top + f.path, size = f.size;
      let h = header(name, size, f.mtime);
      if (!h) {   // very long name: a GNU long-name entry first (Mac and Windows unzip tools read it)
        const nb = Buffer.from(name + '\0', 'utf8');
        gz.write(header('././@LongLink', nb.length, f.mtime, 'L')); gz.write(nb); pad(nb.length);
        h = header(Buffer.from(name).slice(0, 99).toString('utf8').replace(/�$/, ''), size, f.mtime);
      }
      gz.write(h);
      const hash = crypto.createHash('sha256');
      const done = function (sent, readErr) {
        curRs = null;
        if (settled) return;
        if (readErr) unreadable.push(f.path + ' (' + (readErr.code || readErr.message) + ')');
        if (sent < size) { const z = Buffer.alloc(size - sent, 0); gz.write(z); hash.update(z); if (!readErr) changed.push(f.path + ' (shrank)'); }
        else if (!readErr && !unchanged(f)) changed.push(f.path);
        pad(size);
        listed.push({ part: f.part, path: f.path, size: size, sha256: hash.digest('hex') });
        if (opts.afterFile) { try { opts.afterFile(f); } catch (e) { /* test hook */ } }
        next();
      };
      if (!size) return done(0);
      let sent = 0;
      const rs = curRs = fs.createReadStream(f.staged, { start: 0, end: size - 1 });
      rs.on('data', function (chunk) {
        if (settled) return;
        if (sent + chunk.length > size) chunk = chunk.slice(0, size - sent);
        sent += chunk.length; hash.update(chunk);
        if (!gz.write(chunk)) { rs.pause(); gz.once('drain', function () { if (!settled) rs.resume(); }); }
      });
      rs.on('end', function () { done(sent); });
      rs.on('error', function (e) { done(sent, e); });
    }
    next();
  });
  return p.then(function (r) { release(snap); return r; }, function (e) { release(snap); throw e; });
}

/** Snapshot + archive into `out` in one go (no retry — for streams that can't be rewound). */
function pack(out, opts) {
  opts = opts || {};
  return prepare(opts).then(function (snap) {
    if (opts.afterSnapshot) { try { opts.afterSnapshot(snap); } catch (e) { /* test hook */ } }
    return packSnapshot(out, snap, opts);
  });
}

/**
 * Stream a download to the browser. The snapshot is taken BEFORE anything is sent, so a snapshot problem is an
 * ordinary error reply. If a file then changes in place during packing, or the download is cancelled, packing
 * stops, the snapshot is removed, and the download is cut off (never handed over as if it were good).
 * One download at a time.
 */
function stream(res, opts) {
  opts = opts || {};
  if (downloading >= 1) return Promise.reject(err('busy', 'A backup is already being downloaded — wait for it to finish, then try again.'));
  downloading++;
  const done = function () { downloading = Math.max(0, downloading - 1); };
  return prepare(opts).then(function (snap) {
    if (res.destroyed || res.writableEnded) { release(snap); throw err('aborted', 'The download was cancelled.'); }
    const encrypted = !opts.redact && keyOk(opts.encryptKey);
    const name = 'liberty-backup-' + stampOf(snap.at) + (opts.redact ? '-TEST-COPY-CONFIDENTIAL' : '') + '.tar.gz' + (encrypted ? '.enc' : '');
    res.writeHead(200, Object.assign({ 'Content-Type': encrypted ? 'application/octet-stream' : 'application/gzip', 'Content-Disposition': 'attachment; filename="' + name + '"', 'Cache-Control': 'no-store', 'X-Backup-Encrypted': encrypted ? 'yes' : 'no' }, opts.headers || {}));
    // Encrypted downloads: the archive is encrypted as it is produced (same format as off-site backups: "LBK1"…), never sent in plaintext.
    let out = res;
    if (encrypted) { out = crypt.encryptStream(opts.encryptKey); out.pipe(res); res.on('close', function () { if (!out.writableFinished) out.destroy(); }); res.on('error', function (e) { out.destroy(e); }); }
    // A download that stops reading (stalled connection) must not hold the snapshot or block the nightly backup:
    // cut it off after STALL_MS with no progress, and after MAX_DOWNLOAD_MS in total.
    const stallMs = opts.stallMs || STALL_MS, maxMs = opts.maxDownloadMs || MAX_DOWNLOAD_MS;
    const stop = function (why) { try { res.destroy(err('aborted', why)); } catch (x) { /* closed */ } };
    if (typeof res.setTimeout === 'function') res.setTimeout(stallMs, function () { stop('The download stalled.'); });
    const cap = setTimeout(function () { stop('The download took too long.'); }, maxMs);   // always cleared when packing ends
    let lastProgress = Date.now();
    const watch = setInterval(function () { if (Date.now() - lastProgress > stallMs) stop('The download stalled.'); }, Math.max(50, Math.floor(stallMs / 4)));
    const clear = function () { clearTimeout(cap); clearInterval(watch); };
    return packSnapshot(out, snap, Object.assign({}, opts, { onProgress: function () { lastProgress = Date.now(); } })).then(function (r) { clear(); return r; }, function (e) { clear(); throw e; }).catch(function (e) { try { res.destroy(e); } catch (x) { /* closed */ } throw Object.assign(e, { headersSent: true }); });
  }).then(function (r) { done(); return r; }, function (e) { done(); throw e; });
}

/** A file stream that encrypts everything written to it (same "LBK1" format as off-site backups). */
function encryptedFile(file, key) {
  const enc = crypt.encryptStream(key), ws = fs.createWriteStream(file);
  enc.pipe(ws); ws.on('error', function (e) { enc.destroy(e); });
  return { stream: enc, finished: new Promise(function (ok, bad) { ws.on('finish', ok); ws.on('error', bad); enc.on('error', bad); }) };
}

/** Write a backup to a file, retrying (fresh snapshot) if a file changed in place while packing. Resolves with { file, manifest, archive }. */
function toFile(file, opts) {
  opts = opts || {};
  const attempts = opts.attempts || 3;
  function once(n) {
    return prepare(Object.assign({ waitMs: 15 * 60e3 }, opts)).then(function (snap) {
      if (opts.checkSpace) { try { opts.checkSpace(snap); } catch (e) { release(snap); throw e; } }
      if (opts.afterSnapshot) { try { opts.afterSnapshot(snap, n); } catch (e) { /* test hook */ } }
      const made = opts.makeStream ? opts.makeStream(file) : keyOk(opts.encryptKey) ? encryptedFile(file, opts.encryptKey) : fs.createWriteStream(file);
      const ws = made.stream || made;
      const finished = made.finished || new Promise(function (ok, bad) { ws.on('finish', ok); ws.on('error', bad); });
      finished.catch(function () { /* reported by packSnapshot */ });
      return Promise.all([packSnapshot(ws, snap, Object.assign({}, opts, { attempt: n })), finished]).then(function (v) { return Object.assign({ file: file }, v[0]); }, function (e) { try { ws.destroy(); } catch (x) { /* ignore */ } throw e; });
    }).catch(function (e) {
      if (e && e.code === 'inconsistent' && n < attempts) return new Promise(function (r) { setTimeout(r, opts.retryDelayMs != null ? opts.retryDelayMs : 3000); }).then(function () { return once(n + 1); });
      throw e;
    });
  }
  return once(1);
}

module.exports = { financePresent: financePresent, ENCRYPTION_REQUIRED_MSG: ENCRYPTION_REQUIRED_MSG, CONFIDENTIAL: CONFIDENTIAL, HOT_MS: HOT_MS, release: release, pack: pack, prepare: prepare, packSnapshot: packSnapshot, stream: stream, toFile: toFile, snapshot: snapshot, cleanStale: cleanStale, walk: walk, header: header,
  FORMAT: FORMAT, SNAP_PREFIX: SNAP_PREFIX, SECRET_FILES: SECRET_FILES, SECRET_FILE_RE: SECRET_FILE_RE, SECRET_FIELDS: SECRET_FIELDS };
