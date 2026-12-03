'use strict';
/** Calendar tools (read-only) over the shared events collection. */
const sync = require('../../data/syncStore');
const date = require('./dateService');

function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
function events() { return sync.liveRecords('events'); }
function clientName(id, idx) { if (!id) return null; const c = idx[id]; if (!c) return null; return ((c.firstName || '') + ' ' + (c.lastName || '')).trim() || null; }
function timeOf(iso) { try { return new Intl.DateTimeFormat('en-US', { timeZone: date.TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(iso)); } catch (e) { return ''; } }

function upcoming(input) {
  input = input || {};
  const p = input.period ? date.resolvePeriod(input.period) : date.resolvePeriod('today');
  const et = norm(input.event_type);
  const idx = {}; sync.liveRecords('clients').forEach(function (c) { idx[c.clientId] = c; });
  let list = events().filter(function (e) {
    if (e.status === 'CANCELLED') return false;
    if (!date.inRange(e.startDateTime, p.start, p.end)) return false;
    if (et && norm(e.eventType).indexOf(et) < 0 && norm(e.title).indexOf(et) < 0) return false;
    return true;
  });
  list.sort(function (a, b) { return new Date(a.startDateTime) - new Date(b.startDateTime); });
  const typesPresent = {};
  events().forEach(function (e) { if (e.eventType) typesPresent[e.eventType] = 1; });
  const limit = Math.min(Math.max(parseInt(input.limit, 10) || 50, 1), 100);
  return { content: {
    period: p.label, count: list.length,
    eventTypesInUse: Object.keys(typesPresent),
    events: list.slice(0, limit).map(function (e) {
      return { title: e.title || '(no title)', type: e.eventType || null, date: date.toYMD(e.startDateTime),
        time: e.allDay ? 'All day' : timeOf(e.startDateTime), client: clientName(e.clientId, idx),
        assignedTo: e.assignedTo || null, location: e.location || null, status: e.status || null };
    }),
  } };
}

const SRC = 'CALENDAR';
exports.tools = [{
  name: 'calendar_events', source: SRC,
  description: 'List calendar appointments/events in a period. period = today, tomorrow, this_week, next_week, etc. (defaults to today). event_type = filter by type/title text, e.g. "install", "estimate", "measure". Returns each event with title, type, date, time, client, who it is assigned to, and location. Use for "what do we have scheduled today", "what installs are tomorrow", "who are we installing for Friday", "appointments next week". The returned eventTypesInUse tells you the exact type names in the data.',
  input_schema: { type: 'object', properties: { period: { type: 'string' }, event_type: { type: 'string' }, limit: { type: 'integer' } } },
  handler: function (i) { return upcoming(i); },
}];
