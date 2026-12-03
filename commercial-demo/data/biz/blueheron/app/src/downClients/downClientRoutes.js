'use strict';
/**
 * $100 Down Clients — API routes. Kept in this file (not in src/routes.js) so the
 * feature stays self-contained; src/routes.js merges these handlers in with one line.
 *
 * All routes live under /api/down-clients and sit behind the shared Liberty access
 * code (see the gate in server.js) because they expose client names and balances.
 */
const downClients = require('./downClientStore');

function ok(body) { return Promise.resolve({ status: 200, body: body }); }
function bad(msg) { return Promise.resolve({ status: 400, body: { error: 'bad_request', message: msg } }); }
function notFound() { return Promise.resolve({ status: 404, body: { error: 'not_found', message: 'Client not found.' } }); }

// Run a store call; turn its validation errors into a friendly 400 instead of a 502.
function run(fn) {
  var c;
  try { c = fn(); }
  catch (e) { if (e && e.bad) return bad(e.friendly || 'Check the details and try again.'); throw e; }
  if (c === null) return notFound();
  return ok({ ok: true, client: c });
}

/** Average margin across the $100 Down jobs. Only jobs made in the app carry one (from their signed quote); hand-typed and imported entries have none.
 *  avg = the plain average of each job's margin; weighted = total profit / total sales, so bigger jobs count for more. */
function marginSummary() {
  const all = downClients.list({}).clients, ids = [].concat.apply([], all.map(function (c) { return c.jobIds || (c.jobId ? [c.jobId] : []); })).filter(Boolean);
  let m = {}; try { m = require('../closedDeals').marginsForJobs(ids); } catch (e) { m = {}; }
  const rows = ids.map(function (id) { return m[id]; }).filter(Boolean);
  const gp = rows.reduce(function (a, r) { return a + (r.base > 0 ? r.base * r.pct / 100 : 0); }, 0), base = rows.reduce(function (a, r) { return a + (r.base > 0 ? r.base : 0); }, 0);
  return { n: rows.length, of: all.length,
    avg: rows.length ? Math.round(rows.reduce(function (a, r) { return a + r.pct; }, 0) / rows.length * 10) / 10 : null,
    weighted: base > 0 ? Math.round(gp / base * 1000) / 10 : null };
}

/** Where a $100 Down job is on the schedule: its install on the calendar (earliest, not cancelled), else the job's own scheduled start. */
function installLookup() {
  const sync = require('../data/syncStore'), date = require('../ai/tools/dateService');
  const jobs = sync.liveRecords('jobs'), events = sync.liveRecords('events').filter(function (e) { return e && e.eventType === 'INSTALLATION' && e.status !== 'CANCELLED' && e.startDateTime; });
  const first = function (list) { return list.map(function (e) { return e.startDateTime; }).sort()[0]; };
  return function (rec, jobId) {
    const mine = events.filter(function (e) { return e.jobId === jobId; });
    if (mine.length) return date.toYMD(first(mine));
    const job = jobs.filter(function (j) { return j && j.jobId === jobId && j.status !== 'CANCELLED'; })[0];
    if (job && job.scheduledStart) return date.toYMD(job.scheduledStart);
    const cid = (job && job.clientId) || rec.clientId;
    if (cid) {   // an install put on the calendar for this client without picking the job: only when they have just the one open $100 Down job
      const open = jobs.filter(function (j) { return j && j.clientId === cid && j.sellersSol && j.status !== 'COMPLETED' && j.status !== 'CANCELLED'; });
      const loose = events.filter(function (e) { return e.clientId === cid && !e.jobId; });
      if (open.length === 1 && loose.length) return date.toYMD(first(loose));
    }
    return '';
  };
}

