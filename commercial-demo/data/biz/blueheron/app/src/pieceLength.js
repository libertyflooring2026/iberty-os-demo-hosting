'use strict';
/**
 * How long is a trim piece (stair tread, stair nose, T-mold ...)?  Catalog has no dedicated length field that we know of,
 * so it is read from the product's own text (style, color, description, size) when the text says it ("94 IN", 7'10", 8 FT").
 * Anything that is not clearly a length is ignored; the salesperson can always type the length on the quote.
 */
const KEY = /SIZE|LENGTH|\bLEN\b|DIM|DESC|TITLE|SHORT|NAME|STYLE|COLOR/i;

function inches(n) { return Math.round(n * 100) / 100; }
function frac(s) {   // "94-1/2" / "94 1/2" -> 94.5
  const m = /^(\d+(?:\.\d+)?)(?:[- ](\d)\/(\d))?$/.exec(String(s).trim());
  if (!m) return NaN;
  return Number(m[1]) + (m[2] ? Number(m[2]) / Number(m[3]) : 0);
}
function fmtIn(n) { n = inches(n); const whole = Math.floor(n + 1e-9), f = n - whole; return (f > 0.001 ? (Math.abs(f - 0.5) < 0.01 ? whole + '-1/2' : String(n)) : String(whole)) + '"'; }
function fmtFtIn(ft, inch) { return ft + "'" + (inch ? inch + '"' : ''); }

/** "94 IN", "94\"", "7'10\"", "8 FT"  ->  display text, or '' when the text holds no plausible trim length (6 in to 20 ft). */
function parseLength(text) {
  const s = String(text == null ? '' : text);
  let m = /(?:^|[^\d])(\d{1,2})\s*(?:'|FT\.?|FEET|FOOT)\s*[- ]?\s*(\d{1,2})\s*(?:"|''|IN\b|INCH)/i.exec(s);
  if (m) { const ft = Number(m[1]), inch = Number(m[2]); if (ft >= 1 && ft <= 20 && inch < 12) return fmtFtIn(ft, inch); }
  m = /(?:^|[^\d.\/])(\d{1,3}(?:\.\d+)?(?:[- ]\d\/\d)?)\s*(?:"|''|IN\b|INCHES\b|INCH\b)/i.exec(s);
  if (m) { const n = frac(m[1]); if (n >= 6 && n <= 240) return fmtIn(n); }
  m = /(?:^|[^\d.])(\d{1,2}(?:\.\d+)?)\s*(?:'|FT\b\.?|FOOT\b|FEET\b)/i.exec(s);
  if (m) { const n = Number(m[1]); if (n >= 1 && n <= 20) return String(n) + "'"; }
  return '';
}

/** First length found in the text fields of any of these records (catalog item, live product detail ...). */
function fromRecords(list) {
  for (let i = 0; i < (list || []).length; i++) {
    const r = list[i]; if (!r || typeof r !== 'object') continue;
    const row = Array.isArray(r) ? (r[0] || {}) : r;
    const keys = Object.keys(row);
    // size / length / dimension fields first, then the names and descriptions
    const order = keys.filter(function (k) { return /SIZE|LENGTH|\bLEN\b|DIM/i.test(k); }).concat(keys.filter(function (k) { return KEY.test(k) && !/SIZE|LENGTH|\bLEN\b|DIM/i.test(k); }));
    for (let j = 0; j < order.length; j++) {
      const v = row[order[j]]; if (typeof v !== 'string' && typeof v !== 'number') continue;
      const L = parseLength(v); if (L) return L;
    }
  }
  return '';
}

module.exports = { parseLength, fromRecords };
