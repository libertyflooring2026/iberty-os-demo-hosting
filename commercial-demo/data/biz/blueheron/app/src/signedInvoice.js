'use strict';
/**
 * MAKE THE JOB AND THE INVOICE FROM A SIGNED COPY (admins).
 *
 * The signed copy is the contract: it holds exactly what the customer chose and signed (the options, the pad, anything taken
 * off, the sales tax and the total). When the quote in the app doesn't say that (a lost job, a quote converted to a job with
 * the wrong option showing), this makes the app agree with the signed copy and then bills it:
 *   1. finds the app quote the signature belongs to (or the one the person picked) and links them,
 *   2. sets that quote's accepted figures (options, total, tax, commission) to what was signed, even when it is already a job,
 *   3. makes the job match (total and tax), or makes the job when there is none (the server gives it the next free number),
 *   4. makes the invoice for the job(s), whose contract line is the signed amount.
 * Nothing is deleted. preview() shows exactly what would change and changes nothing.
 */
const sync = require('./data/syncStore');
const quoteShare = require('./quoteShare');
const ledger = require('./receivables/ledger');
const logger = require('./logger');

function fail(code, message, status, extra) { const e = new Error(code); e.code = code; e.friendly = message; e.status = status || 400; if (extra) e.extra = extra; return e; }
const r2 = function (n) { return Math.round((Number(n) || 0) * 100) / 100; };
function liveQuotes() { return sync.liveRecords('quotes'); }
function liveJobs() { return sync.liveRecords('jobs'); }
function quoteById(id) { return liveQuotes().filter(function (q) { return q && q.quoteId === id; })[0] || null; }
function jobFor(q) {
  const jobs = liveJobs();
  return jobs.filter(function (j) { return j && j.jobId === q.convertedJobId; })[0] || jobs.filter(function (j) { return j && j.sourceQuoteId === q.quoteId; })[0] || null;
}
/**
 * What a job should total when this quote's signed figures are f: the job's total is f — or, for a job made of several signed
 * quotes, f plus what its other quotes were signed for (their signed figures from this same signature when it covers them).
 */
