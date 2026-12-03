'use strict';
/**
 * Record counts for a Liberty OS data folder — the same numbers are taken when a backup is made and again after
 * it is restored, so the two can be compared. Read-only. Works on any data folder (live disk or a restored copy).
 */
const fs = require('fs');
const path = require('path');

function readJSON(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return undefined; } }
function exists(f) { try { return fs.existsSync(f); } catch (e) { return false; } }
function filesIn(dir) {
  let n = 0, bytes = 0;
  (function go(d) {
    let names = []; try { names = fs.readdirSync(d); } catch (e) { return; }
    names.forEach(function (x) { if (x === 'backup-status.json' || x.indexOf('.backup-snapshot-') === 0 || /\.tmp(-\d+-\d+)?$/.test(x)) return;   // backup bookkeeping, a snapshot in progress, temp files aren't data
      const p = path.join(d, x); let st; try { st = fs.statSync(p); } catch (e) { return; } if (st.isDirectory()) go(p); else { n++; bytes += st.size; } });
  })(dir);
  return { files: n, bytes: bytes };
}
function num(v) { const x = Number(v); return isFinite(x) ? x : 0; }
function cents(x) { return Math.round(x * 100) / 100; }
function arr(v) { return Array.isArray(v) ? v.length : (v && Array.isArray(v.items) ? v.items.length : null); }
function n(v) { if (Array.isArray(v)) return v.length; if (v && typeof v === 'object') return Object.keys(v).length; return null; }

