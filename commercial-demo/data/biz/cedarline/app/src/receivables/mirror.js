'use strict';
/**
 * Rollback copy: every ledger invoice is also written into invoices.json in the shape the previous version of the app
 * reads, under each of its link tokens. If this release is rolled back, the old code still opens every invoice link.
 * The ledger never READS this copy.
 *
 * Safety for a rollback (see RECEIVABLES.md "Rollback"):
 *  - payLink is set to the invoice page itself (/i/<token>?pay=paused) for the copied balance. The previous app's Pay
 *    button (/ipay) reuses a stored payLink whose amount matches, so it sends the customer back to the invoice page and
 *    never asks Payrilla for a link for a balance that may be out of date.
 *  - Refunds are shown as a line added to the invoice (positive), so the old page never prints a negative payment; the
 *    balance is the same either way. A voided invoice shows a $0.00 "cancelled" line.
 *  - status / number / dueDate / void are included so a recovery build can show them.
 *  - A first-generation record that is copied over is kept unchanged inside the copy as `legacyOriginal`.
 *  - arMirror.rev = the ledger change the copy reflects; after a crash the copy is rebuilt when it is behind.
 */
const store = require('../ai/store');
const durable = require('./durable');

function readCopy() {
  const invoices = require('../invoices');
  const d = store.readJSON(invoices.FILE, null);
  if (d == null) { let exists = false; try { exists = require('fs').statSync(invoices.FILE).size > 0; } catch (e) { exists = false; } if (exists) throw new Error('invoices.json could not be read'); }
  const o = d || {};
  o.invoices = o.invoices && typeof o.invoices === 'object' ? o.invoices : {};
  o.byJob = o.byJob && typeof o.byJob === 'object' ? o.byJob : {};
  o.byGroup = o.byGroup && typeof o.byGroup === 'object' ? o.byGroup : {};
  return o;
}
function revOf() { try { const d = readCopy(); return d.arMirror && Number(d.arMirror.rev) || 0; } catch (e) { return 0; } }

