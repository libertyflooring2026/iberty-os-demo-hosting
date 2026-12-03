'use strict';
/**
 * DATA INTEGRITY CHECKS — pure functions, no file access, nothing is ever changed.
 *
 * Every check takes plain records and returns findings. A finding says what is wrong, which records, how serious it is,
 * and what to do. Nothing here repairs, merges, deletes or guesses: the reconciliation rules (docs/ai/RECONCILIATION_RULES.md)
 * decide what may ever be repaired automatically, and today the answer for every check below is "a person reviews it".
 *
 * Severity: critical | high | moderate | low | info
 *   critical  money or records can be lost or wrong right now (e.g. a payment applied for more than it was)
 *   high      a broken link or duplicate that makes screens disagree (e.g. two quotes with the same number)
 *   moderate  needs review, may be legitimate (e.g. an overpaid invoice, a quote on an archived client)
 *   low / info worth knowing; never changes the area's status
 */

const SEV_ORDER = { critical: 0, high: 1, moderate: 2, low: 3, info: 4 };
const MAX_RECORDS = 25;   // records listed per finding (the count is always the full number)

function str(v) { return v == null ? '' : String(v).trim(); }
function num(v) { const n = Number(v); return isFinite(n) ? n : NaN; }
function finding(id, area, severity, title, detail, records, extra) {
  const list = (records || []);
  return Object.assign({ id: id, area: area, severity: severity, title: title, detail: detail, count: list.length || 1,
    records: list.slice(0, MAX_RECORDS), autoRepair: false }, extra || {});
}
function ref(type, id, label) { return { type: type, id: id, label: label || '' }; }
function clientLabel(c) { return c ? (str(c.name) || [str(c.firstName), str(c.lastName)].filter(Boolean).join(' ')) : ''; }
function quoteLabel(q) { return q ? ('Quote #' + (str(q.rmQuoteNo) || str(q.quoteNo) || '?')) : ''; }
function jobLabel(j) { return j ? ('Job #' + (str(j.jobNo) || '?')) : ''; }

// ---------------------------------------------------------------- shared records (clients, quotes, jobs, …)
/**
 * S: { clients:[], quotes:[], jobs:[], events:[], clientNotes:[], isDeleted:function(coll,id), now:ms }
 * Only LIVE records are passed in; isDeleted tells a deleted record (a tombstone exists) from one never seen.
 */
