'use strict';
/**
 * Bank / card statement PDFs (and OCR text of scanned ones), read from their page text.
 *
 * Statement layouts differ by bank, so this reader is deliberately cautious:
 *  - it finds the statement period and the beginning / ending balances when they are printed;
 *  - transaction lines are lines that START with a date and END with an amount;
 *  - whether an amount is money in or money out comes, in order of trust, from: the column it sits under
 *    (Debit / Credit headings), the section it is in ("Deposits and Additions", "Purchases", …),
 *    or an explicit sign ("-", "( )", "CR"). If none applies the row is flagged "sign unknown";
 *  - nothing is invented: lines that cannot be read are reported, pages without text are reported,
 *    and the import is checked against the statement's own balances (opening + activity = closing).
 * Amounts are stored from the account holder's view: money in is positive, money out (charges) negative.
 */
const money = require('../money');
const dates = require('./dates');

const AMT = '(?:-\\s?)?\\(?\\$?\\s?\\d{1,3}(?:,\\d{3})*\\.\\d{2}\\)?(?:-|\\s?CR\\b|\\s?DR\\b)?';
const AMT_RE = new RegExp('(^|\\s)(' + AMT + ')(?=\\s|$)', 'gi');
const DATE_TOKEN = '\\d{1,2}[/-]\\d{1,2}(?:[/-]\\d{2,4})?';
const LINE_RE = new RegExp('^\\s*(' + DATE_TOKEN + ')\\s+(?:(' + DATE_TOKEN + ')\\s+)?(.*\\S)\\s*$');
const LONG_DATE = '(?:[A-Za-z]{3,9}\\.?\\s+\\d{1,2},?\\s+\\d{4}|\\d{1,2}[/-]\\d{1,2}[/-]\\d{2,4})';
const PERIOD_RE = new RegExp('(' + LONG_DATE + ')\\s*(?:-|–|—|to|through|thru)\\s*(' + LONG_DATE + ')', 'i');

const IN_SECTION = /^(deposits?\b|credits?\b|additions\b|deposits\s+(and|&)\s+(other\s+)?(additions|credits)|payments?(,)?\s*(and|&)?\s*(other\s+)?credits|other\s+credits|electronic\s+(deposits|credits)|interest\s+(paid|earned)|refunds?\b|returns?\s+and\s+credits)/i;
const OUT_SECTION = /^(withdrawals?\b|debits?\b|checks?\b(\s+paid)?|subtractions\b|electronic\s+(withdrawals|payments|debits)|other\s+(withdrawals|debits|subtractions)|purchases?\b|purchases?\s+(and|&)\s+(adjustments|other\s+charges)|fees\b|fees\s+charged|total\s+fees|interest\s+charged|card\s+(purchases|transactions|activity)|atm\s+(and|&)\s+debit|service\s+(charges?|fees)|cash\s+advances?)/i;
const SKIP_LINE = /^(total\b|subtotal\b|daily\s+(ending\s+)?balance|page\s+\d+|continued\b|date\s+(description|posted|transaction))/i;

function amounts(s) {
  const out = []; let m; AMT_RE.lastIndex = 0;
  while ((m = AMT_RE.exec(s))) out.push({ text: m[2], index: m.index + m[1].length, end: m.index + m[1].length + m[2].length });
  return out;
}
function nonSpace(t) { return String(t || '').replace(/\s/g, '').length; }

function findPeriod(text) {
  const lines = text.split('\n');
  const near = lines.filter(function (l) { return /statement\s+period|period|closing\s+date|statement\s+date|billing\s+cycle|for\s+the\s+period|through|thru/i.test(l); });
  const pools = [near, lines];
  for (let p = 0; p < pools.length; p++) {
    for (let i = 0; i < pools[p].length; i++) {
      const m = pools[p][i].match(PERIOD_RE);
      if (m) { const a = dates.parse(m[1].replace(',', ', ').replace(/\s+/g, ' ').replace(' ,', ',')), b = dates.parse(m[2].replace(',', ', ').replace(/\s+/g, ' ').replace(' ,', ',')); if (a && b && a <= b && dates.diffDays(a, b) <= 400) return { start: a, end: b }; }
    }
  }
  return null;
}

