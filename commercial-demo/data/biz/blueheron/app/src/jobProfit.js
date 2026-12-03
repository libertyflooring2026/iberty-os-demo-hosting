'use strict';
const JQ = require('./jobQuotes');
/**
 * Job profit (CFO plan #11): for each job finished in a period, what it brought in and what it cost, against what it was sold at.
 *
 *  Revenue (before sales tax):
 *    - invoiced in Receivables: the signed contract (less its sales tax), changes the customer approved (their net), typed
 *      charges, less credits. Lines voided on the invoice are left out; an invoice-wide line on an invoice for several jobs
 *      is shared by each job's contract amount.
 *    - not invoiced here (billed in the catalog / Imported before go-live): the job's total less its sales tax ("from the job").
 *  Costs:
 *    - material: the vendor invoices on the job's POs (materials; sales tax a vendor charged is shown on its own, since we buy
 *      tax-free and should get it back). A PO with no vendor invoice yet counts at the cost the PO expects, marked estimated.
 *    - freight and other vendor charges, from the same invoices;
 *    - installer pay: approved on payroll; else what the work order works out (estimated);
 *    - commission: approved on payroll; else what was worked out when it was signed.
 *  Gross profit = revenue − material − vendor tax − freight − installer pay (the same basis as the "margin sold" on the quote,
 *  which is before commission). Net = gross profit − commission.
 *  Nothing is guessed silently: every estimate and every missing piece is listed on the job ("checks").
 *
 *  Only jobs whose costs are all in count: a job still carrying an estimate or a missing cost or revenue piece (a "blocking" check)
 *  is listed apart, under "Needs updating", and left out of every total until it is fixed, or until someone with Job profit
 *  confirms its costs are complete as they are (a job with no material, say). A confirmation only covers the checks it saw.
 */
const M = require('./receivables/money');
const path = require('path');
const config = require('./config');
const store = require('./ai/store');
const CONFIRM_FILE = process.env.JOB_PROFIT_CONFIRM_FILE || path.join(path.dirname(config.ai.dataDir), 'job_profit_confirmed.json');
// Checks that mean a cost or the revenue is still estimated or missing. The rest (no margin on the quote, a vendor tax credit to ask for,
// changes not invoiced) are notes: they don't keep a job out.
const BLOCKING = [/has no vendor invoice yet/, /has no cost on it/, /^No POs for this job/, /^Installer pay not approved/, /^No installer pay found/,
  /^No commission figure/, /sales tax on the job doesn’t add up/, /no sales tax record/i, /^Not invoiced in Receivables/];
function isBlocking(text) { return BLOCKING.some(function (re) { return re.test(String(text || '')); }); }
function confirmations() { try { return store.readJSON(CONFIRM_FILE, null) || {}; } catch (e) { return {}; } }
/** "Its costs are complete as they are": counts the job even with the checks listed now (not with any new one). */
function confirm(me, jobId, note, undo) {
  jobId = str(jobId, 80); if (!jobId) { const e = new Error('job_required'); e.code = 'job_required'; e.friendly = 'Pick a job.'; e.status = 400; throw e; }
  const all = confirmations();
  if (undo) { delete all[jobId]; store.writeJSON(CONFIRM_FILE, all); return { jobId: jobId, confirmed: null }; }
  const G = gather(), j = G.jobs.filter(function (x) { return x && x.jobId === jobId; })[0];
  if (!j) { const e = new Error('not_found'); e.code = 'not_found'; e.friendly = 'That job was not found.'; e.status = 404; throw e; }
  const r = report({ from: '0000-01-01', to: '9999-12-31' }), row = r.jobs.concat(r.needsUpdate).filter(function (x) { return x.jobId === jobId; })[0];
  all[jobId] = { at: new Date().toISOString(), by: str(me && me.name, 60), note: str(note, 300), blocking: row ? row.blocking.slice() : [] };
  store.writeJSON(CONFIRM_FILE, all);
  return { jobId: jobId, confirmed: all[jobId] };
}

