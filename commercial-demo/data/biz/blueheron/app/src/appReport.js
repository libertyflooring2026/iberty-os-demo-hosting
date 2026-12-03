'use strict';
/**
 * Reports, from Liberty OS itself (no Imported): the same tiles the Imported report shows — quotes created, quotes won,
 * jobs sold, open quotes now — per period and per salesperson, worked out from the quotes and jobs saved in the app.
 *
 *   Quotes created  every quote made in the period (drafts too, as in the old system), at the quote total
 *   Quotes won      quotes signed in the period, at what the customer signed for
 *   Jobs sold       jobs created in the period, plus signed quotes whose job is not made yet (so a sale is never missed)
 *   Open quotes     sent / follow-up quotes right now
 * Read-only. Same shape as jobberSync.report() so the screen draws either one.
 */
const date = require('./ai/tools/dateService');
const home = require('./home/homeService')._internal;
let team = null; try { team = require('./team/teamStore'); } catch (e) { team = null; }

const WON = { ACCEPTED: 1, CONVERTED_TO_JOB: 1 }, OPEN = { SENT: 1, OPEN: 1, FOLLOW_UP: 1 };
function num(v) { const n = Number(v); return isFinite(n) ? n : 0; }
function r2(n) { return Math.round(num(n) * 100) / 100; }
function str(v) { return (v == null ? '' : String(v)).trim(); }

function report() {
  const D = home.gather();
  let staff = []; try { staff = team && team.list ? team.list() : []; } catch (e) { staff = []; }
  function canon(name) {
    const n = str(name); if (!n) return 'Unassigned';
    for (let i = 0; i < staff.length; i++) if (home.isPerson(n, staff[i].name)) return staff[i].name;
    return n;
  }
  let notCounted = {}; try { notCounted = require('./performance/performanceService').notCountedIds(); } catch (e) { /* the list of quotes left out is optional */ }   // old clients filled in when we moved to the app
  const quotes = D.quotes.filter(function (q) { return q && q.quoteId && !q.deleted; }).map(function (q) {
    const won = !!WON[q.status];
    return { id: q.quoteId, rep: canon(home.quoteSeller(q, D.byClient)), status: q.status || 'DRAFT', created: q.createdAt, won: won,
      wonAt: won ? (q.closedAt || q.acceptedAt || q.updatedAt || q.createdAt) : null, total: won ? home.soldTotal(q) : r2(q.quoteTotal), hasJob: !!q.convertedJobId, open: !!OPEN[q.status] && !(notCounted[q.quoteId] && !won) };
  });
  const quoteById = {}; D.quotes.forEach(function (q) { if (q && q.quoteId) quoteById[q.quoteId] = q; });
  const jobs = D.jobs.filter(function (j) { return j && j.jobId && !j.deleted; }).map(function (j) {
    const sq = j.sourceQuoteId && quoteById[j.sourceQuoteId];
    const who = str(j.salesperson) || (sq ? home.quoteSeller(sq, D.byClient) : '') || (j.clientId && D.byClient[j.clientId] ? str(D.byClient[j.clientId].assignedSalesperson) : '');
    return { rep: canon(who), at: j.createdAt || j.scheduledStart, total: r2(j.jobTotal) };
  });
  const sold = quotes.filter(function (q) { return q.won && !q.hasJob; });   // signed, job not made yet

  const spSet = {}; let openCount = 0, openTotal = 0;
  quotes.forEach(function (q) { spSet[q.rep] = 1; if (q.open) { openCount++; openTotal += q.total; } });
  jobs.forEach(function (j) { spSet[j.rep] = 1; });
  const out = { source: 'app', generatedAt: new Date().toISOString(), salespeople: Object.keys(spSet).sort(), openQuotes: { count: openCount, total: r2(openTotal) }, periods: {} };

  ['today', 'this_week', 'this_month', 'this_year'].forEach(function (name) {
    const pr = date.resolvePeriod(name);
    const b = { label: pr.label, quotesCreated: { count: 0, total: 0 }, quotesWon: { count: 0, total: 0 }, jobsSold: { count: 0, total: 0 }, bySalesperson: {} };
    function sp(n) { return b.bySalesperson[n] || (b.bySalesperson[n] = { quotesCreated: { count: 0, total: 0 }, quotesWon: { count: 0, total: 0 }, jobsSold: { count: 0, total: 0 } }); }
    function add(kind, who, t) { b[kind].count++; b[kind].total += t; const s = sp(who)[kind]; s.count++; s.total += t; }
    quotes.forEach(function (q) {
      if (date.inRange(q.created, pr.start, pr.end)) add('quotesCreated', q.rep, q.total);
      if (q.won && date.inRange(q.wonAt, pr.start, pr.end)) add('quotesWon', q.rep, q.total);
    });
    jobs.forEach(function (j) { if (date.inRange(j.at, pr.start, pr.end)) add('jobsSold', j.rep, j.total); });
    sold.forEach(function (q) { if (date.inRange(q.wonAt, pr.start, pr.end)) add('jobsSold', q.rep, q.total); });
    [b.quotesCreated, b.quotesWon, b.jobsSold].forEach(function (x) { x.total = r2(x.total); });
    Object.keys(b.bySalesperson).forEach(function (n) { const s = b.bySalesperson[n]; [s.quotesCreated, s.quotesWon, s.jobsSold].forEach(function (x) { x.total = r2(x.total); }); });
    out.periods[name] = b;
  });
  try { out.kpi = require('./performance/performanceService').kpiReport({ today: 'today', this_week: 'this_week', this_month: 'this_month', this_year: 'this_year' }); }
  catch (e) { out.kpi = null; }   // the headline tiles still work if the KPI block can't be built
  return out;
}
module.exports = { report: report };
