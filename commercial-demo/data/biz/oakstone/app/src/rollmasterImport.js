'use strict';
/**
 * Pull a quote that was BUILT IN CATALOG into the app.
 *
 * Reads the quote header + lines (read-only), looks up each line's dealer cost in
 * the catalog (the app prices everything from cost + margin, never Catalog's sell
 * price), and reads the customer so the app can attach the quote to the right client.
 * The app turns the lines into "Catalog lines" on a normal quote.
 */
const config = require('./config');
const client = require('./rollmasterClient');
const rmCatalog = require('./rollmasterCatalog');
const laborMap = require('./laborMap');

const MAX_LINES = 80;

function s(v) { return (v == null ? '' : String(v)).trim(); }
function num(v) { const x = parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, '')); return isFinite(x) ? x : 0; }
function asObj(j) { if (Array.isArray(j)) return j[0] || {}; if (j && Array.isArray(j.data)) return j.data[0] || {}; if (j && Array.isArray(j.Data)) return j.Data[0] || {}; return j || {}; }
function asList(j) { if (Array.isArray(j)) return j; if (j && Array.isArray(j.data)) return j.data; if (j && Array.isArray(j.Data)) return j.Data; return j && typeof j === 'object' && !j.__error ? [j] : []; }
function title(x) { return s(x).toLowerCase().replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); }); }
function pick(o, re) { const k = Object.keys(o || {}).find(function (x) { return re.test(x); }); return k ? s(o[k]) : ''; }

// Labor lines live under product codes L1..L9 (see laborMap).
let LABOR_CATSEQS = null;
function laborCatseqs() {
  if (LABOR_CATSEQS) return LABOR_CATSEQS;
  const set = {};
  Object.keys(laborMap.CATALOG || {}).forEach(function (pc) { Object.keys(laborMap.CATALOG[pc]).forEach(function (st) { set[String(laborMap.CATALOG[pc][st]).replace(/^0+/, '')] = true; }); });
  LABOR_CATSEQS = set; return set;
}
function isLaborLine(pc, catseq) { return /^L\d+$/i.test(s(pc)) || !!laborCatseqs()[s(catseq).replace(/^0+/, '')]; }

// "Last, First" (how the app writes C_NAME) -> {first,last}; anything else stays in `name`.
function splitName(n) {
  n = s(n); const m = n.match(/^([^,]+),\s*(.+)$/);
  if (m) return { first: title(m[2]), last: title(m[1]), name: title(m[2]) + ' ' + title(m[1]) };
  return { first: '', last: '', name: n };
}

