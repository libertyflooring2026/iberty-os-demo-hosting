'use strict';
/**
 * Bank / card CSV exports. Banks disagree on columns, date formats, sign conventions and sort order, so:
 *  - the header row and column roles are GUESSED from common names and shown in the preview;
 *  - Marcus can correct the mapping (which column is the date, amount, debit, credit, balance …) and the
 *    sign convention, and the file is re-read with his mapping;
 *  - a value that cannot be read exactly is never guessed: the row is flagged with the problem.
 * Output follows the common extractor shape (see extract.js).
 */
const money = require('../money');
const dates = require('./dates');

/** RFC 4180 parsing (quoted fields, doubled quotes, newlines inside quotes). */
function parseRows(text, delim) {
  const rows = []; let row = [], field = '', q = false, i = 0;
  text = text.replace(/^﻿/, '');
  while (i < text.length) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i += 2; continue; } q = false; i++; continue; }
      field += c; i++; continue;
    }
    if (c === '"' && field.trim() === '') { field = ''; q = true; i++; continue; }
    if (c === delim) { row.push(field); field = ''; i++; continue; }
    if (c === '\r' || c === '\n') { row.push(field); field = ''; rows.push(row); row = []; if (c === '\r' && text[i + 1] === '\n') i++; i++; continue; }
    field += c; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(function (r) { return r.some(function (f) { return String(f).trim() !== ''; }); });
}

function detectDelimiter(text) {
  const lines = text.split(/\r?\n/).filter(function (l) { return l.trim(); }).slice(0, 30);
  let best = ',', bestScore = -1;
  [',', '\t', ';', '|'].forEach(function (d) {
    const counts = lines.map(function (l) { return parseRows(l, d)[0] ? parseRows(l, d)[0].length : 0; });
    const many = counts.filter(function (n) { return n >= 3; }).length;
    if (many > bestScore) { bestScore = many; best = d; }
  });
  return best;
}

