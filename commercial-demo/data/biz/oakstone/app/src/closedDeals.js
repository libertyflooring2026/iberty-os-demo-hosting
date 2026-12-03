'use strict';
/**
 * Closed Deals (Tools): every deal a salesperson has closed, and how far along it is.
 *
 *   Closed  ->  Install <date>  ->  Installed  ->  Invoice Paid  ->  Commission Paid
 *
 * Nothing is stored for the first four steps: they are worked out from the quote (signed), the calendar
 * (an Installation event scheduled / completed) and the job (completed, final payment recorded). Only
 * "Commission Paid" is recorded here (an admin ticks it when the salesperson is paid), in its own file so
 * a phone that hasn't synced can never wipe it.
 */
const path = require('path');
const config = require('./config');
const store = require('./ai/store');
const date = require('./ai/tools/dateService');
const home = require('./home/homeService')._internal;
const JQ = require('./jobQuotes');

const FILE = process.env.COMMISSION_PAID_FILE || path.join(path.dirname(config.ai.dataDir), 'commission_paid.json');
const STAGES = ['closed', 'scheduled', 'installed', 'invoice_paid', 'commission_paid'];

function str(v) { return (v == null ? '' : String(v)).trim(); }
function num(v) { const n = Number(v); return isFinite(n) ? n : 0; }
function money(n) { return Math.round(num(n) * 100) / 100; }
function ymd(v) { try { return v ? date.toYMD(v) : ''; } catch (e) { return ''; } }
function fail(code, msg, status) { const e = new Error(msg); e.code = code; e.friendly = msg; e.status = status || 400; return e; }

function legacyPaid() { const d = store.readJSON(FILE, null); return (d && d.paid && typeof d.paid === 'object') ? d.paid : {}; }
/** Commission paid = approved in Payroll (the real record), plus anything ticked before Payroll existed. */
function paidMap() {
  const out = Object.assign({}, legacyPaid()); const pm = require('./payroll').salesPaidMap();
  Object.keys(pm).forEach(function (k) { out[k] = pm[k]; });
  return out;
}

/** Admin ticks (or unticks) "commission paid" for one closed quote. */
function setCommissionPaid(me, quoteId, paid) {
  if (!me) throw fail('sign_in', 'Sign in on the Home page first.', 401);
  if (me.role !== 'admin') throw fail('admin_only', 'Only an admin can mark commission paid.', 403);
  quoteId = str(quoteId); if (!quoteId) throw fail('bad_request', 'Which deal?');
  const D = home.gather();
  const q = D.quotes.filter(function (x) { return x && x.quoteId === quoteId; })[0];
  if (!q || (q.status !== 'ACCEPTED' && q.status !== 'CONVERTED_TO_JOB')) throw fail('not_closed', 'That deal isn’t closed.', 404);
  const payroll = require('./payroll');
  if (paid === false) {
    const old = legacyPaid(); if (old[quoteId]) { delete old[quoteId]; store.writeJSON(FILE, { paid: old }); }
    payroll.paySalesFromDeal(me, quoteId, false);
  } else {
    payroll.paySalesFromDeal(me, quoteId, true);   // goes into this pay period
  }
  return { quoteId: quoteId, paid: paid !== false, record: paidMap()[quoteId] || null };
}

/** Margin % the app worked out for what was signed: from the signed commission, else from the sent quote's option(s). null when never tracked. */
function marginOf(q) {
  const ac = q.acceptedCommission;
  if (ac && ac.marginSold != null && isFinite(ac.marginSold)) return { pct: num(ac.marginSold), base: num(ac.base) };
  const c = q.commission; if (!c) return null;
  const names = Array.isArray(q.acceptedOptions) && q.acceptedOptions.length ? q.acceptedOptions : (q.acceptedOptionName ? [q.acceptedOptionName] : []);
  const dl = require('./deals');
  let hit = Array.isArray(c.options) ? c.options.filter(function (x) { return names.indexOf(x.name) >= 0; }) : [];
  if (!hit.length && c.marginSold != null) hit = [c];
  const m = dl.weightedMargin(hit);
  if (m == null) return null;
  const base = hit.reduce(function (s, x) { return s + (num(x.base) || 0); }, 0);
  return { pct: m, base: base > 0 ? base : num(c.base) };
}

