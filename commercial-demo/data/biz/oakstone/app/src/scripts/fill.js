'use strict';
/**
 * Fills a message template. Used for every text and email the team can edit on the Scripts page.
 *
 *   [First Name]            -> replaced by the value (matching ignores capital letters)
 *   { at [Address]}         -> an optional piece: it only shows when EVERY [fill-in] inside it has a value
 *   [Something unknown]     -> left exactly as typed, so a typo is easy to spot
 *
 * The browser has a copy of this same function (public/index.html, "SCRIPTS"); scripts/test-scripts.js keeps the two in step.
 */
function norm(s) { return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' '); }

function fill(template, vars) {
  var map = {};
  Object.keys(vars || {}).forEach(function (k) { map[norm(k)] = vars[k] == null ? '' : String(vars[k]); });
  var has = function (name) { return Object.prototype.hasOwnProperty.call(map, norm(name)); };
  var tok = /\[([^\[\]\n]{1,40})\]/g;
  var sub = function (s) { return s.replace(tok, function (m, name) { return has(name) ? map[norm(name)] : m; }); };
  var t = String(template == null ? '' : template);
  t = t.replace(/\{([^{}]*)\}/g, function (m, inner) {
    var drop = false;
    inner.replace(tok, function (mm, name) { if (has(name) && !String(map[norm(name)]).trim()) drop = true; return mm; });
    return drop ? '' : sub(inner);
  });
  return sub(t);
}

/** The fill-ins used in a template (so the page can warn about one it does not know). */
function tokensIn(template) {
  var out = [], re = /\[([^\[\]\n]{1,40})\]/g, m;
  while ((m = re.exec(String(template || '')))) out.push(m[1]);
  return out;
}

module.exports = { fill: fill, tokensIn: tokensIn, norm: norm };