/** The amounts that sit right after a label, up to the next printed label ("NEW BALANCE 09/30/26 $71,008.12  INTEREST EARNED $10.22" → just the first). */
function leadAmounts(seg) {
  const a = amounts(seg); if (!a.length) return a;
  const g = [a[0]];
  for (let k = 1; k < a.length; k++) { if (/[A-Za-z]{3,}/.test(seg.slice(g[g.length - 1].end, a[k].index))) break; g.push(a[k]); }
  return g;
}
function findBalance(lines, re) {
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(re); if (!m) continue;
    // Statements often print two boxes side by side, so only the figure that follows THIS label counts.
    let a = leadAmounts(lines[i].slice(m.index + m[0].length));
    if (!a.length) a = amounts(lines[i].replace(re, ' '));
    if (!a.length && i + 1 < lines.length && /^\s*[-($]*\s*\d/.test(lines[i + 1])) a = amounts(lines[i + 1]);
    if (a.length) { const p = money.tryParse(a[a.length - 1].text.replace(/\s/g, '')); if (!p.error) return p.cents; }
  }
  return null;
}

/** A date printed right after a balance label ("PREVIOUS BALANCE 02/28/26 …", "NEW BALANCE as of 03/31/2026 …"). */
function labelDate(lines, re) {
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(re); if (!m) continue;
    const dm = lines[i].slice(m.index + m[0].length).match(/^\s*(?:on\s+|as\s+of\s+)?(\d{1,2}\/\d{1,2}\/\d{2,4})\b/i);
    if (dm) { const d = dates.parse(dm[1]); if (d) return d; }
  }
  return null;
}
/** No printed period (typical for a month with no transactions): the day after the previous balance's date through the new balance's date. */
function periodFromBalanceDates(lines) {
  const a = labelDate(lines, /(beginning|opening|previous|starting|prior)\s+(statement\s+)?balance/i), b = labelDate(lines, /(ending|closing|new)\s+(statement\s+)?balance/i);
  if (!a || !b) return null;
  const start = dates.addDays(a, 1);
  return start <= b && dates.diffDays(start, b) <= 400 ? { start: start, end: b } : null;
}

/** Column headings in a layout line ("Date  Description  Withdrawals  Deposits  Balance") → [{ role, center }]. */
function headerColumns(line) {
  const words = [
    { role: 'out', re: /\b(withdrawals?|debits?|charges|subtractions|payments\s+out|money\s+out)\b/i },
    { role: 'in', re: /\b(deposits?|credits?|additions|payments\s+in|money\s+in)\b/i },
    { role: 'balance', re: /\bbalance\b/i },
    { role: 'amount', re: /\bamount\b/i },
  ];
  const cols = [];
  words.forEach(function (w) { const m = line.match(w.re); if (m) cols.push({ role: w.role, start: m.index, end: m.index + m[0].length }); });
  const roles = cols.map(function (c) { return c.role; });
  if (!/\bdate\b/i.test(line)) return null;
  if (!((roles.indexOf('out') >= 0 && roles.indexOf('in') >= 0) || (roles.indexOf('balance') >= 0 && (roles.indexOf('amount') >= 0 || roles.indexOf('out') >= 0 || roles.indexOf('in') >= 0)))) return null;
  return cols;
}
function columnFor(cols, amt) {
  // Amounts are right-aligned under their heading: compare the amount's right edge with each heading's right edge.
  let best = null, bestD = Infinity;
  cols.forEach(function (c) { const d = Math.abs(amt.end - c.end); if (d < bestD) { bestD = d; best = c; } });
  return bestD <= 14 ? best : null;
}


// ---------------------------------------------------------------- commercial term facility (loan) statements

