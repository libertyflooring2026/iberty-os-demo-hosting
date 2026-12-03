'use strict';
/** Service area tools (read-only) — shared by every Liberty AI Skill. */
const serviceArea = require('../../serviceArea/serviceArea');

function get() {
  const area = serviceArea.get();
  const configured = serviceArea.isConfigured(area);
  return { content: {
    configured: configured,
    summary: serviceArea.describe(area),
    name: area.name || null,
    counties: area.counties, cities: area.cities, zipCount: area.zips.length, zips: area.zips.slice(0, 200),
    lastUpdated: area.updatedAt || null,
    note: configured ? null : 'The service area has not been defined yet. Say so plainly — do not guess which towns or counties Oak & Stone serves. An owner needs to provide the list of counties or ZIP codes.',
  } };
}

function check(input) {
  input = input || {};
  const area = serviceArea.get();
  if (!serviceArea.isConfigured(area)) return { content: { configured: false, inServiceArea: null, note: 'The service area has not been defined yet, so this cannot be checked.' } };
  const r = serviceArea.contains({ zip: input.zip, city: input.city, county: input.county, state: input.state }, area);
  return { content: {
    configured: true, inServiceArea: r,
    note: r === null ? 'Could not tell from the details given. A ZIP code gives the most reliable answer.' : null,
  } };
}

const SRC = 'SERVICE AREA';
exports.tools = [
  { name: 'service_area_get', source: SRC,
    description: 'Get Oak & Stone\'s defined service area (the counties, cities and ZIP codes Oak & Stone works in). Use for "what is our service area", "do we cover <place>" or before describing anything as inside/outside the service area. If it is not defined yet, the result says so.',
    input_schema: { type: 'object', properties: {} }, handler: function () { return get(); } },
  { name: 'service_area_check', source: SRC,
    description: 'Check whether one place is inside Oak & Stone\'s service area. Give any of zip, city, county, state (ZIP is most reliable). Returns inServiceArea true / false / null (null = cannot tell).',
    input_schema: { type: 'object', properties: { zip: { type: 'string' }, city: { type: 'string' }, county: { type: 'string' }, state: { type: 'string' } } },
    handler: function (i) { return check(i); } },
];
