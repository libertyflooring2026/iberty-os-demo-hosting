'use strict';
/**
 * SHARED BUSINESS DEFINITIONS — one place for formulas that more than one screen uses.
 * Registry and the reasoning: docs/ai/BUSINESS_LOGIC_REGISTRY.md. Add a definition here before writing it a second time.
 *
 * Margin vocabulary (these are NOT interchangeable; label which one a screen shows):
 *   marginSold   gross margin % the app worked out when the quote was priced: (sale before tax − estimated cost) ÷ sale before tax.
 *                Stored on the quote (commission.marginSold / acceptedCommission.marginSold) by the browser pricing engine.
 *   actual       gross margin % from Job profit once POs and installer pay are in (src/jobProfit.js).
 *   weighted     several deals combined: Σ(base × margin%) ÷ Σ base, where base = the sale before tax each margin applies to.
 */

function num(v) { const n = Number(v); return isFinite(n) ? n : NaN; }

/**
 * Weighted average margin %. items: [{ base, margin }] (margin in percent). Items with no positive base or no finite margin
 * are left out (never counted as 0%). Returns null when nothing qualifies — a missing figure, not zero.
 * decimals: how the result is rounded for display (screens differ today: 1 on Deal Done / Payroll, 2 on multi-quote jobs).
 */
function weightedMarginPct(items, decimals) {
  let base = 0, gp = 0;
  (items || []).forEach(function (x) {
    if (!x || x.margin == null) return;   // (an empty-string margin reads as 0%, exactly as the copies this replaced did; none are stored that way today)
    const b = num(x.base), m = num(x.margin);
    if (!(b > 0) || !isFinite(m)) return;
    base += b; gp += b * m / 100;
  });
  if (!(base > 0)) return null;
  const f = Math.pow(10, decimals == null ? 1 : decimals);
  return Math.round(gp / base * (100 * f)) / f;   // same arithmetic as the formulas this replaced (gp / base * 1000 for 1 decimal), so results are identical
}

module.exports = { weightedMarginPct };