const TF_DATE = '\\d{1,2}-[A-Za-z]{3}-\\d{4}';
const TF_ROW = new RegExp('^\\s*(' + TF_DATE + ')\\s+(' + TF_DATE + ')\\s+(.*\\S)\\s+\\$\\s?(\\d{1,3}(?:,\\d{3})*\\.\\d{2})\\s*$');
function isTermFacility(text) { return /Term\s+Facility\s+Statement/i.test(text) && /Transaction\s+Activity/i.test(text) && /Current\s+Principal\s+Balance/i.test(text); }
function cents(txt) { const p = money.tryParse(String(txt).replace(/[\s$]/g, '')); return p.error ? null : p.cents; }
function monthBefore(iso) {   // the same day one month earlier (clamped to the end of that month)
  let y = +iso.slice(0, 4), m = +iso.slice(5, 7) - 1; const d = +iso.slice(8, 10);
  if (m < 1) { m = 12; y--; }
  const last = dates.addDays(dates.nextMonth(y + '-' + (m < 10 ? '0' : '') + m) + '-01', -1);
  const dd = Math.min(d, +last.slice(8, 10));
  return y + '-' + (m < 10 ? '0' : '') + m + '-' + (dd < 10 ? '0' : '') + dd;
}
/** What a term-facility line means for the loan's owed balance (amounts: payments positive, money borrowed negative). */
function facilityRow(desc, amt) {
  const u = desc.toUpperCase();
  if (/ESTABLISH|ADVANCE|DISBURS|DRAW\b/.test(u)) return { cents: -amt, txnType: 'loan_advance', confidence: 'high', issues: [] };
  if (/INTEREST/.test(u) && /PAYMENT|PMT|PAID/.test(u)) return { cents: amt, txnType: 'loan_interest', confidence: 'high', issues: [] };   // cash paid, but not a change in principal
  if (/PRINCIPAL/.test(u) && /PAYMENT|PMT|PAID/.test(u)) return { cents: amt, txnType: 'loan_principal', confidence: 'high', issues: [] };
  if (/PAYMENT|PMT/.test(u)) return { cents: amt, txnType: 'loan_payment', confidence: 'medium', issues: [] };
  return { cents: -amt, txnType: 'out', confidence: 'low', issues: ['sign_unknown'] };
}
/**
 * First-bank-style "Commercial Term Facility Statement". It prints a CLOSING date (no period), the Previous and Current
 * Principal Balance, and under "Transaction Activity" the payments / borrowing that really happened. The "Current Charges"
 * box (interest owing, principal owing) is what is DUE next, not activity, so it is never read as transactions.
 */
