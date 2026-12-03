'use strict';
/**
 * OFX / QFX / QBO (Web Connect) downloads — the bank's own structured export. Both the old SGML style
 * (tags without closing tags) and XML are read. Each statement inside the file (a file can hold several
 * accounts) becomes its own part. The bank's transaction id (FITID) is kept as the external id, which is
 * the strongest evidence for recognising the same transaction in a later, overlapping download.
 * Only the LAST 4 digits of the account number are kept.
 */
const money = require('../money');
const dates = require('./dates');

function tagValue(block, tag) {
  const re = new RegExp('<' + tag + '>([^<\\r\\n]*)', 'i');
  const m = block.match(re);
  return m ? m[1].trim() : null;
}
function blocks(text, tag) {
  const out = [];
  const re = new RegExp('<' + tag + '>([\\s\\S]*?)(?=</' + tag + '>|<' + tag + '>|</BANKTRANLIST>|$)', 'gi');
  let m; while ((m = re.exec(text))) { out.push(m[1]); if (m[0].length === 0) re.lastIndex++; }
  return out;
}
function decode(s) { return s == null ? s : s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&quot;/g, '"'); }

function extract(buf) {
  const text = buf.toString('latin1').replace(/\r\n/g, '\n');
  const stmtBlocks = [];
  ['STMTRS', 'CCSTMTRS'].forEach(function (tag) {
    const re = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'gi');
    let m; while ((m = re.exec(text))) stmtBlocks.push({ card: tag === 'CCSTMTRS', body: m[1] });
  });
  if (!stmtBlocks.length) {
    // SGML files sometimes omit the aggregate closing tags; fall back to the whole body as one statement.
    if (/<STMTTRN>/i.test(text)) stmtBlocks.push({ card: /<CCACCTFROM>/i.test(text), body: text });
  }
  const parts = stmtBlocks.map(function (sb) {
    const warnings = [];
    const acctBlock = (sb.body.match(/<(?:BANKACCTFROM|CCACCTFROM)>([\s\S]*?)(?:<\/(?:BANKACCTFROM|CCACCTFROM)>|<BANKTRANLIST>)/i) || [])[1] || '';
    const acctId = tagValue(acctBlock, 'ACCTID') || '';
    const acctType = sb.card ? 'credit_card' : (String(tagValue(acctBlock, 'ACCTTYPE') || '').toLowerCase() === 'savings' ? 'savings' : String(tagValue(acctBlock, 'ACCTTYPE') || '').toLowerCase() === 'creditline' ? 'line_of_credit' : 'checking');
    const list = (sb.body.match(/<BANKTRANLIST>([\s\S]*?)(?:<\/BANKTRANLIST>|<LEDGERBAL>|$)/i) || [])[1] || sb.body;
    const periodStart = dates.parse(tagValue(list, 'DTSTART'));
    const periodEnd = dates.parse(tagValue(list, 'DTEND'));
    const trn = blocks(list, 'STMTTRN');
    if (trn.length > 50000) return { method: 'ofx', rows: [], failed: true, warnings: ['This file has more than 50,000 transactions. Download a shorter date range.'] };
    const rows = trn.map(function (t, i) {
      const issues = [];
      const d = dates.parse(tagValue(t, 'DTPOSTED'));
      if (!d) issues.push('unreadable_date');
      const a = money.tryParse(tagValue(t, 'TRNAMT'));
      if (a.error || a.cents == null) issues.push('unreadable_amount');
      const name = decode(tagValue(t, 'NAME')) || '', memo = decode(tagValue(t, 'MEMO')) || '';
      const check = tagValue(t, 'CHECKNUM');
      return { lineNo: i + 1, page: null, postedDate: d, description: (name + (memo && memo !== name ? ' — ' + memo : '')).trim() || (check ? 'Check ' + check : ''),
        amountCents: a.error ? null : a.cents, runningBalanceCents: null, externalId: tagValue(t, 'FITID'), txnType: (tagValue(t, 'TRNTYPE') || '') + (check ? ' #' + check : ''),
        pending: false, confidence: issues.length ? 'low' : 'high', rawText: t.replace(/\s+/g, ' ').trim().slice(0, 500), issues: issues };
    });
    const ledger = (sb.body.match(/<LEDGERBAL>([\s\S]*?)(?:<\/LEDGERBAL>|<AVAILBAL>|$)/i) || [])[1] || '';
    const balAmt = money.tryParse(tagValue(ledger, 'BALAMT'));
    const balDate = dates.parse(tagValue(ledger, 'DTASOF'));
    let closing = balAmt.error ? null : balAmt.cents, opening = null, balanceSource = null;
    const liability = acctType === 'credit_card' || acctType === 'line_of_credit';
    if (closing != null) {
      // OFX states balances from the holder's view, so a card balance owed is NEGATIVE; Oak & Stone keeps the amount owed as a positive number.
      if (liability) closing = money.neg(closing);
      if (balDate && periodEnd && dates.diffDays(balDate, periodEnd) === 0) {
        const s = money.sum(rows.filter(function (r) { return r.amountCents != null; }).map(function (r) { return r.amountCents; }));
        opening = liability ? closing + s : closing - s;
        balanceSource = 'ofx_ledger_derived_opening';
        warnings.push('The bank file gives the ending balance only; the starting balance was worked out from it and the transactions.');
      } else {
        balanceSource = 'ofx_ledger';
        warnings.push('The bank file’s balance is as of ' + (balDate || 'an unknown date') + ', not the end of the period, so it was not used to check this import.');
        closing = null;
      }
    }
    if (!acctId) warnings.push('The file does not say which account it is for — choose the account before approving.');
    return { method: 'ofx', methodDetail: /<\?xml|<\?OFX/i.test(text.slice(0, 400)) ? 'OFX (XML)' : 'OFX (SGML)', rows: rows, warnings: warnings, signMode: 'as_is',
      // fullId / institutionId are used once to make a protected fingerprint (imports.js) and are never stored.
      accountHint: { last4: acctId ? acctId.replace(/\D/g, '').slice(-4) || acctId.slice(-4) : null, type: acctType, institution: decode(tagValue(text, 'ORG')),
        currency: tagValue(sb.body, 'CURDEF') || tagValue(text, 'CURDEF') || null,
        institutionId: tagValue(text, 'FID') || tagValue(acctBlock, 'BANKID') || decode(tagValue(text, 'ORG')) || null, fullId: acctId || null },
      periodStart: periodStart, periodEnd: periodEnd, periodSource: 'file', openingCents: opening, closingCents: closing, balanceSource: balanceSource, pagesTotal: null, pagesWithText: null };
  });
  return { parts: parts.length ? parts : [{ method: 'ofx', rows: [], warnings: ['No transactions were found in this OFX/QFX file.'], signMode: 'as_is' }] };
}

module.exports = { extract: extract };
