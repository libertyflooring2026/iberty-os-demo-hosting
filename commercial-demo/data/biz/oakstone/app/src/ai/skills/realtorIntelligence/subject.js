'use strict';
/**
 * Works out WHICH realtor is meant, starting from Oak & Stone's own database
 * (source priority #1). Read-only.
 *
 * resolve({ name, id, agency, city }) ->
 *   { multiple: [rows] }                     several Oak & Stone realtors match — ask which
 *   { name, agency, city, liberty, key, context }
 *       liberty  = the Oak & Stone realtor record, or null if they are not in the list
 *       key      = where this realtor's saved lookups live in the intelligence store
 *       context  = what Oak & Stone already knows, used to pick the right person on the web
 */
const realtors = require('../../../realtors/realtorStore');
const date = require('../../tools/dateService');

function norm(s) { return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' '); }
function str(s) { return String(s == null ? '' : s).trim(); }
function row(r) { return { id: r.id, name: r.name, agency: r.agency || null, phone: r.phone || null, status: r.status }; }
function nameKey(name, agency) { return 'n-' + norm(name) + (norm(agency) ? '--' + norm(agency) : ''); }

function resolve(input) {
  input = input || {};
  const wantName = str(input.name), wantAgency = norm(input.agency);
  const all = realtors.list({});
  let hit = null;

  if (input.id) hit = all.filter(function (x) { return x.id === input.id; })[0] || null;
  if (!hit && wantName) {
    const n = norm(wantName);
    let matches = all.filter(function (x) { return norm(x.name) === n; });
    if (!matches.length) matches = all.filter(function (x) { return norm(x.name).indexOf(n) >= 0; });
    if (matches.length > 1 && wantAgency) {
      const narrowed = matches.filter(function (x) { return norm(x.agency).indexOf(wantAgency) >= 0; });
      if (narrowed.length) matches = narrowed;
    }
    if (matches.length > 1) return { multiple: matches.slice(0, 10).map(row) };
    hit = matches[0] || null;
  }

  const liberty = hit ? (realtors.get(hit.id) || hit) : null;
  const name = liberty ? liberty.name : wantName;
  if (!name) return { none: true };
  const agency = str(input.agency) || (liberty ? str(liberty.agency) : '');
  const city = str(input.city);

  const context = [];
  if (agency) context.push('Brokerage / agency on file: ' + agency);
  if (city) context.push('City: ' + city);
  if (liberty && liberty.phone) context.push('Business phone on file: ' + liberty.phone);
  if (liberty && liberty.email) context.push('Business email on file: ' + liberty.email);
  if (liberty && (liberty.listings || []).length) {
    context.push('Yard signs Oak & Stone has seen for this realtor at: ' + liberty.listings.slice(0, 5).map(function (l) { return l.street; }).join('; '));
  }

  return {
    name: name, agency: agency, city: city, liberty: liberty,
    // Saved lookups are never shared between two keys: a same-named stranger looked up
    // earlier must not be mistaken for a realtor who is later added to Oak & Stone's list.
    key: liberty ? liberty.id : nameKey(name, agency),
    context: context,
  };
}

/** The slice of Oak & Stone's own record that is useful alongside public info. */
function libertySummary(liberty) {
  if (!liberty) return null;
  return {
    agency: liberty.agency || null, phone: liberty.phone || null, email: liberty.email || null,
    status: liberty.status, lastContacted: liberty.lastContactedAt ? date.toYMD(liberty.lastContactedAt) : null,
    yardSignsSeen: (liberty.listings || []).length, referrals: liberty.referralCount || 0,
  };
}

module.exports = { resolve: resolve, libertySummary: libertySummary, _norm: norm };