function extractTermFacility(pages, opts) {
  const warnings = [], pagesTotal = pages.length;
  const empty = []; pages.forEach(function (p, i) { if (nonSpace(p) < 30) empty.push(i + 1); });
  if (empty.length) warnings.push('Page' + (empty.length > 1 ? 's ' : ' ') + empty.join(', ') + ' had no readable text — check nothing is missing from ' + (empty.length > 1 ? 'them' : 'it') + '.');
  const all = pages.join('\n'), lines = all.split('\n');
  const cl = all.match(/Statement\s+Closing\s+Date\s+(\d{1,2}\/\d{1,2}\/\d{4})/i), closingDate = cl ? dates.parse(cl[1]) : null;
  const an = all.match(/(?:^|\n)\s*Account\s+Number\s+(\d{6,})/i), acct = an ? an[1] : null;
  const cp = all.match(/\*?\s*Current\s+Principal\s+Balance\s+\$\s?(\d{1,3}(?:,\d{3})*\.\d{2})/i), closing = cp ? cents(cp[1]) : null;
  // "Previous Principal Balance": the figure is printed on the line just above its label (layout text); blank on a new loan.
  let opening = null;
  const pi = lines.findIndex(function (l) { return /^\s*Previous\s+Principal\s+Balance\s*$/i.test(l); });
  if (pi > 0) { const m = lines[pi - 1].match(/^\s*\$\s?(\d{1,3}(?:,\d{3})*\.\d{2})(?=\s|$)/); if (m) opening = cents(m[1]); }
  else { const m = all.match(/Previous\s+Principal\s+Balance\s+\$\s?(\d{1,3}(?:,\d{3})*\.\d{2})/i); if (m) opening = cents(m[1]); }

  const rows = []; let inAct = false, lineNo = 0, unread = 0;
  pages.forEach(function (pageText, pgi) {
    pageText.split('\n').forEach(function (raw) {
      lineNo++;
      const t = raw.trim(); if (!t) return;
      if (/^Transaction\s+Activity\b/i.test(t)) { inAct = true; return; }
      if (/^Current\s+Charges\b/i.test(t) || /^Messages\b/i.test(t)) { inAct = false; return; }
      if (!inAct) return;
      const m = raw.match(TF_ROW);
      if (!m) { if (/^\d{1,2}-[A-Za-z]{3}-\d{4}\b/.test(t)) unread++; return; }
      const post = dates.parse(m[2]), eff = dates.parse(m[1]), amt = cents(m[4]);
      const f = amt == null ? { cents: null, txnType: null, confidence: 'low', issues: ['unreadable_amount'] } : facilityRow(m[3].replace(/\s{2,}/g, ' '), amt);
      const issues = f.issues.slice(); if (!post) issues.push('unreadable_date');
      rows.push({ lineNo: lineNo, page: pgi + 1, postedDate: post, effDate: eff, description: m[3].replace(/\s{2,}/g, ' ').trim(), amountCents: f.cents, runningBalanceCents: null, externalId: null, txnType: f.txnType,
        pending: false, confidence: post ? f.confidence : 'low', rawText: t.slice(0, 500), issues: issues });
    });
  });
  const advance = rows.filter(function (r) { return r.txnType === 'loan_advance'; })[0];
  if (opening == null && advance && closing != null) opening = 0;   // the loan did not exist before this statement
  if (opening == null || closing == null) warnings.push('The statement’s ' + (opening == null && closing == null ? 'previous and current principal balances were' : opening == null ? 'previous principal balance was' : 'current principal balance was') + ' not found, so this import cannot be checked against them. Enter them in the review.');
  let start = null, end = closingDate, source = null;
  if (end) {
    start = advance && advance.effDate ? advance.effDate : dates.addDays(monthBefore(end), 1);
    if (start > end) start = end;
    source = 'derived_from_closing_date';
    warnings.push('This statement prints only a closing date, not a period. The period is assumed to run ' + (advance ? 'from the day the loan was set up' : 'from one month earlier') + ' to the closing date — correct it in the review if that is wrong.');
  } else warnings.push('The statement closing date was not found. Enter the period in the review before approving.');
  if (!rows.length) warnings.push('No payments or borrowing were listed under Transaction Activity. If the original shows some, add them below.');
  if (unread) warnings.push(unread + ' line(s) under Transaction Activity could not be read. Compare the statement with the rows below and add anything missing.');
  rows.forEach(function (r) { delete r.effDate; });
  const pagesExpected = pageCount(pages, pagesTotal, warnings);
  return { method: opts.method || 'pdf_text', methodDetail: opts.methodDetail || null, rows: rows, warnings: warnings, signMode: 'as_is', pagesExpected: pagesExpected,
    accountHint: { institution: 'Commercial term facility', type: 'loan', last4: acct ? acct.slice(-4) : null, fullId: acct, institutionId: 'COMMERCIALTERMFACILITY', facility: true },
    periodStart: start, periodEnd: end, periodSource: source, openingCents: opening, closingCents: closing, balanceSource: opening != null && closing != null ? 'statement' : null,
    pagesTotal: pagesTotal, pagesWithText: pagesTotal - empty.length, liability: true };
}

/** Printed page numbers ("Page 2 of 3"): a statement with pages missing from the upload is caught here. */
function pageCount(pages, pagesTotal, warnings) {
  let pagesExpected = null; const seenPages = new Set();
  pages.forEach(function (t) { const re = /\bpage\s+(\d{1,3})\s*(?:of|\/)\s*(\d{1,3})\b/gi; let mm; while ((mm = re.exec(t))) { const n = +mm[2], k = +mm[1]; if (n >= 1 && n <= 500 && k >= 1 && k <= n) { pagesExpected = Math.max(pagesExpected || 0, n); seenPages.add(k); } } });
  if (pagesExpected && pagesExpected > pagesTotal) warnings.push('The statement says it has ' + pagesExpected + ' pages, but this file has ' + pagesTotal + '. Pages may be missing from the upload.');
  else if (pagesExpected && seenPages.size && seenPages.size < pagesExpected && seenPages.size === pagesTotal) {
    const missing = []; for (let k = 1; k <= pagesExpected; k++) if (!seenPages.has(k)) missing.push(k);
    if (missing.length) { pagesExpected = Math.max(pagesExpected, pagesTotal + missing.length); warnings.push('Printed page number(s) ' + missing.join(', ') + ' are not in this file.'); }
  }
  return pagesExpected;
}