let custom = null;
/** Tests: { jobs, quotes, clients, events, deals, payrollEntries, installUnpaid, invoices, pos } (each a function). */
function setSources(o) { custom = o || null; }
// A store that can't be read is never shown as zeros: it is named on the report (failed[]).
let failed = [];
const SOURCE_NAME = { jobs: 'jobs', quotes: 'quotes', clients: 'clients', events: 'calendar', deals: 'closed deals (commission)', payrollEntries: 'payroll',
  installUnpaid: 'installer pay waiting for payroll', invoices: 'Receivables invoices', pos: 'purchase orders' };
function src(name, dflt) {
  try { return (custom && typeof custom[name] === 'function') ? custom[name]() : dflt(); }
  catch (e) { failed.push(SOURCE_NAME[name] || name); return null; }
}
function sync(coll) { return function () { return require('./data/syncStore').liveRecords(coll); }; }
function str(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function c(v) { const n = M.cents(v); return isFinite(n) ? n : 0; }
function ymd(v) { const s = String(v || ''); return /^\d{4}-\d{2}-\d{2}/.test(s) ? (s.length === 10 ? s : M.localDay(s)) : ''; }
function pct(part, whole) { return whole > 0 ? Math.round(part / whole * 1000) / 10 : null; }
function isDay(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }

/** Each store is read once per report (payroll's "waiting" list only when a job needs it); never once per job. */
function gather() {
  const jobs = src('jobs', sync('jobs')), quotes = src('quotes', sync('quotes')), clients = src('clients', sync('clients')), events = src('events', sync('events'));
  const by = function (arr, k) { const o = {}; (arr || []).forEach(function (r) { if (r && r[k] != null) o[String(r[k])] = r; }); return o; };
  const qById = by(quotes, 'quoteId'), qByJob = {};
  (quotes || []).forEach(function (q) { if (q && q.convertedJobId && !qByJob[q.convertedJobId]) qByJob[q.convertedJobId] = q; });
  return {
    jobs: jobs || [], qById: qById, qByJob: qByJob, clients: by(clients, 'clientId'), events: (events || []).filter(function (e) { return e && !e.deleted; }),
    deals: src('deals', function () { return require('./closedDeals').list(''); }) || [],   // (reads the job data once more)
    entries: src('payrollEntries', function () { return require('./payroll').entries(); }) || {},
    installUnpaid: null,   // read on first use (it reads every work order)
    invoices: src('invoices', function () { const s = require('./receivables/ledger').load(); return Object.keys(s.invoices).map(function (k) { return s.invoices[k]; }); }) || [],
    pos: src('pos', function () {   // one read of the PO file; the PO's expected cost from its lines (as the PO screen works it out)
      const P = require('./purchaseOrders'), d = P.loadAll();
      return Object.keys(d.pos).map(function (k) { const p = d.pos[k]; return Object.assign({}, p, { costTotal: M.dollars((p.lines || []).reduce(function (t, l) { const e = P.effLine(l); return t + (e.total != null ? c(e.total) : 0); }, 0)) }); });
    }) || [],
  };
}

function waitingPay(G) { if (G.installUnpaid == null) G.installUnpaid = src('installUnpaid', function () { return require('./payroll').unpaidItems('installer'); }) || []; return G.installUnpaid; }
/** Every quote on a job made of several signed quotes belongs to that job (its POs and install days). */
function addJobQuotes(G, jobsByQuote) {
  const qs = Object.keys(G.qById).map(function (k) { return G.qById[k]; });
  G.jobs.forEach(function (j) {
    if (!j || !j.jobId) return;
    const ids = JQ.idsOf(j, qs); if (ids.length < 2) return;
    ids.forEach(function (id) { const l = jobsByQuote[id] = jobsByQuote[id] || []; if (l.indexOf(j.jobId) < 0) l.push(j.jobId); });
  });
}
function quoteOf(G, j) { return (j.sourceQuoteId && G.qById[j.sourceQuoteId]) || G.qByJob[j.jobId] || null; }
function materialsOnly(G, j) {
  if (j.materialsOnly === true) return true; if (j.materialsOnly === false) return false;
  try { return require('./home/homeService')._internal.materialsOnlyQuote(quoteOf(G, j)); } catch (e) { return false; }
}
/** The day the job was finished: marked completed (its completed day), or every install day on the calendar marked complete
 *  (the last one). A job marked completed with no completed day and no install is left out and listed (undated). */
function doneDay(j, inst) {
  const done = inst && inst.open === 0 && inst.last ? inst.last : '';
  if (j.status === 'COMPLETED') return ymd(j.completedAt) || (inst && inst.last) || '';
  return done;
}
/** Changes added to the job after signing: their net and the tax the app works out (the job's rate on taxable items). */
function addOnsOf(j) {
  const t = j.tax && typeof j.tax === 'object' ? j.tax : null, rate = t && !t.exempt ? Number(t.rate) : NaN;
  let net = 0, tax = 0, n = 0;
  (Array.isArray(j.addOns) ? j.addOns : []).forEach(function (a) {
    if (!a || a.removed || a.deleted || a.costOnly) return;   // "our cost only" items are not revenue (their cost comes in through POs / payroll)
    const ln = Math.round((Number(a.qty) || 0) * c(a.price)); net += ln; n++;
    if (a.taxable && rate > 0) tax += Math.round(ln * rate / 100);
  });
  return { net: net, tax: tax, count: n };
}
/**
 * Sales tax on the signed contract alone. The tax kept on the job is the signed quote's tax plus the tax on changes added
 * after signing (when they were there when it was saved). Its "sales" says which: signed net + signed tax = the job total.
 */
function contractTax(j) {
  const t = j.tax || null; if (!t || t.amount == null || !isFinite(Number(t.amount))) return { tax: null };
  const amt = c(t.amount), sales = t.sales != null && isFinite(Number(t.sales)) ? c(t.sales) : null, total = c(j.jobTotal), ao = addOnsOf(j);
  if (sales == null) return { tax: amt, unsure: ao.count > 0 };
  if (Math.abs(sales + amt - total) <= 2) return { tax: amt };                                  // saved before any change was added
  if (ao.count && Math.abs(sales - ao.net + amt - ao.tax - total) <= 2) return { tax: amt - ao.tax };   // includes the changes' tax
  return { tax: Math.max(0, Math.min(amt, total - Math.max(0, sales - ao.net))), unsure: true };
}

/** An invoice-wide line on an invoice for several jobs: shared by each job's contract amount, the last job taking the cents left over. */
function shareOf(inv, jobId, cents) {
  const cl = (inv.lines || []).filter(function (l) { return l.kind === 'contract' && !l.voidedAt && l.jobId; });
  const ids = []; cl.forEach(function (l) { if (ids.indexOf(l.jobId) < 0) ids.push(l.jobId); });
  if (!ids.length) return cents;
  const amt = function (id) { return cl.filter(function (l) { return l.jobId === id; }).reduce(function (t, l) { return t + l.amountCents; }, 0); };
  const tot = ids.reduce(function (t, id) { return t + amt(id); }, 0);
  let given = 0; const out = {};
  ids.forEach(function (id, i) { out[id] = i === ids.length - 1 ? cents - given : (tot > 0 ? Math.round(cents * amt(id) / tot) : Math.round(cents / ids.length)); given += out[id]; });
  return out[jobId] || 0;
}
function revenue(G, j, ledgerByJob) {
  const out = { source: '', contract: 0, changes: 0, charges: 0, credits: 0, net: 0, tax: 0, invoices: [], checks: [] };
  const inv = ledgerByJob[j.jobId];
  const ct = contractTax(j);
  if (ct.unsure) out.checks.push('The sales tax on the job doesn’t add up with its total and changes: check the contract’s tax.');
  if (inv) {
    out.source = 'invoice'; out.invoices = [inv.number];
    (inv.lines || []).forEach(function (l) {
      if (l.voidedAt) return;
      const amt = l.jobId ? (l.jobId === j.jobId ? 1 : 0) : null;
      const part = function (cents) { return amt === null ? shareOf(inv, j.jobId, cents) : amt * cents; };
      if (amt === 0) return;
      if (l.kind === 'contract') {
        const tax = ct.tax == null ? 0 : ct.tax; if (ct.tax == null) out.checks.push('The job has no sales tax record: the contract is counted with its tax in it.');
        out.contract += l.amountCents - tax; out.tax += tax;
      } else if (l.kind === 'change') { out.changes += part(l.netCents != null ? l.netCents : l.amountCents); out.tax += part(l.taxCents || 0); }
      else if (l.kind === 'charge') out.charges += part(l.netCents != null ? l.netCents : l.amountCents);
      else if (l.kind === 'credit') out.credits += part(-l.amountCents);   // a credit comes off the price the customer pays, in full
    });
  } else {
    out.source = 'job';
    const tax = ct.tax == null ? 0 : ct.tax; if (ct.tax == null) out.checks.push('Not invoiced in Receivables and no sales tax record: revenue is the job total, tax included.');
    out.contract = c(j.jobTotal) - tax; out.tax = tax;
    const ao = addOnsOf(j);
    if (ao.count) { out.changes = ao.net; out.tax += ao.tax; out.checks.push(ao.count + ' change' + (ao.count === 1 ? '' : 's') + ' added after signing counted at ' + money(ao.net) + ' (not invoiced in Receivables, so approval isn’t on record here).'); }
  }
  out.net = out.contract + out.changes + out.charges - out.credits;
  return out;
}

function costs(G, j, q, evIds, deal, poOwner) {
  const o = { material: 0, materialEstimated: 0, vendorTax: 0, freight: 0, installer: 0, installerEstimated: false, commission: 0, commissionFrom: '', pos: [], checks: [], fix: [] };   // fix: what can be done about each check, right from the job
  const pos = G.pos.filter(function (p) { return p && !p.cancelled && poOwner(p) === j.jobId; });
  pos.forEach(function (p) {
    const live = (p.bills || []).filter(function (b) { return !b.voidedAt; });
    const stock = String(p.vendor || '').toLowerCase() === 'stock';
    if (live.length) {
      const sum = function (k) { return live.reduce(function (t, b) { return t + c(b[k]); }, 0); };
      o.material += sum('materials'); o.vendorTax += sum('tax'); o.freight += sum('freight') + sum('other');
      o.pos.push({ poId: p.poId, poNo: p.poNo, vendor: p.vendor, from: 'invoice', amount: M.dollars(sum('materials')) });
    } else {
      const est = c(p.costTotal);
      o.material += est; if (!stock) o.materialEstimated += est;
      o.pos.push({ poId: p.poId, poNo: p.poNo, vendor: p.vendor, from: stock ? 'stock' : 'po', amount: M.dollars(est) });
      if (!stock || !(est > 0)) o.fix.push({ kind: 'po', poId: p.poId, poNo: p.poNo, vendor: str(p.vendor, 60), invoice: !stock, cost: !(est > 0) });
      if (!stock) o.checks.push(p.poNo + ' (' + str(p.vendor, 60) + ') has no vendor invoice yet: counted at the PO’s ' + money(est) + '.');
      if (!(est > 0)) o.checks.push(p.poNo + ' has no cost on it.');
    }
  });
  if (!pos.length) { o.checks.push('No POs for this job: no material cost is counted.'); o.fix.push({ kind: 'createPo', quoteId: q ? q.quoteId : '' }); }
  if (o.vendorTax > 0) o.checks.push('A vendor charged ' + money(o.vendorTax) + ' sales tax (we buy tax-free): ask for a credit.');
  // installer pay: approved on payroll, else what the work order works out
  const lbl = new RegExp('Job #' + String(j.jobNo || '').replace(/[^0-9A-Za-z-]/g, '') + '(?![0-9])');
  const mineEntry = function (e) { return e && e.kind === 'installer' && (evIds[e.ref] || (j.jobNo && lbl.test(e.label || ''))); };
  const approved = Object.keys(G.entries).map(function (k) { return G.entries[k]; }).filter(mineEntry);
  if (approved.length) o.installer = approved.reduce(function (t, e) { return t + c(e.amount); }, 0);
  const waiting = (approved.length ? [] : waitingPay(G)).filter(function (it) { return mineEntry(Object.assign({ kind: 'installer' }, it)) || (j.jobNo && it.jobNo != null && String(it.jobNo) === String(j.jobNo)); });
  if (waiting.length) { o.installer += waiting.reduce(function (t, it) { return t + c(it.amount); }, 0); o.installerEstimated = true; o.checks.push('Installer pay not approved on payroll yet: counted at the work order’s figure.');
    o.fix.push({ kind: 'pay', items: waiting.map(function (it) { return { ref: str(it.ref, 80), person: str(it.person, 60), amount: M.dollars(c(it.amount)), label: str(it.label, 120) }; }) }); }
  if (!approved.length && !waiting.length && !materialsOnly(G, j)) { o.checks.push('No installer pay found (no completed install with pay, or not on payroll).'); o.fix.push({ kind: 'payroll' }); }
  // commission: approved on payroll, else as worked out when it was signed
  if (deal) {
    const e = G.entries['sales:' + deal.quoteId];
    if (e) { o.commission = c(e.amount); o.commissionFrom = 'payroll'; }
    else if (deal.commission && deal.commission.amount != null) { o.commission = c(deal.commission.amount); o.commissionFrom = 'signed'; }
    else o.checks.push('No commission figure on the signed quote.');
  }
  return o;
}
function money(cts) { return '$' + (M.dollars(cts) || 0).toFixed(2); }

/**
 * opts: { from, to } — finished on those days (inclusive, YYYY-MM-DD). Default: last month.
 */
function report(opts) {
  opts = opts || {};
  let from = isDay(opts.from) ? opts.from : '', to = isDay(opts.to) ? opts.to : '';
  if (!from || !to) { const t = M.today(), y = +t.slice(0, 4), m = +t.slice(5, 7), py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1;
    from = py + '-' + String(pm).padStart(2, '0') + '-01'; to = M.addDays(t.slice(0, 7) + '-01', -1); }
  failed = [];
  const G = gather();
  const inst = {}, evByJob = {}, jobsByQuote = {};
  G.jobs.forEach(function (j) { if (j && j.sourceQuoteId) (jobsByQuote[j.sourceQuoteId] = jobsByQuote[j.sourceQuoteId] || []).push(j.jobId); });
  Object.keys(G.qByJob).forEach(function (jid) { const q = G.qByJob[jid]; const l = jobsByQuote[q.quoteId] = jobsByQuote[q.quoteId] || []; if (l.indexOf(jid) < 0) l.push(jid); });
  addJobQuotes(G, jobsByQuote);
  G.events.forEach(function (e) {
    if (e.eventType !== 'INSTALLATION' && e.eventType !== 'PAINT' || e.status === 'CANCELLED') return;
    const ids = e.jobId ? [e.jobId] : (e.quoteId ? (jobsByQuote[e.quoteId] || []) : []);
    ids.forEach(function (jid) {
      (evByJob[jid] = evByJob[jid] || {})[e.eventId] = 1;
      if (e.eventType !== 'INSTALLATION') return;
      // every install day counts: the job is finished when the last one is marked complete
      const x = inst[jid] = inst[jid] || { open: 0, last: '' };
      if (e.status !== 'COMPLETED') { x.open++; return; }
      const d = ymd(e.completedAt || e.endDateTime || e.startDateTime); if (d && d > x.last) x.last = d;
    });
  });
  // a PO belongs to the job it names; one that names only a quote goes to that quote's job (the first, when two jobs share it)
  const poOwner = function (p) { if (p.jobId) return p.jobId; const l = p.quoteId && jobsByQuote[p.quoteId]; return l && l.length ? l.slice().sort()[0] : ''; };
  const ledgerByJob = {};
  G.invoices.forEach(function (inv) { if (!inv || inv.voidedAt) return; (inv.jobs || []).forEach(function (x) { if (x && x.jobId) ledgerByJob[x.jobId] = inv; }); });
  const dealByJob = {}, dealByQuote = {}; G.deals.forEach(function (d) { if (d && d.jobId) dealByJob[d.jobId] = d; if (d && d.quoteId && !dealByQuote[d.quoteId]) dealByQuote[d.quoteId] = d; });
  require('./closedDeals').combinedDeals(G.deals).forEach(function (d) { dealByJob[d.jobId] = d; });   // a job of several signed quotes: one deal (commission added up)
  const rows = [], undated = [];
  G.jobs.forEach(function (j) {
    if (!j || j.deleted || j.status === 'CANCELLED') return;
    const done = doneDay(j, inst[j.jobId]);
    if (!done) { if (j.status === 'COMPLETED') undated.push({ jobId: j.jobId, jobNo: str(j.jobNo, 20) }); return; }
    if (done < from || done > to) return;
    // a deal (its commission and margin) is the job's own; one found by quote counts for one job only (two jobs on one quote)
    const q = quoteOf(G, j), dq = q && dealByQuote[q.quoteId];
    const deal = dealByJob[j.jobId] || (dq && (!dq.jobId || dq.jobId === j.jobId) && poOwner({ quoteId: q.quoteId }) === j.jobId ? dq : null) || null;
    const R = revenue(G, j, ledgerByJob), K = costs(G, j, q, evByJob[j.jobId] || {}, deal, poOwner);
    const cost = K.material + K.vendorTax + K.freight + K.installer, gp = R.net - cost, net = gp - K.commission;
    const soldBase = deal && deal.marginBase != null ? c(deal.marginBase) : null, soldPct = deal && deal.margin != null ? Number(deal.margin) : null;
    const cl = G.clients[j.clientId] || {};
    const checks = R.checks.concat(K.checks);
    if (soldPct == null) checks.push('The quote has no margin worked out when it was sold, so there is nothing to compare with.');
    const gpPct = pct(gp, R.net);
    rows.push({ jobId: j.jobId, jobNo: str(j.jobNo, 20), client: str(((cl.firstName || '') + ' ' + (cl.lastName || '')).trim() || cl.company, 120), salesperson: str(j.salesperson || (deal && deal.seller), 60),
      quoteIds: (function () { const qs = JQ.quotesOf(j, G.qById); return (qs.length ? qs : (q ? [q] : [])).map(function (x) { return x.quoteId; }).filter(Boolean); })(),   // for Team performance: this job's actual margin in place of the one it was sold at
      doneDay: done, quoteNo: (function () { const qs = JQ.quotesOf(j, G.qById); return qs.length > 1 ? qs.map(function (x) { return str(x.rmQuoteNo || x.quoteNo, 20); }).join(' + #') : (q ? str(q.rmQuoteNo || q.quoteNo, 20) : ''); })(), materialsOnly: materialsOnly(G, j),
      revenue: { source: R.source, invoices: R.invoices, contract: M.dollars(R.contract), changes: M.dollars(R.changes), charges: M.dollars(R.charges), credits: M.dollars(R.credits), net: M.dollars(R.net), salesTax: M.dollars(R.tax) },
      costs: { material: M.dollars(K.material), materialEstimated: M.dollars(K.materialEstimated), vendorTax: M.dollars(K.vendorTax), freight: M.dollars(K.freight), installer: M.dollars(K.installer), installerEstimated: K.installerEstimated,
        commission: M.dollars(K.commission), commissionFrom: K.commissionFrom, total: M.dollars(cost), pos: K.pos },
      fix: K.fix,
      grossProfit: M.dollars(gp), grossMargin: gpPct, net: M.dollars(net), netMargin: pct(net, R.net),
      sold: { base: soldBase == null ? null : M.dollars(soldBase), margin: soldPct, grossProfit: soldBase == null || soldPct == null ? null : M.dollars(Math.round(soldBase * soldPct / 100)) },
      vsSold: gpPct == null || soldPct == null ? null : Math.round((gpPct - soldPct) * 10) / 10,
      estimated: K.materialEstimated > 0 || K.installerEstimated, checks: checks });
  });
  rows.sort(function (a, b) { return String(a.doneDay).localeCompare(String(b.doneDay)) || String(a.jobNo).localeCompare(String(b.jobNo)); });
  // complete = nothing estimated or missing (or confirmed as complete with exactly the checks it has now); the rest wait, out of the totals
  const conf = confirmations(), needs = [];
  const all = rows.slice(); rows.length = 0;
  all.forEach(function (r) {
    r.blocking = r.checks.filter(isBlocking);
    const cf = conf[r.jobId];
    if (r.blocking.length && cf && r.blocking.every(function (b) { return (cf.blocking || []).indexOf(b) >= 0; })) r.confirmed = { at: cf.at, by: cf.by, note: cf.note || '' };
    if (r.blocking.length && !r.confirmed) needs.push(r); else rows.push(r);
  });
  const sum = function (f) { return M.dollars(rows.reduce(function (t, r) { return t + c(f(r)); }, 0)); };
  const tot = { jobs: rows.length, revenue: sum(function (r) { return r.revenue.net; }), material: sum(function (r) { return r.costs.material; }), vendorTax: sum(function (r) { return r.costs.vendorTax; }),
    freight: sum(function (r) { return r.costs.freight; }), installer: sum(function (r) { return r.costs.installer; }), commission: sum(function (r) { return r.costs.commission; }),
    grossProfit: sum(function (r) { return r.grossProfit; }), net: sum(function (r) { return r.net; }), estimated: rows.filter(function (r) { return r.estimated; }).length,
    withChecks: rows.filter(function (r) { return r.checks.length; }).length };
  tot.grossMargin = pct(c(tot.grossProfit), c(tot.revenue)); tot.netMargin = pct(c(tot.net), c(tot.revenue));
  // what the same jobs were sold at (only jobs whose quote carries a margin), against what they made
  const cmp = rows.filter(function (r) { return r.sold.margin != null && r.sold.base > 0 && r.grossMargin != null; });
  const sb = cmp.reduce(function (t, r) { return t + c(r.sold.base); }, 0), sg = cmp.reduce(function (t, r) { return t + c(r.sold.grossProfit); }, 0);
  const ar = cmp.reduce(function (t, r) { return t + c(r.revenue.net); }, 0), ag = cmp.reduce(function (t, r) { return t + c(r.grossProfit); }, 0);
  tot.compared = { jobs: cmp.length, soldMargin: pct(sg, sb), actualMargin: pct(ag, ar) };
  // what could not be read is said, never shown as zero; jobs marked completed with no day can't be put in a month
  tot.needsUpdate = needs.length;
  return { from: from, to: to, jobs: rows, needsUpdate: needs, total: tot, failed: failed.slice(), undated: undated };
}

/**
 * Material on each job, for the Sales tax report (which lists jobs by the day the final payment came in, not the day the job was finished).
 * Same rule as the job profit report: the vendor invoices on the job's POs (materials only); a PO with no invoice yet counts at the cost the PO
 * expects and is marked estimated; a job with no PO has no material on file (not shown as zero).
 * ids: job ids -> { jobId: { material, estimated, vendorTax, pos: [{ poNo, vendor, from, amount }], none } }  (dollars)
 */
function materialFor(ids) {
  failed = [];
  const G = gather(), want = {}; (Array.isArray(ids) ? ids : []).slice(0, 500).forEach(function (id) { if (id) want[String(id)] = 1; });
  const jobsByQuote = {};
  G.jobs.forEach(function (j) { if (j && j.sourceQuoteId) (jobsByQuote[j.sourceQuoteId] = jobsByQuote[j.sourceQuoteId] || []).push(j.jobId); });
  Object.keys(G.qByJob).forEach(function (jid) { const q = G.qByJob[jid]; const l = jobsByQuote[q.quoteId] = jobsByQuote[q.quoteId] || []; if (l.indexOf(jid) < 0) l.push(jid); });
  addJobQuotes(G, jobsByQuote);
  const poOwner = function (p) { if (p.jobId) return p.jobId; const l = p.quoteId && jobsByQuote[p.quoteId]; return l && l.length ? l.slice().sort()[0] : ''; };
  const out = {};
  Object.keys(want).forEach(function (id) { out[id] = { material: 0, estimated: 0, vendorTax: 0, pos: [], none: true }; });
  G.pos.forEach(function (p) {
    if (!p || p.cancelled) return;
    const id = poOwner(p); if (!id || !out[id]) return;
    const o = out[id], live = (p.bills || []).filter(function (b) { return !b.voidedAt; }), stock = String(p.vendor || '').toLowerCase() === 'stock';
    o.none = false;
    if (live.length) {
      const sum = function (k) { return live.reduce(function (t, b) { return t + c(b[k]); }, 0); };
      o.material += sum('materials'); o.vendorTax += sum('tax'); o.pos.push({ poNo: p.poNo, vendor: p.vendor, from: 'invoice', amount: M.dollars(sum('materials')) });
    } else {
      const est = c(p.costTotal); o.material += est; if (!stock) o.estimated += est;
      o.pos.push({ poNo: p.poNo, vendor: p.vendor, from: stock ? 'stock' : 'po', amount: M.dollars(est) });
    }
  });
  Object.keys(out).forEach(function (id) { const o = out[id]; o.material = M.dollars(o.material); o.estimated = M.dollars(o.estimated); o.vendorTax = M.dollars(o.vendorTax); });
  return { jobs: out, failed: failed.slice() };
}

module.exports = { report, materialFor, setSources, confirm, isBlocking };
