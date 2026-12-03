'use strict';
/**
 * Oak & Stone's phone format: (555) 010-2000.
 * A 10-digit US number (or 11 digits starting with 1) becomes xxx-xxx-xxxx.
 * Anything else (extensions, international, partial numbers) is left exactly as typed.
 */
function formatPhone(v) {
  const raw = (v == null ? '' : String(v)).trim();
  if (!raw || /^\+(?!1\b|1[\s\-(.]|1\d{10}$)/.test(raw)) return raw;     // a non-US +country number: leave it
  if (/[a-z]/i.test(raw.replace(/^tel:/i, ''))) return raw;              // "ext 12", "x5": leave it
  let d = raw.replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  if (d.length !== 10) return raw;
  return d.slice(0, 3) + '-' + d.slice(3, 6) + '-' + d.slice(6);
}
module.exports = { formatPhone: formatPhone };
