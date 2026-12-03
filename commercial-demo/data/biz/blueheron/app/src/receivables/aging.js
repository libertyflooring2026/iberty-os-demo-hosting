'use strict';
/**
 * AR aging, the review queue, and bringing first-generation invoices into the ledger.
 *
 * Aging is built from each verified invoice's OUTSTANDING balance on the "as of" day and its due date:
 *   Current (not yet due) · 1–30 · 31–60 · 61–90 · over 90 days past due.
 * $100 Down balances (due when the home sale closes) are shown in their own section and included in the total.
 * What cannot be verified yet is listed apart, with its amount, and is NOT in the verified total:
 *   first-generation invoices (balances frozen when sent, payments guessed on the phone), ledger invoices with a problem
 *   (e.g. the job's total changed after invoicing). Overpaid invoices are customer credits, shown apart.
 * Deposits held for jobs that are not invoiced yet are money the customer prepaid, not AR, also shown apart.
 */
const store = require('../ai/store');
const M = require('./money');
const L = require('./ledger');
const sources = require('./sources');

function str(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function bucketOf(daysPast) { for (let i = 0; i < L.BUCKETS.length; i++) { if (daysPast >= L.BUCKETS[i][2] && daysPast <= L.BUCKETS[i][3]) return L.BUCKETS[i][0]; } return 'current'; }
function zero() { const o = {}; L.BUCKETS.forEach(function (b) { o[b[0]] = 0; }); return o; }
function dollarsOf(o) { const r = {}; Object.keys(o).forEach(function (k) { r[k] = M.dollars(o[k]); }); return r; }

/** First-generation invoices (invoices.json) that are not in the ledger. */
function legacyInvoices(s) {
  const invoices = require('../invoices');
  const d = store.readJSON(invoices.FILE, null) || {};
  const all = d.invoices && typeof d.invoices === 'object' ? d.invoices : {};
  // a cancelled one ("Delete invoice", kept as void) owes nothing and is not brought in
  return Object.keys(all).map(function (t) { return all[t]; }).filter(function (r) { return r && r.token && !r.ledger && !r.void && !s.byToken[r.token]; });
}
function legacyJobIds(r) { return r.group ? (r.jobIds || (r.jobs || []).map(function (j) { return j.jobId; })).filter(Boolean) : (r.jobId ? [r.jobId] : []); }

function aging(opts) {
  opts = opts || {};
  const s = L.load(), ctx = sources.snapshot();
  const B = L.book(s, ctx, { asOf: opts.asOf, basis: opts.basis });
  const reg = { byBucket: zero(), total: 0, rows: [] }, down = { awaiting: 0, byBucket: zero(), total: 0, rows: [] };
  const credits = { total: 0, rows: [] }, excluded = { total: 0, rows: [] }, held = { total: 0, rows: [] };
  let pending = 0, ledgerSum = 0, excludedLedger = 0;
  const downNotLinked = { total: 0, count: 0 };
  Object.keys(s.invoices).forEach(function (id) { const b = B.invoices[id]; if (b && b.exists) ledgerSum += b.charges - b.collected; });   // independent of how rows are sorted into sections
  Object.keys(s.invoices).forEach(function (id) {
    const inv = s.invoices[id], b = B.invoices[id];
    if (!b || !b.exists) return;
    const v = L.invoiceView(inv, s, ctx, B);
    const bal = M.cents(v.balance);
    pending += M.cents(v.pending);
    if (bal === 0 && v.verified) return;
    const row = { invoiceId: id, number: inv.number, clientId: inv.clientId, client: inv.customer && inv.customer.name, jobNos: (inv.jobs || []).map(function (j) { return j.jobNo; }).join(', '),
      issueDate: v.issueDate, dueDate: v.dueDate, daysPastDue: v.daysPastDue, charges: v.charges, collected: v.collected, pending: v.pending, balance: v.balance, program: inv.program || null };
    if (!v.verified) { excluded.rows.push(Object.assign(row, { kind: 'unverified_invoice', reason: v.issues.map(function (i) { return i.message; }).join('; ') })); excluded.total += bal; excludedLedger += bal; return; }
    if (bal < 0) { credits.rows.push(row); credits.total += bal; return; }
    if (inv.program === '100down') {
      if (!v.dueDate) { row.bucket = 'awaiting_closing'; down.awaiting += bal; }
      else { row.bucket = bucketOf(M.daysBetween(v.dueDate, B.day)); down.byBucket[row.bucket] += bal; }
      down.total += bal; down.rows.push(row); return;
    }
    row.bucket = v.dueDate ? bucketOf(M.daysBetween(v.dueDate, B.day)) : 'current';
    reg.byBucket[row.bucket] += bal; reg.total += bal; reg.rows.push(row);
  });
  // deposits held for jobs with no invoice on that day (prepaid, not AR)
  Object.keys(s.apps).forEach(function (k) {
    const a = s.apps[k], r = B.apps[k]; if (!r || !r.active || r.target || a.invoiceId) return;
    if (!r.collected) return;
    const j = ctx.jobs[a.jobId] || {};
    held.total += r.collected; held.rows.push({ appId: a.id, jobId: a.jobId, jobNo: j.jobNo || '', clientId: j.clientId || '', amount: M.dollars(r.collected), receivedAt: a.effectiveAt });
  });
  // first-generation invoices: shown with their frozen balance, never in the verified total
  // on the 'recorded' basis, a first-generation invoice verified AFTER the day still shows as it stood then (unverified)
  const adoptedLater = B.basis === 'recorded' ? Object.keys(s.invoices).map(function (k) { return s.invoices[k]; }).filter(function (i) { return i.adoptedFrom && !M.onOrBefore(i.createdAt, B.day); })
    .map(function (i) { const l = i.adoptedFrom.legacy || {}; return { token: i.adoptedFrom.token, client: i.customer && i.customer.name, jobNo: (i.jobs || []).map(function (j) { return j.jobNo; }).join(', '), createdAt: l.createdAt, updatedAt: l.updatedAt, balance: l.balance }; }) : [];
  legacyInvoices(s).concat(adoptedLater).forEach(function (r) {
    if (!M.onOrBefore(r.createdAt, B.day)) return;
    const bal = M.cents(r.balance) || 0;
    excluded.rows.push({ kind: 'legacy_invoice', token: r.token, client: r.client, jobNos: r.jobNo || '', issueDate: M.localDay(r.createdAt), balance: M.dollars(bal),
      reason: 'First-generation invoice: balance frozen when last sent (' + M.localDay(r.updatedAt || r.createdAt) + ') and payments matched on the phone. Not verified.' });
    excluded.total += bal;
  });
  // $100 Down clients not linked to a job: the list's own balance (contract minus payments typed on the list), today's
  // figure. Not transaction records, so never verified AR — shown so the $100 Down section is not silently incomplete.
  downUnlinkedRows(ctx).forEach(function (d) {
    if (d.createdAt && !M.onOrBefore(d.createdAt, B.day)) return;
    excluded.rows.push({ kind: 'down_unlinked', downId: d.id, client: d.name, jobNos: '', issueDate: d.createdAt ? M.localDay(d.createdAt) : '', closedDate: d.closedDate || '', balance: M.dollars(d.cents),
      reason: '$100 Down list, not linked to a job — ' + (d.closedDate ? 'home closed ' + d.closedDate + ', so it is due now' : 'due at closing (home not closed yet)') + '. Balance as typed on the list today; its payments are not transaction records. Not verified.' });
    excluded.total += d.cents; downNotLinked.total += d.cents; downNotLinked.count++;
  });
  const sortRows = function (a, b) { return (b.daysPastDue || 0) - (a.daysPastDue || 0) || String(a.number || '').localeCompare(String(b.number || '')); };
  reg.rows.sort(sortRows); down.rows.sort(sortRows); excluded.rows.sort(function (a, b) { return Math.abs(b.balance) - Math.abs(a.balance); });
  const verifiedTotal = reg.total + down.total;
  // reconciliation check: the rows add up to the totals
  const rowSum = reg.rows.concat(down.rows).reduce(function (t, r) { return t + M.cents(r.balance); }, 0);
  return {
    asOf: B.day, basis: B.basis, generatedAt: new Date(M.now()).toISOString(),
    buckets: L.BUCKETS.map(function (b) { return { key: b[0], label: b[1] }; }),
    regular: { byBucket: dollarsOf(reg.byBucket), total: M.dollars(reg.total), count: reg.rows.length, rows: reg.rows },
    downProgram: { awaitingClosing: M.dollars(down.awaiting), byBucket: dollarsOf(down.byBucket), total: M.dollars(down.total), count: down.rows.length, rows: down.rows,
      notLinked: { total: M.dollars(downNotLinked.total), count: downNotLinked.count } },   // not verified; also listed under excluded
    verifiedTotal: M.dollars(verifiedTotal),
    customerCredits: { total: M.dollars(credits.total), count: credits.rows.length, rows: credits.rows },
    excluded: { total: M.dollars(excluded.total), count: excluded.rows.length, rows: excluded.rows },
    depositsHeld: { total: M.dollars(held.total), count: held.rows.length, rows: held.rows },
    pendingPayments: M.dollars(pending),
    checks: { rowsMatchTotal: rowSum === verifiedTotal && reg.total + down.total + credits.total + excludedLedger === ledgerSum, bucketsMatchTotal: Object.keys(reg.byBucket).reduce(function (t, k) { return t + reg.byBucket[k]; }, 0) === reg.total
      && Object.keys(down.byBucket).reduce(function (t, k) { return t + down.byBucket[k]; }, 0) + down.awaiting === down.total, ledger: L.integrity() },
  };
}

// ---------------------------------------------------------------- review queue
/** $100 Down clients with no job link and money still owed on the list (cents). */
function downUnlinkedRows(ctx) {
  return (ctx.downUnlinked || []).map(function (d) {
    const cents = Math.max(0, M.cents(d.balance != null ? d.balance : (Number(d.contractTotal) || 0) - (d.payments || []).reduce(function (t, p) { return t + (Number(p.amount) || 0); }, 0)) || 0);
    return { id: d.id, name: d.name || '', createdAt: d.createdAt || '', closedDate: d.closedDate || '', cents: cents };
  }).filter(function (d) { return d.cents > 0; });
}
function fp(o) { return require('crypto').createHash('sha1').update(JSON.stringify(o)).digest('hex').slice(0, 12); }
function reviewQueue() {
  const s = L.load(), ctx = sources.snapshot(), B = L.book(s, ctx, {});
  const items = [];
  const add = function (it) { it.fingerprint = fp(it.fpData || [it.type, it.amount]); delete it.fpData; const ack = s.acks[it.key]; if (ack && ack.fingerprint === it.fingerprint) it.acknowledged = { by: ack.by, at: ack.at, reason: ack.reason }; items.push(it); };
  const goLive = s.createdAt ? M.localDay(s.createdAt) : M.today();
  const integ = L.integrity();
  if (!integ.ok) add({ key: 'integrity', type: 'integrity', severity: 'action', title: 'The change log does not match the ledger', detail: 'Log rev ' + integ.logRev + ', ledger rev ' + integ.rev + (integ.firstBadRev ? ', first bad entry ' + integ.firstBadRev : '') + '. Restore from the latest backup or ask for help before making more changes.', fpData: [integ.rev, integ.logRev] });

  // first-generation invoices
  const legacy = legacyInvoices(s), legacyByJob = {};
  legacy.forEach(function (r) {
    legacyJobIds(r).forEach(function (jid) { (legacyByJob[jid] = legacyByJob[jid] || []).push(r); });
    add({ key: 'legacy:' + r.token, type: 'legacy_invoice', severity: 'action', token: r.token, clientId: '', client: r.client, amount: Number(r.balance) || 0,
      title: 'Verify first-generation invoice for ' + (r.client || 'a client') + (r.jobNo ? ' (Job #' + r.jobNo + ')' : ''),
      detail: 'Sent ' + M.localDay(r.createdAt) + '. Its balance (' + (Number(r.balance) || 0).toFixed(2) + ') was frozen when sent and its payments were matched on the phone. Confirm the due date and which payments are really this customer’s to bring it into verified AR.', fpData: [r.token, r.balance, r.updatedAt] });
  });
  Object.keys(legacyByJob).forEach(function (jid) {
    if (legacyByJob[jid].length < 2) return;
    const j = ctx.jobs[jid] || {};
    add({ key: 'legacy_dup:' + jid, type: 'legacy_same_job', severity: 'check', jobId: jid, title: 'Job #' + (j.jobNo || '') + ' is on ' + legacyByJob[jid].length + ' first-generation invoices', detail: 'The same job was invoiced alone and on a combined invoice. Only one may be verified; the other link will show the verified one.', fpData: legacyByJob[jid].map(function (r) { return r.token; }) });
  });

  // ledger invoices
  const downSeen = {};
  Object.keys(s.invoices).forEach(function (id) {
    const inv = s.invoices[id]; if (inv.voidedAt) return;
    const v = L.invoiceView(inv, s, ctx, B);
    v.issues.forEach(function (i) { add({ key: 'issue:' + id + ':' + i.code, type: i.code, severity: 'action', invoiceId: id, number: inv.number, clientId: inv.clientId, amount: v.balance, title: inv.number + ': ' + i.message, detail: 'Kept out of verified AR until fixed.', fpData: [i.code, i.message] }); });
    if (v.balance < 0) add({ key: 'overpaid:' + id, type: 'overpaid', severity: 'action', invoiceId: id, number: inv.number, clientId: inv.clientId, amount: -v.balance, title: inv.number + ' is overpaid by ' + (-v.balance).toFixed(2), detail: 'Refund the customer, or keep it as a credit (record the decision).', fpData: [v.balance] });
    v.applications.forEach(function (a) {
      if (a.reversedAt || !a.counted || a.collected || a.pending) return;
      if (['voided', 'declined', 'returned'].indexOf(a.state) >= 0) add({ key: 'failed:' + a.id, type: 'applied_payment_failed', severity: 'action', invoiceId: id, number: inv.number, clientId: inv.clientId, paymentId: a.paymentId, amount: a.amount,
        title: 'A payment on ' + inv.number + ' was ' + a.state + ' by the processor', detail: 'It no longer counts, so the balance reopened by ' + a.amount.toFixed(2) + '. Take it off the invoice (reverse) once the customer has been contacted.', fpData: [a.state] });
    });
    v.applications.forEach(function (a) {
      if (a.reversedAt || !a.linkNote) return;
      const ln = a.linkNote, over = v.balance < 0;
      add({ key: 'stalelink:' + a.id, type: 'stale_link_payment', severity: over ? 'action' : 'check', invoiceId: id, number: inv.number, clientId: inv.clientId, paymentId: a.paymentId, amount: a.amount,
        title: ln.reason === 'link_paid_again' ? 'A pay link for ' + inv.number + ' was paid more than once' : 'A payment on ' + inv.number + ' came through an out-of-date link',
        detail: (ln.reason === 'link_paid_again' ? 'The link was made for ' + Number(ln.intentAmount).toFixed(2) + ' and had already been paid.' : 'The link was made for ' + Number(ln.intentAmount).toFixed(2) + ' but ' + Number(ln.balanceBefore).toFixed(2) + ' was owed when it was paid.') +
          (over ? ' The invoice is now overpaid by ' + (-v.balance).toFixed(2) + ': refund in Payrilla or keep as a credit (record the decision).' : ' The balance is correct; check with the customer if needed.'), fpData: [ln, v.balance] });
    });
    if ((inv.pendingChanges || []).length) add({ key: 'changes:' + id, type: 'changes_awaiting_approval', severity: 'check', invoiceId: id, number: inv.number, clientId: inv.clientId,
      amount: inv.pendingChanges.reduce(function (t, c) { return t + (Number(c.amount) || 0); }, 0), title: inv.pendingChanges.length + ' item' + (inv.pendingChanges.length === 1 ? '' : 's') + ' added to the job are not billed on ' + inv.number,
      detail: 'Not billed until the customer’s written approval is recorded: ' + inv.pendingChanges.map(function (c) { return c.label; }).join('; '), fpData: inv.pendingChanges.map(function (c) { return c.addOnId; }) });
    if (inv.program === '100down' && !(ctx.downByJob[(inv.jobs[0] || {}).jobId])) add({ key: 'down_none:' + id, type: 'down_no_record', severity: 'check', invoiceId: id, number: inv.number, clientId: inv.clientId, amount: v.balance, title: inv.number + ' is $100 Down but the job is not on the $100 Down list', detail: 'The closing date (the due date) cannot be read until it is.', fpData: [id] });
    // the $100 Down list keeps its own hand-typed payments: say when they disagree with verified payments.
    // One entry can hold several jobs (one $100 deposit for all): its payments are compared with all of their invoices together.
    const d = ctx.downByJob[(inv.jobs[0] || {}).jobId];
    if (inv.program === '100down' && d && Array.isArray(d.payments)) {
      const g = downSeen[d.id] || (downSeen[d.id] = { d: d, id: id, inv: inv, verified: 0, numbers: [] });
      g.verified += M.cents(v.collected); g.numbers.push(inv.number);
    }
  });
  Object.keys(downSeen).forEach(function (k) {
    const g = downSeen[k], d = g.d, id = g.id, inv = g.inv;
    const listPaid = d.payments.reduce(function (t, p) { return t + (M.cents(p.amount) || 0); }, 0), verified = g.verified;
      if (listPaid !== verified) add({ key: (d.jobIds || []).length > 1 ? 'down_paid_entry:' + d.id : 'down_paid:' + id, type: 'down_list_mismatch', severity: 'check', invoiceId: id, number: inv.number, clientId: inv.clientId, amount: M.dollars(listPaid - verified),
        title: '$100 Down list shows ' + M.dollars(listPaid).toFixed(2) + ' paid; verified payments on ' + g.numbers.join(' + ') + ' total ' + M.dollars(verified).toFixed(2), detail: 'Payments typed on the $100 Down list are not transaction records. Record each one (check, wire, card) and apply it, or correct the list.', fpData: [listPaid, verified] });
  });

  // payments
  Object.keys(ctx.payments).forEach(function (pid) {
    const p = ctx.payments[pid], cents = L.payCents(p);
    if (!cents || ['declined', 'voided', 'returned'].indexOf(p.state) >= 0) return;
    const use = B.payUse[pid], left = Math.abs(cents) - (use ? use.used : 0);
    if (!(left > 0)) return;
    const m = L.REF_RE.exec(String(p.description || ''));
    const twin = L.twinOf(ctx, pid);
    if (twin) { add({ key: 'dupref:' + pid, type: 'duplicate_gateway_record', severity: 'check', paymentId: pid, amount: M.dollars(left), title: 'A payment notice is on file twice', detail: 'Record ' + pid + ' (from a notice without the gateway id) is the same payment as ' + twin + '. Do not apply it.', fpData: [twin] }); return; }
    if (m) { add({ key: 'ref:' + pid, type: 'pay_link_unmatched', severity: 'action', paymentId: pid, amount: M.dollars(left), title: 'A pay-link payment [ref ' + m[1] + '] could not be applied by itself', detail: (p.name || '') + ' paid ' + M.dollars(cents).toFixed(2) + ' on ' + M.localDay(p.at) + '. Its invoice was voided, or its deposit covers more than one job. Apply it by hand.', fpData: [left] }); return; }
    if (M.localDay(p.at) < goLive) return;   // older payments are handled when their invoices are verified
    if (cents < 0) add({ key: 'refund:' + pid, type: 'refund_unapplied', severity: 'action', paymentId: pid, amount: M.dollars(left), title: 'Refund of ' + M.dollars(-cents).toFixed(2) + ' is not on any invoice', detail: (p.name || '') + ' · ' + (p.method || '') + ' · ' + M.localDay(p.at) + '. Apply it to the invoice it refunds.', fpData: [left] });
    else if (p.state === 'pending' && M.now() - Date.parse(p.at) > 10 * 86400000) add({ key: 'pending:' + pid, type: 'pending_old', severity: 'check', paymentId: pid, amount: M.dollars(left), title: 'Payment still pending after 10 days', detail: (p.name || '') + ' · ' + M.dollars(cents).toFixed(2) + ' · ' + M.localDay(p.at), fpData: [p.state] });
    else add({ key: 'unapplied:' + pid, type: 'unapplied_payment', severity: 'check', paymentId: pid, amount: M.dollars(left), title: M.dollars(left).toFixed(2) + ' received is not applied to any invoice or job', detail: (p.name || 'Unknown payer') + ' · ' + (p.method || '') + ' · ' + M.localDay(p.at) + (p.description ? ' · ' + str(p.description, 100) : ''), fpData: [left] });
  });

  // one gateway transaction stored under two ids (a webhook without the transaction id, then the sync)
  const byRef = {};
  Object.keys(ctx.payments).forEach(function (pid) { const p = ctx.payments[pid]; if (!p.manual && p.ref != null && p.ref !== '') (byRef[String(p.ref)] = byRef[String(p.ref)] || []).push(pid); });
  Object.keys(byRef).forEach(function (ref) {
    if (byRef[ref].length < 2) return;
    add({ key: 'dupref:' + ref, type: 'duplicate_gateway_record', severity: 'action', paymentId: byRef[ref][0], amount: M.dollars(Math.abs(L.payCents(ctx.payments[byRef[ref][0]]))),
      title: 'One card/ACH payment (reference ' + ref + ') is on file twice', detail: 'Ids ' + byRef[ref].join(', ') + '. Apply only one of them; if both are applied, take one off.', fpData: byRef[ref] });
  });

  // $100 Down clients not linked to a job
  downUnlinkedRows(ctx).forEach(function (d) {
    add({ key: 'down_unlinked:' + d.id, type: 'down_unlinked', severity: 'check', downId: d.id, client: d.name, amount: M.dollars(d.cents),
      title: (d.name || 'A client') + ' is on the $100 Down list but not linked to a job',
      detail: 'The list shows ' + M.dollars(d.cents).toFixed(2) + ' owed' + (d.closedDate ? ' (home closed ' + d.closedDate + ')' : ' (due at closing)') + '. It is not in verified receivables until the job is in the app as $100 Down (which links it) and its payments are recorded as payments. Acknowledge with a reason if it is settled or handled elsewhere.',
      fpData: [d.id, d.cents, d.closedDate] });
  });

  // jobs marked paid by hand that verified payments do not support
  Object.keys(ctx.jobs).forEach(function (jid) {
    const j = ctx.jobs[jid]; if (!j.paidAt || j.status === 'CANCELLED') return;
    const open = L.openInvoiceForJob(s, jid);
    if (open) { const v = L.invoiceView(open, s, ctx, B, { skipIssues: true }); if (v.balance <= 0) return;
      add({ key: 'marked:' + jid, type: 'marked_paid_unsupported', severity: 'action', jobId: jid, clientId: j.clientId, invoiceId: open.id, number: open.number, amount: v.balance, title: 'Job #' + (j.jobNo || '') + ' is marked paid but ' + open.number + ' still shows ' + v.balance.toFixed(2) + ' owed', detail: 'Marked paid by hand on ' + str(j.paidAt, 10) + '. Find and apply the payment, or correct the job.', fpData: [v.balance, j.paidAt] }); return; }
    add({ key: 'marked:' + jid, type: 'marked_paid_unsupported', severity: 'info', jobId: jid, clientId: j.clientId, amount: Number(j.jobTotal) || 0, title: 'Job #' + (j.jobNo || '') + ' is marked paid by hand, with no verified invoice', detail: 'Marked paid on ' + str(j.paidAt, 10) + '. Not supported by applied payment records. Verify its invoice, or acknowledge if it was settled outside the app.', fpData: [j.paidAt, j.jobTotal] });
  });
  const order = { action: 0, check: 1, info: 2 };
  items.sort(function (a, b) { return (a.acknowledged ? 1 : 0) - (b.acknowledged ? 1 : 0) || order[a.severity] - order[b.severity] || Math.abs(b.amount || 0) - Math.abs(a.amount || 0); });
  const counts = { action: 0, check: 0, info: 0, acknowledged: 0 };
  items.forEach(function (i) { if (i.acknowledged) counts.acknowledged++; else counts[i.severity]++; });
  return { items: items, counts: counts, goLive: goLive };
}
function acknowledge(me, body) {
  body = body || {};
  if (!L.isAdmin(me)) throw L.fail('admin_only', 'Only an admin can acknowledge review items.', 403);
  const key = str(body.key, 120), reason = str(body.reason, 300);
  if (!key) throw L.fail('bad_request', 'Which item?');
  if (!reason) throw L.fail('reason_required', 'Say why it is acknowledged.');
  const item = reviewQueue().items.filter(function (i) { return i.key === key; })[0];
  if (!item) throw L.fail('not_found', 'That item is no longer in the review queue.', 404);
  if (body.fingerprint && body.fingerprint !== item.fingerprint) throw L.fail('conflict', 'That item changed since you opened it. Look again.', 409);
  return L.mutate(me.name, 'review.ack', function (s) {
    s.acks[key] = { fingerprint: item.fingerprint, by: me.name, at: new Date(M.now()).toISOString(), reason: reason };
    return { result: { key: key }, event: { summary: 'Acknowledged "' + item.title + '": ' + reason, key: key, invoiceId: item.invoiceId || null } };
  });
}

// ---------------------------------------------------------------- bringing a first-generation invoice into the ledger
/** Everything a person needs to verify a first-generation invoice: what it said, what the job says now, payments with evidence. */
function legacyPreview(me, token) {
  if (!me) throw L.fail('sign_in', 'Sign in on the Home page first.', 401);
  const s = L.load(), ctx = sources.snapshot();
  const r = legacyInvoices(s).filter(function (x) { return x.token === str(token, 40); })[0];
  if (!r) throw L.fail('not_found', 'That first-generation invoice was not found (it may already be verified).', 404);
  const jobIds = legacyJobIds(r);
  const p = L.plan(s, ctx, { jobIds: jobIds }, me);
  const B = L.book(s, ctx, {});
  const others = legacyInvoices(s).filter(function (x) { return x.token !== r.token && legacyJobIds(x).length && legacyJobIds(x).every(function (j) { return jobIds.indexOf(j) >= 0; }); }).map(function (x) { return { token: x.token, jobNo: x.jobNo, createdAt: x.createdAt }; });
  return {
    legacy: { token: r.token, client: r.client, jobNo: r.jobNo, quoteNo: r.quoteNo, group: !!r.group, createdAt: r.createdAt, updatedAt: r.updatedAt, signedTotal: r.signedTotal, additions: r.additions || [], payments: r.payments || [], total: r.total, paid: r.paid, balance: r.balance, views: r.views || 0,
      // typed on the old invoice (Edit invoice): lines and payments are NOT carried over by themselves — a typed line needs the customer's
      // written approval (add it as a charge), a typed payment is recorded and applied — the note and the Pay button setting are
      typedLines: r.extraLines || [], typedPayments: r.extraPayments || [], note: r.note || '', noOnlinePay: !!r.noOnlinePay, payNote: r.payNote || '', olderQuote: !!(r.legacy || (r.jobs || []).some(function (j) { return j && j.legacy; })) },
    plan: { errors: p.errors, warnings: p.warnings, jobs: p.jobs, program: p.program, lines: p.lines.map(function (l) { return Object.assign({}, l, { amount: M.dollars(l.amountCents) }); }), pendingChanges: p.pendingChanges, held: p.held, customer: p.customer, clientId: p.clientId },
    candidates: L.candidates(s, ctx, B, p.clientId, p.jobs), alsoLinks: others,
    note: 'Payments the first invoice listed were matched on the phone by name, email or phone. None is applied until you confirm it.',
  };
}
/**
 * Verify a first-generation invoice: it becomes a ledger invoice that keeps the SAME customer link. The person states the due
 * date (it is never guessed) and confirms each payment that belongs to it. Its original record is kept unchanged.
 * body: { token, dueDate, dueReason, approvals, applyPayments: [{ paymentId, amount, evidence }] }
 */
function adoptLegacy(me, body) {
  if (!L.canCorrect(me)) throw L.fail('owner_only', 'Only Marcus can verify a first-generation invoice for now (it sets its due date and confirms its payments).', 403);
  body = body || {};
  const ctx = sources.snapshot();
  return L.mutate(me.name, 'invoice.adopt', function (s) {
    const r = legacyInvoices(s).filter(function (x) { return x.token === str(body.token, 40); })[0];
    if (!r) throw L.fail('not_found', 'That first-generation invoice was not found (it may already be verified).', 404);
    const jobIds = legacyJobIds(r);
    if (!jobIds.length) throw L.fail('no_jobs', 'That first-generation invoice does not name its job.', 409);
    // its job(s) are already on one verified invoice: the old link simply shows that invoice from now on
    const onOne = jobIds.map(function (j) { return L.openInvoiceForJob(s, j); });
    if (onOne[0] && onOne.every(function (i) { return i && i.id === onOne[0].id; })) {
      const inv0 = onOne[0];
      s.byToken[r.token] = inv0.id; if (inv0.tokens.indexOf(r.token) < 0) inv0.tokens.push(r.token); inv0.legacyOriginals = inv0.legacyOriginals || {}; inv0.legacyOriginals[r.token] = JSON.parse(JSON.stringify(r)); inv0.version += 1;
      L.carryDetails(inv0, [L.legacyDetails(r)]);   // the old link had the Pay button off: it stays off
      return { result: { id: inv0.id, number: inv0.number, token: r.token, linked: true },
        event: { invoiceId: inv0.id, summary: 'First-generation invoice link now shows ' + inv0.number + ' (its job is already on that verified invoice)', legacyToken: r.token }, mirror: [inv0.id] };
    }
    const p = L.plan(s, ctx, { jobIds: jobIds, approvals: body.approvals }, me);
    if (p.errors.length) throw L.fail(p.errors[0].code, p.errors[0].message, 409, { errors: p.errors });
    if (p.program !== '100down') {
      if (!M.isDay(body.dueDate)) throw L.fail('due_required', 'Type the due date from the customer’s contract or invoice. It is never guessed.');
      const why = str(body.dueReason, 300); if (!why) throw L.fail('reason_required', 'Say where the due date comes from (contract terms, the invoice sent, …).');
      p.terms = { type: 'fixed' }; p.dueDate = body.dueDate;
    }
    const inv = L.newInvoiceFrom(s, p, me, { token: r.token, issueDate: M.localDay(r.createdAt), effectiveAt: r.createdAt, dueReason: str(body.dueReason, 300) || 'closing date ($100 Down)',
      adoptedFrom: { token: r.token, original: JSON.parse(JSON.stringify(r)), legacy: { createdAt: r.createdAt, updatedAt: r.updatedAt, signedTotal: r.signedTotal, additions: r.additions || [], payments: r.payments || [], total: r.total, paid: r.paid, balance: r.balance } } });
    // what the old invoice said besides money: kept (name/address only when they were changed on the old invoice)
    L.carryDetails(inv, [L.legacyDetails(r)]);
    // other first-generation links for the same job(s) now show this verified invoice
    legacyInvoices(s).forEach(function (x) {
      if (x.token === r.token || s.byToken[x.token]) return;
      const ids = legacyJobIds(x);
      if (ids.length && ids.every(function (j) { return jobIds.indexOf(j) >= 0; })) { s.byToken[x.token] = inv.id; inv.tokens.push(x.token); inv.legacyOriginals = inv.legacyOriginals || {}; inv.legacyOriginals[x.token] = JSON.parse(JSON.stringify(x)); L.carryDetails(inv, [L.legacyDetails(x)]); }
    });
    const B = L.book(s, ctx, {});
    const applied = [];
    (Array.isArray(body.applyPayments) ? body.applyPayments : []).slice(0, 40).forEach(function (x) {
      if (!x || !x.paymentId) return;
      const a = L.applyOne(s, ctx, me, { invoiceId: inv.id }, str(x.paymentId, 80), x.amount == null || x.amount === '' ? null : M.cents(x.amount), 'staff', { evidence: str(x.evidence, 300) || 'Confirmed when verifying the first-generation invoice' });
      applied.push(a.id);
    });
    void B;
    return { result: { id: inv.id, number: inv.number, token: inv.token },
      event: { invoiceId: inv.id, summary: 'Verified first-generation invoice as ' + inv.number + ' (same link); due ' + (p.dueDate || 'at closing') + '; ' + applied.length + ' payment(s) confirmed', after: JSON.parse(JSON.stringify(inv)), applied: applied, legacyToken: r.token },
      mirror: [inv.id] };
  });
}

module.exports = { aging, reviewQueue, acknowledge, legacyInvoices, legacyPreview, adoptLegacy, bucketOf };
