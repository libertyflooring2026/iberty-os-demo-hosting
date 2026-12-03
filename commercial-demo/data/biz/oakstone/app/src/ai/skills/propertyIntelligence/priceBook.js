'use strict';
/**
 * Oak & Stone's price book, learned from Oak & Stone's OWN quotes: what Oak & Stone has actually charged per square foot, installed,
 * for each kind of flooring. Used for the ballpark on a client's rooms before they are measured.
 *
 * Source: every quote sent to a customer (the quote links in quote_shares). Each sent option lists its rooms with the
 * room's price (material + labor + removal + pad / quarter round / adhesive folded in, before discount and tax), and
 * says which quote in the app it came from. That quote's saved rooms give each room's flooring type and square feet.
 *   price per sq ft = room price ÷ room square feet
 * Carpet stairs come from the "Carpet on stairs (N steps)" line: price per step.
 *
 * It grows with every quote sent: nothing is typed in by hand. Rooms under 40 sq ft are left out (labor minimums
 * make them meaningless per square foot), and so is anything outside $1–$60 per sq ft (a typo or a partial room).
 * Never throws.
 */
const fs = require('fs');
const path = require('path');
const logger = require('../../../logger');

const MIN_SF = 40, MIN_PPSF = 1, MAX_PPSF = 60;
const CACHE_MS = 10 * 60 * 1000;
let cache = null;

const LABELS = { carpet: 'Carpet', runrug: 'Runner / Rug', comm_carpet: 'Commercial Carpet', lvt: 'LVP', lvt_tile: 'LVT', laminate: 'Laminate', site_wood: 'Site Finished Wood', pre_wood: 'Prefinished Wood', eng_wood: 'Engineered Wood', refinish: 'Refinish', tile: 'Tile' };
// A type with no quote history has NO price: it is never borrowed from another type. The app says "no history yet".

function num(v) { const n = parseFloat(v); return isFinite(n) ? n : 0; }
function norm(s) { return String(s == null ? '' : s).toLowerCase().replace(/\s+—\s+.*$/, '').replace(/[^a-z0-9]+/g, ' ').trim(); }
function roomSF(r) {
  if (!r) return 0;
  if (r.sfOnly) return num(r.sfTotal);
  const L = num(r.lengthFt) + num(r.lengthIn) / 12, W = num(r.widthFt) + num(r.widthIn) / 12;
  if (L > 0 && W > 0) return L * W;
  return num(r.length) * num(r.width);   // very old quotes kept plain length / width
}
function pct(sorted, p) {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}
function r2(n) { return Math.round(n * 100) / 100; }

function shareFiles(dir) {
  try { return fs.readdirSync(dir).filter(function (f) { return /^([a-f0-9]{32}|[a-hj-km-np-z2-9]{10})\.json$/.test(f); }); } catch (e) { return []; }
}

/** The flooring type a room had in a given option of the saved quote. */
function ftypeIn(quote, optionId, room) {
  const snap = quote && quote.snapshot; if (!snap) return room.ftype || '';
  const opts = Array.isArray(snap.quoteOptions) ? snap.quoteOptions : [];
  const o = opts.filter(function (x) { return x && x.id === optionId; })[0];
  if (o) {
    const ov = o.overrides && o.overrides[room.id];
    if (ov && ov.flooringType) return ov.flooringType;
    if (o.defaultFlooring && o.defaultFlooring.flooringType && opts.length > 1) return o.defaultFlooring.flooringType;
  }
  return room.ftype || '';
}

/**
 * Build from the sent quotes. opts.shares = [snap] and opts.quotes = [quote] can be passed in (tests); otherwise they
 * are read from the quote-link folder and the synced quotes.
 */
