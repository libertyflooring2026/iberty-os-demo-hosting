'use strict';
/**
 * Crash-safe file operations for the receivables ledger.
 *
 *  - writeAtomic: write a temp file, fsync it, rename over the target, fsync the folder. After a crash the file is either
 *    the old version or the new one, never half of each and never empty.
 *  - appendLine: append one line and fsync, so a line reported as written survives a power cut.
 *  - tail / repairTail: read the last complete lines of the event log; cut off a half-written last line (kept aside in
 *    *.torn so nothing is silently lost).
 *  - lock: a lock file so only one process changes the ledger at a time (Render runs one instance with this disk, but a
 *    restart or a mis-set second instance must never interleave writes). A lock left by a process that died is taken over.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

function fsyncDir(dir) { try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch (e) { /* not supported on every filesystem */ } }

function crashPoint(name) {
  // tests only: kill this process at a named point to prove recovery (never set in production)
  if (process.env.AR_TEST_MODE === '1' && process.env.AR_TEST_CRASH === name) process.kill(process.pid, 'SIGKILL');
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  crashPoint('before_rename');
  fs.renameSync(tmp, file);
  fsyncDir(path.dirname(file));
}

function appendLine(file, line) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a');
  try {
    if (process.env.AR_TEST_MODE === '1' && process.env.AR_TEST_CRASH === 'mid_log') { fs.writeSync(fd, line.slice(0, Math.max(1, Math.floor(line.length / 2)))); fs.fsyncSync(fd); crashPoint('mid_log'); }
    fs.writeSync(fd, line + '\n'); fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

/** Remove leftover temp files from a crash before a rename (they were never committed). */
function cleanTemps(file) {
  const dir = path.dirname(file), base = path.basename(file) + '.tmp-';
  let n = 0; try { fs.readdirSync(dir).forEach(function (x) { if (x.indexOf(base) === 0) { try { fs.unlinkSync(path.join(dir, x)); n++; } catch (e) { /* next time */ } } }); } catch (e) { /* no folder */ }
  return n;
}

/**
 * The event log's last complete entry. If the file ends with a half-written line (a crash during an append), that part
 * is cut off and kept in <log>.torn. Returns { last: parsed entry or null, repaired: bytes cut }.
 */
function repairTail(file) {
  let st; try { st = fs.statSync(file); } catch (e) { return { last: null, repaired: 0 }; }
  if (!st.size) return { last: null, repaired: 0 };
  const fd = fs.openSync(file, 'r+');
  try {
    const want = Math.min(st.size, 1024 * 1024), buf = Buffer.alloc(want);
    fs.readSync(fd, buf, 0, want, st.size - want);
    let text = buf.toString('utf8'), cut = 0;
    if (text[text.length - 1] !== '\n') {
      const nl = text.lastIndexOf('\n');
      const keepBytes = nl < 0 ? (want === st.size ? 0 : -1) : Buffer.byteLength(text.slice(0, nl + 1));
      if (keepBytes < 0) throw new Error('event log line longer than 1 MB');
      const newSize = st.size - want + keepBytes;
      try { fs.appendFileSync(file + '.torn', JSON.stringify({ at: new Date().toISOString(), fragment: text.slice(nl + 1) }) + '\n'); } catch (e) { /* evidence only */ }
      fs.ftruncateSync(fd, newSize); fs.fsyncSync(fd);
      cut = st.size - newSize; text = text.slice(0, nl + 1);
    }
    const lines = text.split('\n').filter(Boolean);
    let last = null;
    for (let i = lines.length - 1; i >= 0 && !last; i--) { try { last = JSON.parse(lines[i]); } catch (e) { last = null; } }
    return { last: last, repaired: cut };
  } finally { fs.closeSync(fd); }
}

// ---------------------------------------------------------------- the lock
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
const STALE_MS = 5 * 60000;   // a lock from another machine is only taken over after 5 minutes (on one machine: when its process is gone)
const heldHere = {};          // locks this process holds right now (re-entrant: a nested call runs inside the same lock)
/** Break a lock judged stale without racing another process doing the same: move it aside under a unique name, check it
 *  is still the one we judged stale, then delete it. Returns true when it was ours to break. */
function breakStale(lockFile, judged) {
  const aside = lockFile + '.stale-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  try { fs.renameSync(lockFile, aside); } catch (e) { return false; }   // someone else moved or released it first
  let now = null; try { now = fs.readFileSync(aside, 'utf8'); } catch (e) { now = null; }
  if (judged !== null && now !== judged) { try { fs.renameSync(aside, lockFile); } catch (e) { /* it is gone; ok */ } return false; }   // a fresh lock: put it back
  try { fs.unlinkSync(aside); } catch (e) { /* gone */ }
  return true;
}
/** Run fn while holding the lock. Throws { code:'busy' } if another live process holds it. */
function withLock(lockFile, fn) {
  if (heldHere[lockFile]) return fn();
  const me = JSON.stringify({ pid: process.pid, host: os.hostname(), at: new Date().toISOString() });
  let fd = null;
  for (let attempt = 0; attempt < 2 && fd === null; attempt++) {
    try { fd = fs.openSync(lockFile, 'wx'); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let raw = null; try { raw = fs.readFileSync(lockFile, 'utf8'); } catch (e2) { raw = null; }
      let held = null; try { held = raw ? JSON.parse(raw) : null; } catch (e2b) { held = null; }
      let age = 0; try { age = Date.now() - fs.statSync(lockFile).mtimeMs; } catch (e3) { age = 0; }
      const dead = held && held.host === os.hostname() && held.pid !== process.pid && !alive(held.pid);
      const mine = held && held.host === os.hostname() && held.pid === process.pid;   // left by this process (an earlier crash of a request)
      if (dead || mine || age > STALE_MS || (!held && age > 2000)) { breakStale(lockFile, raw); continue; }
      const err = new Error('The receivables ledger is busy. Try again in a moment.'); err.code = 'busy'; err.friendly = err.message; err.status = 503; throw err;
    }
  }
  if (fd === null) { const err = new Error('The receivables ledger is busy. Try again in a moment.'); err.code = 'busy'; err.friendly = err.message; err.status = 503; throw err; }
  try { fs.writeSync(fd, me); } finally { fs.closeSync(fd); }
  heldHere[lockFile] = true;
  try { return fn(); } finally { delete heldHere[lockFile]; try { if (fs.readFileSync(lockFile, 'utf8') === me) fs.unlinkSync(lockFile); } catch (e) { /* gone */ } }
}

module.exports = { writeAtomic, appendLine, repairTail, cleanTemps, withLock, crashPoint };
