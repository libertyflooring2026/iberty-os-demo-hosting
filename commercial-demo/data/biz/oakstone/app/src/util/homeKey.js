'use strict';
/**
 * The same home, however the address was typed: house number and street (and an apartment / unit), lowercased, punctuation
 * gone, common street words shortened. "1 Oak Court, Weddington, North Carolina" = "1 Oak Ct" = "1 oak ct weddington nc".
 * City, state and zip are left out: they are typed in too many ways, and the street line already tells two homes apart.
 */
const WORDS = { street: 'st', str: 'st', road: 'rd', drive: 'dr', drv: 'dr', lane: 'ln', avenue: 'ave', av: 'ave', court: 'ct', crt: 'ct',
  circle: 'cir', boulevard: 'blvd', place: 'pl', trail: 'trl', parkway: 'pkwy', highway: 'hwy', terrace: 'ter', square: 'sq', point: 'pt',
  crossing: 'xing', north: 'n', south: 's', east: 'e', west: 'w', apartment: 'apt', suite: 'ste', number: '#' };
const SUFFIX = { st: 1, rd: 1, dr: 1, ln: 1, ave: 1, ct: 1, cir: 1, blvd: 1, pl: 1, trl: 1, pkwy: 1, hwy: 1, ter: 1, sq: 1, pt: 1, way: 1, run: 1, loop: 1, row: 1, xing: 1, cv: 1, cove: 1, bnd: 1, bend: 1, path: 1, walk: 1 };
const UNIT = /^(apt|unit|ste|#|lot|bldg)$/;
function words(s) { return String(s || '').toLowerCase().replace(/#/g, ' # ').replace(/[^a-z0-9# ]+/g, ' ').trim().split(/\s+/).filter(Boolean).map(function (w) { return WORDS[w] || w; }); }
function homeKey(address) {
  const parts = String(address || '').split(',');
  let w = words(parts[0]);
  if (!w.length) return '';
  if (parts.length > 1) {   // "500 Elm St, Apt 2, Charlotte": the unit is part of the home
    const u = words(parts[1]); if (u.length && UNIT.test(u[0])) w = w.concat(u);
  } else {                  // no commas: "123 Main St Durham NC" -> stop after the street word (and a unit right after it)
    for (let i = 2; i < w.length; i++) {
      if (SUFFIX[w[i]]) { let end = i + 1; if (w[end] && UNIT.test(w[end]) && w[end + 1]) end += 2; w = w.slice(0, end); break; }
    }
  }
  return w.join(' ');
}
module.exports = { homeKey };
