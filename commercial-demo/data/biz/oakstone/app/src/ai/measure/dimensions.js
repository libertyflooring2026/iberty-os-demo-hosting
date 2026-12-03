'use strict';
/**
 * Deterministic handling of spoken room dimensions for Voice Measure.
 *
 * Claude proposes feet + inches; THIS module decides whether they are acceptable.
 * It also re-reads the exact words that were heard, so a mismatch between what
 * was said and what was proposed is caught in code rather than trusted.
 *
 * Nothing here calculates area, waste or price — it only produces whole feet and
 * inches, the same two values a consultant types into the Width / Length boxes.
 */

const SMALL = { zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

// Limits used to decide "fine", "show a check mark to look at", or "ask again".
const LIMITS = {
  maxFeet: 100,          // above this is rejected outright
  longFeet: 30,          // a side longer than this is unusual -> ask the consultant to look
  shortInches: 24,       // a side shorter than this is unusual -> ask the consultant to look
};

/** "eleven feet five and a half" -> ['11', 'ft', '5', '.5']  (numbers as strings, units as 'ft' / 'in') */
function tokenize(text) {
  let s = String(text == null ? '' : text).toLowerCase();
  s = s.replace(/[′’‘]/g, "'").replace(/[″”“]/g, '"');
  s = s.replace(/(\d)\s*'/g, '$1 ft ').replace(/(\d)\s*"/g, '$1 in ');
  s = s.replace(/-/g, ' ').replace(/[^a-z0-9. ]+/g, ' ');
  const words = s.split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^\d+(\.\d+)?$/.test(w)) { out.push(w); continue; }
    if (/^(ft|foot|feet)$/.test(w)) { out.push('ft'); continue; }
    if (/^(in|inch|inches)$/.test(w)) { out.push('in'); continue; }
    if (TENS[w] != null) {
      const nxt = words[i + 1];
      if (nxt != null && SMALL[nxt] != null && SMALL[nxt] > 0 && SMALL[nxt] < 10) { out.push(String(TENS[w] + SMALL[nxt])); i++; }
      else out.push(String(TENS[w]));
      continue;
    }
    if (SMALL[w] != null) { out.push(String(SMALL[w])); continue; }
    if (w === 'half') { out.push('.5'); continue; }
    if (w === 'and' || w === 'a' || w === 'an') continue;
    out.push('?' + w); // an unexpected word — makes the phrase "not cleanly parseable"
  }
  return out;
}

/**
 * Parse ONE spoken length. Returns { ft, in } or null when the phrase is not one
 * of the plain forms consultants use:
 *   "11 feet 5 inches" · "11 foot 5" · "11 5" · "eleven five" · "11 feet" · "11"
 *   "36 inches" · "3 foot 6" · "eleven and a half feet"
 */
function parseLength(phrase) {
  const t = tokenize(phrase);
  if (!t.length || t.some(function (x) { return x[0] === '?'; })) return null;
  const isNum = function (x) { return x != null && /^\d+(\.\d+)?$/.test(x); };
  let i = 0, ft = null, inch = null;
  if (!isNum(t[i])) return null;
  const a = parseFloat(t[i++]);
  let aHalf = false;
  if (t[i] === '.5') { aHalf = true; i++; }
  if (t[i] === 'ft') {
    i++; ft = a; if (aHalf) inch = 6;
    if (isNum(t[i])) { if (inch != null) return null; inch = parseFloat(t[i++]); if (t[i] === '.5') { inch += 0.5; i++; } if (t[i] === 'in') i++; }
  } else if (t[i] === 'in') {
    i++; const total = a + (aHalf ? 0.5 : 0); ft = Math.floor(total / 12); inch = total - ft * 12;
  } else if (isNum(t[i])) {
    if (aHalf) return null;
    ft = a; inch = parseFloat(t[i++]); if (t[i] === '.5') { inch += 0.5; i++; }
    if (t[i] === 'in') i++;
  } else {
    ft = a; if (aHalf) inch = 6;
  }
  if (i !== t.length) return null;
  if (ft !== Math.floor(ft)) return null; // "11.5 feet" is not how the app stores it; let the caller decide
  return { ft: ft, in: inch == null ? 0 : inch };
}

/** "11 5 by 12 6" -> [{ft:11,in:5},{ft:12,in:6}] or null. */
function parsePair(phrase) {
  const parts = String(phrase == null ? '' : phrase).toLowerCase().split(/\s+(?:by|x|times)\s+|\s*×\s*|(?<=\d)\s*x\s*(?=\d)/); // never split inside a word like "six"
  if (parts.length !== 2) return null;
  const a = parseLength(parts[0]), b = parseLength(parts[1]);
  return (a && b) ? [a, b] : null;
}

function same(a, b) { return !!a && !!b && a.ft === b.ft && Math.abs(a.in - b.in) < 0.001; }

/**
 * Check one proposed dimension.
 *   -> { ok:false, reason }                      must not be applied; ask again
 *   -> { ok:true, ft, in, check:[reasons] }      apply; `check` non-empty = show for review
 */
function validate(d) {
  if (!d || typeof d !== 'object') return { ok: false, reason: 'missing' };
  const ft = Number(d.ft), inch = (d.in == null || d.in === '') ? 0 : Number(d.in);
  if (!isFinite(ft) || !isFinite(inch)) return { ok: false, reason: 'not_a_number' };
  if (ft < 0 || inch < 0) return { ok: false, reason: 'negative' };
  if (ft !== Math.floor(ft)) return { ok: false, reason: 'feet_not_whole' };
  if (inch >= 12) return { ok: false, reason: 'inches_12_or_more' };
  if (ft > LIMITS.maxFeet) return { ok: false, reason: 'too_long' };
  const total = ft * 12 + inch;
  if (total <= 0) return { ok: false, reason: 'zero' };
  const check = [];
  if (total > LIMITS.longFeet * 12) check.push('longer than ' + LIMITS.longFeet + ' feet');
  if (total < LIMITS.shortInches) check.push('shorter than ' + (LIMITS.shortInches / 12) + ' feet');
  return { ok: true, ft: ft, in: Math.round(inch * 100) / 100, check: check };
}

/** 11, 5 -> 11'5"   (same look as the app's own room list) */
function fmt(d) { return d ? (d.ft + "'" + (Math.round(d.in * 100) / 100) + '"') : ''; }

module.exports = { parseLength: parseLength, parsePair: parsePair, validate: validate, same: same, fmt: fmt, LIMITS: LIMITS, _tokenize: tokenize };