const handlers = {
  'GET /api/down-clients': function (q) {
    try { downClients.fillMissingInstallDates(installLookup()); } catch (e) { /* the list still loads without it */ }
    const res = downClients.list({ q: q.get('q') || '', filter: q.get('filter') || '' });
    const summary = Object.assign({}, res.summary, { margin: marginSummary() });
    return ok({ clients: res.clients, summary: summary, forecast: res.forecast, listingStatuses: downClients.LISTING_STATUSES });
  },
  'GET /api/down-clients/get': function (q) {
    const c = downClients.get(q.get('id') || '');
    return c ? ok({ client: c, listingStatuses: downClients.LISTING_STATUSES }) : notFound();
  },
  'POST /api/down-clients': function (q, body) {
    body = body || {};
    return run(function () { return downClients.create(body); });
  },
  // A job sold on the $100 Down program (called by the app): adds it to the list once, and keeps its install date current.
  'POST /api/down-clients/for-job': function (q, body) {
    body = body || {};
    // was this job's $100 waived (covered by the client's other quote)? Worked out here, as things stand now, from the quote it was sold on.
    if (body.quoteId) {
      try {
        const sq = require('../data/syncStore').liveRecords('quotes').filter(function (x) { return x && x.quoteId === String(body.quoteId); })[0];
        const tok = sq && (sq.acceptedToken || sq.shareToken);
        if (tok) { body.depositCovered = require('../quoteShare').depositWaived(tok); if (!body.signToken) body.signToken = tok; }
      } catch (e) { /* keep what the app sent */ }
    }
    return run(function () { return downClients.ensureForJob(body); });
  },
  // Two open entries for the same client (made before entries were combined automatically): one entry, one $100 deposit.
  'POST /api/down-clients/combine': function (q, body) {
    body = body || {};
    if (!body.id || !body.otherId) return bad('id and otherId are required.');
    return run(function () { return downClients.combine(body.id, body.otherId, body.createdBy, { dropSecondDown: body.dropSecondDown === true }); });
  },
  'POST /api/down-clients/update': function (q, body) {
    body = body || {};
    if (!body.id) return bad('id is required.');
    return run(function () { return downClients.update(body.id, body); });
  },
  'POST /api/down-clients/delete': function (q, body) {
    body = body || {};
    if (!body.id) return bad('id is required.');
    return ok({ ok: downClients.remove(body.id) });
  },
  'POST /api/down-clients/payment': function (q, body) {
    body = body || {};
    if (!body.id) return bad('id is required.');
    return run(function () { return downClients.addPayment(body.id, body); });
  },
  // "Paid in Full" button: records the remaining balance as the final payment and
  // finalizes the paid-in-full date (which fixes the client's days-to-get-paid).
  'POST /api/down-clients/paid-in-full': function (q, body) {
    body = body || {};
    if (!body.id) return bad('id is required.');
    return run(function () { return downClients.markPaidInFull(body.id, body); });
  },
  'POST /api/down-clients/payment/delete': function (q, body) {
    body = body || {};
    if (!body.id || !body.paymentId) return bad('id and paymentId are required.');
    return run(function () { return downClients.removePayment(body.id, body.paymentId, body.createdBy); });
  },
  // Someone checked the Zillow listing: stamps the check and saves the status they saw.
  'POST /api/down-clients/listing-check': function (q, body) {
    body = body || {};
    if (!body.id) return bad('id is required.');
    return run(function () { return downClients.recordListingCheck(body.id, body); });
  },
  'POST /api/down-clients/note': function (q, body) {
    body = body || {};
    if (!body.id) return bad('id is required.');
    return run(function () { return downClients.addNote(body.id, body.content, body.createdBy); });
  },
  // One-time load of the old spreadsheet (skips clients that are already in the list).
  'POST /api/down-clients/import': function (q, body) {
    body = body || {};
    try { return ok(Object.assign({ ok: true }, downClients.importMany(body.clients, body.createdBy))); }
    catch (e) { if (e && e.bad) return bad(e.friendly); throw e; }
  },
};

module.exports = { handlers };