/** jobId -> { pct, base } for jobs whose signed quote carries a margin (found through the job's source quote, or the quote that became the job). */
function marginsForJobs(jobIds) {
  const want = {}; (jobIds || []).forEach(function (id) { if (id) want[id] = 1; });
  const D = home.gather(), qById = {}; D.quotes.forEach(function (q) { if (q && q.quoteId) qById[q.quoteId] = q; });
  const byJob = {}; D.quotes.forEach(function (q) { if (q && q.convertedJobId && !byJob[q.convertedJobId]) byJob[q.convertedJobId] = q; });
  const out = {};
  D.jobs.forEach(function (j) {
    if (!j || !want[j.jobId]) return;
    const qs = JQ.quotesOf(j, qById);
    if (qs.length > 1) {   // a job made of several signed quotes: the margin over all of them, weighted by what each was sold for
      const ms = qs.map(marginOf);
      if (ms.some(function (m) { return !m || !isFinite(m.pct); })) return;
      const base = ms.reduce(function (t, m) { return t + num(m.base); }, 0);
      if (base > 0) out[j.jobId] = { pct: Math.round(ms.reduce(function (t, m) { return t + m.pct * num(m.base); }, 0) / base * 100) / 100, base: money(base) };
      return;
    }
    const q = (j.sourceQuoteId && qById[j.sourceQuoteId]) || byJob[j.jobId]; if (!q) return;
    const m = marginOf(q); if (m && isFinite(m.pct)) out[j.jobId] = m;
  });
  return out;
}

/**
 * The deals on a job made of several signed quotes count as ONE deal: one commission line (the quotes' commissions added up),
 * the margin over all of them weighted by what each was sold for. Deals with a seller of their own stay separate.
 * rows: from list(). Returns [{ quoteId (the job's first quote: the key its commission is paid under), quoteRefs, ...row }] —
 * groups only; a job with one quote is not in it.
 */
function combinedDeals(rows) {
  const groups = {};
  (rows || []).forEach(function (r) {
    if (!r || !r.jobId || !Array.isArray(r.jobQuotes) || r.jobQuotes.length < 2) return;
    const k = r.jobId + '|' + str(r.seller).toLowerCase();
    (groups[k] = groups[k] || []).push(r);
  });
  const out = [];
  Object.keys(groups).forEach(function (k) {
    const g = groups[k]; if (g.length < 2) return;
    const order = g[0].jobQuotes;
    g.sort(function (a, b) { return order.indexOf(a.quoteId) - order.indexOf(b.quoteId); });
    const first = g[0], allC = g.every(function (r) { return !!r.commission; });
    const sum = function (f) { return money(g.reduce(function (t, r) { return t + num(f(r)); }, 0)); };
    const base = sum(function (r) { return r.marginBase; }), haveM = g.every(function (r) { return r.margin != null && num(r.marginBase) > 0; });
    const cBase = allC && g.every(function (r) { return r.commission.base != null && num(r.commission.base) > 0; }) ? sum(function (r) { return r.commission.base; }) : null;
    const cAmt = allC ? sum(function (r) { return r.commission.amount; }) : null;
    out.push(Object.assign({}, first, {
      quoteRefs: g.map(function (r) { return r.quoteId; }),
      quoteNo: g.map(function (r) { return r.quoteNo; }).filter(Boolean).join(' + #'),
      project: g.map(function (r) { return r.project; }).filter(Boolean).join(' + '),
      total: sum(function (r) { return r.total; }),
      commission: allC ? { amount: cAmt, rate: cBase ? Math.round(cAmt / cBase * 10000) / 100 : null, base: cBase, padNotIncluded: g.some(function (r) { return r.commission.padNotIncluded; }) } : null,
      margin: haveM ? Math.round(g.reduce(function (t, r) { return t + num(r.margin) * num(r.marginBase); }, 0) / base * 100) / 100 : null,
      marginBase: haveM ? base : null,
      stages: g.map(function (r) { return r.stage; }),
      commissionPaidAt: g.every(function (r) { return r.commissionPaidAt; }) ? first.commissionPaidAt : '',
    }));
  });
  return out;
}
/** jobId -> the job's deal (combined when the job is made of several signed quotes). rows: from list(). */
function dealsByJob(rows) {
  const out = {};
  (rows || []).forEach(function (r) { if (r && r.jobId && !out[r.jobId]) out[r.jobId] = r; });
  combinedDeals(rows).forEach(function (d) { out[d.jobId] = d; });
  return out;
}

function stageOf(x) {
  if (x.commissionPaidAt) return 'commission_paid';
  if (x.invoicePaidAt) return 'invoice_paid';
  if (x.installedAt) return 'installed';
  if (x.installDate) return 'scheduled';
  return 'closed';
}

/** Every closed app deal with its progress. seller: a name (that person's deals) or '' for everyone. */
/**
 * Has the deposit come through on this signed quote? The app turns a signed quote into a job by itself the moment the deposit payment is found
 * (online payment, or a check the office records), so a signed quote that has NOT become a job yet is still waiting for its money.
 *   { status: 'waiting', amount, payBy } | { status: 'none' } (no deposit is asked on this quote) | { status: 'ok' } (paid, or the office made the job by hand)
 */
