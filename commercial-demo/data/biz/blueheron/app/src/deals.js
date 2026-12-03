'use strict';
/**
 * "Deal Done!" - quotes the customer has signed, for the popup in the app.
 * The signed facts (who, which option(s), total, commission) are written onto the app quote by quoteShare.accept.
 * Only the salesperson who sold the deal sees it (an admin also gets deals with no salesperson on record).
 */
const sync = require('./data/syncStore');

function str(v) { return (v == null ? '' : String(v)).trim(); }
function firstName(v) { return str(v).toLowerCase().split(/\s+/)[0]; }
function sum(list, k) { return Math.round(list.reduce(function (s, x) { return s + (Number(x[k]) || 0); }, 0) * 100) / 100; }

/** Margin % across the signed option(s), weighted by each one's sale (null when the app never worked it out). */
function weightedMargin(list) {
  // the shared definition (src/logic/metrics.js); 1 decimal, as Deal Done has always shown it
  return require('./logic/metrics').weightedMarginPct((list || []).map(function (x) { return { base: x.base, margin: x.marginSold }; }), 1);
}

/** Commission for the option(s) that were signed, from what the app worked out when the quote was sent. null when it was never tracked. */
function commissionFor(commission, optionNames, pads, paintOffs, addonsOff) {
  const out0 = commissionCore(commission, optionNames, pads, paintOffs);
  // optional add-ons the customer took off: the rate stays as quoted, paid on the smaller sale
  const cut = (addonsOff || []).reduce(function (s, a) { return s + (Number(a && a.cb) || 0); }, 0);
  if (!out0 || !(cut > 0) || !(out0.base > 0)) return out0;
  const base = Math.max(0, Math.round((out0.base - cut) * 100) / 100);
  return Object.assign({}, out0, { base: base, amount: Math.round(out0.amount * base / out0.base * 100) / 100 });
}
function commissionCore(commission, optionNames, pads, paintOffs) {
  const c = commission; if (!c) return null;
  if (Array.isArray(c.options) && c.options.length) {
    let hit = c.options.filter(function (x) { return optionNames.indexOf(x.name) >= 0; });
    // A pad upgrade makes the sale bigger: use the figures the app worked out for that pad (same margin scale), when it has them.
    let padOk = true, upgraded = false, paintNoted = false;
    hit = hit.map(function (x) {
      const p = (pads || []).filter(function (y) { return y && y.optionName === x.name; })[0];
      const pt = (paintOffs || []).filter(function (y) { return y && y.optionName === x.name; })[0];   // the customer took the painting off this option
      if (!p && !pt) return x;
      let cur = x;
      if (p) {
        upgraded = true;
        const u = x.ups && x.ups[p.id];
        if (u && isFinite(u.amount)) cur = Object.assign({}, x, { amount: u.amount, base: u.base, rate: u.rate, marginSold: u.marginSold != null ? u.marginSold : x.marginSold });
        else { padOk = false; }
      }
      if (pt) {   // the figures the app worked out for the same option (and pad) with no painting
        const np = p ? (x.ups && x.ups[p.id] && x.ups[p.id].noPaint) : x.noPaint;
        if (np && isFinite(np.amount)) cur = Object.assign({}, cur, { amount: np.amount, base: np.base, rate: np.rate, marginSold: np.marginSold != null ? np.marginSold : cur.marginSold });
        else paintNoted = true;
      }
      return cur;
    });
    if (hit.length) { const out = { amount: sum(hit, 'amount'), base: sum(hit, 'base'), rate: hit.length === 1 ? hit[0].rate : null, marginSold: weightedMargin(hit) }; if (upgraded && !padOk) out.padNotIncluded = true; if (paintNoted) out.paintNotIncluded = true; return out; }
    return null;   // signed an option the app did not price a commission for: say so instead of guessing
  }
  if (!c.upTo && isFinite(c.amount)) return { amount: Math.round(Number(c.amount) * 100) / 100, base: Number(c.base) || null, rate: c.rate == null ? null : c.rate, marginSold: c.marginSold == null || !isFinite(c.marginSold) ? null : Number(c.marginSold) };
  return null;
}

