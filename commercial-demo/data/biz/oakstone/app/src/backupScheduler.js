'use strict';
/**
 * Scheduled OFF-SITE backups (outside Render): every night the whole data disk + the app is packed into one archive
 * (src/backup.js), encrypted (AES-256-GCM, src/backupCrypt.js), uploaded to S3-compatible storage (src/s3.js),
 * checked after upload, and old copies are pruned by a retention rule. Every run is recorded; failures and
 * "no successful backup for too long" send an alert by email and text to the admins, and show in the app.
 *
 * Environment (Render → Environment; nothing here is secret in the code):
 *   BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_REGION, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY  (see src/s3.js)
 *   BACKUP_ENCRYPTION_KEY   64 hex characters (generate once, keep a copy in your password manager — needed to restore)
 *   BACKUP_HOUR             hour of the night to run, Eastern time (default 2 = 2 AM)
 *   BACKUP_KEEP_DAILY / BACKUP_KEEP_WEEKLY / BACKUP_KEEP_MONTHLY   retention (default 14 / 8 / 12)
 *   BACKUP_PREFIX           folder inside the bucket (default liberty-os/)
 *   BACKUP_SCHEDULE=off     turns the schedule off (manual runs still work)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');
const logger = require('./logger');
const backup = require('./backup');
const s3 = require('./s3');
const crypt = require('./backupCrypt');
const crypto = require('crypto');

const DATA_ROOT = path.dirname(config.ai.dataDir);
const APP_ROOT = path.join(__dirname, '..');
const STATUS_FILE = process.env.BACKUP_STATUS_FILE || path.join(DATA_ROOT, 'backup-status.json');
const TZ = process.env.LIBERTY_TIMEZONE || 'America/New_York';
const STALE_HOURS = 26;

function env(n, d) { const v = process.env[n]; return v == null || v === '' ? d : v; }
function num(n, d) { const v = Number(env(n, d)); return isFinite(v) ? v : d; }
function prefix() { let p = String(env('BACKUP_PREFIX', 'liberty-os/')); if (p && !/\/$/.test(p)) p += '/'; return p.replace(/^\/+/, ''); }
function nowISO() { return new Date().toISOString(); }
function etParts(d) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(d || new Date());
  const g = function (t) { return (f.filter(function (x) { return x.type === t; })[0] || {}).value; };
  return { ymd: g('year') + '-' + g('month') + '-' + g('day'), hour: Number(g('hour')) };
}

function readStatus() { try { return JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8')); } catch (e) { return { history: [] }; } }
function writeStatus(s) { const tmp = STATUS_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(s, null, 1)); fs.renameSync(tmp, STATUS_FILE); }
function record(entry) {
  const s = readStatus(); s.history = [entry].concat(s.history || []).slice(0, 90);
  s.lastAttemptAt = entry.at;
  if (entry.ok) { s.lastSuccessAt = entry.at; s.lastSuccess = entry; s.consecutiveFailures = 0; s.lastError = null; s.staleAlertAt = null; }
  else { s.consecutiveFailures = (s.consecutiveFailures || 0) + 1; s.lastError = { at: entry.at, message: entry.error, stage: entry.stage }; }
  writeStatus(s); return s;
}

/** A short fingerprint of the encryption key (reveals nothing about the key): lets you check the copy in your password manager is the same key. */
function keyFingerprint(key) { return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16); }
function settings() {
  const key = crypt.keyFrom(process.env.BACKUP_ENCRYPTION_KEY);
  return { storage: s3.describe(), encrypted: !!key, financeRequiresKey: !key && backup.financePresent(DATA_ROOT), keyFingerprint: key ? keyFingerprint(key) : null, keyProblem: process.env.BACKUP_ENCRYPTION_KEY && !key ? 'BACKUP_ENCRYPTION_KEY must be 64 hex characters' : null,
    hourET: num('BACKUP_HOUR', 2), schedule: env('BACKUP_SCHEDULE', 'on') !== 'off', prefix: prefix(),
    keep: { daily: num('BACKUP_KEEP_DAILY', 14), weekly: num('BACKUP_KEEP_WEEKLY', 8), monthly: num('BACKUP_KEEP_MONTHLY', 12) } };
}