function recordFor(inv, t, v, old) {
  const pays = (v.payments || []).filter(function (p) { return !p.pending; });
  const refunds = pays.filter(function (p) { return p.amount < 0; }).map(function (p) { return { label: 'Refund issued to you' + (p.at ? ' (' + String(p.at).slice(0, 10) + ')' : ''), amount: Math.abs(p.amount) }; });
  const payIn = pays.filter(function (p) { return p.amount > 0; }).map(function (p) { return { at: p.at, amount: p.amount, method: p.method }; });
  const extra = refunds.reduce(function (a, r) { return a + Math.round(r.amount * 100); }, 0) / 100;
  const cancelled = v.void && !v.replaced ? [{ label: 'This invoice was cancelled — nothing is owed on it', amount: 0 }]
    : (v.balance < 0 ? [{ label: 'Overpaid by $' + (-v.balance).toFixed(2) + ' — this is a credit owed to you', amount: 0 }] : []);
  const balance = Math.max(0, Math.round(v.balance * 100) / 100);
  const rec = {
    token: t, ledger: true, invoiceId: inv.id, number: v.number, dueDate: v.dueDate, status: v.status, void: !!v.void,
    client: v.client, firstName: v.firstName, phone: inv.customer.phone, email: inv.customer.email, address: v.address,
    jobNo: v.jobNo, quoteNo: v.quoteNo, signedTotal: v.signedTotal, additions: (v.additions || []).concat(refunds, cancelled),
    payments: payIn, total: Math.round((v.total + extra) * 100) / 100, paid: Math.round(payIn.reduce(function (a, p) { return a + p.amount; }, 0) * 100) / 100,
    balance: balance, payUrl: '', createdAt: inv.createdAt, updatedAt: new Date().toISOString(), by: inv.createdBy,
    views: old && old.views || 0, viewedAt: old && old.viewedAt || null,
    // what the invoice says besides money (the previous app shows these too): a note, and the online Pay button turned off with how to pay instead
    note: v.note || '', noOnlinePay: !!(inv.details && inv.details.noOnlinePay), payNote: (inv.details && inv.details.payNote) || '',
    payLink: { url: '/i/' + t + '?pay=paused', amount: balance, at: new Date().toISOString(), note: 'rollback safety: never a processor link' },
  };
  if (v.group) {
    rec.group = true;
    rec.jobs = (v.jobs || []).map(function (j, i) { return { jobId: inv.jobs[i] && inv.jobs[i].jobId, jobNo: j.jobNo, quoteNo: j.quoteNo, quoteToken: inv.jobs[i] && inv.jobs[i].quoteToken || '', signedTotal: j.signedTotal, additions: (j.additions || []).slice(), payments: (j.payments || []).filter(function (p) { return !p.pending && p.amount > 0; }), total: j.total, paid: j.paid, balance: j.balance }; });
    rec.jobIds = inv.jobs.map(function (j) { return j.jobId; });
    // the previous app's combined page only shows lines inside each job: put invoice-level credits, refunds and the
    // "cancelled" note on the first job so the page still adds up and says what happened
    const lvl = (v.credits || []).concat(refunds, cancelled);
    if (rec.jobs[0] && lvl.length) {
      const add = Math.round(lvl.reduce(function (a, l) { return a + Math.round(l.amount * 100); }, 0)) / 100;
      rec.jobs[0].additions = rec.jobs[0].additions.concat(lvl); rec.jobs[0].total = Math.round((rec.jobs[0].total + add) * 100) / 100; rec.jobs[0].balance = Math.round((rec.jobs[0].balance + add) * 100) / 100;
    }
    rec.additions = (v.credits || []).concat(refunds, cancelled);
  } else {
    rec.jobId = inv.jobs[0] && inv.jobs[0].jobId; rec.quoteId = inv.jobs[0] && inv.jobs[0].quoteId; rec.quoteToken = inv.jobs[0] && inv.jobs[0].quoteToken || '';
  }
  // the first-generation record as it was when the ledger took the link over (kept by the ledger itself, so a record the
  // previous app rewrites during a rollback never replaces it)
  const orig = (inv.legacyOriginals && inv.legacyOriginals[t]) || (inv.adoptedFrom && inv.adoptedFrom.token === t && inv.adoptedFrom.original) || null;
  if (orig) rec.legacyOriginal = orig;
  else if (old && old.legacyOriginal) rec.legacyOriginal = old.legacyOriginal;
  else if (old && !old.ledger) rec.legacyOriginal = old;
  return rec;
}

/** Refresh the copy for these ledger invoices (ids) and mark it as reflecting ledger change s.rev. */
function write(s, ids) {
  ids = (Array.isArray(ids) ? ids : []).filter(Boolean);
  const invoices = require('../invoices'), ledger = require('./ledger');
  const d = readCopy();
  const seen = {};
  ids.forEach(function (id) {
    const inv = s.invoices[id]; if (!inv) return;
    (inv.tokens || [inv.token]).forEach(function (t) {
      if (seen[t]) return; seen[t] = 1;
      const v = ledger.publicView(t, true); if (!v) return;
      const rec = recordFor(inv, t, v, d.invoices[t]);
      d.invoices[t] = rec;
      // the old app finds a job's invoice through byJob / byGroup: point them at the invoice that is open now
      if (!inv.voidedAt && inv.token === t) {
        if (rec.group) d.byGroup[rec.jobIds.slice().sort().join(',')] = t; else if (rec.jobId) d.byJob[rec.jobId] = t;
      }
    });
  });
  d.arMirror = { rev: s.rev, at: new Date().toISOString() };
  durable.writeAtomic(invoices.FILE, JSON.stringify(d, null, 2));
}
/** Rebuild the copy of every ledger invoice (after a crash left it behind the ledger). */
function rebuildAll(s) { write(s, Object.keys(s.invoices)); }

module.exports = { write, rebuildAll, revOf, recordFor };
