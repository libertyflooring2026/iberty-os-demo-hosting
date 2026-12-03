'use strict';
/**
 * Bank deposits -> what they probably are.
 *
 *  1. SAME MONEY ALREADY ON THE PAYMENTS PAGE. A check (or cash / ACH / wire) that somebody recorded by hand is the same
 *     money as the bank deposit that shows up a few days later. A deposit is matched to a recorded payment when the amount is
 *     exactly the same, the payment is not already tied to a bank deposit, and the bank posted it from 3 days before to 21 days
 *     after the date received. One clear match is linked automatically; several possible matches are offered to choose from;
 *     several checks that add up to one deposit are offered together. Nothing is ever recorded twice.
 *  2. WHO IT PROBABLY CAME FROM. By the amount: an invoice balance; a SIGNED quote's deposit (what the customer was asked to
 *     pay when they signed, which can differ from the quote's own deposit after a pad upgrade, options taken off or several
 *     options signed together), the deposits of several quotes one client signed close together, the balance after the
 *     deposit, the full signed price, or a deposit within $1; a quote not signed yet (its deposit, balance or full price); and
 *     by a client's name in the bank's description.
 *
 * Pure functions: the caller passes the data in (nothing is read or changed here).
 */
const DAY = 86400000;
const cents = (x) => { const n = Number(x); return isFinite(n) ? Math.round(n * 100) : NaN; };
const dayNum = (ymd) => Math.floor(Date.parse(String(ymd).slice(0, 10) + 'T12:00:00Z') / DAY);
const money = (c) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function clientName(c) {
  if (!c) return '';
  return String(c.companyName || c.company || ((c.firstName || '') + ' ' + (c.lastName || '')).trim() || c.name || '').replace(/\s+/g, ' ').trim();
}

/** Payments recorded by hand that are not tied to a bank deposit yet (and are still good: not voided). */
function unlinkedManual(payments) {
  return (payments || []).filter(function (p) { return p && p.manual && p.state === 'paid' && p.kind !== 'refund' && p.kind !== 'credit' && !p.bankTxnId && Number(p.amount) > 0; });
}
function inWindow(dep, p) {
  const diff = dayNum(dep.postedDate) - dayNum(p.at);
  return diff >= -3 && diff <= 21;
}
function brief(p, clients) {
  const c = clients && p.clientId ? clients[p.clientId] : null;
  return { id: p.id, name: clientName(c) || p.name || '(no name)', amountCents: cents(p.amount), at: p.at, day: String(p.at || '').slice(0, 10), method: p.method || '', manualType: p.manualType || '', clientId: p.clientId || '' };
}

/** Single recorded payments the deposit could be: same amount to the cent, inside the date window. */
function sameAmount(dep, pool) {
  return pool.filter(function (p) { return cents(p.amount) === dep.amountCents && inWindow(dep, p); });
}

/** Two to four recorded payments (in the window) that add up to the deposit exactly. At most 3 answers. */
function combos(dep, pool) {
  const c = pool.filter(function (p) { const a = cents(p.amount); return a > 0 && a < dep.amountCents && inWindow(dep, p); })
    .sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); }).slice(0, 24);
  const out = [];
  function go(start, left, picked) {
    if (out.length >= 3) return;
    if (left === 0 && picked.length >= 2) { out.push(picked.slice()); return; }
    if (picked.length >= 4 || left <= 0) return;
    for (let i = start; i < c.length && out.length < 3; i++) {
      const a = cents(c[i].amount); if (a > left) continue;
      picked.push(c[i]); go(i + 1, left - a, picked); picked.pop();
    }
  }
  go(0, dep.amountCents, []);
  return out;
}

/**
 * Which deposits can be linked automatically: a deposit with exactly one possible recorded payment, where that payment fits no
 * other waiting deposit either. Returns [{ txnId, paymentId }].
 */
function autoLinks(openDeps, payments) {
  const pool = unlinkedManual(payments), out = [], usedPay = {};
  openDeps.forEach(function (dep) {
    const c = sameAmount(dep, pool); if (c.length !== 1) return;
    const p = c[0];
    const rivals = openDeps.filter(function (o) { return o.id !== dep.id && o.amountCents === dep.amountCents && inWindow(o, p); });
    if (rivals.length || usedPay[p.id]) return;
    usedPay[p.id] = 1; out.push({ txnId: dep.id, paymentId: p.id });
  });
  return out;
}