/** { label: count } — only what exists in this folder; a missing store is simply absent (not 0). */
function counts(root) {
  const out = {};
  const put = function (k, v) { if (v !== null && v !== undefined) out[k] = v; };
  // shared records (sync collections): live records and deleted markers kept separately
  ['clients', 'quotes', 'jobs', 'events', 'sampleCheckouts'].forEach(function (c) {
    const d = readJSON(path.join(root, 'sync_' + c + '.json'));
    if (d && d.items) {
      const ids = Object.keys(d.items); let live = 0, deleted = 0;
      ids.forEach(function (id) { const e = d.items[id]; if (e && e.deleted) deleted++; else if (e && e.data) live++; });
      put(c, live); if (deleted) put(c + ' (deleted markers)', deleted);
    }
  });
  const realtors = readJSON(path.join(root, 'realtors.json'));
  if (Array.isArray(realtors)) {
    put('realtors', realtors.length);
    put('realtor timeline entries', realtors.reduce(function (s, r) { return s + ((r && r.activities) || []).length; }, 0));
    put('realtor yard-sign listings', realtors.reduce(function (s, r) { return s + ((r && r.listings) || []).length; }, 0));
  }
  const o = readJSON(path.join(root, 'outreach.json'));
  if (o && typeof o === 'object') { put('outreach strategies', arr(o.playbooks)); put('outreach sequences', arr(o.enrollments)); put('outreach tasks', arr(o.tasks)); }
  put('open-house visits', arr(readJSON(path.join(root, 'open-houses.json'))));
  put('realtor office visits', arr(readJSON(path.join(root, 'office-visits.json'))));
  const sc = readJSON(path.join(root, 'scripts.json'));
  if (sc && sc.overrides && typeof sc.overrides === 'object') put('edited scripts', Object.keys(sc.overrides).length);
  const team = readJSON(path.join(root, 'team.json'));
  if (team) put('team members', n(Array.isArray(team) ? team : team.employees));
  const po = readJSON(path.join(root, 'purchase_orders.json'));
  if (po) put('purchase orders', n(po.pos));
  const pay = readJSON(path.join(root, 'payrilla_payments.json'));
  if (pay) {
    put('payments', n(pay.payments));
    const list = pay.payments && typeof pay.payments === 'object' ? Object.keys(pay.payments).map(function (k) { return pay.payments[k]; }) : [];
    put('payments total $', cents(list.reduce(function (s, p) { return s + (p && p.kind !== 'refund' && p.kind !== 'void' && p.state !== 'voided' && p.state !== 'declined' ? num(p.amount) : 0); }, 0)));
    put('payments tied to an invoice / PO / order', list.filter(function (p) { return p && (p.invoice || p.po || p.order); }).length);
  }
  const down = readJSON(path.join(root, 'down_clients.json'));
  if (down) {
    const dl = Array.isArray(down) ? down : (down.clients || []);
    put('$100 Down clients', n(dl));
    if (Array.isArray(dl)) {
      const pays = dl.reduce(function (a, c) { return a.concat((c && c.payments) || []); }, []);
      put('$100 Down payments applied', pays.length);
      put('$100 Down payments total $', cents(pays.reduce(function (s, p) { return s + num(p && p.amount); }, 0)));
      put('$100 Down contract total $', cents(dl.reduce(function (s, c) { return s + num(c && c.contractTotal); }, 0)));
      put('$100 Down balance owed $', cents(dl.reduce(function (s, c) { const paid = ((c && c.payments) || []).reduce(function (t, p) { return t + num(p && p.amount); }, 0); return s + Math.max(0, num(c && c.contractTotal) - paid); }, 0)));
    }
  }
  // signed quotes: the customer-signed quote pages (each records who signed, when, and the signed total)
  const qsDir = path.join(root, 'quote_shares');
  if (exists(qsDir)) {
    let names = []; try { names = fs.readdirSync(qsDir); } catch (e) { names = []; }
    const signed = names.filter(function (f) { return /^([a-f0-9]{32}|[a-hj-km-np-z2-9]{10})\.json$/.test(f); }).map(function (f) { return readJSON(path.join(qsDir, f)); }).filter(function (s) { return s && s.accepted; });
    put('signed quotes', signed.length);
    put('signed quotes total $', cents(signed.reduce(function (s, x) { return s + num(x.accepted.total); }, 0)));
    put('signed quotes tied to a client', signed.filter(function (x) { return x.clientId; }).length);
  }
  const kb = readJSON(path.join(root, 'knowledge', 'documents.json'));
  if (Array.isArray(kb)) {
    put('knowledge documents (all versions)', kb.length);
    const act = kb.filter(function (d) { return d && d.status === 'active'; });
    put('knowledge documents active', act.length);
    put('knowledge sections (active)', act.reduce(function (s, d) {
      const c = readJSON(path.join(root, 'knowledge', 'chunks', d.documentId + '.json')); return s + (Array.isArray(c) ? c.length : 0);
    }, 0));
  }
  // attachments / documents kept as files
  [['quote_shares', 'signed + shared quote pages'], ['client_photos', 'client photo files'], ['installers', 'installer files'], ['work_orders', 'work order files'], ['job_times', 'install time records'], ['job_photos', 'job photo files'],
    ['knowledge/files', 'knowledge PDF files'], ['vendor_bill_files', 'vendor invoice files'], ['tax_w9', 'W-9 copies (encrypted)'], ['jobber', 'Imported mirror files'], ['rollmaster', 'Catalog catalog files']].forEach(function (x) {
    const d = path.join(root, x[0]); if (!exists(d)) return;
    const f = filesIn(d); if (!f.files) return;   // an empty folder holds nothing to restore (and isn't stored in the archive)
    put(x[1], f.files); put(x[1] + ' (MB)', Math.round(f.bytes / 104857.6) / 10);
  });
  // Financial Command Center: only WHETHER it exists. These counts appear in backup status, the off-site summary
  // and test copies, which are readable without a finance session — so no finance numbers or totals go here.
  // (Finance restores are verified through the finance module itself: scripts/test-finance-backup.js.)
  if (exists(path.join(root, 'finance', 'db', 'finance.db'))) put('finance data', 'present (details only inside Finance)');
  // everything else, without the finance folder (its file count and size would say how much Finance holds)
  const all = filesIn(root), fin = exists(path.join(root, 'finance')) ? filesIn(path.join(root, 'finance')) : { files: 0, bytes: 0 };
  put('all files', all.files - fin.files); put('all data (MB)', Math.round((all.bytes - fin.bytes) / 104857.6) / 10);
  return out;
}

module.exports = { counts: counts };
