'use strict';
/**
 * Money for the Financial Command Center. Every amount is an INTEGER number of cents.
 * Nothing here uses floating-point arithmetic: text is parsed digit by digit and sums are
 * checked to stay inside JavaScript's exact-integer range (about $90 trillion).
 */

function fail(code, message) { const e = new Error(message || code); e.code = code; return e; }

function assertCents(n, what) {
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw fail('bad_amount', (what || 'Amount') + ' must be a whole number of cents.');
  return n;
}

/**
 * Parse money text to cents. Accepts "$1,234.56", "-1,234.56", "(1,234.56)", "1,234.56-",
 * "1234.5", "12", "1,234.56 CR" (credit = positive), "1,234.56 DR" (debit = negative).
 * Returns null for blank text. Throws `bad_amount` for anything it cannot read exactly
 * (it never rounds: "1.234" is rejected, "1.230" is accepted).
 */
function parse(text) {
  if (text == null) return null;
  if (typeof text === 'number') {
    // Only exact whole-cent numbers are accepted (e.g. from JSON the UI built from cents).
    throw fail('bad_amount', 'Amounts must be sent as text or whole cents, not decimal numbers.');
  }
  let s = String(text).trim();
  if (!s) return null;
  let neg = false;
  const up = s.toUpperCase();
  if (/\bCR$/.test(up)) { s = s.slice(0, -2).trim(); }
  else if (/\bDR$/.test(up)) { s = s.slice(0, -2).trim(); neg = !neg; }
  if (/^\(.*\)$/.test(s)) { neg = !neg; s = s.slice(1, -1).trim(); }
  if (/-$/.test(s)) { neg = !neg; s = s.slice(0, -1).trim(); }
  if (/^[-−–]/.test(s)) { neg = !neg; s = s.slice(1).trim(); }
  if (/^\+/.test(s)) s = s.slice(1).trim();
  s = s.replace(/^\$/, '').replace(/^USD\s*/i, '').trim();
  if (/^[-−–]/.test(s)) { neg = !neg; s = s.slice(1).trim(); }   // "$-12.00"
  if (!/^(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?$/.test(s) || s === '' || s === '.') throw fail('bad_amount', 'Could not read the amount "' + String(text).slice(0, 40) + '".');
  const parts = s.replace(/,/g, '').split('.');
  const whole = parts[0] || '0';
  let frac = parts[1] || '';
  if (frac.length > 2) {
    if (/^0+$/.test(frac.slice(2))) frac = frac.slice(0, 2);
    else throw fail('bad_amount', 'The amount "' + String(text).slice(0, 40) + '" has fractions of a cent.');
  }
  frac = (frac + '00').slice(0, 2);
  if (whole.length > 13) throw fail('bad_amount', 'The amount is too large.');
  const cents = Number(whole) * 100 + Number(frac);
  assertCents(cents);
  return neg && cents !== 0 ? -cents : cents;
}

/** parse() that never throws: { cents, error }. */
function tryParse(text) {
  try { return { cents: parse(text), error: null }; } catch (e) { return { cents: null, error: e.message }; }
}

function add(a, b) { assertCents(a); assertCents(b); const r = a + b; return assertCents(r, 'Total'); }
function sum(list) { return list.reduce(function (t, v) { return add(t, v); }, 0); }
function neg(a) { assertCents(a); return a === 0 ? 0 : -a; }
function abs(a) { assertCents(a); return a < 0 ? -a : a; }

/** 123456 -> "1,234.56"; -5 -> "-0.05". */
function toText(cents) {
  assertCents(cents);
  const n = cents < 0 ? -cents : cents;
  const whole = Math.floor(n / 100), frac = n % 100;
  return (cents < 0 ? '-' : '') + String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + (frac < 10 ? '0' : '') + frac;
}
/** 123456 -> "$1,234.56"; -123456 -> "-$1,234.56". */
function format(cents) { if (cents == null) return ''; const t = toText(cents); return t.charAt(0) === '-' ? '-$' + t.slice(1) : '$' + t; }

module.exports = { parse: parse, tryParse: tryParse, add: add, sum: sum, neg: neg, abs: abs, toText: toText, format: format, assertCents: assertCents };
