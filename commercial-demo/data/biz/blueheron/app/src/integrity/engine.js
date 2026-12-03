'use strict';
/**
 * DATA HEALTH REPORT — reads the live stores (read-only), runs src/integrity/checks.js, and says plainly what it found.
 *
 *  - Nothing is written, repaired, merged or deleted. The only side effect of reading is the one store.readJSON already has:
 *    a damaged file is copied aside before anything else can save over it.
 *  - An area whose data could not be read is "not_verified", never "healthy".
 *  - The report carries the app version (the deployed commit) and when it was made, so an old report is never read as current.
 *
 * Used by GET /api/integrity/report (Marcus only) and by scripts/integrity-check.js (against a restored backup copy).
 */
const store = require('../ai/store');
const checks = require('./checks');

const VERSION = 1;

function tryRun(fn) { try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, error: String((e && (e.friendly || e.message)) || e).slice(0, 200) }; } }

function commit() {
  return String(process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || process.env.SOURCE_VERSION || '').slice(0, 40) || null;
}

/** opts.now (ms) for tests. Returns { version, generatedAt, commit, overall, areas, findings, errors }. */
function report(opts) {
  opts = opts || {};
  const now = Number(opts.now) || Date.now();
  const findings = [], ran = {}, errors = {};
  const sync = require('../data/syncStore');

  // storage first: reading the shared records below may itself find a damaged file
  const shared = tryRun(function () {
    const unreadable = [];
    const read = function (coll) {
      const p = sync.pull(coll, 0);   // the strict read: a damaged collection is reported, never read as empty
      if (p && p.error === 'data_unreadable') { unreadable.push(coll); return []; }
      return (p && p.upserts) || [];
    };
    const S = { clients: read('clients'), quotes: read('quotes'), jobs: read('jobs'), now: now, isDeleted: sync.isDeleted };
    return { S: S, unreadable: unreadable };
  });
  ran.storage = true;
  findings.push.apply(findings, checks.storage(store.incidents().map(function (x) {
    let resolved = false;   // the file reads cleanly now (restored): no longer critical, but still listed
    try { JSON.parse(require('fs').readFileSync(require('path').join(x.dir, x.file), 'utf8')); resolved = true; } catch (e) { resolved = false; }
    return Object.assign({}, x, { resolved: resolved });
  })));
  if (shared.ok && shared.value.unreadable.length) {
    findings.push({ id: 'SYNC_COLLECTION_UNREADABLE', area: 'storage', severity: 'critical', title: 'Shared records could not be read', count: shared.value.unreadable.length,
      detail: 'The server refuses saves to these until the file is restored, so devices keep the changes pending: ' + shared.value.unreadable.join(', ') + '.',
      records: shared.value.unreadable.map(function (c) { return { type: 'collection', id: c, label: c }; }), autoRepair: false, action: 'restore' });
  }
  if (shared.ok && !shared.value.unreadable.length) {
    const r = tryRun(function () { return checks.sharedRecords(shared.value.S); });
    if (r.ok) { findings.push.apply(findings, r.value); ran.records = true; ran.sync = true; } else { errors.records = r.error; }
  } else errors.records = shared.ok ? 'shared records unreadable' : shared.error;

  // receivables
  const ar = tryRun(function () {
    const ledger = require('../receivables/ledger'), sources = require('../receivables/sources');
    const s = ledger.load(), ctx = sources.snapshot();
    const chain = ledger.integrity();
    let balances = null;
    try {
      const B = ledger.book(s, ctx, {});
      balances = {}; Object.keys(B.invoices).forEach(function (id) { const v = B.invoices[id]; if (v && v.exists) balances[id] = (v.charges || 0) - (v.collected || 0); });
    } catch (e) { balances = null; }
    let legacyOutside = 0;
    try {
      const d = store.readJSON(require('../invoices').FILE, null), all = (d && d.invoices) || {};
      Object.keys(all).forEach(function (t) { const r = all[t]; if (r && r.token && !r.ledger && !s.byToken[r.token]) legacyOutside++; });
    } catch (e) { /* none */ }
    return checks.receivables({ state: s, payments: ctx.payments, jobs: ctx.jobs, chain: chain, payCents: ledger.payCents, balances: balances, legacyOutside: legacyOutside });
  });
  if (ar.ok) { findings.push.apply(findings, ar.value); ran.financial = true; } else errors.financial = ar.error;

  // backups
  // (skipped when checking a copy of the data on another computer: backup settings live in Render's environment, not in the folder)
  if (opts.skipBackups) errors.backups = 'not checked here: backup settings are in Render, not in this copy of the data';
  else {
    const bk = tryRun(function () { return checks.backups(require('../backupScheduler').status(), now); });
    if (bk.ok) { findings.push.apply(findings, bk.value); ran.backups = true; } else errors.backups = bk.error;
  }

  const sum = checks.summarize(findings, ran);
  return { version: VERSION, generatedAt: new Date(now).toISOString(), commit: commit(), overall: sum.overall, areas: sum.areas,
    findings: checks.sortFindings(findings), errors: errors,
    note: 'Read-only check. Nothing was changed. Every finding needs a person to review it; nothing is repaired automatically.' };
}

module.exports = { report, VERSION };