/**
 * pages: array of page text (layout-preserving text is best). opts: { accountType, ocr: { pageConfidence: [] } }.
 * Returns one extractor part.
 */
/** Last four digits of the account: "ACCOUNT NUMBER **********7231", "Account ending in 7231", or a full number whose end is used. */
function findLast4(head) {
  const flat = head.split('\n').map(function (l) { return l.replace(/\s+/g, ' '); }).join('\n');
  const m1 = flat.match(/\b(?:account|acct)\.?\s*(?:number|no\.?|#)\s*:?\s*[*xX\u2022.\-#]*\s*(\d(?:[\d -]{2,}\d)?)\b/i);
  if (m1 && m1[1].replace(/\D/g, '').length >= 4) return m1[1].replace(/\D/g, '').slice(-4);
  const m2 = flat.match(/(?:account|acct|card)[^\n]{0,40}?(?:x|\*|ending\s+in|#)[\s.:]*(\d{4})\b/i);
  return m2 ? m2[1] : null;
}

/** The bank's name: the first printed line, unless that is just a scanner/ID code — then the website name, else the next line. */
function findInstitution(head) {
  const first = head.split('\n').map(function (l) { return l.trim().split(/\s{2,}/)[0]; }).filter(Boolean);
  const junk = function (t) { return !/\s/.test(t) && t.length >= 15 && /\d/.test(t) || /^[A-P]{20,}$/.test(t); };
  let pick = first[0] || '';
  if (junk(pick)) {
    const dom = head.match(/\bwww\.([a-z0-9-]{3,30})\.(?:com|net|org|bank)\b/i);
    pick = dom ? dom[1] : (first.filter(function (t) { return !junk(t); })[0] || '');
  }
  return pick.slice(0, 60) || null;
}

/** The deposit / withdrawal counts and totals a bank prints in its account summary box, or null. */
function statementSummary(lines) {
  const out = {};
  lines.forEach(function (l) {
    const m = l.match(/(\d{1,5})\s+(DEPOSITS?|WITHDRAWALS?|CREDITS?|DEBITS?)\s+TOTALING\s+\$?\s*([\d,]+\.\d{2})/i);
    if (!m) return;
    const k = /^(DEPOSIT|CREDIT)/i.test(m[2]) ? 'deposits' : 'withdrawals';
    if (out[k]) return;
    const c = Math.round(parseFloat(m[3].replace(/,/g, '')) * 100);
    out[k] = { n: c === 0 ? 0 : +m[1], cents: c };
  });
  return out.deposits || out.withdrawals ? out : null;
}

function extract(pages, opts) {
  opts = opts || {};
  if (isTermFacility(pages.slice(0, 3).join('\n'))) return extractTermFacility(pages, opts);
  const liability = ['credit_card', 'line_of_credit', 'loan'].indexOf(opts.accountType) >= 0 || (!opts.accountType && /credit\s+card|minimum\s+payment\s+due|credit\s+limit/i.test((pages[0] || '') + (pages[1] || '')));
  const warnings = [];
  const pagesTotal = pages.length;
  const empty = []; pages.forEach(function (p, i) { if (nonSpace(p) < 30) empty.push(i + 1); });
  if (empty.length) warnings.push('Page' + (empty.length > 1 ? 's ' : ' ') + empty.join(', ') + ' had no readable text' + (empty.length === pagesTotal ? ' (this looks like a scanned statement — it needs OCR).' : ' — check nothing is missing from ' + (empty.length > 1 ? 'them' : 'it') + '.'));
  const head = pages.slice(0, 3).join('\n');
  let period = findPeriod(head), periodSource = period ? 'statement' : null;
  if (!period) { period = periodFromBalanceDates(head.split('\n')); if (period) { periodSource = 'derived_from_balance_dates'; warnings.push('No period is printed on this statement, so it is taken from the dates beside the previous and new balance (' + period.start + ' to ' + period.end + ').'); } }
  if (!period) warnings.push('The statement period was not found. Enter it in the review before approving.');
  const headLines = head.split('\n');
  const opening = findBalance(headLines, /(beginning|opening|previous|starting|prior)\s+(statement\s+)?balance/i);
  const closing = findBalance(headLines, /(ending|closing|new)\s+(statement\s+)?balance/i);
  if (opening == null || closing == null) warnings.push('The statement\u2019s ' + (opening == null && closing == null ? 'beginning and ending balances were' : opening == null ? 'beginning balance was' : 'ending balance was') + ' not found, so this import cannot be checked against them. Enter them in the review.');

  const rows = []; let lineNo = 0, unread = 0;
  pages.forEach(function (pageText, pi) {
    let section = null, cols = null, last = null, cont = 0, daily = false, cardCol = false;
    pageText.split('\n').forEach(function (raw) {
      lineNo++;
      // A scanner barcode (24 letters A-P) is sometimes printed on the same line as a transaction; blank it out, keeping the columns where they are.
      const line = raw.replace(/\s+$/, '').replace(/^(\s*)[A-P]{20,32}(?=\s{2,}\S)/, function (m0, sp) { return sp + ' '.repeat(m0.length - sp.length); });
      const trimmed = line.trim();
      if (!trimmed) { last = null; return; }
      // "Daily balance summary": a table of running balances by date. Those lines are not transactions.
      if (/^daily\s+(ending\s+|available\s+|ledger\s+)?balances?\b/i.test(trimmed)) { daily = true; last = null; return; }
      const hc = headerColumns(line);
      if (daily) {
        const lead0 = trimmed.replace(/^[^A-Za-z]+/, '');
        if (hc || (amounts(trimmed).length <= 1 && (IN_SECTION.test(lead0) || OUT_SECTION.test(lead0)))) daily = false; else return;
      }
      if (hc) { cols = hc; cardCol = /\bcard\s*(#|no\b|number)/i.test(line); last = null; return; }
      const m = trimmed.match(LINE_RE);
      if (!m) {
        // A section heading switches money-in / money-out; a "Total …" line ends the row before it.
        const lead = trimmed.replace(/^[^A-Za-z]+/, '');
        if (amounts(trimmed).length <= 1 && IN_SECTION.test(lead) && !SKIP_LINE.test(lead)) { section = 'in'; last = null; cont = 0; return; }
        if (amounts(trimmed).length <= 1 && OUT_SECTION.test(lead) && !SKIP_LINE.test(lead)) { section = 'out'; last = null; cont = 0; return; }
        if (SKIP_LINE.test(lead)) { last = null; return; }
        // Continuation of the previous row's description (wrapped text, no amount).
        if (last && !amounts(trimmed).length && cont < 2 && /^\s{2,}/.test(raw) && trimmed.length < 120) { last.description += ' ' + trimmed; last.rawText += ' | ' + trimmed; cont++; }
        else last = null;
        return;
      }
      const rest = m[3];
      const amts = amounts(rest);
      if (!amts.length) { if (/\d/.test(rest) && /\.\d{2}\b/.test(rest)) unread++; last = null; return; }
      const offset = line.indexOf(rest);
      // Trailing amounts only (an amount inside the description, e.g. "REF 12.34 FEE", is left in the text).
      const trailing = []; let cut = rest.length;
      for (let k = amts.length - 1; k >= 0; k--) {
        const tail = rest.slice(amts[k].end, cut).trim();
        // A "CARD #" column puts the card's last four digits after the amount ("$105.68    8804"): that is not part of the amount.
        const cardTail = cardCol && k === amts.length - 1 && /^(?:[*x]{0,12})?\d{4}$/i.test(tail);
        if (tail === '' || /^(CR|DR)$/i.test(tail) || cardTail) { trailing.unshift(amts[k]); cut = amts[k].index; } else break;
      }
      if (!trailing.length) { unread++; last = null; return; }
      const description = rest.slice(0, cut).replace(/\s{2,}/g, ' ').trim();
      const issues = [];
      let amountTok = trailing[0], balanceTok = null, side = null, confidence = 'high';
      if (cols) {
        const placed = trailing.map(function (t) { return { t: t, c: columnFor(cols, { end: offset + t.end }) }; });
        const bal = placed.filter(function (x) { return x.c && x.c.role === 'balance'; })[0];
        const val = placed.filter(function (x) { return x.c && x.c.role !== 'balance'; })[0];
        if (bal) balanceTok = bal.t;
        if (val) { amountTok = val.t; side = val.c.role === 'in' ? 'in' : val.c.role === 'out' ? 'out' : null; }
        else if (bal && placed.length === 1) { unread++; last = null; return; }
      } else if (trailing.length >= 2) { amountTok = trailing[trailing.length - 2]; balanceTok = trailing[trailing.length - 1]; }
      const p = money.tryParse(amountTok.text.replace(/\s/g, ''));
      if (p.error || p.cents == null) { issues.push('unreadable_amount'); }
      const explicitIn = /CR\b/i.test(amountTok.text), explicitNeg = /^-|\(|-$/.test(amountTok.text.trim());
      let cents = p.error ? null : Math.abs(p.cents);
      if (!side) {
        if (section) side = section;
        else if (explicitIn) { side = 'in'; confidence = 'medium'; }
        else if (explicitNeg) { side = liability ? 'in' : 'out'; confidence = 'medium'; }
        else if (cols && amountTok && cols.some(function (c) { return c.role === 'amount'; })) { side = liability ? 'out' : 'in'; confidence = 'medium'; }
      } else if (section && side !== section && !cols) confidence = 'medium';
      if (!side) { issues.push('sign_unknown'); confidence = 'low'; side = 'out'; }
      if (cents != null) cents = side === 'in' ? cents : -cents;
      let year = null, d = null;
      const dateTok = m[2] || m[1];   // card statements: transaction date, then posting date — keep the POSTING date
      if (/\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/.test(dateTok)) d = dates.parse(dateTok);
      else if (period) d = dates.inferYear(dateTok, period.start, period.end);
      else { year = null; d = null; }
      if (!d) { issues.push(period ? 'unreadable_date' : 'year_unknown'); confidence = 'low'; }
      let bal = null; if (balanceTok) { const b = money.tryParse(balanceTok.text.replace(/\s/g, '').replace(/CR$/i, '')); if (!b.error) bal = b.cents; }
      if (opts.ocr && opts.ocr.pageConfidence && opts.ocr.pageConfidence[pi] != null && opts.ocr.pageConfidence[pi] < 85 && confidence === 'high') confidence = 'medium';
      if (opts.ocr && opts.ocr.pageConfidence && opts.ocr.pageConfidence[pi] != null && opts.ocr.pageConfidence[pi] < 60) { confidence = 'low'; issues.push('ocr_low_confidence'); }
      const row = { lineNo: lineNo, page: pi + 1, postedDate: d, description: description, amountCents: cents, runningBalanceCents: bal, externalId: null, txnType: section || side,
        pending: false, confidence: confidence, rawText: trimmed.slice(0, 500), issues: issues };
      rows.push(row); last = row; cont = 0;
    });
  });
  const pagesExpected = pageCount(pages, pagesTotal, warnings);
  // "32 DEPOSITS TOTALING $226,879.54 / 111 WITHDRAWALS TOTALING $266,708.58": what the bank says it printed, kept so the review can compare.
  const summary = liability ? null : statementSummary(headLines);
  if (unread) warnings.push(unread + ' line(s) looked like transactions but could not be read. Compare the statement with the rows below and add anything missing.');
  if (!rows.length && pagesTotal && empty.length < pagesTotal) warnings.push('No transaction lines were recognised in this statement\u2019s layout.');
  return { method: opts.method || 'pdf_text', methodDetail: opts.methodDetail || null, rows: rows, warnings: warnings, signMode: 'as_is',
    pagesExpected: pagesExpected,
    statementSummary: summary,
    accountHint: { institution: findInstitution(head), type: liability ? 'credit_card' : null, last4: findLast4(head) },
    periodStart: period ? period.start : null, periodEnd: period ? period.end : null, periodSource: periodSource,
    openingCents: opening, closingCents: closing, balanceSource: opening != null && closing != null ? 'statement' : null, pagesTotal: pagesTotal, pagesWithText: pagesTotal - empty.length, liability: liability };
}

module.exports = { extract: extract, findPeriod: findPeriod, amounts: amounts };