// ---------- alerts: email + text to the admins, and remembered for the app ----------
function alert(subject, text) {
  let qs, team; try { qs = require('./quoteShare'); team = require('./team/teamStore'); } catch (e) { return Promise.resolve(); }
  const admins = team.list().filter(function (p) { return p.role === 'admin'; });
  const jobs = [];
  const wrap = function (who, channel, p) { return Promise.resolve(p).then(function (r) { return { who: who, channel: channel, ok: !!(r && r.ok), error: r && !r.ok ? String(r.error || r.message || 'not sent').slice(0, 120) : null }; }, function (e) { return { who: who, channel: channel, ok: false, error: String(e && e.message || e).slice(0, 120) }; }); };
  admins.forEach(function (p) {
    if (p.email) jobs.push(wrap(p.name, 'email', qs.sendEmail(p.email, subject, '<p>' + String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>') + '</p>', text)));
    if (p.phone && qs.sendSms) jobs.push(wrap(p.name, 'text', qs.sendSms(p.phone, 'Liberty OS: ' + subject + '. ' + String(text).split('\n')[0])));
  });
  logger.warn('backup alert', { subject: subject, to: admins.map(function (p) { return p.name; }) });
  return Promise.all(jobs).then(function (r) {
    const s = readStatus();
    s.lastAlert = { at: nowISO(), subject: subject, sent: r.filter(function (x) { return x.ok; }).length, attempted: r.length,
      emails: r.filter(function (x) { return x.channel === 'email' && x.ok; }).length, texts: r.filter(function (x) { return x.channel === 'text' && x.ok; }).length,
      failed: r.filter(function (x) { return !x.ok; }).map(function (x) { return x.who + ' ' + x.channel + ': ' + x.error; }) };
    writeStatus(s);
  });
}

// ---------- retention: keep the newest N daily, the first of each of the last W weeks, the first of each of the last M months ----------
function keyTime(k) { const m = k.match(/(\d{4})-(\d{2})-(\d{2})-(\d{2})-(\d{2})-(\d{2})/); return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null; }
function toKeep(keys, keep) {
  const arch = keys.filter(function (k) { return /\.tar\.gz(\.enc)?$/.test(k) && keyTime(k) != null; }).sort(function (a, b) { return keyTime(b) - keyTime(a); });
  const kept = {};
  arch.slice(0, keep.daily).forEach(function (k) { kept[k] = 'daily'; });
  const weeks = {}, months = {};
  arch.slice().reverse().forEach(function (k) {   // oldest first → the first backup of each week / month
    const d = new Date(keyTime(k)), wk = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - d.getUTCDay())).toISOString().slice(0, 10), mo = d.toISOString().slice(0, 7);
    if (!weeks[wk]) weeks[wk] = k; if (!months[mo]) months[mo] = k;
  });
  Object.keys(weeks).sort().reverse().slice(0, keep.weekly).forEach(function (w) { if (!kept[weeks[w]]) kept[weeks[w]] = 'weekly'; });
  Object.keys(months).sort().reverse().slice(0, keep.monthly).forEach(function (m) { if (!kept[months[m]]) kept[months[m]] = 'monthly'; });
  return kept;
}
function prune() {
  const st = settings();
  return s3.list(st.prefix + 'backups/').then(function (objs) {
    const keys = objs.map(function (o) { return o.key; });
    const kept = toKeep(keys, st.keep);
    const base = function (k) { return k.replace(/(\.tar\.gz(\.enc)?)(\.sha256|\.manifest\.json)?$/, ''); };
    const keepBases = {}; Object.keys(kept).forEach(function (k) { keepBases[base(k)] = 1; });
    const gone = keys.filter(function (k) { return keyTime(k) != null && !keepBases[base(k)]; });
    return gone.reduce(function (p, k) { return p.then(function () { return s3.del(k); }); }, Promise.resolve()).then(function () { return { kept: Object.keys(kept).length, deleted: gone.length }; });
  });
}

// ---------- one backup run ----------
let running = null;
function run(reason, by) {
  if (running) return running;
  const st = settings();
  const t0 = Date.now(), stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'liberty-backup-'));
  const plain = path.join(work, 'liberty-backup-' + stamp + '.tar.gz');
  let stage = 'check settings', result = null, upload = null, finalFile = plain;
  const entry = { at: nowISO(), reason: reason || 'manual', by: by || 'schedule', ok: false };
  running = Promise.resolve().then(function () {
    if (!st.storage.configured) throw Object.assign(new Error('Off-site storage is not set up (BACKUP_S3_* settings).'), { code: 'not_configured' });
    if (st.keyProblem) throw new Error(st.keyProblem);
    if (st.financeRequiresKey) throw Object.assign(new Error(backup.ENCRYPTION_REQUIRED_MSG), { code: 'encryption_required' });
    stage = 'snapshot + pack';
    // Encrypted while it is written: only ONE archive file ever exists in the temp folder (never on the data disk).
    // backup.js itself refuses a plaintext full backup when Finance data is present (code encryption_required).
    finalFile = st.encrypted ? plain + '.enc' : plain;
    return backup.toFile(finalFile, { checkSpace: tmpSpaceCheck, encryptKey: st.encrypted ? crypt.keyFrom(process.env.BACKUP_ENCRYPTION_KEY) : null, dataRoot: DATA_ROOT, appRoot: APP_ROOT, by: by || 'schedule', reason: 'off-site ' + (reason || 'manual'), excludeData: function (abs) { return path.resolve(abs) === path.resolve(STATUS_FILE); } });
  }).then(function (r) {
    result = r;
  }).then(function () {
    stage = 'upload';
    const key = st.prefix + 'backups/' + path.basename(finalFile);
    return s3.putFile(key, finalFile, st.encrypted ? 'application/octet-stream' : 'application/gzip').then(function (u) { upload = u; });
  }).then(function () {
    stage = 'upload checksum + summary';
    const m = result.manifest;
    const summary = { format: m.format, appVersion: m.appVersion, startedAt: m.startedAt, finishedAt: m.finishedAt, reason: m.reason, encrypted: st.encrypted,
      keyFingerprint: st.keyFingerprint, consistency: m.consistency, warnings: m.warnings,
      archive: { key: upload.key, bytes: upload.size, sha256: upload.sha256, plainSha256: result.archive.sha256 }, dataFiles: m.dataFiles, appFiles: m.appFiles, bytes: m.bytes, counts: m.counts, skipped: m.skipped };
    return s3.putText(upload.key + '.sha256', upload.sha256 + '  ' + path.basename(upload.key) + '\n')
      .then(function () { return s3.putText(upload.key + '.manifest.json', JSON.stringify(summary, null, 1), 'application/json'); });
  }).then(function () {
    stage = 'verify upload';
    return s3.head(upload.key).then(function (h) {
      if (h.size !== upload.size) throw new Error('Uploaded size ' + h.size + ' does not match ' + upload.size);
      if (/^[a-f0-9]{32}$/.test(h.etag) && h.etag !== upload.md5) throw new Error('Uploaded copy does not match (ETag)');
    });
  }).then(function () {
    stage = 'retention';
    return prune().catch(function (e) { return { error: e.message }; });
  }).then(function (pr) {
    entry.ok = true; entry.key = upload.key; entry.bytes = upload.size; entry.sha256 = upload.sha256; entry.encrypted = st.encrypted;
    entry.files = result.manifest.dataFiles + result.manifest.appFiles; entry.dataBytes = result.manifest.bytes; entry.counts = result.manifest.counts;
    entry.skipped = result.manifest.skipped; entry.retention = pr; entry.warnings = result.manifest.warnings || [];
    entry.consistency = { pausedMs: result.manifest.consistency.pausedMs, attempts: result.manifest.consistency.attempts, copied: result.manifest.consistency.copiedFiles, linked: result.manifest.consistency.linkedFiles, jsonChecked: result.manifest.consistency.jsonFilesChecked };
    entry.keyFingerprint = st.keyFingerprint; entry.seconds = Math.round((Date.now() - t0) / 100) / 10;
    record(entry);
    logger.info('off-site backup done', { key: entry.key, mb: Math.round(entry.bytes / 104857.6) / 10, seconds: entry.seconds, pruned: pr && pr.deleted, pausedMs: entry.consistency.pausedMs, warnings: entry.warnings.length });
    if (entry.warnings.length) return alert('Backup made, with a warning', 'The Liberty OS off-site backup was made, but: ' + entry.warnings.join(' ') + '\nOpen Tools → Management → Backups.').then(function () { return entry; });
    return entry;
  }).catch(function (e) {
    entry.ok = false; entry.stage = stage; entry.error = e && e.message ? e.message : String(e); entry.seconds = Math.round((Date.now() - t0) / 100) / 10;
    const s = record(entry);
    logger.warn('off-site backup FAILED', { stage: stage, error: entry.error });
    if (e && e.code === 'not_configured' && entry.reason === 'scheduled') return entry;   // nothing to alert about until it is set up
    return alert('Backup FAILED', 'The Liberty OS off-site backup failed at "' + stage + '": ' + entry.error + '\n' + (s.lastSuccessAt ? 'Last good backup: ' + new Date(s.lastSuccessAt).toLocaleString('en-US', { timeZone: TZ }) + ' ET.' : 'There has been no successful off-site backup yet.') + '\nOpen Tools → Management → Backups.').then(function () { return entry; });
  }).then(function (x) {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch (e) { /* temp */ }
    running = null; return x;
  });
  return running;
}

