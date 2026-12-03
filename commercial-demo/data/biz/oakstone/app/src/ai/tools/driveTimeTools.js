'use strict';
/** Drive-time tool (read-only): how long to drive between addresses. */
const driveTime = require('../../driveTime/driveTime');

async function run(input) {
  input = input || {};
  let stops = Array.isArray(input.stops) ? input.stops.map(function (s) { return String(s || '').trim(); }).filter(Boolean) : [];
  if (!stops.length && input.from && input.to) stops = [String(input.from).trim(), String(input.to).trim()];
  if (stops.length < 2) return { content: { ok: false, note: 'Give at least two full addresses (from and to, or an ordered list of stops). Look up client or appointment addresses first (calendar_events / client tools); never guess an address.' } };
  if (stops.length > 8) stops = stops.slice(0, 8);
  const legs = await driveTime.drive(stops, input.depart_at || null);
  const ok = legs.filter(function (l) { return !l.error; });
  return { content: {
    ok: ok.length === legs.length,
    legs: legs.map(function (l) { return l.error ? { from: l.from, to: l.to, error: l.error, note: l.note || null } : { from: l.from, to: l.to, minutes: l.minutes, miles: l.miles, source: l.source, includesTraffic: l.trafficAware, note: l.note || null }; }),
    totalMinutes: ok.length === legs.length ? ok.reduce(function (s, l) { return s + l.minutes; }, 0) : null,
    guidance: 'Drive time only — it does not include measuring or install time, parking, or a buffer. When comparing to a gap between appointments, say how much slack is left, and say plainly when traffic is not included (includesTraffic false) so rush hour could add time.',
  } };
}

exports.tools = [{
  name: 'drive_time', source: 'DRIVE TIME',
  description: 'How long it takes to drive between addresses (minutes and miles). Use for "do I have time to get from X to Y", "how far is this job", or planning the order of a day\'s appointments. Pass from + to, or stops = an ordered list of addresses (up to 8) to get each leg. Use full street addresses with city (get them from the calendar / client records first). Optional depart_at = ISO date-time to estimate traffic for that time.',
  input_schema: { type: 'object', properties: {
    from: { type: 'string', description: 'Starting address' }, to: { type: 'string', description: 'Destination address' },
    stops: { type: 'array', items: { type: 'string' }, description: 'Ordered addresses; returns the drive time for each leg' },
    depart_at: { type: 'string', description: 'Optional ISO date-time of departure (traffic estimate when a Google Maps key is set)' } } },
  handler: run,
}];