/** Signed quote pages since a time; any whose app quote is missing the signed facts (status, options, commission, tax) get them written. Returns the snapshots. */
function catchUp(sinceISO) {
  const qs = require('./quoteShare');
  let snaps = []; try { snaps = qs.acceptedSince(sinceISO); } catch (e) { snaps = []; }
  const quotes = sync.liveRecords('quotes');
  snaps.forEach(function (sn) {
    const ts = qs.appQuotesFor(sn, quotes).map(function (t) { return t.q; });
    if (ts.some(function (q) { return q.status !== 'CONVERTED_TO_JOB' && (q.status !== 'ACCEPTED' || !('acceptedCommission' in q) || !('acceptedTax' in q)); })) qs.markAppQuoteAccepted(sn);
    else if (ts.some(function (q) { return q.status === 'CONVERTED_TO_JOB' && !('acceptedTax' in q); })) qs.markAppQuoteAccepted(sn, true);   // converted already: only add the tax figure
  });
  return snaps;
}

function recentFor(me, sinceISO) {
  if (!me) return [];
  const since = isNaN(Date.parse(sinceISO)) ? new Date(Date.now() - 24 * 3600 * 1000).toISOString() : new Date(sinceISO).toISOString();
  // Catch-up: a quote signed before this feature existed (or one the app quote never got marked for) is brought in line first.
  const snaps = catchUp(since), qs = require('./quoteShare');
  const clients = {}; sync.liveRecords('clients').forEach(function (c) { if (c && c.clientId) clients[c.clientId] = c; });
  const known = {}; snaps.forEach(function (sn) { if (qs.appQuotesFor(sn).length) known[sn.token] = 1; });
  // Signed customer pages with no matching quote on the server (quote never synced): still tell the salesperson.
  // Only the person who sold it gets the popup. A deal with no salesperson on record goes to an admin so it is not missed.
  function isMine(seller) { return firstName(seller) ? firstName(seller) === firstName(me.name) : me.role === 'admin'; }
  const orphans = snaps.filter(function (sn) { return !known[sn.token]; }).filter(function (sn) {
    return isMine(sn.sender && sn.sender.name);
  }).map(function (sn) {
    const a = sn.accepted, names = (sn.options || []).filter(function (o) { return (a.optionIds || [a.optionId]).indexOf(o.id) >= 0; }).map(function (o) { return o.name; });
    return { quoteId: 'share-' + sn.token, clientId: null, shareToken: sn.token, quoteNo: sn.qn || null, client: str(sn.client) || 'Your customer', seller: str(sn.sender && sn.sender.name), at: a.at, signedBy: a.name || '',
      options: names.length ? names : (a.optionName ? [a.optionName] : []), total: Number(a.total) || 0, commission: null };
  });
  // who sold it: the quote's salesperson, else whoever sent the link the customer signed, else the client's salesperson, else who made the quote
  const senders = {}; snaps.forEach(function (sn) { if (sn && sn.token && sn.sender && str(sn.sender.name)) senders[sn.token] = str(sn.sender.name); });
  function sellerOf(q) { const c = clients[q.clientId] || {}; return str(q.salesperson) || senders[q.shareToken] || str(c.assignedSalesperson) || str(q.createdBy); }
  return orphans.concat(sync.liveRecords('quotes').filter(function (q) {
    if (!q || !q.acceptedAt || q.acceptedAt <= since) return false;
    if (q.status !== 'ACCEPTED' && q.status !== 'CONVERTED_TO_JOB') return false;
    return isMine(sellerOf(q));
  }).map(function (q) {
    const c = clients[q.clientId] || q.clientSnapshot || null;
    return { quoteId: q.quoteId, clientId: q.clientId || null, shareToken: q.shareToken || null, quoteNo: q.rmQuoteNo || q.quoteNo || null,
      client: (c ? str((c.firstName || '') + ' ' + (c.lastName || '')) : '') || str(q.projectName) || 'Your customer',
      seller: sellerOf(q), at: q.acceptedAt, signedBy: q.acceptedBy || '',
      options: Array.isArray(q.acceptedOptions) && q.acceptedOptions.length ? q.acceptedOptions : (q.acceptedOptionName ? [q.acceptedOptionName] : []),
      total: Number(q.acceptedTotal || q.quoteTotal) || 0, commission: q.acceptedCommission || null };
  })).sort(function (a, b) { return String(a.at).localeCompare(String(b.at)); });
}

module.exports = { weightedMargin, recentFor, commissionFor, catchUp };