// ---------- the schedule (checked every 15 minutes) ----------
let timer = null;
function tick() {
  const st = settings(); if (!st.storage.configured || !st.schedule) return;
  const s = readStatus(), now = new Date(), et = etParts(now);
  const lastOkDay = s.lastSuccessAt ? etParts(new Date(s.lastSuccessAt)).ymd : null;
  const triedRecently = s.lastAttemptAt && now - new Date(s.lastAttemptAt) < 60 * 60e3;
  const failuresToday = (s.history || []).filter(function (h) { return !h.ok && etParts(new Date(h.at)).ymd === et.ymd; }).length;
  if (et.hour >= st.hourET && lastOkDay !== et.ymd && !triedRecently && failuresToday < 3 && !running) run('scheduled', 'schedule');
  // no good backup for too long → one alert a day until fixed
  const ageH = s.lastSuccessAt ? (now - new Date(s.lastSuccessAt)) / 3600e3 : null;
  if ((ageH === null ? (s.firstConfiguredAt && now - new Date(s.firstConfiguredAt) > STALE_HOURS * 3600e3) : ageH > STALE_HOURS) && (!s.staleAlertAt || now - new Date(s.staleAlertAt) > 24 * 3600e3)) {
    s.staleAlertAt = nowISO(); writeStatus(s);
    alert('No backup for ' + (ageH === null ? 'over a day' : Math.floor(ageH) + ' hours'), 'Liberty OS has not made a successful off-site backup ' + (ageH === null ? 'since off-site backups were set up.' : 'since ' + new Date(s.lastSuccessAt).toLocaleString('en-US', { timeZone: TZ }) + ' ET.') + '\nOpen Tools → Management → Backups.');
  }
}
/** The archive is written to the temp folder (not the data disk): refuse up front if it can't fit. */
function tmpSpaceCheck(snap) {
  const bytes = snap.files.reduce(function (s, f) { return s + f.size; }, 0);
  let free = null; try { const s = fs.statfsSync(os.tmpdir()); free = s.bavail * s.bsize; } catch (e) { free = null; }
  if (free == null) throw Object.assign(new Error('Could not measure free space in the temp folder, so the backup was not made (fails safe).'), { code: 'no_space' });
  const need = bytes * 1.05 + 64 * 1048576;   // worst case: nothing compresses (photos), plus room to spare
  if (need > free) throw Object.assign(new Error('Not enough temp space to write the backup (needs about ' + Math.ceil(need / 1048576) + ' MB, ' + Math.floor(free / 1048576) + ' MB free). The data disk was not touched.'), { code: 'no_space' });
}
function start() {
  if (timer) return;
  try { const n = backup.cleanStale(DATA_ROOT); if (n) logger.info('backup: removed ' + n + ' leftover snapshot folder(s) from before the restart'); } catch (e) { /* next backup */ }
  const st = settings();
  if (st.storage.configured) { const s = readStatus(); if (!s.firstConfiguredAt) { s.firstConfiguredAt = nowISO(); writeStatus(s); } }
  timer = setInterval(function () { try { tick(); } catch (e) { logger.warn('backup schedule check failed', { msg: e.message }); } }, 15 * 60e3);
  if (timer.unref) timer.unref();
  setTimeout(function () { try { tick(); } catch (e) { /* next tick */ } }, 60e3).unref();
}

