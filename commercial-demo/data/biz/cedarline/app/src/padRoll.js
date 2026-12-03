'use strict';
/**
 * How many square yards are in a roll of carpet pad?  Catalog has no roll-size field that we know of; the size is in the
 * product's own text ("20 YRD ROLL", "6'X30' ROLL - 20 SQ YRDS", "INSPIRE BLUE 8LB 20SY/RL", "40 YARD ROLLS").
 * Returns 0 when the text does not say; the app then falls back to its default roll.
 */
const KEY = /DESC|SIZE|TITLE|SHORT|NAME|STYLE|COLOR|ROLL/i;

function rollYards(text) {
  const s = String(text == null ? '' : text).toUpperCase();
  const re = /(\d{1,3}(?:\.\d+)?)\s*(?:SQ\.?\s*)?(?:YRDS?|YDS?|YARDS?|SYDS?|SY)\b/g;
  let m;
  while ((m = re.exec(s))) {
    const n = parseFloat(m[1]);
    if (n >= 5 && n <= 200) return n;
  }
  return 0;
}

/** First roll size found in the text fields of any of these records (catalog item, live product detail, catalog detail ...). */
function fromRecords(list) {
  for (let i = 0; i < (list || []).length; i++) {
    const r = list[i]; if (!r || typeof r !== 'object') continue;
    const row = Array.isArray(r) ? (r[0] || {}) : r;
    const keys = Object.keys(row);
    const desc = keys.filter(function (k) { return /DESC|SIZE|ROLL/i.test(k); }), rest = keys.filter(function (k) { return KEY.test(k) && !/DESC|SIZE|ROLL/i.test(k); });
    const order = desc.concat(rest);
    for (let j = 0; j < order.length; j++) {
      const v = row[order[j]]; if (typeof v !== 'string') continue;
      const n = rollYards(v); if (n) return n;
    }
  }
  return 0;
}

module.exports = { rollYards, fromRecords };