/** Pure: raw Catalog pieces -> what the app imports. costs = { catseq: { unitCost, uom } }. */
function normalize(quote, h, rawLines, cust, costs) {
  h = h || {}; cust = cust || {}; costs = costs || {};
  const warnings = [];
  const lines = [];
  (rawLines || []).slice(0, MAX_LINES).forEach(function (l) {
    const catseq = s(l.QMI_CAT_SEQUENCE);
    const sq = num(l.QMI_SQUANTITY), wq = num(l.QMI_WQUANTITY);
    const qty = sq > 0 ? sq : wq;
    if (!(qty > 0)) return;
    const pc = s(l.QMI_PRODCODE);
    const item = catseq ? rmCatalog.getItem(catseq) : null;
    const c = costs[catseq] || {};
    const style = s(l.QMI_STYLE), color = s(l.QMI_COLOR);
    const labor = isLaborLine(pc, catseq);
    const rmPrice = num(l.QMI_PRICE);
    const cost = (c.unitCost != null && c.unitCost > 0) ? c.unitCost : null;
    const label = [style, color].filter(Boolean).join(' — ') || s(pick(l, /DESC/)) || ('Line ' + s(l.QMI_LNNUM));
    lines.push({
      lnnum: s(l.QMI_LNNUM), catseq: catseq, prodcode: pc, kind: labor ? 'labor' : 'material',
      manufacturer: item ? item.manufacturer : '', style: style, color: color, label: label,
      qty: Math.round(qty * 100) / 100, workQty: wq > 0 ? Math.round(wq * 100) / 100 : null, uom: c.uom || '',
      cost: cost, rmPrice: rmPrice, rmTotal: num(l.QMI_TOTAL), taxable: !/^N/i.test(s(l.QMI_TAXYN)),
    });
    if (cost == null) warnings.push('No dealer cost found for "' + label + '" - it will use Catalog\'s price of $' + rmPrice.toFixed(2) + ' until you fix it.');
  });
  if (!lines.length) warnings.push('This Catalog quote has no priced lines.');
  const nm = splitName(cust.C_NAME);
  const addr = [s(cust.C_ADDR1), s(cust.C_ADDR2)].filter(Boolean).join(' ');
  const csz = [s(cust.C_CITY), [s(cust.C_STATE), s(cust.C_ZIPCD)].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const sh = {
    name: pick(h, /SHNAME$/), addr: pick(h, /SHADDR1$/), city: pick(h, /SHCITY$/), state: pick(h, /SHSTATE$/), zip: pick(h, /SHZIP$/),
    phone: pick(h, /PHONE1$/), email: pick(h, /EMAIL$/),
  };
  const siteLine = [sh.addr, [sh.city, [sh.state, sh.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ')].filter(Boolean).join(', ');
  return {
    ok: true, quote: s(quote),
    header: { custId: s(h.QMH_CUSTID), status: s(h.QMH_STATUSCODE), salesRep: s(h.QMH_SALESREP1), jobType: s(h.QMH_JOBTYPE), jobTotal: num(h.QMH_JOBTOTAL), taxType: s(h.QMH_TAXTYPE), jobName: sh.name },
    customer: {
      rmCid: s(h.QMH_CUSTID), first: nm.first, last: nm.last, name: nm.name || sh.name, contact: s(cust.C_CONTACT),
      email: s(cust.C_EMAIL) || sh.email, phone: s(cust.C_PHONE) || sh.phone,
      address: siteLine || [addr, csz].filter(Boolean).join(', '),
    },
    lines: lines, warnings: warnings,
  };
}

/** Live read of one quote. Resolves to { ok, ... } (never rejects for "not found"). */
function importQuote(quote) {
  quote = s(quote);
  const alias = client.catalogAlias();
  const co = encodeURIComponent(config.rollmaster.company);
  const br = encodeURIComponent(config.rollmaster.branch);
  const qq = encodeURIComponent(quote);
  const g = function (p) { return client.rmGetAuthed(p).then(function (r) { return r.json; }); };
  return Promise.all([
    g('/api/' + alias + '/quote?company=' + co + '&branch=' + br + '&quote=' + qq),
    g('/api/' + alias + '/quoteline?company=' + co + '&branch=' + br + '&quote=' + qq),
  ]).then(function (a) {
    const h = asObj(a[0]);
    const raw = asList(a[1]);
    if (!Object.keys(h || {}).length && !raw.length) return { ok: false, notFound: true, message: 'Catalog has no quote ' + quote + '.' };
    const seqs = Array.from(new Set(raw.slice(0, MAX_LINES).map(function (l) { return s(l.QMI_CAT_SEQUENCE); }).filter(Boolean)));
    const costs = {};
    const costJobs = seqs.map(function (cs) { return rmCatalog.costAndUom(cs).then(function (r) { costs[cs] = r; }).catch(function () { }); });
    const cid = s(h.QMH_CUSTID);
    const custJob = cid
      ? g('/api/' + alias + '/customer?company=' + co + '&customer=' + encodeURIComponent(cid)).then(asObj).catch(function () { return {}; })
      : Promise.resolve({});
    return Promise.all([custJob, Promise.all(costJobs)]).then(function (b) {
      return normalize(quote, h, raw, b[0], costs);
    });
  });
}

module.exports = { importQuote, normalize, isLaborLine, splitName };