/** What the Backups screen shows. */
function status() {
  const s = readStatus(), st = settings(), now = new Date();
  const ageH = s.lastSuccessAt ? Math.round((now - new Date(s.lastSuccessAt)) / 360e3) / 10 : null;
  const health = !st.storage.configured ? 'not_set_up' : running ? 'running' : ageH === null ? (s.consecutiveFailures ? 'last_failed' : 'no_backup_yet') : ageH > STALE_HOURS ? 'stale' : (s.consecutiveFailures ? 'last_failed' : ((s.lastSuccess && (s.lastSuccess.warnings || []).length) ? 'warning' : 'ok'));
  return { health: health, running: !!running, settings: st, lastSuccessAt: s.lastSuccessAt || null, hoursSinceSuccess: ageH, lastSuccess: s.lastSuccess || null,
    lastAttemptAt: s.lastAttemptAt || null, lastError: s.lastError || null, consecutiveFailures: s.consecutiveFailures || 0, lastAlert: s.lastAlert || null,
    history: (s.history || []).slice(0, 30).map(function (h) { return { at: h.at, ok: h.ok, reason: h.reason, by: h.by, key: h.key || null, bytes: h.bytes || null, seconds: h.seconds, error: h.error || null, stage: h.stage || null, warnings: (h.warnings || []).length, pausedMs: h.consistency ? h.consistency.pausedMs : null, attempts: h.consistency ? h.consistency.attempts : null }; }),
    lastRestoreTest: s.lastRestoreTest || null };
}
function list() { return s3.list(settings().prefix + 'backups/'); }
/** Record the result of a restore test (run with scripts/restore-check.js) so the app shows when recovery was last proven. */
function recordRestoreTest(r) { const s = readStatus(); s.lastRestoreTest = Object.assign({ recordedAt: nowISO() }, r); writeStatus(s); return s.lastRestoreTest; }

/** Send a clearly-labelled TEST alert through the same email + text path a real failure uses. */
function testAlert(by) { return alert('TEST alert — backups', 'This is a test of the Liberty OS backup alerts, sent by ' + (by || 'someone') + '. If you got this by email and by text, failure alerts will reach you. Nothing is wrong.').then(function () { return readStatus().lastAlert; }); }

module.exports = { testAlert: testAlert, keyFingerprint: keyFingerprint, run: run, start: start, tick: tick, status: status, list: list, prune: prune, toKeep: toKeep, settings: settings, recordRestoreTest: recordRestoreTest, STATUS_FILE: STATUS_FILE, _etParts: etParts };
