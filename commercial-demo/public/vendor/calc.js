/* Liberty OS software savings calculator — one implementation, used by the website and by the tests.
 * Approved figures only: $14,995 perpetual license; optional Innovation Network $199/$299/$499 per month for
 * 50/100/200-mile protection; 90 days (3 months) complimentary standard membership after purchase, during which
 * 100-mile costs +$100/month and 200-mile +$300/month. Everything else comes from the retailer's own inputs. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LibertyCalc = factory();
}(this, function () {
  'use strict';
  var LICENSE = 14995;
  var PLANS = {
    none: { label: 'No Innovation Network', monthly: 0, complimentaryAddOn: 0 },
    '50': { label: '50-mile protection', monthly: 199, complimentaryAddOn: 0 },
    '100': { label: '100-mile protection', monthly: 299, complimentaryAddOn: 100 },
    '200': { label: '200-mile protection', monthly: 499, complimentaryAddOn: 300 },
  };
  var ORDER = ['none', '50', '100', '200']; // explicit: JS would list numeric-looking keys first
  var COMPLIMENTARY_MONTHS = 3; // 90 days

  function num(v) { var n = Number(v); return isFinite(n) && n > 0 ? n : 0; }

  /** Membership cost in month m (1-based) after purchase. */
  function membershipMonth(plan, m, compMonths) {
    var p = PLANS[plan] || PLANS.none;
    if (plan === 'none' || !PLANS[plan]) return 0;
    return m <= (compMonths == null ? COMPLIMENTARY_MONTHS : compMonths) ? p.complimentaryAddOn : p.monthly;
  }

  function libertyCumulative(i, months, plan, compMonths) {
    var run = i.hosting + i.ai, total = LICENSE;
    for (var m = 1; m <= months; m++) total += run + membershipMonth(plan, m, compMonths);
    return total;
  }

  /**
   * inputs: { currentMonthly, perUserMonthly, users, otherMonthly, hostingMonthly, aiMonthly }
   * All money in whole dollars per month. Missing/negative values count as 0.
   * opts.complimentaryMonths: months of complimentary membership after purchase (default 3; 0 where no complimentary
   * period is offered, e.g. the public demo).
   */
  function compute(inputs, opts) {
    var comp = opts && opts.complimentaryMonths != null ? Math.max(0, Math.round(Number(opts.complimentaryMonths) || 0)) : COMPLIMENTARY_MONTHS;
    var i = {
      currentMonthly: num(inputs.currentMonthly), perUser: num(inputs.perUserMonthly), users: Math.round(num(inputs.users)),
      other: num(inputs.otherMonthly), hosting: num(inputs.hostingMonthly), ai: num(inputs.aiMonthly),
    };
    var currentMonthlyTotal = i.currentMonthly + i.perUser * i.users + i.other;
    var current = { monthly: currentMonthlyTotal, annual: currentMonthlyTotal * 12, y3: currentMonthlyTotal * 36, y5: currentMonthlyTotal * 60, y8: currentMonthlyTotal * 96 };
    var scenarios = ORDER.map(function (plan) {
      var y3 = libertyCumulative(i, 36, plan, comp), y5 = libertyCumulative(i, 60, plan, comp), y8 = libertyCumulative(i, 96, plan, comp);
      var breakEven = null;
      for (var m = 1; m <= 120; m++) { if (currentMonthlyTotal * m >= libertyCumulative(i, m, plan, comp)) { breakEven = m; break; } }
      return { plan: plan, label: PLANS[plan].label, y3: y3, y5: y5, y8: y8, savings3: current.y3 - y3, savings5: current.y5 - y5, savings8: current.y8 - y8, breakEvenMonths: breakEven,
        membershipNote: plan === 'none' ? 'No membership' : (PLANS[plan].complimentaryAddOn ? '+$' + PLANS[plan].complimentaryAddOn + '/mo for the first 3 months, then $' + PLANS[plan].monthly + '/mo' : 'Included for the first 3 months, then $' + PLANS[plan].monthly + '/mo') };
    });
    return { inputs: i, current: current, scenarios: scenarios, license: LICENSE, complimentaryMonths: COMPLIMENTARY_MONTHS,
      assumptions: [
        'Uses only the numbers you entered; nothing is estimated for you.',
        'Liberty OS: one-time $14,995 perpetual license, plus the hosting and AI costs you entered, every month.',
        'Innovation Network is optional. After purchase the first 90 days are complimentary at 50-mile protection; 100-mile is +$100/month and 200-mile is +$300/month during that time.',
        'Not included: data migration, training, your staff time, custom development, taxes, price changes by any vendor, and the 6-month founding evaluation (during which you may still be paying your current software).',
        'Savings are an estimate for comparison, not a guarantee.',
      ] };
  }

  return { compute: compute, PLANS: PLANS, ORDER: ORDER, LICENSE: LICENSE, COMPLIMENTARY_MONTHS: COMPLIMENTARY_MONTHS, membershipMonth: membershipMonth };
}));