function depositOf(q, quotesById, depth) {
  if (!q || q.status !== 'ACCEPTED' || q.convertedJobId) return { status: 'ok' };
  let amount = null, payBy = '', snap = null, qs = null;
  try { qs = require('./quoteShare'); if (q.shareToken) snap = qs.load(q.shareToken); } catch (e) { snap = null; }
  if (snap && snap.accepted) {
    let d = 0; try { d = qs.depDue(snap); } catch (e) { d = 0; }
    const cov = snap.accepted.depCovered;
    if (!(d > 0) && cov && !depth) {   // Seller’s Solutions: the one $100 deposit was asked on the client's other quote. Wait for that one.
      let byId = quotesById; if (!byId) { byId = {}; home.gather().quotes.forEach(function (x) { if (x && x.quoteId) byId[x.quoteId] = x; }); }
      // the quote carrying the client's $100 now (the one signed first, or the one that took it over)
      let cur = null; try { cur = qs.currentCover(snap); } catch (e) { cur = null; }
      const others = ((cur || cov).quoteIds || []).map(function (id) { return byId[id]; }).filter(Boolean);
      if (others.some(function (o) { return o.status === 'CONVERTED_TO_JOB' || o.convertedJobId; })) return { status: 'ok' };   // its $100 came in: it became a job
      const open = others.filter(function (o) { return o.status === 'ACCEPTED'; });
      if (!open.length) return { status: 'ok' };   // carried by a $100 that was paid on a quote since declined
      const w = depositOf(open[0], byId, 1);
      return { status: 'waiting', amount: w.amount, payBy: w.payBy, coveredBy: (cur || cov).qn || '' };
    }
    if (!(d > 0)) return { status: 'none' };
    amount = money(d); payBy = snap.accepted.payBy === 'check' ? 'check' : 'online';
  }
  return { status: 'waiting', amount: amount, payBy: payBy };
}
/** quoteId -> deposit state, for the quotes that are still waiting on their deposit (everything else is simply absent = fine to order). */
function depositsWaiting() {
  const out = {};
  const all = home.gather().quotes, byId = {}; all.forEach(function (x) { if (x && x.quoteId) byId[x.quoteId] = x; });
  all.forEach(function (q) { if (q && q.status === 'ACCEPTED' && !q.convertedJobId) { const d = depositOf(q, byId); if (d.status === 'waiting') out[q.quoteId] = d; } });
  return out;
}

/**
 * jobId -> the day its Receivables invoice was paid in full ('' = that invoice is not paid up). Read straight from Receivables so a deal
 * becomes payable in Payroll the moment the customer has paid, without waiting for someone's browser to stamp the job's own "paid" date
 * (that stamp only happens when a person opens certain screens). null when Receivables can't be read: the job's own date is used then.
 */
function receivablesPaid() {
  let rows = null; try { rows = require('./receivables/ledger').jobsPaid(); } catch (e) { rows = null; }
  if (!Array.isArray(rows)) return null;
  const m = {};
  rows.forEach(function (inv) { (inv.jobIds || []).forEach(function (id) { if (id && !m[id]) m[id] = inv.paidOn || ''; }); });
  return m;
}
/** The day this job was paid in full, or ''. A date someone typed on the job by hand always stands; otherwise Receivables decides. */
function paidOnFor(job, rp) {
  if (!job) return '';
  if (job.paidAt && job.paidVia !== 'receivables') return ymd(job.paidAt);                   // marked paid by hand (Catalog / Imported / typed)
  if (rp && Object.prototype.hasOwnProperty.call(rp, job.jobId)) return rp[job.jobId] || '';  // Receivables is the truth (a voided payment takes it back)
  return job.paidAt ? ymd(job.paidAt) : '';
}