function jobFigures(job, f, figs) {
  const others = job ? require('./jobQuotes').quotesOf(job, liveQuotes()).filter(function (x) { return x.quoteId !== f.q.quoteId; }) : [];
  if (!others.length) return f;
  let total = f.total, tax = f.tax;
  others.forEach(function (o) {
    const g = (figs || []).filter(function (x) { return x.q.quoteId === o.quoteId; })[0];
    total += g ? g.total : r2(o.acceptedTotal != null ? o.acceptedTotal : o.quoteTotal);
    tax += g ? g.tax : r2(o.acceptedTax);
  });
  return { q: f.q, options: f.options, total: r2(total), tax: r2(tax), combined: true };
}
function money(n) { return '$' + r2(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

/** What the signature says for each app quote it covers: the options, total and tax. */
function signedFigures(sn, targets) {
  const a = sn.accepted, multi = targets.length > 1;
  return targets.map(function (t) {
    const its = t.items || [];
    const total = multi || !(isFinite(a.total) && a.total > 0) ? r2(its.reduce(function (s, i) { return s + (Number(i.total) || 0); }, 0)) : r2(a.total);
    const tax = multi || !(isFinite(a.tax) && a.tax != null) ? r2(its.reduce(function (s, i) { return s + (Number(i.tax) || 0); }, 0)) : r2(a.tax);
    return { q: t.q, options: its.map(function (i) { return i.name; }), total: total, tax: tax };
  });
}
function taxFor(job, q, fig) {
  const old = job && job.tax && typeof job.tax === 'object' ? job.tax : {};
  const snapRate = parseFloat(q && q.snapshot && q.snapshot.tr);
  const exempt = !!(q && q.snapshot && q.snapshot.taxExempt);
  let rate = snapRate > 0 ? snapRate : (Number(old.rate) > 0 ? Number(old.rate) : 0), estimated = false;
  if (!(rate > 0) && fig.tax > 0 && fig.total - fig.tax > 0) { rate = Math.round(fig.tax / (fig.total - fig.tax) * 10000) / 100; estimated = true; }   // worked back from the signed tax
  return { county: old.county || '', state: old.state || '', src: old.src || '', rate: rate, amount: exempt ? 0 : fig.tax, sales: r2(fig.total - (exempt ? 0 : fig.tax)), exempt: exempt, estimated: estimated };
}

function resolve(token, quoteId) {
  const sn = quoteShare.load(String(token || ''));
  if (!sn || !sn.accepted) throw fail('not_signed', 'That signed copy wasn’t found.', 404);
  let targets = quoteShare.appQuotesFor(sn);
  if (quoteId) {
    const q = quoteById(String(quoteId));
    if (!q) throw fail('no_quote', 'That quote isn’t on the server. Open the app on the phone that made it, then try again.', 404);
    if (q.acceptedToken && q.acceptedToken !== sn.token) throw fail('other_signature', 'That quote is already attached to a different signature.', 409);
    // the signature isn't linked to this quote yet: the whole signature is what this quote was sold as
    if (!targets.some(function (t) { return t.q.quoteId === q.quoteId; })) targets = [{ q: q, items: quoteShare.signedItems(sn).map(function (i) { return Object.assign({}, i, { qid: q.quoteId }); }), picked: true }];
  }
  if (!targets.length) {
    const cands = liveQuotes().filter(function (q) { return q && sn.clientId && q.clientId === sn.clientId; })
      .map(function (q) { return { quoteId: q.quoteId, quoteNo: q.quoteNo || null, projectName: q.projectName || '', total: r2(q.quoteTotal), status: q.status || '' }; });
    throw fail('pick_quote', 'This signature isn’t attached to a quote in the app yet. Pick the quote she signed.', 409, { quotes: cands, signedTotal: r2(sn.accepted.total) });
  }
  return { sn: sn, targets: targets };
}

/** What would change. Writes nothing. */
function preview(me, body) {
  body = body || {};
  const R = resolve(body.token, body.quoteId), sn = R.sn;
  const figs = signedFigures(sn, R.targets);
  return {
    signedBy: sn.accepted.name || '', signedAt: sn.accepted.at, client: sn.client || '',
    jobs: figs.map(function (f) {
      const job = jobFor(f.q), inv = job ? openInvoiceNumber(job.jobId) : '';
      return { quoteId: f.q.quoteId, quoteNo: f.q.quoteNo || null, signedOptions: f.options, signedTotal: f.total, signedTax: f.tax,
        quoteShowsTotal: r2(f.q.acceptedTotal != null ? f.q.acceptedTotal : f.q.quoteTotal), quoteOptionNow: f.q.acceptedOptionName || '',
        job: job ? { jobId: job.jobId, jobNo: job.jobNo || null, total: r2(job.jobTotal), willChange: r2(job.jobTotal) !== jobFigures(job, f, figs).total, combined: !!jobFigures(job, f, figs).combined } : null, willMakeJob: !job, openInvoice: inv };
    }),
  };
}
function openInvoiceNumber(jobId) {
  try { const v = ledger.getInvoice({ jobId: jobId }); return v && !v.voidedAt ? v.number : ''; } catch (e) { return ''; }
}

/** Do it: make the app say what was signed, fix or make the job(s), make the invoice. */
function make(me, body) {
  body = body || {};
  let R = resolve(body.token, body.quoteId), sn = R.sn;
  if (body.quoteId) { const r = quoteShare.attach(sn.token, String(body.quoteId)); if (r.status !== 200) throw fail((r.body && r.body.error) || 'attach_failed', (r.body && r.body.message) || 'Could not attach the quote.', r.status); R = resolve(sn.token, ''); sn = R.sn; }
  quoteShare.markAppQuoteAccepted(sn, false, true);                          // the quote(s) say what was signed (even if already a job)
  sn = quoteShare.load(sn.token); R = resolve(sn.token, '');                 // linked now
  const figs = signedFigures(sn, R.targets), who = (me && me.name) || 'Marcus', now = new Date().toISOString();
  const jobIds = [], jobsOut = [];
  let madeHere = null;   // the quotes on one signature are ONE job: the first job made here takes the others in
  figs.forEach(function (f) {
    const q = quoteById(f.q.quoteId); if (!q) throw fail('no_quote', 'The quote could not be found after fixing it.', 500);
    let job = jobFor(q), created = false;
    if (!job && madeHere && madeHere.clientId === q.clientId) {
      const cur = liveJobs().filter(function (j) { return j && j.jobId === madeHere.jobId; })[0];
      if (cur) {
        const ids = (Array.isArray(cur.quoteIds) ? cur.quoteIds.slice() : [cur.sourceQuoteId]).filter(Boolean); if (ids.indexOf(q.quoteId) < 0) ids.push(q.quoteId);
        sync.pushChanges('quotes', [Object.assign({}, q, { status: 'CONVERTED_TO_JOB', convertedJobId: cur.jobId, updatedAt: sync.stampAfter(q.updatedAt) })], []);
        const withQ = Object.assign({}, cur, { quoteIds: ids }), jf = jobFigures(withQ, f, figs), tax = taxFor(withQ, q, jf);
        sync.pushChanges('jobs', [Object.assign({}, withQ, { jobTotal: jf.total, tax: tax, notes: (cur.notes ? cur.notes + '\n' : '') + 'Quote #' + (q.rmQuoteNo || q.quoteNo) + ' signed together with it — one job.', updatedAt: sync.stampAfter(cur.updatedAt) })], []);
        const jo = jobsOut.filter(function (x) { return x.jobId === cur.jobId; })[0]; if (jo) jo.total = jf.total;
        return;
      }
    }
    if (job) {
      const jf = jobFigures(job, f, figs), tax = taxFor(job, q, jf);
      if (r2(job.jobTotal) !== jf.total || r2(job.tax && job.tax.amount) !== tax.amount) {
        sync.pushChanges('jobs', [Object.assign({}, job, { jobTotal: jf.total, tax: tax, rebuiltFromSigned: { token: sn.token, at: now, by: who, was: r2(job.jobTotal) }, updatedAt: sync.stampAfter(job.updatedAt) })], []);
      }
    } else {
      const jid = 'job_q_' + q.quoteId, tax = taxFor(null, q, f);
      sync.pushChanges('jobs', [{ jobId: jid, clientId: q.clientId, sourceQuoteId: q.quoteId, quoteIds: [q.quoteId], propertyId: q.propertyId || null, status: 'UNSCHEDULED', createdAt: now, updatedAt: now,
        scheduledStart: null, scheduledEnd: null, completedAt: null, jobTotal: f.total, tax: tax, invoicedAt: null, paidAt: null, salesperson: q.salesperson || '',
        notes: 'Signed by ' + (sn.accepted.name || 'the customer') + (f.options.length ? ' — ' + f.options.join(' + ') : '') + ' (job made from the signed copy)',
        sellersSol: !!(q.snapshot && q.snapshot.sellersSol && !q.snapshot.cashCarry), rebuiltFromSigned: { token: sn.token, at: now, by: who } }], []);
      sync.pushChanges('quotes', [Object.assign({}, quoteById(q.quoteId), { status: 'CONVERTED_TO_JOB', convertedJobId: jid, updatedAt: sync.stampAfter(quoteById(q.quoteId).updatedAt) })], []);
      job = liveJobs().filter(function (j) { return j && j.jobId === jid; })[0]; created = true; madeHere = job;
    }
    if (!job) throw fail('job_failed', 'The job could not be saved. Nothing was billed.', 500);
    if (jobIds.indexOf(job.jobId) >= 0) return;   // two quotes of one job: one job, billed once
    jobIds.push(job.jobId); jobsOut.push({ jobId: job.jobId, jobNo: job.jobNo || null, total: f.total, created: created, quoteNo: q.quoteNo || null });
  });
  let invoice = null;
  if (body.invoice !== false) {
    try { const r = ledger.createInvoice(me, { jobIds: jobIds }); invoice = { id: r.id, number: r.number, token: r.token, created: true }; }
    catch (e) {
      if (e && e.code === 'already_invoiced') { throw fail('already_invoiced', e.friendly + ' The job now matches the signed copy; if that invoice shows a different amount, replace it from Receivables.', 409, { jobs: jobsOut }); }
      throw e;
    }
  }
  logger.info('invoice_from_signed', { token: sn.token, by: who, jobs: jobsOut.length, invoice: invoice && invoice.number });
  return { ok: true, jobs: jobsOut, invoice: invoice };
}

module.exports = { preview, make, signedFigures };