function sharedRecords(S) {
  const out = [];
  const now = Number(S.now) || Date.now();
  const isDel = typeof S.isDeleted === 'function' ? S.isDeleted : function () { return false; };
  const C = {}, Q = {}, J = {};
  (S.clients || []).forEach(function (c) { if (c && c.clientId) C[c.clientId] = c; });
  (S.quotes || []).forEach(function (q) { if (q && q.quoteId) Q[q.quoteId] = q; });
  (S.jobs || []).forEach(function (j) { if (j && j.jobId) J[j.jobId] = j; });
  const quotes = Object.keys(Q).map(function (k) { return Q[k]; }).filter(function (q) { return q.status !== 'DELETED'; });
  const jobs = Object.keys(J).map(function (k) { return J[k]; }).filter(function (j) { return !j.deleted; });

  // 1. numbers handed out twice (the server renumbers new duplicates; old ones may remain)
  [['quotes', quotes, 'quoteNo', quoteLabel, 'DUP_QUOTE_NO', 'Two or more quotes share a quote number'],
    ['jobs', jobs, 'jobNo', jobLabel, 'DUP_JOB_NO', 'Two or more jobs share a job number']].forEach(function (t) {
    const by = {};
    t[1].forEach(function (r) { const n = parseInt(r[t[2]], 10); if (isFinite(n) && n > 0) (by[n] = by[n] || []).push(r); });
    const recs = [];
    Object.keys(by).forEach(function (n) { if (by[n].length > 1) by[n].forEach(function (r) { recs.push(ref(t[0].slice(0, -1), r[t[0] === 'quotes' ? 'quoteId' : 'jobId'], t[3](r))); }); });
    if (recs.length) out.push(finding(t[4], 'records', 'high', t[5], 'Screens and reports that look a ' + t[0].slice(0, -1) + ' up by its number can show the wrong one. The server gives new duplicates the next free number; these are older ones. Review which record keeps the number.', recs, { action: 'review' }));
  });

  // 2. quotes and jobs whose client is missing
  const qNoClient = [], qDeletedClient = [], qArchivedClient = [];
  quotes.forEach(function (q) {
    const cid = str(q.clientId); if (!cid) { qNoClient.push(ref('quote', q.quoteId, quoteLabel(q) + ' (no client on it)')); return; }
    const c = C[cid];
    if (!c) { (isDel('clients', cid) ? qDeletedClient : qNoClient).push(ref('quote', q.quoteId, quoteLabel(q))); return; }
    if (c.archived) qArchivedClient.push(ref('quote', q.quoteId, quoteLabel(q) + ' — ' + clientLabel(c)));
  });
  if (qNoClient.length) out.push(finding('QUOTE_ORPHAN', 'records', 'high', 'Quotes whose client record does not exist', 'These quotes point at a client the server has never had, so they will not appear on any client page. Do not delete them: find the right client and move them (Tools → Fix client files).', qNoClient, { action: 'review' }));
  if (qDeletedClient.length) out.push(finding('QUOTE_CLIENT_DELETED', 'records', 'moderate', 'Quotes on a deleted client', 'The client was deleted but these quotes were kept. Decide whether they belong to another client.', qDeletedClient, { action: 'review' }));
  if (qArchivedClient.length) out.push(finding('QUOTE_CLIENT_ARCHIVED', 'records', 'low', 'Quotes still on an archived client', 'Usually left over from combining client files. Harmless unless the quote is still being worked.', qArchivedClient, { action: 'review' }));

  const jNoClient = [], jBadQuote = [], jCrossClient = [];
  jobs.forEach(function (j) {
    const cid = str(j.clientId);
    if (!cid || !C[cid]) jNoClient.push(ref('job', j.jobId, jobLabel(j) + (cid && isDel('clients', cid) ? ' (client deleted)' : '')));
    const ids = []; if (j.sourceQuoteId) ids.push(j.sourceQuoteId); (Array.isArray(j.quoteIds) ? j.quoteIds : []).forEach(function (x) { if (x && ids.indexOf(x) < 0) ids.push(x); });
    ids.forEach(function (qid) {
      const q = Q[qid];
      if (!q) { jBadQuote.push(ref('job', j.jobId, jobLabel(j) + ' → quote ' + qid + (isDel('quotes', qid) ? ' (deleted)' : ' (never on the server)'))); return; }
      if (cid && q.clientId && q.clientId !== cid) jCrossClient.push(ref('job', j.jobId, jobLabel(j) + ' and ' + quoteLabel(q) + ' are on different clients'));
    });
  });
  if (jNoClient.length) out.push(finding('JOB_ORPHAN', 'records', 'high', 'Jobs whose client record is missing', 'These jobs cannot be shown on a client page, and invoices for them may not find the customer.', jNoClient, { action: 'review' }));
  if (jBadQuote.length) out.push(finding('JOB_QUOTE_MISSING', 'records', 'high', 'Jobs that point at a quote that is not there', 'The job\'s signed amount, margin and commission come from its quote. With the quote missing they cannot be checked.', jBadQuote, { action: 'review' }));
  if (jCrossClient.length) out.push(finding('JOB_QUOTE_OTHER_CLIENT', 'records', 'high', 'A job and its quote belong to different clients', 'One of the two was moved without the other. Money on the job may be shown for the wrong customer.', jCrossClient, { action: 'review' }));

  // 3. signed quotes whose job link is broken
  const convNoJob = [];
  quotes.forEach(function (q) {
    if (q.status !== 'CONVERTED_TO_JOB') return;
    const jid = str(q.convertedJobId);
    if (!jid || !J[jid]) convNoJob.push(ref('quote', q.quoteId, quoteLabel(q) + (jid ? (isDel('jobs', jid) ? ' → job deleted' : ' → job never on the server') : ' (no job id)')));
  });
  if (convNoJob.length) out.push(finding('CONVERTED_NO_JOB', 'records', 'high', 'Quotes marked "made into a job" with no job', 'The sale is counted but no job exists for it, so it will not be scheduled, invoiced or costed.', convNoJob, { action: 'review' }));

  // 4. records saved with a time in the future: under "the later save wins", a device whose clock runs ahead makes its copy
  //    impossible to correct from any other device until real time catches up
  const AHEAD_MS = 10 * 60000, ahead = [];
  [['client', S.clients, 'clientId', clientLabel], ['quote', S.quotes, 'quoteId', quoteLabel], ['job', S.jobs, 'jobId', jobLabel]].forEach(function (t) {
    (t[1] || []).forEach(function (r) {
      const at = Date.parse(r && (r.updatedAt || r.createdAt)); if (!(at > now + AHEAD_MS)) return;
      ahead.push(ref(t[0], r[t[2]], t[3](r) + ' saved ' + Math.round((at - now) / 3600e3 * 10) / 10 + ' h in the future'));
    });
  });
  if (ahead.length) out.push(finding('FUTURE_TIMESTAMP', 'sync', 'high', 'Records saved with a time in the future', 'A phone or computer with its clock set ahead saved these. Until that time passes, edits from correctly-set devices are ignored ("the later save wins"). Check the date and time setting on the device that saved them; the open "Sync versions" change (PR #24) removes this weakness.', ahead, { action: 'review' }));

  // 5. money on quotes that is not a usable amount
  const badMoney = [], fracCents = [];
  quotes.forEach(function (q) {
    ['quoteTotal', 'acceptedTotal'].forEach(function (k) {
      if (q[k] == null || q[k] === '') return;
      const v = num(q[k]);
      if (!isFinite(v) || v < 0) badMoney.push(ref('quote', q.quoteId, quoteLabel(q) + ' ' + k + ' = ' + JSON.stringify(q[k])));
      else if (Math.abs(Math.round(v * 100) - v * 100) > 1e-6) fracCents.push(ref('quote', q.quoteId, quoteLabel(q) + ' ' + k + ' = ' + v));
    });
  });
  if (badMoney.length) out.push(finding('QUOTE_BAD_AMOUNT', 'financial', 'high', 'Quotes with a total that is not a valid amount', 'A missing, negative or non-number total makes every report that adds quotes wrong.', badMoney, { action: 'review' }));
  if (fracCents.length) out.push(finding('QUOTE_FRACTION_CENTS', 'financial', 'low', 'Quote totals stored with fractions of a cent', 'Reports round these, so two screens can differ by a cent. The amount the customer signed is not affected.', fracCents, { action: 'none' }));

  // 6. signed deals with no margin figures: margin, gross profit and commission reports leave them out
  const noComm = quotes.filter(function (q) { return (q.status === 'ACCEPTED' || q.status === 'CONVERTED_TO_JOB') && !q.acceptedCommission && !q.commission; })
    .map(function (q) { return ref('quote', q.quoteId, quoteLabel(q)); });
  if (noComm.length) out.push(finding('SIGNED_NO_MARGIN', 'financial', 'info', 'Signed deals without saved margin figures', 'Margin and commission reports say how many deals they cover; these are not in them (usually older quotes, or quotes made outside the app).', noComm, { action: 'none' }));

  // 7. possibly the same customer twice (same phone or email). NEVER merged automatically.
  const byKey = {};
  (S.clients || []).forEach(function (c) {
    if (!c || !c.clientId || c.archived) return;
    const ph = str(c.phone).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''), em = str(c.email).toLowerCase();
    if (ph.length === 10) (byKey['p' + ph] = byKey['p' + ph] || []).push(c);
    if (/@/.test(em)) (byKey['e' + em] = byKey['e' + em] || []).push(c);
  });
  const pairs = {}, dupRecs = [];
  Object.keys(byKey).forEach(function (k) {
    const g = byKey[k]; if (g.length < 2) return;
    const ids = g.map(function (c) { return c.clientId; }).sort(), key = ids.join('|'); if (pairs[key]) return; pairs[key] = 1;
    dupRecs.push(ref('clients', ids.join(','), g.map(clientLabel).join(' / ') + ' — same ' + (k[0] === 'p' ? 'phone' : 'email')));
  });
  if (dupRecs.length) out.push(finding('POSSIBLE_DUPLICATE_CLIENT', 'records', 'moderate', 'Possibly the same customer entered twice', 'These client files share a phone number or email. Some are real (spouses, a realtor\'s number); review each and combine only the true duplicates with Tools → Fix client files. Nothing is combined automatically.', dupRecs, { action: 'review' }));

  return out;
}

