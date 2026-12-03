'use strict';
/**
 * ONE JOB, SEVERAL SIGNED QUOTES.
 *
 * When a client signs a second (third…) quote while their job is still open, the app adds that quote to the open job instead of
 * opening another one: one job, one work order, one installer pay line, one commission line. The job keeps the quote it was
 * opened from in `sourceQuoteId` and lists every quote on it in `quoteIds`; each quote's `convertedJobId` names the job.
 *
 * These helpers give every part of the server the same answer to "which quotes are on this job".
 */

function str(v) { return v == null ? '' : String(v); }

/** Every quote id on a job, the one it was opened from first. quotes (optional): all quotes, to also catch quotes that name the job. */
function idsOf(job, quotes) {
  if (!job) return [];
  const out = [];
  const add = function (id) { id = str(id); if (id && out.indexOf(id) < 0) out.push(id); };
  add(job.sourceQuoteId);
  (Array.isArray(job.quoteIds) ? job.quoteIds : []).forEach(add);
  if (Array.isArray(quotes)) quotes.forEach(function (q) { if (q && q.convertedJobId && q.convertedJobId === job.jobId && q.status !== 'DELETED') add(q.quoteId); });
  return out;
}
/** The quote records on a job. byId: quoteId -> quote, or an array of quotes. */
function quotesOf(job, byId) {
  const arr = Array.isArray(byId) ? byId : null, map = arr ? {} : (byId || {});
  if (arr) arr.forEach(function (q) { if (q && q.quoteId) map[q.quoteId] = q; });
  return idsOf(job, arr || Object.keys(map).map(function (k) { return map[k]; })).map(function (id) { return map[id]; }).filter(Boolean);
}
/** Is this a job made of two or more signed quotes? */
function combined(job, quotes) { return idsOf(job, quotes).length > 1; }
/** quoteId -> jobId for every quote on a job (the quote's own convertedJobId first, then any job that lists it). */
function jobByQuote(jobs, quotes) {
  const out = {};
  (jobs || []).forEach(function (j) { if (j && j.jobId && !j.deleted) idsOf(j).forEach(function (id) { if (!out[id]) out[id] = j.jobId; }); });
  (quotes || []).forEach(function (q) { if (q && q.quoteId && q.convertedJobId) out[q.quoteId] = q.convertedJobId; });
  return out;
}
/** "#1054 + #1058" */
function quoteNos(qs) { return (qs || []).map(function (q) { return q && (q.rmQuoteNo || q.quoteNo); }).filter(Boolean).map(function (n) { return '#' + n; }).join(' + '); }

module.exports = { idsOf, quotesOf, combined, jobByQuote, quoteNos };