function build(opts) {
  opts = opts || {};
  let shares = opts.shares, quotes = opts.quotes;
  if (!shares) {
    const dir = require('../../../quoteShare').DIR;
    shares = shareFiles(dir).map(function (f) { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { return null; } }).filter(Boolean);
  }
  if (!quotes) { try { quotes = require('../../../data/syncStore').liveRecords('quotes'); } catch (e) { quotes = []; } }
  const byId = {}; (quotes || []).forEach(function (q) { if (q && q.quoteId) byId[q.quoteId] = q; });

  // A quote re-sent several times: keep each room's newest price only.
  const latest = {}, stairs = {};
  shares.forEach(function (s) {
    if (!s || !Array.isArray(s.options)) return;
    const at = String(s.createdAt || '');
    s.options.forEach(function (o) {
      const q = o && o.qid ? byId[o.qid] : null;
      const snapRooms = (q && q.snapshot && Array.isArray(q.snapshot.rooms)) ? q.snapshot.rooms : [];
      const single = Array.isArray(o.ftypes) && o.ftypes.length === 1 ? o.ftypes[0] : '';
      (o.rooms || []).forEach(function (room) {
        const amount = num(room.amount); if (!(amount > 0)) return;
        const n = norm(room.name); if (!n) return;
        // the saved rooms with this name (a room shown as one line can be several areas of the same room)
        const members = snapRooms.filter(function (r) { return r && norm(r.name) === n && roomSF(r) > 0; });
        let sf = 0, ftype = '', removal = false, mixed = false;
        members.forEach(function (r) {
          sf += roomSF(r);
          const t = ftypeIn(q, o.id, r);
          if (ftype && t && t !== ftype) mixed = true;
          ftype = ftype || t;
          if (r.dt && r.dt !== 'None') removal = true;
        });
        if (!members.length) return;                       // can't tell the size: leave it out rather than guess
        if (!ftype) ftype = single;
        if (mixed || !LABELS[ftype] || sf < MIN_SF) return;
        const ppsf = amount / sf;
        if (ppsf < MIN_PPSF || ppsf > MAX_PPSF) return;
        const key = (o.qid || s.token) + '|' + (o.id || o.name) + '|' + n;
        if (latest[key] && latest[key].at > at) return;
        latest[key] = { ftype: ftype, sf: sf, amount: amount, ppsf: ppsf, removal: removal, quoteId: o.qid || s.token, at: at, signed: !!s.accepted };
      });
      (o.extras || []).forEach(function (e) {
        const m = /^Carpet on stairs \((\d+) steps?\)/i.exec(String(e && e.label || '')); if (!m) return;
        const steps = parseInt(m[1], 10), amt = num(e.amount); if (!(steps > 0 && amt > 0)) return;
        const per = amt / steps; if (per < 10 || per > 400) return;
        const key = (o.qid || s.token) + '|' + (o.id || o.name);
        if (stairs[key] && stairs[key].at > at) return;
        stairs[key] = { per: per, steps: steps, at: at, quoteId: o.qid || s.token };
      });
    });
  });

  const by = {};
  Object.keys(latest).forEach(function (k) { const x = latest[k]; (by[x.ftype] = by[x.ftype] || []).push(x); });
  function stats(list) {
    const v = list.map(function (x) { return x.ppsf; }).sort(function (a, b) { return a - b; });
    const quotesN = {}; list.forEach(function (x) { quotesN[x.quoteId] = 1; });
    return { rooms: list.length, quotes: Object.keys(quotesN).length, low: r2(pct(v, 0.25)), typical: r2(pct(v, 0.5)), high: r2(pct(v, 0.75)), min: r2(v[0] || 0), max: r2(v[v.length - 1] || 0) };
  }
  const types = {};
  Object.keys(by).forEach(function (t) {
    const all = by[t], withRem = all.filter(function (x) { return x.removal; }), noRem = all.filter(function (x) { return !x.removal; });
    types[t] = Object.assign({ label: LABELS[t] }, stats(all));
    if (withRem.length >= 3) types[t].withRemoval = stats(withRem);
    if (noRem.length >= 3) types[t].noRemoval = stats(noRem);
  });
  const st = Object.keys(stairs).map(function (k) { return stairs[k]; });
  const carpetStairs = st.length ? (function () { const v = st.map(function (x) { return x.per; }).sort(function (a, b) { return a - b; }); return { quotes: st.length, low: r2(pct(v, 0.25)), typical: r2(pct(v, 0.5)), high: r2(pct(v, 0.75)) }; })() : null;
  const out = { builtAt: new Date().toISOString(), rooms: Object.keys(latest).length, types: types, carpetStairs: carpetStairs, labels: LABELS, minSf: MIN_SF };
  logger.info('price book built', { rooms: out.rooms, types: Object.keys(types).length });
  return out;
}

function get(opts) {
  opts = opts || {};
  if (!opts.fresh && cache && Date.now() - cache.t < CACHE_MS) return cache.book;
  let book;
  try { book = build(); } catch (e) { logger.warn('price book failed', { msg: e && e.message }); book = { builtAt: new Date().toISOString(), rooms: 0, types: {}, carpetStairs: null, labels: LABELS, error: 'build_failed' }; }
  cache = { t: Date.now(), book: book };
  return book;
}

module.exports = { get: get, build: build, LABELS: LABELS, _roomSF: roomSF, _norm: norm };