// ---------------------------------------------------------------- receivables (the book of record for customer invoices)
/**
 * A: { state: ledger file contents, payments: { id: payment }, jobs: { id: job }, chain: ledger.integrity() result,
 *      payCents: fn(payment) -> signed cents, balances: { invoiceId: cents } | null, legacyOutside: number }
 */
function receivables(A) {
  const out = [];
  const s = A.state || {}, inv = s.invoices || {}, apps = s.apps || {}, pays = A.payments || {}, jobs = A.jobs || {};
  const payCents = typeof A.payCents === 'function' ? A.payCents : function (p) { return Math.round(Number(p && p.amount) * 100) || 0; };

  if (A.chain && !A.chain.ok) out.push(finding('AR_CHAIN_BROKEN', 'financial', 'critical', 'The receivables change log does not match the ledger',
    'The record of every invoice and payment change is incomplete or was altered (' + (A.chain.chainOk ? 'the log stops at change ' + A.chain.logRev + ' of ' + A.chain.rev : 'first bad entry: change ' + A.chain.firstBadRev) + '). Payments are paused until it is restored from a backup.',
    [ref('ledger', 'ar_events.jsonl', 'receivables change log')], { action: 'restore' }));

  const byNo = {};
  Object.keys(inv).forEach(function (id) { const n = str(inv[id] && inv[id].number); if (n) (byNo[n] = byNo[n] || []).push(id); });
  const dupNo = []; Object.keys(byNo).forEach(function (n) { if (byNo[n].length > 1) byNo[n].forEach(function (id) { dupNo.push(ref('invoice', id, n)); }); });
  if (dupNo.length) out.push(finding('AR_DUP_INVOICE_NO', 'financial', 'critical', 'Two invoices share an invoice number', 'Invoice numbers are given once and never reused. A shared number means a customer or the accountant can be shown the wrong invoice.', dupNo, { action: 'review' }));

  const used = {}, missingPay = [], missingInv = [];
  Object.keys(apps).forEach(function (k) {
    const a = apps[k]; if (!a || a.reversedAt) return;
    if (!pays[a.paymentId]) missingPay.push(ref('application', a.id || k, 'payment ' + a.paymentId + ' → ' + (a.invoiceId ? (inv[a.invoiceId] ? inv[a.invoiceId].number : a.invoiceId) : 'job ' + a.jobId)));
    if (a.invoiceId && !inv[a.invoiceId]) missingInv.push(ref('application', a.id || k, 'applied to invoice ' + a.invoiceId + ' which does not exist'));
    used[a.paymentId] = (used[a.paymentId] || 0) + Math.abs(Math.round(Number(a.amountCents) || 0));
  });
  const over = [];
  Object.keys(used).forEach(function (pid) {
    const p = pays[pid]; if (!p) return;
    const total = Math.abs(payCents(p));
    if (used[pid] > total) over.push(ref('payment', pid, 'applied ' + (used[pid] / 100).toFixed(2) + ' of a ' + (total / 100).toFixed(2) + ' payment'));
  });
  if (over.length) out.push(finding('AR_OVER_APPLIED', 'financial', 'critical', 'A payment is applied for more than it was', 'Balances on the invoices involved look smaller than they really are. Reverse the extra application (Payments → the payment → Applications).', over, { action: 'review' }));
  if (missingPay.length) out.push(finding('AR_APP_NO_PAYMENT', 'financial', 'high', 'Applications for a payment that is not on file', 'The invoice shows money collected that no payment record backs up (the payment may have been removed from the processor feed).', missingPay, { action: 'review' }));
  if (missingInv.length) out.push(finding('AR_APP_NO_INVOICE', 'financial', 'high', 'Applications on an invoice that does not exist', 'The payment counts as used but no invoice receives it.', missingInv, { action: 'review' }));

  const jobGone = [];
  Object.keys(inv).forEach(function (id) {
    const i = inv[id]; if (!i || i.voidedAt) return;
    (i.jobs || []).forEach(function (j) { if (j && j.jobId && !jobs[j.jobId]) jobGone.push(ref('invoice', id, i.number + ' → ' + (j.jobNo ? 'job #' + j.jobNo : j.jobId))); });
  });
  if (jobGone.length) out.push(finding('AR_JOB_MISSING', 'financial', 'moderate', 'Open invoices for a job that is no longer on file', 'The invoice still stands (it is the record), but its job was deleted or moved, so job profit and scheduling can\'t be tied to it.', jobGone, { action: 'review' }));

  if (A.balances) {
    const neg = [];
    Object.keys(A.balances).forEach(function (id) { const b = A.balances[id]; const i = inv[id]; if (i && !i.voidedAt && b < 0) neg.push(ref('invoice', id, i.number + ' overpaid by ' + (-b / 100).toFixed(2))); });
    if (neg.length) out.push(finding('AR_OVERPAID', 'financial', 'moderate', 'Invoices paid more than they are for', 'Can be right (a deposit taken before a change order lowered the price) but each needs a refund, a credit, or a correction.', neg, { action: 'review' }));
  }
  if (A.legacyOutside > 0) out.push(finding('AR_LEGACY_OUTSIDE', 'financial', 'info', 'First-generation invoice links still outside the ledger', A.legacyOutside + ' invoice link(s) from before the receivables ledger are not in it yet. Their balances are frozen and are not collected online. They are listed so AR totals are not read as complete.', [], { action: 'none', count: A.legacyOutside }));
  return out;
}