const ROLE_NAMES = {
  date: [/^(posting|posted|post|transaction|trans\.?|txn|effective)?\s*date$/i, /^date\s*(posted|of transaction)?$/i],
  description: [/^(description|payee|merchant|name|details|transaction description|narrative|memo\/description|original description)$/i],
  memo: [/^(memo|notes?|extended description|additional info)$/i],
  amount: [/^(amount|transaction amount|amount \(usd\)|net amount|amt)$/i],
  debit: [/^(debit|debits|withdrawal|withdrawals|withdrawal amount|debit amount|charges?|money out|payments? out)$/i],
  credit: [/^(credit|credits|deposit|deposits|deposit amount|credit amount|money in|payments?\s*(and|&)?\s*credits?)$/i],
  balance: [/^(balance|running balance|ledger balance|available balance|current balance)$/i],
  status: [/^(status|transaction status|state)$/i],
  id: [/^(transaction id|reference|reference number|ref|ref\.? ?#|fitid|id|confirmation)$/i],
  type: [/^(type|transaction type|category type|details type)$/i],
  check: [/^(check|check number|check #|cheque|chk ?#?)$/i],
};

function role(h) {
  const t = String(h || '').trim();
  const keys = Object.keys(ROLE_NAMES);
  for (let i = 0; i < keys.length; i++) if (ROLE_NAMES[keys[i]].some(function (re) { return re.test(t); })) return keys[i];
  return null;
}

/** Find the header row (some exports put account details above it) and map columns to roles. */
function guessMapping(rows) {
  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const roles = {};
    rows[r].forEach(function (h, i) { const k = role(h); if (k && roles[k] == null) roles[k] = i; });
    if (roles.date != null && (roles.amount != null || roles.debit != null || roles.credit != null)) {
      return { headerRow: r, date: roles.date, description: roles.description != null ? [roles.description] : [], memo: roles.memo, amount: roles.amount, debit: roles.debit, credit: roles.credit,
        balance: roles.balance, status: roles.status, id: roles.id, type: roles.type, check: roles.check, dateOrder: 'mdy', signMode: 'as_is', guessed: true };
    }
  }
  return null;
}

/** A mapping sent back from the review screen: only whole column numbers and known options are kept. */
function cleanMapping(m) {
  if (!m || typeof m !== 'object') return null;
  const col = function (v) { const n = Number(v); return v === null || v === '' || v === undefined || !Number.isInteger(n) || n < 0 || n > 200 ? null : n; };
  const out = { headerRow: Math.max(0, Math.min(50, col(m.headerRow) || 0)) };
  ['date', 'memo', 'amount', 'debit', 'credit', 'balance', 'status', 'id', 'type', 'check'].forEach(function (k) { out[k] = col(m[k]); });
  out.description = (Array.isArray(m.description) ? m.description : [m.description]).map(col).filter(function (x) { return x != null; }).slice(0, 4);
  out.dateOrder = m.dateOrder === 'dmy' ? 'dmy' : 'mdy';
  out.signMode = m.signMode === 'invert' ? 'invert' : 'as_is';
  if (out.date == null || (out.amount == null && out.debit == null && out.credit == null)) return null;
  return out;
}

function cell(row, i) { return i == null || i < 0 ? '' : String(row[i] == null ? '' : row[i]).trim(); }

/**
 * Read a CSV buffer. opts: { mapping (override), accountType, signMode }.
 * Returns { parts: [part], headers, mapping, sampleRows }.
 */
function extract(buf, opts) {
  opts = opts || {};
  const text = buf.toString('utf8');
  const delim = detectDelimiter(text);
  const rows = parseRows(text, delim);
  const warnings = [];
  if (rows.length > 50000) return { parts: [{ method: 'csv', rows: [], failed: true, warnings: ['This CSV has ' + rows.length + ' lines; the limit is 50,000. Export a shorter date range.'] }], headers: [], mapping: null, sampleRows: [], delimiter: delim };
  const given = opts.mapping ? cleanMapping(opts.mapping) : null;
  let mapping = given || guessMapping(rows);
  if (!mapping) {
    const r0 = rows[0] || [];
    return { parts: [{ method: 'csv', rows: [], warnings: ['Could not find the column headers (a Date column plus Amount, or Debit/Credit). Choose the columns in the preview.'], needsMapping: true, signMode: 'as_is',
      csvMapping: { headerRow: 0, headers: r0.map(String).slice(0, 60), sample: rows.slice(1, 4).map(function (r) { return r.map(String).slice(0, 60); }), date: null, description: [], amount: null } }],
      headers: rows[0] || [], mapping: null, sampleRows: rows.slice(0, 8), delimiter: delim };
  }
  if (mapping.guessed) warnings.push('Columns were matched automatically by their names — check the mapping.');
  const headers = rows[mapping.headerRow] || [];
  mapping.headers = headers.map(String).slice(0, 60);
  if (opts.mapping && !given) warnings.push('The column choice sent back was incomplete (a Date column plus Amount or Debit/Credit is needed), so the automatic match was used.');
  const body = rows.slice(mapping.headerRow + 1);

  // Day-first dates? If any first number is > 12 and none of the second numbers are, the file is day-first.
  if (!opts.mapping || !opts.mapping.dateOrder) {
    let firstBig = 0, secondBig = 0;
    body.forEach(function (r) { const m = cell(r, mapping.date).match(/^(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}/); if (m) { if (+m[1] > 12) firstBig++; if (+m[2] > 12) secondBig++; } });
    if (firstBig && !secondBig) { mapping.dateOrder = 'dmy'; warnings.push('Dates look day-first (DD/MM/YYYY) — check a few rows.'); }
  }

  const out = [];
  body.forEach(function (r, idx) {
    const lineNo = mapping.headerRow + 2 + idx;   // 1-based line in the file
    const issues = [];
    const rawDate = cell(r, mapping.date);
    const date = dates.parse(rawDate, { order: mapping.dateOrder });
    if (!date) issues.push('unreadable_date');
    let amount = null;
    if (mapping.amount != null && cell(r, mapping.amount) !== '') {
      const p = money.tryParse(cell(r, mapping.amount)); if (p.error) issues.push('unreadable_amount'); else amount = p.cents;
    } else {
      const d = money.tryParse(cell(r, mapping.debit)), c = money.tryParse(cell(r, mapping.credit));
      if (d.error || c.error) issues.push('unreadable_amount');
      else if (d.cents != null && d.cents !== 0 && c.cents != null && c.cents !== 0) issues.push('both_debit_and_credit');
      else if (d.cents != null && d.cents !== 0) amount = -Math.abs(d.cents);
      else if (c.cents != null && c.cents !== 0) amount = Math.abs(c.cents);
      else if (d.cents === 0 || c.cents === 0) amount = 0;
    }
    if (amount == null && issues.indexOf('unreadable_amount') < 0) issues.push('no_amount');
    // Totals / summary lines at the bottom of some exports: a date-less row with words like "total" is skipped (and reported).
    const desc = (mapping.description || []).map(function (i) { return cell(r, i); }).filter(Boolean).join(' · ') || (mapping.memo != null ? cell(r, mapping.memo) : '');
    if (!date && /total|balance|summary|ending|beginning/i.test(r.join(' '))) { warnings.push('Line ' + lineNo + ' looks like a total/summary line and was not imported.'); return; }
    let bal = null;
    if (mapping.balance != null && cell(r, mapping.balance) !== '') { const p = money.tryParse(cell(r, mapping.balance)); if (!p.error) bal = p.cents; }
    const status = cell(r, mapping.status);
    const pending = /pending|authori[sz]ed|processing|hold/i.test(status);
    if (pending) issues.push('pending');
    const memo = mapping.memo != null && (mapping.description || []).indexOf(mapping.memo) < 0 ? cell(r, mapping.memo) : '';
    out.push({ lineNo: lineNo, page: null, postedDate: date, description: desc + (memo && memo !== desc ? ' — ' + memo : ''), amountCents: amount, runningBalanceCents: bal,
      externalId: cell(r, mapping.id) || null, txnType: cell(r, mapping.type) || (cell(r, mapping.check) ? 'CHECK ' + cell(r, mapping.check) : null), pending: pending,
      confidence: issues.filter(function (x) { return x !== 'pending'; }).length ? 'low' : 'high', rawText: r.join(delim === '\t' ? '\t' : ', ').slice(0, 500), issues: issues });
  });

  // Sign convention. Card exports often list charges as POSITIVE numbers; Blue Heron stores money out as negative.
  let signMode = opts.signMode || mapping.signMode || 'as_is';
  if (!opts.signMode && !(opts.mapping && opts.mapping.signMode) && mapping.amount != null && opts.accountType === 'credit_card') {
    const pay = out.filter(function (x) { return x.amountCents != null && /payment|thank you|autopay/i.test(x.description); });
    const other = out.filter(function (x) { return x.amountCents != null && !/payment|thank you|autopay/i.test(x.description); });
    const payNeg = pay.filter(function (x) { return x.amountCents < 0; }).length, otherPos = other.filter(function (x) { return x.amountCents > 0; }).length;
    if ((pay.length && payNeg > pay.length / 2) || (!pay.length && otherPos > other.length * 0.8)) { signMode = 'invert'; warnings.push('This card export lists charges as positive numbers, so signs were flipped (charges become money out). Check the sign setting.'); }
  }
  if (signMode === 'invert') out.forEach(function (x) { if (x.amountCents != null && x.amountCents !== 0) x.amountCents = -x.amountCents; });

  // Opening/closing from the running balance column, when present.
  let opening = null, closing = null, balanceSource = null;
  const withBal = out.filter(function (x) { return x.runningBalanceCents != null && x.amountCents != null && x.postedDate; });
  if (withBal.length >= 1 && withBal.length === out.filter(function (x) { return x.amountCents != null; }).length) {
    const liability = opts.accountType === 'credit_card' || opts.accountType === 'line_of_credit' || opts.accountType === 'loan';
    // Every running balance must follow from the one before it. Exports are oldest-first or newest-first: use the order that checks out.
    const breaks = function (list) {
      let n = 0;
      for (let i = 1; i < list.length; i++) {
        const want = liability ? list[i - 1].runningBalanceCents - list[i].amountCents : list[i - 1].runningBalanceCents + list[i].amountCents;
        if (want !== list[i].runningBalanceCents) n++;
      }
      return n;
    };
    const asc = withBal, desc = withBal.slice().reverse();
    const bAsc = breaks(asc), bDesc = breaks(desc);
    const datesAsc = withBal[0].postedDate <= withBal[withBal.length - 1].postedDate;
    const ordered = bAsc < bDesc ? asc : bDesc < bAsc ? desc : (datesAsc ? asc : desc);
    const bad = Math.min(bAsc, bDesc);
    const f = ordered[0];
    opening = liability ? f.runningBalanceCents + f.amountCents : f.runningBalanceCents - f.amountCents;
    closing = ordered[ordered.length - 1].runningBalanceCents;
    balanceSource = 'running_balance';
    if (bad) { warnings.push(bad + ' row(s) do not follow from the running balance before them (same-day order or sign may differ). Balances from this file were not used.'); opening = closing = null; balanceSource = null; }
  }
  const dated = out.filter(function (x) { return x.postedDate; }).map(function (x) { return x.postedDate; }).sort();
  return {
    parts: [{ method: 'csv', methodDetail: 'delimiter ' + JSON.stringify(delim), rows: out, warnings: warnings, signMode: signMode, csvMapping: mapping,
      periodStart: dated[0] || null, periodEnd: dated[dated.length - 1] || null, periodSource: 'transactions', openingCents: opening, closingCents: closing, balanceSource: balanceSource,
      pagesTotal: null, pagesWithText: null }],
    headers: headers, mapping: mapping, sampleRows: rows.slice(0, 8), delimiter: delim,
  };
}

module.exports = { extract: extract, parseRows: parseRows, guessMapping: guessMapping, detectDelimiter: detectDelimiter, cleanMapping: cleanMapping };