const BAD_STATES = ['declined', 'voided', 'returned', 'failed'];
/** Money already in toward a signed quote: payments tied to its quotes (by id, number or its deposit link), in cents. */
function paidToward(sd, payments) {
  const ids = sd.quoteIds || [], nos = [sd.qn].concat(sd.quoteNos || []).filter(Boolean).map(String);
  let t = 0;
  Object.keys(payments || {}).forEach(function (k) {
    const p = payments[k];
    if (!p || p.kind === 'refund' || p.kind === 'credit' || BAD_STATES.indexOf(String(p.state || '')) >= 0 || !(Number(p.amount) > 0)) return;
    const parts = Array.isArray(p.quotes) ? p.quotes.filter(function (x) { return x && ids.indexOf(x.quoteId) >= 0; }) : [];
    if (parts.length) { t += parts.reduce(function (s, x) { return s + (cents(x.amount) || 0); }, 0); return; }
    const ref = sd.payRef && String(p.description || '').indexOf('[ref ' + sd.payRef + ']') >= 0;
    if (ref || (p.quoteId && ids.indexOf(p.quoteId) >= 0) || (p.quoteNo && nos.indexOf(String(p.quoteNo)) >= 0)) t += cents(p.amount) || 0;
  });
  return t;
}
const shortDay = (iso) => { const t = Date.parse(iso); return isFinite(t) ? new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' }) : ''; };

/** Possible clients for a deposit, best first (at most 3): [{ clientId, client, why, purpose, score, quoteIds }].
 *  signed = quoteShare.signedDeposits(): the signed quote pages (what each customer was asked to pay when they signed). */
function suggest(dep, ctx, invoices, signed) {
  const amt = dep.amountCents, best = {};
  const desc = ' ' + String(dep.description || '') + ' ' + String(dep.merchant || '') + ' ';
  function add(clientId, why, purpose, score, quoteIds) {
    if (!clientId) return; const c = ctx.clients && ctx.clients[clientId]; if (c && (c.unassigned || c.archived)) return; const nm = clientName(c); if (!nm) return;
    const b = best[clientId];
    if (!b) best[clientId] = { clientId: clientId, client: nm, why: [why], purpose: purpose, score: score, quoteIds: quoteIds || [] };
    else { if (b.why.indexOf(why) < 0 && b.why.length < 2) b.why.push(why); if (score > b.score) { b.score = score; b.purpose = purpose || b.purpose; if (quoteIds && quoteIds.length) b.quoteIds = quoteIds; } else b.score += 1; }
  }
  (invoices || []).forEach(function (r) { if (cents(r.balance) === amt) add(r.clientId, 'Invoice ' + (r.number || '') + ' still owes exactly ' + money(amt), 'final', 90); });
  // signed quotes: what the customer was actually asked to pay when they signed
  const posted = dayNum(dep.postedDate), covered = {}, open = {};
  (signed || []).forEach(function (sd) {
    if (!sd || !sd.clientId) return;
    (sd.quoteIds || []).forEach(function (id) { covered[id] = 1; });
    const signedDay = dayNum(sd.at), ago = posted - signedDay;
    if (!isFinite(ago) || ago < -7 || ago > 400) return;   // signed more than a week after the money came in, or over a year before: not it
    const near = Math.max(0, 5 - Math.floor(Math.abs(ago) / 14));   // signed closer to the deposit ranks a little higher
    const tag = 'signed Quote #' + (sd.qn || (sd.quoteNos || [])[0] || '') + (sd.project ? ' (' + sd.project + ')' : '') + (shortDay(sd.at) ? ' on ' + shortDay(sd.at) : '');
    const d = cents(sd.dep), total = cents(sd.total), paid = paidToward(sd, ctx.payments);
    const depPaid = d > 0 && paid >= d;
    if (d > 0 && !depPaid && ago <= 180) open[sd.clientId] = (open[sd.clientId] || []).concat([{ sd: sd, d: d, day: signedDay }]);
    // a 50% deposit and the balance after it are the same amount: unpaid deposit first, once it is paid the same amount is the balance
    if (d > 0 && d === amt && !depPaid && ago <= 180) add(sd.clientId, 'The deposit asked when they ' + tag, 'deposit', 85 + near, sd.quoteIds);
    else if (total > 0 && d > 0 && total - d === amt) add(sd.clientId, 'The balance after the deposit on ' + tag + (depPaid ? ' (the deposit is paid)' : ''), 'final', (depPaid ? 82 : 72) + near, sd.quoteIds);
    else if (total > 0 && paid > 0 && total - paid === amt) add(sd.clientId, 'What is left to pay on ' + tag, 'final', 80 + near, sd.quoteIds);
    else if (total > 0 && total === amt) add(sd.clientId, 'The full price of ' + tag, 'final', 65 + near, sd.quoteIds);
    else if (d > 0 && d === amt && depPaid && ago <= 180) add(sd.clientId, 'Same as the deposit on ' + tag + ', but that deposit already shows as paid', 'deposit', 35 + near, sd.quoteIds);
    else if (d > 0 && !depPaid && ago <= 180 && Math.abs(d - amt) <= 100) add(sd.clientId, money(Math.abs(d - amt)) + (amt > d ? ' more' : ' less') + ' than the deposit asked when they ' + tag, 'deposit', 50 + near, sd.quoteIds);
  });
  // one client who signed two to four quotes close together and paid all their deposits at once
  Object.keys(open).forEach(function (cid) {
    const list = open[cid].sort(function (a, b) { return b.day - a.day; }).slice(0, 6);
    if (list.length < 2) return;
    let found = null;
    (function go(start, left, picked) {
      if (found) return;
      if (left === 0 && picked.length >= 2) { found = picked.slice(); return; }
      if (picked.length >= 4 || left <= 0) return;
      for (let i = start; i < list.length && !found; i++) { if (list[i].d > left) continue; picked.push(list[i]); go(i + 1, left - list[i].d, picked); picked.pop(); }
    })(0, amt, []);
    if (!found) return;
    const days = found.map(function (x) { return x.day; });
    if (Math.max.apply(null, days) - Math.min.apply(null, days) > 30) return;   // signed months apart: not one payment
    add(cid, 'The deposits on signed Quotes ' + found.map(function (x) { return '#' + (x.sd.qn || (x.sd.quoteNos || [])[0] || ''); }).join(' + ') + ' together', 'deposit', 80, [].concat.apply([], found.map(function (x) { return x.sd.quoteIds || []; })));
  });
  const quotes = ctx.quotes || {};
  Object.keys(quotes).forEach(function (k) {
    const q = quotes[k]; if (!q || q.deletedAt || q.replacedBy || !q.clientId || covered[q.quoteId]) return;   // a signed quote is matched by what was signed (above)
    if (['DECLINED', 'EXPIRED'].indexOf(String(q.status || '').toUpperCase()) >= 0) return;
    const total = cents(q.acceptedTotal != null && q.acceptedTotal !== '' ? q.acceptedTotal : q.quoteTotal), dep0 = cents(q.deposit);
    const tag = 'Quote #' + (q.quoteNo || '') + (q.projectName ? ' (' + q.projectName + ')' : '');
    if (dep0 > 0 && dep0 === amt) add(q.clientId, 'The deposit on ' + tag, 'deposit', 70, [q.quoteId]);
    else if (total > 0 && dep0 > 0 && total - dep0 === amt) add(q.clientId, 'The balance after the deposit on ' + tag, 'final', 60, [q.quoteId]);
    else if (total > 0 && total === amt) add(q.clientId, 'The full price of ' + tag, 'final', 55, [q.quoteId]);
  });
  const lower = desc.toLowerCase();
  Object.keys(ctx.clients || {}).forEach(function (id) {
    const c = ctx.clients[id]; if (!c || c.unassigned || c.archived) return;
    const full = ((c.firstName || '') + ' ' + (c.lastName || '')).trim().toLowerCase(), last = String(c.lastName || '').trim().toLowerCase();
    const hit = (full.length >= 5 && lower.indexOf(full) >= 0) || (last.length >= 5 && new RegExp('(^|[^a-z])' + last.replace(/[^a-z]/g, '') + '([^a-z]|$)').test(lower));
    if (hit) add(id, 'Their name is in the bank’s description', '', 40);
  });
  // a name match on top of an amount match is the strongest sign of all
  Object.keys(best).forEach(function (id) { const b = best[id]; if (b.score >= 60 && b.why.some(function (w) { return /name is in/.test(w); })) b.score += 30; });
  return Object.keys(best).map(function (k) { const b = best[k]; return { clientId: b.clientId, client: b.client, why: b.why.join(' · '), purpose: b.purpose || '', score: b.score, quoteIds: b.quoteIds || [] }; })
    .sort(function (a, b) { return b.score - a.score || a.client.localeCompare(b.client); }).slice(0, 3);
}

module.exports = { autoLinks, sameAmount, combos, suggest, paidToward, unlinkedManual, brief, clientName, inWindow, cents };