// ---------------------------------------------------------------- backups
function backups(B, now) {
  const out = [];
  if (!B) return out;
  now = Number(now) || Date.now();
  const h = B.health;
  if (h === 'not_set_up') out.push(finding('BACKUP_OFFSITE_OFF', 'backups', 'critical', 'Off-site backups are not set up', 'Everything lives on one Render disk. If it is lost, so is every record since the last manual download. Set up storage under Management → Backups.', [], { action: 'configure' }));
  else if (h === 'stale' || h === 'last_failed' || h === 'no_backup_yet') out.push(finding('BACKUP_STALE', 'backups', 'high', h === 'last_failed' ? 'The last off-site backup failed' : h === 'stale' ? 'No successful off-site backup in over a day' : 'No off-site backup has finished yet',
    (B.lastError ? 'Last error: ' + B.lastError + '. ' : '') + (B.lastSuccessAt ? 'Last good copy: ' + B.lastSuccessAt + '.' : 'There is no good copy yet.'), [], { action: 'review' }));
  const rt = B.lastRestoreTest, rtAt = rt && Date.parse(rt.recordedAt || rt.at || '');
  if (!rt) out.push(finding('RESTORE_NEVER_TESTED', 'backups', 'moderate', 'A restore has never been tested', 'A backup is only proven when it has been restored somewhere else. RECOVERY.md §5 has the monthly steps.', [], { action: 'review' }));
  else if (rt.ok === false) out.push(finding('RESTORE_TEST_FAILED', 'backups', 'high', 'The last restore test failed', String(rt.error || rt.reason || ''), [], { action: 'review' }));
  else if (rtAt && now - rtAt > 35 * 86400e3) out.push(finding('RESTORE_TEST_OLD', 'backups', 'moderate', 'The last restore test is over a month old', 'Last proven ' + new Date(rtAt).toISOString().slice(0, 10) + '.', [], { action: 'review' }));
  return out;
}

