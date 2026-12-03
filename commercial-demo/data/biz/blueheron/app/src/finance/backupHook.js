'use strict';
/**
 * How the Financial Command Center joins the app's backups (src/backup.js).
 *
 *  - The live database files (finance.db, -wal, -shm) are NOT hard-linked or copied as-is: during the
 *    backup's frozen moment a consistent, self-contained copy is written straight into the snapshot with
 *    SQLite's VACUUM INTO (or, when this process does not have the database open — so nothing can be
 *    writing it — the files are copied together).
 *  - Scratch OCR folders (finance/tmp) are never backed up.
 *  - Original documents (finance/docs) are ordinary files and are backed up like photos — still
 *    encrypted with FIN_DATA_KEY, which is NOT in the backup (keep it separately; see FINANCE.md).
 *  - TEST COPIES (the "safe to hand over" restore-test download) leave out ALL financial data.
 */
const fs = require('fs');
const path = require('path');

const LIVE = ['finance.db', 'finance.db-wal', 'finance.db-shm'];

function financeRoot(dataRoot) {
  let dir; try { dir = require('./db').dataDir(); } catch (e) { return null; }
  const r = path.resolve(dir), root = path.resolve(dataRoot);
  return r.indexOf(root + path.sep) === 0 ? r : null;
}

/** True when the configured finance folder lies inside the app (code) folder but not inside the data folder — backups must then refuse (src/backup.js). */
function insideApp(appRoot, dataRoot) {
  if (dataRoot && financeRoot(dataRoot)) return false;   // inside the data folder: handled (and excluded from the app walk) normally
  let dir; try { dir = path.resolve(require('./db').dataDir()); } catch (e) { return false; }
  const app = path.resolve(appRoot), skipped = path.join(app, 'data');   // backup.js never packs <app>/data (nor node_modules/.git)
  if (dir !== app && dir.indexOf(app + path.sep) !== 0) return false;
  if (dir === skipped || dir.indexOf(skipped + path.sep) === 0) return false;
  if (/(^|[\\/])(node_modules|\.git)([\\/]|$)/.test(path.relative(app, dir))) return false;
  return fs.existsSync(dir);
}

/** Leave these out of the normal file walk. */
function exclude(dataRoot, abs) {
  const fr = financeRoot(dataRoot); if (!fr) return false;
  const a = path.resolve(abs);
  if (a === path.join(fr, 'tmp') || a.indexOf(path.join(fr, 'tmp') + path.sep) === 0) return true;
  return path.dirname(a) === path.join(fr, 'db') && LIVE.indexOf(path.basename(a)) >= 0;
}

function estimateBytes(dataRoot) {
  const fr = financeRoot(dataRoot); if (!fr) return 0;
  let n = 0; LIVE.forEach(function (f) { try { n += fs.statSync(path.join(fr, 'db', f)).size; } catch (e) { /* absent */ } });
  return n;
}

/**
 * Called inside the backup's synchronous frozen moment. Writes the consistent database copy into the
 * snapshot folder and returns backup file entries for it.
 */
function capture(dataRoot, snapDir) {
  const fr = financeRoot(dataRoot); if (!fr) return [];
  const live = path.join(fr, 'db', 'finance.db');
  if (!fs.existsSync(live)) return [];
  const rel = path.relative(path.resolve(dataRoot), live).split(path.sep).join('/');
  const dest = path.join(snapDir, 'data', rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const db = require('./db');
  let isOpen = false; try { const f = db.openFile(); isOpen = !!f && path.resolve(f) === path.resolve(live); } catch (e) { isOpen = false; }
  const out = [];
  if (isOpen) {
    db.snapshotTo(dest);   // VACUUM INTO: one consistent copy, WAL included
    const st = fs.statSync(dest);
    out.push({ rel: rel, staged: dest, size: st.size, mtime: st.mtime, mtimeMs: st.mtimeMs });
  } else {
    ['finance.db', 'finance.db-wal'].forEach(function (f) {
      const src = path.join(fr, 'db', f); if (!fs.existsSync(src)) return;
      const r = path.relative(path.resolve(dataRoot), src).split(path.sep).join('/'), d = path.join(snapDir, 'data', r);
      fs.copyFileSync(src, d); const st = fs.statSync(d);
      out.push({ rel: r, staged: d, size: st.size, mtime: st.mtime, mtimeMs: st.mtimeMs });
    });
  }
  return out;
}

/** Does this data folder hold Finance data (its database or any stored original)? Decides whether a full backup must be encrypted. */
function present(dataRoot) {
  const fr = financeRoot(dataRoot); if (!fr) return false;
  if (fs.existsSync(path.join(fr, 'db', 'finance.db'))) return true;
  try { return fs.readdirSync(path.join(fr, 'docs'), { recursive: true }).some(function (n) { return /\.lfe$/.test(String(n)); }); } catch (e) { return false; }
}

/** In a test copy: is this archive path financial data? */
function isFinancePath(dataRoot, archivePath) {
  const fr = financeRoot(dataRoot); if (!fr) return false;
  const rel = path.relative(path.resolve(dataRoot), fr).split(path.sep).join('/');
  return archivePath === 'data/' + rel || archivePath.indexOf('data/' + rel + '/') === 0;
}

module.exports = { insideApp: insideApp, present: present, exclude: exclude, capture: capture, estimateBytes: estimateBytes, isFinancePath: isFinancePath };