function list(seller) {
  const D = home.gather();
  let rpCache; const rpGet = function () { if (rpCache === undefined) rpCache = receivablesPaid(); return rpCache; };   // read only when a job needs it
  const jobsById = {}; D.jobs.forEach(function (j) { if (j && j.jobId) jobsById[j.jobId] = j; });
  const paid = paidMap();
  const poAll = require('./purchaseOrders').loadAll(), po = require('./purchaseOrders');
  const closed = D.quotes.filter(function (q) { return q && (q.status === 'ACCEPTED' || q.status === 'CONVERTED_TO_JOB'); });
  const quotesById = {}; D.quotes.forEach(function (x) { if (x && x.quoteId) quotesById[x.quoteId] = x; });
  const perClient = {}; closed.forEach(function (q) { if (q.clientId) perClient[q.clientId] = (perClient[q.clientId] || 0) + 1; });
  const installs = D.events.filter(function (e) { return e && e.eventType === 'INSTALLATION' && e.status !== 'CANCELLED' && !e.deleted; });
  const out = [];
  closed.forEach(function (q) {
    const who = home.quoteSeller(q, D.byClient);
    if (seller && !home.isPerson(who, seller)) return;
    const job = q.convertedJobId ? jobsById[q.convertedJobId] : null;
    // this deal's install(s): by quote / job first; a client with one closed deal also matches on the client
    let evs = installs.filter(function (e) { return (e.quoteId && e.quoteId === q.quoteId) || (job && e.jobId && e.jobId === job.jobId); });
    if (!evs.length && q.clientId && perClient[q.clientId] === 1) evs = installs.filter(function (e) { return e.clientId === q.clientId && !e.quoteId && !e.jobId; });
    const open = evs.filter(function (e) { return e.status !== 'COMPLETED'; }).sort(function (a, b) { return String(a.startDateTime).localeCompare(String(b.startDateTime)); });
    const done = evs.filter(function (e) { return e.status === 'COMPLETED'; }).sort(function (a, b) { return String(b.completedAt || b.startDateTime).localeCompare(String(a.completedAt || a.startDateTime)); });
    const jobDone = !!(job && job.status === 'COMPLETED');
    const installedAt = jobDone ? ymd(job.completedAt || job.updatedAt) : (done.length && !open.length ? ymd(done[0].completedAt || done[0].startDateTime) : '');
    const c = q.acceptedCommission || null;
    const when = q.closedAt || q.acceptedAt || (job && job.createdAt) || q.updatedAt || q.createdAt;
    const row = {
      quoteId: q.quoteId, quoteNo: q.rmQuoteNo || q.quoteNo || null, project: str(q.projectName), clientId: q.clientId || null,
      client: home.clientName(D, q), seller: who || 'Unassigned', total: home.soldTotal(q), closedAt: ymd(when),
      commission: c && c.amount != null ? { amount: money(c.amount), rate: c.rate == null ? null : c.rate, base: c.base == null ? null : money(c.base), padNotIncluded: !!c.padNotIncluded } : null,
      margin: (function () { const m = marginOf(q); return m ? m.pct : null; })(),
      marginBase: (function () { const m = marginOf(q); return m ? m.base : null; })(),
      jobId: job ? job.jobId : null, jobNo: job ? job.jobNo : null,
      jobQuotes: job && JQ.combined(job, D.quotes) ? JQ.idsOf(job, D.quotes) : null,   // the job is made of several signed quotes (one commission line)
      installDate: (!installedAt && open.length) ? ymd(open[0].startDateTime) : '',
      installedAt: installedAt,
      invoicePaidAt: job ? (job.paidAt && job.paidVia !== 'receivables' ? ymd(job.paidAt) : paidOnFor(job, rpGet())) : '',
      commissionPaidAt: paid[q.quoteId] ? ymd(paid[q.quoteId].at) : '', commissionPaidBy: paid[q.quoteId] ? paid[q.quoteId].by : '',
    };
    row.stage = stageOf(row);
    row.deposit = depositOf(q, quotesById);
    row.material = po.statusFor(q.quoteId, poAll, { installed: !!installedAt });   // Needs PO / PO created / Ordered · ETA / Ready to pick
    out.push(row);
  });
  out.sort(function (a, b) { return String(b.closedAt).localeCompare(String(a.closedAt)) || String(b.quoteNo).localeCompare(String(a.quoteNo)); });
  return out;
}

function summary(rows) {
  const s = { count: rows.length, sold: 0, commissionTotal: 0, commissionPaid: 0, commissionDue: 0, commissionWaiting: 0 };
  rows.forEach(function (r) {
    s.sold += r.total;
    const amt = r.commission ? r.commission.amount : 0;
    s.commissionTotal += amt;
    if (r.stage === 'commission_paid') s.commissionPaid += amt;
    else if (r.stage === 'invoice_paid') s.commissionDue += amt;     // the customer has paid: the salesperson is owed this
    else s.commissionWaiting += amt;                                  // not earned out yet
  });
  Object.keys(s).forEach(function (k) { s[k] = money(s[k]); });
  s.count = rows.length;
  return s;
}

module.exports = { list, summary, marginsForJobs, combinedDeals, dealsByJob, paidOnFor, depositOf, depositsWaiting, setCommissionPaid, stageOf, STAGES, FILE };