// ---------------------------------------------------------------- storage
function storage(incidents) {
  const label = function (x) { return x.file + ' (' + x.bytes + ' bytes) — a copy was kept as ' + (x.keptAs || 'NOT KEPT') + ' at ' + x.at; };
  const open = (incidents || []).filter(function (x) { return !x.resolved; }).map(function (x) { return ref('file', x.file, label(x)); });
  const done = (incidents || []).filter(function (x) { return x.resolved; }).map(function (x) { return ref('file', x.file, label(x) + '; readable again now'); });
  const out = [];
  if (open.length) out.push(finding('FILE_UNREADABLE', 'storage', 'critical', 'A saved data file could not be read', 'The server kept a copy of the damaged file and refuses to save over shared records it cannot read. Restore the file from the latest backup (RECOVERY.md). Until then, screens that use it may show nothing for it.', open, { action: 'restore' }));
  if (done.length) out.push(finding('FILE_UNREADABLE_RESOLVED', 'storage', 'info', 'A data file that could not be read is readable again', 'Check that nothing saved while it was unreadable is missing. The damaged copy is kept beside it.', done, { action: 'review' }));
  return out;
}

// ---------------------------------------------------------------- statuses
const AREAS = { storage: 'Saved data files', records: 'Clients, quotes and jobs', sync: 'Device synchronization', financial: 'Invoices, payments and money', backups: 'Backups and recovery' };
/** ran: { area: true|false } — an area whose checks could not run is "not_verified", never "healthy". */
function summarize(findings, ran) {
  const areas = {};
  Object.keys(AREAS).forEach(function (a) {
    const fs = findings.filter(function (f) { return f.area === a; });
    let status = 'healthy';
    if (!ran || !ran[a]) status = 'not_verified';
    else if (fs.some(function (f) { return f.severity === 'critical'; })) status = 'critical';
    else if (fs.some(function (f) { return f.severity === 'high' || f.severity === 'moderate'; })) status = 'attention';
    areas[a] = { label: AREAS[a], status: status, findings: fs.length };
  });
  // the overall word is the worst area: critical, then attention, then not verified; "healthy" only when every area ran clean
  const order = ['critical', 'attention', 'not_verified', 'healthy'];
  let overall = 'healthy';
  Object.keys(areas).forEach(function (a) { if (order.indexOf(areas[a].status) < order.indexOf(overall)) overall = areas[a].status; });
  return { overall: overall, areas: areas };
}
function sortFindings(list) { return list.slice().sort(function (a, b) { return (SEV_ORDER[a.severity] - SEV_ORDER[b.severity]) || (b.count - a.count); }); }

module.exports = { sharedRecords, receivables, backups, storage, summarize, sortFindings, AREAS, SEV_ORDER };
