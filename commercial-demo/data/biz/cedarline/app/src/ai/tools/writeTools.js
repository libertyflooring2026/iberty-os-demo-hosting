'use strict';
/**
 * CONTROLLED WRITE tools (Phase 1: Realtors; Phase 1b: Clients).
 *
 * Every write is two steps: a *_propose_* tool validates, resolves the entity,
 * checks for duplicates and converts natural dates — but WRITES NOTHING, storing
 * a pending proposal. Then commit_action executes that pending proposal only
 * after the user approves. Claude never writes to storage directly.
 */
const { formatPhone } = require('../../util/phone');
const realtors = require('../../realtors/realtorStore');
const sync = require('../../data/syncStore');
const date = require('./dateService');
const pending = require('./pendingStore');
const audit = require('./auditLog');
const team = require('../../team/teamStore');
const geo = require('../../geo');

function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
function str(s) { return String(s == null ? '' : s).trim(); }
function err(msg) { return { isError: true, content: { error: 'invalid', message: msg } }; }

// ---- entity resolution --------------------------------------------------
function realtorRow(r) { return { id: r.id, name: r.name, agency: r.agency || null, phone: r.phone || null, status: r.status }; }
function resolveRealtor(input) {
  const all = realtors.list({});
  if (input.id) { const r = all.filter(function (x) { return x.id === input.id; })[0]; return r ? { one: r } : { none: true }; }
  const n = norm(input.name);
  if (!n) return { none: true };
  const exact = all.filter(function (x) { return norm(x.name) === n; });
  const partial = all.filter(function (x) { return norm(x.name).indexOf(n) >= 0; });
  if (exact.length === 1) return { one: exact[0] };
  if (exact.length > 1) return { multiple: exact.map(realtorRow) };
  if (partial.length === 1) return { one: partial[0] };
  if (partial.length > 1) return { multiple: partial.slice(0, 10).map(realtorRow) };
  return { none: true };
}
function clientFull(c) { return ((c.firstName || '') + ' ' + (c.lastName || '')).trim() || '(no name)'; }
function clientRow(c) { return { clientId: c.clientId, name: clientFull(c), phone: c.phone || null, email: c.email || null, address: c.propertyAddress || null }; }
function resolveClient(input) {
  const all = sync.liveRecords('clients');
  if (input.id) { const c = all.filter(function (x) { return x.clientId === input.id; })[0]; return c ? { one: c } : { none: true }; }
  const n = norm(input.name);
  if (!n) return { none: true };
  const exact = all.filter(function (x) { return norm(clientFull(x)) === n; });
  const partial = all.filter(function (x) { return norm(clientFull(x)).indexOf(n) >= 0; });
  if (exact.length === 1) return { one: exact[0] };
  if (exact.length > 1) return { multiple: exact.map(clientRow) };
  if (partial.length === 1) return { one: partial[0] };
  if (partial.length > 1) return { multiple: partial.slice(0, 10).map(clientRow) };
  return { none: true };
}

function normActivityType(t) {
  const n = norm(t);
  const map = { 'call': 'Phone Call', 'phone': 'Phone Call', 'phone call': 'Phone Call', 'vm': 'Voicemail', 'voicemail': 'Voicemail', 'left a voicemail': 'Voicemail', 'email': 'Email', 'text': 'Text', 'sms': 'Text', 'in person': 'In Person', 'in-person': 'In Person', 'visit': 'In Person', 'met': 'In Person', 'open house': 'Open House', 'openhouse': 'Open House', 'open-house': 'Open House', 'lunch and learn': 'Lunch & Learn', 'lunch n learn': 'Lunch & Learn', 'lunch learn': 'Lunch & Learn', 'lunch & learn': 'Lunch & Learn', 'note': 'Note' };
  if (map[n]) return map[n];
  const hit = realtors.ACTIVITY_TYPES.filter(function (x) { return norm(x) === n; })[0];
  return hit || null;
}

// ---- PROPOSE: Realtors --------------------------------------------------
async function realtorProposeCreate(input, ctx) {
  const name = str(input.name);
  if (!name && !str(input.phone) && !str(input.agency)) return err('A realtor needs at least a name, phone, or agency.');
  const dup = realtors.findDuplicate({ name: name, phone: input.phone, email: input.email, agency: input.agency });
  const loc = (input.sign_photo && ctx && ctx.location) || null;   // only a photo OF A YARD SIGN says where the sign is
  if (dup) return { content: { duplicate: true, message: 'A realtor that looks like this already exists.', match: realtorRow(dup), gpsAvailable: !!loc,
    suggestion: 'Ask whether to update the existing realtor (realtor_propose_update — it can add this new sign location with add_sign) or add a new separate one.' } };
  let street = str(input.street);
  if (!street && loc) street = await geo.reverse(loc.lat, loc.lng);   // the sign photo carries GPS: name the street from it
  const me = uploaderName(ctx);
  const args = { name: name, agency: str(input.agency), phone: str(input.phone), email: str(input.email), street: street };
  if (loc) args.loc = loc;
  if (me) { args.assignedTo = me; args.by = me; }
  const summary = 'Add realtor ' + (name || '(unnamed)') + (args.agency ? ' (' + args.agency + ')' : '') + ' to Realtor Outreach' +
    (args.phone ? ', phone ' + args.phone : '') + (args.email ? ', email ' + args.email : '') + (args.street ? ', sign seen at ' + args.street : '') +
    (loc ? ' (📍 ' + locLabel(loc) + ')' : '') + (me ? ', assigned to ' + me : '') + '.';
  pending.put(ctx.conversationId, { action: 'realtor_create', args: args, summary: summary, audit: { entityType: 'realtor' } });
  return { content: { proposed: true, needsConfirmation: true, action: 'create realtor', details: args, summary: summary } };
}

function buildFollowUp(input) {
  const raw = input.next_follow_up || input.follow_up || input.nextFollowUp;
  if (raw === undefined || raw === null || raw === '') return { ok: true, date: undefined };
  const d = date.resolveDate(raw);
  if (!d) return { ok: false };
  return { ok: true, date: d };
}
function validateStatus(input) {
  if (input.status === undefined || input.status === null || input.status === '') return { ok: true, status: undefined };
  const hit = realtors.STATUSES.filter(function (s) { return norm(s) === norm(input.status); })[0];
  return hit ? { ok: true, status: hit } : { ok: false };
}


// Who a realtor can be assigned to: a team member (first name is enough: "Jordan"). "none"/"unassigned" clears it.
function resolveAssignee(raw) {
  const v = str(raw);
  if (!v) return { ok: true, value: undefined };
  if (/^(none|unassigned|nobody|no one|clear|remove)$/i.test(v)) return { ok: true, value: '' };
  const hit = team.contactFor(v);
  if (hit) return { ok: true, value: hit.name };
  let names = []; try { names = team.list().map(function (e) { return e.name; }); } catch (e) { /* ignore */ }
  return { ok: false, message: 'I do not know a team member called "' + v + '". Team members: ' + names.join(', ') + '.' };
}

// The person using the app right now, when they are on the team ("Avery" -> "Avery"); null for an unknown device name.
function uploaderName(ctx) { const r = resolveAssignee(ctx && ctx.userId); return r.ok && r.value ? r.value : null; }
const locLabel = function (loc) { return loc ? (loc.source === 'photo' ? 'GPS from the photo' : 'GPS from your phone at upload') : ''; };

async function realtorProposeUpdate(input, ctx) {
  const res = resolveRealtor(input);
  if (res.multiple) return { content: { multiple: true, message: 'Several realtors match that name — ask which one.', matches: res.multiple } };
  if (res.none) return { content: { found: false, message: 'No matching realtor found. Offer to add a new one if appropriate.' } };
  const r = res.one;
  const fu = buildFollowUp(input); if (!fu.ok) return err('I could not understand that follow-up date — ask for a clearer date.');
  const st = validateStatus(input); if (!st.ok) return err('Unknown status. Allowed: ' + realtors.STATUSES.join(', ') + '.');
  const patch = {};
  ['phone', 'email', 'agency', 'notes'].forEach(function (k) { if (input[k] !== undefined && str(input[k]) !== '') patch[k] = str(input[k]); });
  const asg = resolveAssignee(input.assigned_to); if (!asg.ok) return err(asg.message);
  if (asg.value !== undefined) patch.assignedTo = asg.value;
  if (fu.date !== undefined) patch.nextFollowUpAt = fu.date ? new Date(fu.date + 'T12:00:00Z').toISOString() : null;
  if (st.status !== undefined) patch.status = st.status;
  const loc = (ctx && ctx.location) || null;   // add_sign means "this photo is a sign"
  let sign = null;
  if (input.add_sign || str(input.sign_street)) {
    let street = str(input.sign_street);
    if (!street && loc) street = await geo.reverse(loc.lat, loc.lng);
    sign = { street: street, loc: loc };
  }
  if (!Object.keys(patch).length && !sign) return err('Nothing to update was specified.');
  const parts = [];
  if (patch.phone) parts.push('phone → ' + patch.phone);
  if (patch.email) parts.push('email → ' + patch.email);
  if (patch.agency) parts.push('agency → ' + patch.agency);
  if (patch.status) parts.push('status → ' + patch.status);
  if (patch.assignedTo !== undefined) parts.push(patch.assignedTo ? 'assigned to → ' + patch.assignedTo : 'assignment cleared');
  if (fu.date) parts.push('follow-up → ' + date.niceDate(fu.date));
  if (sign) parts.push('new sign' + (sign.street ? ' at ' + sign.street : '') + (sign.loc ? ' (📍 ' + locLabel(sign.loc) + ')' : ''));
  const summary = 'Update ' + r.name + ': ' + parts.join(', ') + '.';
  pending.put(ctx.conversationId, { action: 'realtor_update', args: { id: r.id, patch: patch, followUpDate: fu.date || null, sign: sign, by: uploaderName(ctx) }, summary: summary, audit: { entityType: 'realtor', entityId: r.id } });
  return { content: { proposed: true, needsConfirmation: true, action: 'update realtor', realtor: r.name, changes: parts, summary: summary } };
}

// Assign several realtors to a team member in ONE confirmation (one pending proposal per conversation).
function realtorProposeAssign(input, ctx) {
  const asg = resolveAssignee(input.assigned_to);
  if (!asg.ok) return err(asg.message);
  if (asg.value === undefined) return err('Who should they be assigned to? Ask for a team member.');
  const refs = [];
  (Array.isArray(input.ids) ? input.ids : []).forEach(function (id) { if (str(id)) refs.push({ id: str(id) }); });
  (Array.isArray(input.names) ? input.names : []).forEach(function (n) { if (str(n)) refs.push({ name: str(n) }); });
  if (!refs.length) return err('Which realtors? Give their names or ids.');
  const picked = [], problems = [];
  refs.forEach(function (ref) {
    const res = resolveRealtor(ref);
    if (res.multiple) problems.push('Several realtors match "' + ref.name + '": ' + res.multiple.map(function (m) { return m.name + (m.agency ? ' (' + m.agency + ')' : ''); }).join('; '));
    else if (res.none) problems.push('No realtor found for "' + (ref.name || ref.id) + '"');
    else if (!picked.some(function (x) { return x.id === res.one.id; })) picked.push(res.one);
  });
  if (problems.length) return { content: { found: false, message: problems.join('. ') + '. Ask which realtor(s) the user means before proposing again.' } };
  if (picked.length > 25) return err('That is more than 25 realtors at once. Ask the user to narrow it down.');
  const label = asg.value || 'nobody (cleared)';
  const summary = (asg.value ? 'Assign ' : 'Clear the assignment on ') + picked.map(function (r) { return r.name; }).join(', ') + (asg.value ? ' to ' + asg.value : '') + '.';
  pending.put(ctx.conversationId, { action: 'realtor_assign', args: { ids: picked.map(function (r) { return r.id; }), assignedTo: asg.value }, summary: summary, audit: { entityType: 'realtor' } });
  return { content: { proposed: true, needsConfirmation: true, action: 'assign realtors', assignedTo: label, realtors: picked.map(function (r) { return { name: r.name, agency: r.agency || null, currentlyAssignedTo: r.assignedTo || null }; }), summary: summary } };
}

function realtorProposeLogActivity(input, ctx) {
  const res = resolveRealtor(input);
  if (res.multiple) return { content: { multiple: true, message: 'Several realtors match that name — ask which one.', matches: res.multiple } };
  if (res.none) return { content: { found: false, message: 'No matching realtor found. Offer to add a new one if appropriate.' } };
  const r = res.one;
  const type = normActivityType(input.type || 'Phone Call');
  if (!type) return err('Unknown activity type. Allowed: ' + realtors.ACTIVITY_TYPES.join(', ') + '.');
  const note = str(input.note || input.content);
  const fu = buildFollowUp(input); if (!fu.ok) return err('I could not understand that follow-up date — ask for a clearer date.');
  const st = validateStatus(input); if (!st.ok) return err('Unknown status. Allowed: ' + realtors.STATUSES.join(', ') + '.');
  const args = { id: r.id, type: type, note: note, createdBy: ctx.userId || null,
    nextFollowUpAt: fu.date ? new Date(fu.date + 'T12:00:00Z').toISOString() : undefined, status: st.status };
  const parts = [type + ' today' + (note ? ' — "' + note + '"' : '')];
  if (fu.date) parts.push('follow-up ' + date.niceDate(fu.date));
  if (st.status) parts.push('status → ' + st.status);
  const summary = 'Log for ' + r.name + ': ' + parts.join('; ') + '.';
  pending.put(ctx.conversationId, { action: 'realtor_log_activity', args: args, summary: summary, audit: { entityType: 'realtor', entityId: r.id } });
  return { content: { proposed: true, needsConfirmation: true, action: 'log realtor activity', realtor: r.name, willDo: parts, summary: summary } };
}

// ---- PROPOSE: Clients ---------------------------------------------------
function splitName(input) {
  let first = str(input.first_name || input.firstName), last = str(input.last_name || input.lastName);
  if (!first && !last && str(input.name)) { const parts = str(input.name).split(/\s+/); first = parts.shift() || ''; last = parts.join(' '); }
  return { first: first, last: last };
}
function clientProposeCreate(input, ctx) {
  const nm = splitName(input);
  if (!nm.first && !nm.last) return err('A client needs at least a name.');
  const phone = str(input.phone), email = str(input.email);
  // duplicate check: same phone or email, or same full name
  const all = sync.liveRecords('clients');
  const dup = all.filter(function (c) {
    if (phone && norm(c.phone).replace(/\D/g, '') === phone.replace(/\D/g, '')) return true;
    if (email && norm(c.email) === norm(email)) return true;
    return norm(clientFull(c)) === norm((nm.first + ' ' + nm.last).trim());
  })[0];
  if (dup) return { content: { duplicate: true, message: 'A client that looks like this already exists.', match: clientRow(dup), suggestion: 'Ask whether to update the existing client instead of adding a duplicate.' } };
  const args = { firstName: nm.first, lastName: nm.last, phone: phone, email: email, address: str(input.address), salesperson: str(input.salesperson) };
  const summary = 'Add client ' + (nm.first + ' ' + nm.last).trim() + (phone ? ', phone ' + phone : '') + (email ? ', email ' + email : '') + (args.address ? ', address ' + args.address : '') + '.';
  pending.put(ctx.conversationId, { action: 'client_create', args: args, summary: summary, audit: { entityType: 'client' } });
  return { content: { proposed: true, needsConfirmation: true, action: 'create client', details: args, summary: summary } };
}
function clientProposeUpdate(input, ctx) {
  const res = resolveClient(input);
  if (res.multiple) return { content: { multiple: true, message: 'Several clients match that name — ask which one.', matches: res.multiple } };
  if (res.none) return { content: { found: false, message: 'No matching client found.' } };
  const c = res.one;
  const patch = {};
  if (input.phone !== undefined && str(input.phone)) patch.phone = formatPhone(str(input.phone));
  if (input.email !== undefined && str(input.email)) patch.email = str(input.email);
  if (input.address !== undefined && str(input.address)) patch.propertyAddress = str(input.address);
  if (input.salesperson !== undefined && str(input.salesperson)) patch.assignedSalesperson = str(input.salesperson);
  if (!Object.keys(patch).length) return err('Nothing to update was specified.');
  const parts = Object.keys(patch).map(function (k) { return (k === 'propertyAddress' ? 'address' : k === 'assignedSalesperson' ? 'salesperson' : k) + ' → ' + patch[k]; });
  const summary = 'Update client ' + clientFull(c) + ': ' + parts.join(', ') + '.';
  pending.put(ctx.conversationId, { action: 'client_update', args: { clientId: c.clientId, patch: patch }, summary: summary, audit: { entityType: 'client', entityId: c.clientId } });
  return { content: { proposed: true, needsConfirmation: true, action: 'update client', client: clientFull(c), changes: parts, summary: summary } };
}

// ---- EXECUTE (only pre-validated pending proposals) ---------------------
function genClientId() { return 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); }
function clientById(id) { return sync.liveRecords('clients').filter(function (c) { return c.clientId === id; })[0] || null; }

function execute(p, ctx) {
  const user = ctx.userId || null;
  const now = new Date().toISOString();
  switch (p.action) {
    case 'realtor_create': {
      const r = realtors.create(p.args, { allowDuplicate: true });
      const rec = r.realtor;
      audit.record({ user: user, action: 'create', entityType: 'realtor', entityId: rec.id, proposalId: p.id, before: null, after: realtorRow(rec) });
      return { summary: p.summary, record: { name: rec.name, agency: rec.agency, phone: rec.phone, email: rec.email, status: rec.status, listings: (rec.listings || []).map(function (l) { return l.street; }) } };
    }
    case 'realtor_update': {
      const before = realtors.get(p.args.id);
      let rec = Object.keys(p.args.patch || {}).length ? realtors.update(p.args.id, p.args.patch) : realtors.get(p.args.id);
      if (rec && p.args.sign) rec = realtors.addListing(p.args.id, p.args.sign.street, p.args.sign.loc, p.args.by) || rec;
      if (!rec) throw Object.assign(new Error('not_found'), { friendly: 'That realtor no longer exists.' });
      audit.record({ user: user, action: 'update', entityType: 'realtor', entityId: rec.id, proposalId: p.id, before: before ? { status: before.status, nextFollowUpAt: before.nextFollowUpAt, phone: before.phone, email: before.email, agency: before.agency, assignedTo: before.assignedTo } : null, after: { status: rec.status, nextFollowUpAt: rec.nextFollowUpAt, phone: rec.phone, email: rec.email, agency: rec.agency, assignedTo: rec.assignedTo } });
      return { summary: p.summary, record: { name: rec.name, status: rec.status, nextFollowUp: date.toYMD(rec.nextFollowUpAt), phone: rec.phone, email: rec.email, agency: rec.agency, assignedTo: rec.assignedTo } };
    }
    case 'realtor_assign': {
      const done = [];
      p.args.ids.forEach(function (id) {
        const before = realtors.get(id);
        const rec = realtors.update(id, { assignedTo: p.args.assignedTo });
        if (!rec) return;
        audit.record({ user: user, action: 'update', entityType: 'realtor', entityId: rec.id, proposalId: p.id, before: before ? { assignedTo: before.assignedTo } : null, after: { assignedTo: rec.assignedTo } });
        done.push({ name: rec.name, assignedTo: rec.assignedTo || null });
      });
      if (!done.length) throw Object.assign(new Error('not_found'), { friendly: 'Those realtors no longer exist.' });
      return { summary: p.summary, record: { assigned: done } };
    }
    case 'realtor_log_activity': {
      const before = realtors.get(p.args.id);
      realtors.addActivity(p.args.id, { type: p.args.type, content: p.args.note, createdBy: p.args.createdBy });
      const patch = {};
      if (p.args.nextFollowUpAt !== undefined) {
        let moved = false;
        try {
          const O = require('../../outreach/outreachStore'), cur = O.forRealtor(p.args.id), t = cur.open.filter(function (x) { return x.stepId; })[0];
          if (t && p.args.nextFollowUpAt) { O.reschedule(p.args.createdBy || user, t.id, String(p.args.nextFollowUpAt).slice(0, 10)); moved = true; }
        } catch (e) { moved = false; }
        if (!moved) patch.nextFollowUpAt = p.args.nextFollowUpAt;
      }
      if (p.args.status !== undefined) patch.status = p.args.status;
      if (Object.keys(patch).length) realtors.update(p.args.id, patch);
      const rec = realtors.get(p.args.id);
      audit.record({ user: user, action: 'log_activity', entityType: 'realtor', entityId: p.args.id, proposalId: p.id, before: before ? { status: before.status, nextFollowUpAt: before.nextFollowUpAt } : null, after: { status: rec.status, nextFollowUpAt: rec.nextFollowUpAt, loggedType: p.args.type } });
      return { summary: p.summary, record: { name: rec.name, status: rec.status, lastContacted: date.toYMD(rec.lastContactedAt), nextFollowUp: date.toYMD(rec.nextFollowUpAt), activities: (rec.activities || []).length } };
    }
    case 'client_create': {
      const id = genClientId();
      const a = p.args;
      const rec = { clientId: id, firstName: a.firstName, lastName: a.lastName, email: a.email || '', phone: formatPhone(a.phone || ''),
        propertyAddress: a.address || '', assignedSalesperson: a.salesperson || '', referralType: null, referralSourceName: '',
        archived: false, jobberClientId: null, jobberPropertyId: null, primaryPropertyId: null,
        properties: a.address ? [{ propertyId: 'p_' + id, address: a.address, jobberPropertyId: null }] : [],
        createdAt: now, updatedAt: now };
      sync.pushChanges('clients', [rec], []);
      audit.record({ user: user, action: 'create', entityType: 'client', entityId: id, proposalId: p.id, before: null, after: clientRow(rec) });
      return { summary: p.summary, record: clientRow(rec) };
    }
    case 'client_update': {
      const c = clientById(p.args.clientId);
      if (!c) throw Object.assign(new Error('not_found'), { friendly: 'That client no longer exists.' });
      const before = clientRow(c);
      const updated = Object.assign({}, c, p.args.patch, { updatedAt: now });
      if (p.args.patch.propertyAddress && (!updated.properties || !updated.properties.length)) updated.properties = [{ propertyId: 'p_' + c.clientId, address: p.args.patch.propertyAddress, jobberPropertyId: null }];
      sync.pushChanges('clients', [updated], []);
      audit.record({ user: user, action: 'update', entityType: 'client', entityId: c.clientId, proposalId: p.id, before: before, after: clientRow(updated) });
      return { summary: p.summary, record: clientRow(updated) };
    }
    default: {
      // Realtor Outreach Strategy actions (to-dos, strategy moves, outcomes, pause/resume/stop)
      if (/^outreach_/.test(p.action)) { const r = require('./outreachTools').execute(p, ctx); if (r) return r; }
      throw Object.assign(new Error('unknown_action'), { friendly: 'That action is not supported.' });
    }
  }
}

// ===========================================================================
//  LIBERTY AI INTAKE — one screenshot / message / voice note becomes a BUNDLE of
//  proposed actions (add/link client, link referring realtor, schedule the
//  appointment), resolved against existing records, staged for one confirmation,
//  and committed atomically. Image/text/voice all land here as the same payload.
// ===========================================================================
function genEventId() { return 'ev_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7); }
// Salespeople we know about: whoever is assigned on existing clients, the Imported
// reps, and the person running the app now — so intake can offer a choice.
function knownSalespeople(ctx) {
  // The team list is the source of truth (Grace, Avery, Mark...). Names seen on existing clients / Imported reps / the
  // person running the app are added only when they are not just another spelling of a team member's first name
  // ("Grace Holloway" is Grace), so the AI offers a clean list and never claims a team member is missing.
  var out = [], firsts = {};
  function first(n) { return String(n || '').trim().toLowerCase().split(/\s+/)[0]; }
  try {
    require('../../team/teamStore').list().forEach(function (m) {
      var n = String((m && m.name) || '').trim();
      if (!n || /^admin$/i.test(n) || (m.role && m.role !== 'sales' && m.role !== 'admin')) return;
      if (!firsts[first(n)]) { firsts[first(n)] = 1; out.push(n); }
    });
  } catch (e) { /* team file unavailable: fall back to the names below */ }
  var extra = [];
  sync.liveRecords('clients').forEach(function (c) { if (c && c.assignedSalesperson) extra.push(String(c.assignedSalesperson).trim()); });
  try { var jr = require('../../jobber/jobberSync').report(); (jr.salespeople || []).forEach(function (n) { if (n && n !== 'Unassigned') extra.push(n); }); } catch (e) {}
  if (ctx && ctx.userId) extra.push(String(ctx.userId).trim());
  extra.forEach(function (n) { if (n && !firsts[first(n)]) { firsts[first(n)] = 1; out.push(n); } });
  return out;
}
function joinName(a) { return ((a.first_name || a.firstName || '') + ' ' + (a.last_name || a.lastName || '')).trim() || str(a.name || a.client_name); }

// Parse "10:30 AM" / "2pm" / "14:30" -> {h,min} or null.
function parseTime(s) {
  s = String(s == null ? '' : s).trim().toLowerCase();
  var m = s.match(/(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?/);
  if (!m) return null;
  var h = parseInt(m[1], 10), min = m[2] ? parseInt(m[2], 10) : 0, ap = (m[3] || '').replace(/\./g, '');
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return { h: h, min: min, hadMeridiem: !!m[3] };
}
// America/New_York offset for a given day (EDT/EST), so an appointment time lands correctly.
function etOffset(ymd) {
  try { var d = new Date(ymd + 'T12:00:00Z'); var s = new Intl.DateTimeFormat('en-US', { timeZone: date.TZ, timeZoneName: 'short' }).format(d); return /EDT/.test(s) ? '-04:00' : '-05:00'; }
  catch (e) { return '-05:00'; }
}
function buildStartISO(ymd, timeStr) {
  var t = parseTime(timeStr) || { h: 9, min: 0 };
  var hh = (t.h < 10 ? '0' : '') + t.h, mm = (t.min < 10 ? '0' : '') + t.min;
  try { return new Date(ymd + 'T' + hh + ':' + mm + ':00' + etOffset(ymd)).toISOString(); }
  catch (e) { return null; }
}

// PROPOSE: resolve everything, stage a bundle, return a human confirmation.
function intakePropose(input, ctx) {
  input = input || {};
  var uncertainties = Array.isArray(input.uncertainties) ? input.uncertainties.slice(0) : [];
  var actions = [];

  // ---- client (required) ----
  var cname = joinName(input);
  if (!cname) return err('I could not find a client name to create. Tell me who the homeowner/client is.');
  var cres = resolveClient({ name: cname, phone: input.client_phone, email: input.client_email });
  // match by phone/email too (resolveClient matches by name/id; widen with a phone/email scan)
  var all = sync.liveRecords('clients');
  var cnorm = norm(cname), phoneN = str(input.client_phone).replace(/\D/g, ''), emailN = norm(input.client_email);
  var existingClient = (cres.one) ? cres.one : (all.filter(function (c) {
    if (phoneN && norm(c.phone).replace(/\D/g, '') === phoneN) return true;
    if (emailN && norm(c.email) === emailN) return true;
    return false;
  })[0] || null);
  var nm = splitName({ name: cname, first_name: input.client_first_name, last_name: input.client_last_name });
  // Salesperson: use the one named in the message, else the person running the app.
  var sp = str(input.salesperson) || (ctx && ctx.userId ? String(ctx.userId).trim() : '');
  var spOptions = knownSalespeople(ctx);
  var clientFields = { firstName: nm.first, lastName: nm.last, phone: str(input.client_phone), email: str(input.client_email), address: str(input.client_address), salesperson: sp };

  // ---- realtor / referral ----
  var realtorPlan = null; // {status:'existing'|'new'|'none', name, agency, id?}
  if (str(input.realtor_name)) {
    var dup = realtors.findDuplicate({ name: input.realtor_name, phone: input.realtor_phone, email: input.realtor_email, agency: input.realtor_agency });
    if (dup) {
      realtorPlan = { status: 'existing', id: dup.id, name: dup.name, agency: dup.agency || str(input.realtor_agency) };
    } else if (input.add_realtor_if_missing !== false) {
      realtorPlan = { status: 'new', name: str(input.realtor_name), agency: str(input.realtor_agency), phone: str(input.realtor_phone), email: str(input.realtor_email) };
      actions.push({ type: 'realtor_create', args: { name: realtorPlan.name, agency: realtorPlan.agency, phone: realtorPlan.phone, email: realtorPlan.email, assignedTo: uploaderName(ctx) || '', by: uploaderName(ctx) || '' } });
    } else {
      realtorPlan = { status: 'none', name: str(input.realtor_name), agency: str(input.realtor_agency) };
    }
  }

  // client upsert action (carries the referral link)
  var referral = null;
  if (realtorPlan && realtorPlan.status !== 'none') {
    referral = { realtorName: realtorPlan.name, realtorAgency: realtorPlan.agency, existingRealtorId: realtorPlan.status === 'existing' ? realtorPlan.id : null, newRealtor: realtorPlan.status === 'new' };
  }
  actions.push({ type: 'client_upsert', args: { existingId: existingClient ? existingClient.clientId : null, fields: clientFields, referral: referral } });

  // ---- appointment ----
  var appt = null;
  if (str(input.appointment_date)) {
    var ymd = date.resolveDate(input.appointment_date);
    if (!ymd) {
      uncertainties.push('I could not pin down the appointment date from "' + str(input.appointment_date) + '" — please give the exact date.');
    } else {
      var t = parseTime(input.appointment_time);
      if (str(input.appointment_time) && !t) uncertainties.push('The appointment time "' + str(input.appointment_time) + '" was unclear.');
      if (!str(input.appointment_time)) uncertainties.push('No appointment time was given — I defaulted to 9:00 AM. Change it if needed.');
      var startISO = buildStartISO(ymd, input.appointment_time);
      appt = { ymd: ymd, nice: date.niceDate(ymd), time: t ? labelTime(t) : (str(input.appointment_time) || '9:00 AM'),
        title: str(input.appointment_purpose) || (str(input.project) ? str(input.project) : 'Estimate'),
        location: str(input.appointment_location) || str(input.client_address), purpose: str(input.appointment_purpose) || str(input.project) };
      actions.push({ type: 'appointment_create', args: { startISO: startISO, title: appt.title, eventType: 'ESTIMATE', location: appt.location, assignedTo: sp, notes: str(input.project) } });
    }
  }

  // ---- summary + stage ----
  var human = [];
  human.push((existingClient ? 'Update client ' : 'Add client ') + cname + (clientFields.phone ? ' · ' + clientFields.phone : '') + (clientFields.address ? ' · ' + clientFields.address : ''));
  if (referral) human.push('Link ' + referral.realtorName + (referral.realtorAgency ? ' (' + referral.realtorAgency + ')' : '') + ' as the referring realtor' + (referral.newRealtor ? ' (new — I’ll add her to Realtor Outreach)' : ' (already in Realtor Outreach)'));
  if (appt) human.push('Schedule ' + appt.title + ' on ' + appt.nice + ' at ' + appt.time + (appt.location ? ' · ' + appt.location : ''));
  if (sp) human.push('Assign to ' + sp);
  var summary = human.join('; ') + '.';

  pending.put(ctx.conversationId, { bundle: true, actions: actions, summary: summary, inputType: (ctx && ctx.inputType) || 'text', createdBy: ctx.userId || null });

  return { content: {
    proposed: true, needsConfirmation: true, kind: 'intake',
    client: { name: cname, phone: clientFields.phone || null, email: clientFields.email || null, address: clientFields.address || null, status: existingClient ? 'existing' : 'new' },
    project: str(input.project) || null,
    referral: referral ? { realtor: referral.realtorName, agency: referral.realtorAgency || null, status: referral.newRealtor ? 'new' : 'existing' } : null,
    appointment: appt ? { date: appt.nice, time: appt.time, purpose: appt.purpose || null, location: appt.location || null } : null,
    salesperson: sp || null,
    salespeopleOptions: spOptions,
    needsSalesperson: !sp,
    willDo: human,
    uncertainties: uncertainties,
    summary: summary,
  } };
}
function labelTime(t) { var h = t.h % 12; if (h === 0) h = 12; var mm = (t.min < 10 ? '0' : '') + t.min; return h + ':' + mm + ' ' + (t.h < 12 ? 'AM' : 'PM'); }

// EXECUTE the staged bundle atomically; realtor first (for the link), then client, then appointment.
function executeBundle(p, ctx) {
  var user = ctx.userId || null, now = new Date().toISOString();
  var results = {}, realtorId = null;
  (p.actions || []).forEach(function (a) {
    if (a.type === 'realtor_create') {
      var r = realtors.create(a.args, { allowDuplicate: false });
      if (r.duplicate) { realtorId = r.match.id; results.realtor = { name: r.match.name, status: 'existing' }; }
      else { realtorId = r.realtor.id; results.realtor = { name: r.realtor.name, agency: r.realtor.agency, status: 'created' }; audit.record({ user: user, action: 'create', entityType: 'realtor', entityId: r.realtor.id, proposalId: p.id, inputType: p.inputType, before: null, after: realtorRow(r.realtor) }); }
    }
  });
  (p.actions || []).forEach(function (a) {
    if (a.type === 'client_upsert') {
      var f = a.args.fields, ref = a.args.referral;
      var refRealtorId = ref ? (ref.newRealtor ? realtorId : ref.existingRealtorId) : null;
      var existing = a.args.existingId ? clientById(a.args.existingId) : null;
      if (existing) {
        var patch = { updatedAt: now };
        ['phone', 'email'].forEach(function (k) { if (f[k]) patch[k] = f[k]; });
        if (f.address) patch.propertyAddress = f.address;
        if (f.salesperson) patch.assignedSalesperson = f.salesperson;
        if (ref) { patch.referralType = 'Realtor'; patch.referralSourceName = ref.realtorName; if (refRealtorId) patch.referralRealtorId = refRealtorId; }
        var before = clientRow(existing);
        var updated = Object.assign({}, existing, patch);
        sync.pushChanges('clients', [updated], []);
        results.client = Object.assign(clientRow(updated), { status: 'updated' });
        audit.record({ user: user, action: 'update', entityType: 'client', entityId: existing.clientId, proposalId: p.id, inputType: p.inputType, before: before, after: clientRow(updated) });
        results._clientId = existing.clientId;
      } else {
        var id = genClientId();
        var rec = { clientId: id, firstName: f.firstName, lastName: f.lastName, email: f.email || '', phone: f.phone || '',
          propertyAddress: f.address || '', assignedSalesperson: f.salesperson || '',
          referralType: ref ? 'Realtor' : null, referralSourceName: ref ? ref.realtorName : '', referralRealtorId: refRealtorId || null,
          archived: false, jobberClientId: null, jobberPropertyId: null, primaryPropertyId: null,
          properties: f.address ? [{ propertyId: 'p_' + id, address: f.address, jobberPropertyId: null }] : [],
          source: 'Liberty AI', createdAt: now, updatedAt: now };
        sync.pushChanges('clients', [rec], []);
        results.client = Object.assign(clientRow(rec), { status: 'created' });
        audit.record({ user: user, action: 'create', entityType: 'client', entityId: id, proposalId: p.id, inputType: p.inputType, before: null, after: clientRow(rec) });
        results._clientId = id;
      }
    }
  });
  (p.actions || []).forEach(function (a) {
    if (a.type === 'appointment_create') {
      var start = a.args.startISO; if (!start) return;
      var end = new Date(Date.parse(start) + 60 * 60000).toISOString();
      var ev = { eventId: genEventId(), eventType: a.args.eventType || 'ESTIMATE', title: a.args.title || 'Estimate',
        startDateTime: start, endDateTime: end, allDay: false, clientId: results._clientId || null,
        assignedTo: a.args.assignedTo || '', crewId: '', status: 'SCHEDULED', location: a.args.location || '', notes: a.args.notes || '',
        source: 'Liberty AI', googleCalendarEventId: null, googleCalendarId: null, googleSyncStatus: 'not_connected', createdAt: now, updatedAt: now };
      sync.pushChanges('events', [ev], []);
      results.appointment = { title: ev.title, when: date.toYMD(start), eventType: ev.eventType, status: 'created' };
      audit.record({ user: user, action: 'create', entityType: 'event', entityId: ev.eventId, proposalId: p.id, inputType: p.inputType, before: null, after: { title: ev.title, startDateTime: start, clientId: ev.clientId } });
    }
  });
  delete results._clientId;
  return { summary: p.summary, results: results };
}

function commitAction(input, ctx) {
  const p = pending.getPending(ctx.conversationId);
  if (!p) {
    const rc = pending.recentlyCommitted(ctx.conversationId);
    if (rc) return { content: { already: true, message: 'That was already saved: ' + rc.summary } };
    return { content: { nothing: true, message: 'There is nothing waiting to be saved. Tell me what you want to add or change first.' } };
  }
  try {
    if (p.bundle) {
      const outB = executeBundle(p, ctx);
      pending.markCommitted(ctx.conversationId, p.summary, outB.results);
      return { content: { saved: true, summary: p.summary, result: outB.results } };
    }
    const out = execute(p, ctx);
    pending.markCommitted(ctx.conversationId, p.summary, out.record);
    return { content: { saved: true, summary: p.summary, result: out.record } };
  } catch (e) {
    return { isError: true, content: { error: 'save_failed', message: (e && (e.friendly || e.message)) || 'Could not save that.' } };
  }
}
function cancelAction(input, ctx) { pending.clear(ctx.conversationId); return { content: { cancelled: true, message: 'Okay, I won’t save that.' } }; }

const RSRC = 'REALTOR DATABASE', CSRC = 'CLIENT DATABASE';
exports.tools = [
  { name: 'realtor_propose_create', source: RSRC, write: true,
    description: 'PROPOSE adding a new realtor (does NOT save yet). Extract name, agency, phone, email, and the street where the sign was seen. If the attached image is a photo of a yard sign set sign_photo=true: its GPS point is saved with the sign and the new realtor is assigned to the person uploading. Returns a summary to confirm with the user, or an existing duplicate to ask about. After the user approves, call commit_action.',
    input_schema: { type: 'object', properties: { name: { type: 'string' }, agency: { type: 'string' }, phone: { type: 'string' }, email: { type: 'string' }, street: { type: 'string' }, sign_photo: { type: 'boolean', description: 'true when the attached image is a photo of the realtor\'s yard sign: the photo GPS point is then saved as the sign location (and names the street if none was given)' } }, required: ['name'] },
    handler: realtorProposeCreate },
  { name: 'realtor_propose_update', source: RSRC, write: true,
    description: 'PROPOSE updating an existing realtor’s fields (does NOT save yet): phone, email, agency, status, who it is assigned to, a NEW SIGN location (add_sign / sign_street — the photo GPS is saved with it), and/or next follow-up date (natural dates like "next Tuesday" are resolved). Resolves the realtor by name; if several match, returns them to ask which. Only change status if the user said so. After approval, call commit_action.',
    input_schema: { type: 'object', properties: { name: { type: 'string' }, id: { type: 'string' }, phone: { type: 'string' }, email: { type: 'string' }, agency: { type: 'string' }, status: { type: 'string' }, next_follow_up: { type: 'string' }, add_sign: { type: 'boolean', description: 'true to record this photo as another yard sign for the realtor (uses the photo GPS)' }, sign_street: { type: 'string' }, assigned_to: { type: 'string', description: 'team member to assign this realtor to (e.g. "Jordan"), or "none" to clear' } } },
    handler: realtorProposeUpdate },
  { name: 'realtor_propose_assign', source: RSRC, write: true,
    description: 'PROPOSE assigning one or MORE realtors to a team member (Grace, Avery, Mark…) in a single confirmation (does NOT save yet). Pass names (array) or ids (array) and assigned_to (a team member, or "none" to clear). To find "the last 2 realtors" use realtors_search with sort "newest" and limit 2 first, then pass those names. If a name is ambiguous or unknown it asks which. After approval, call commit_action.',
    input_schema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } }, ids: { type: 'array', items: { type: 'string' } }, assigned_to: { type: 'string' } }, required: ['assigned_to'] },
    handler: realtorProposeAssign },
  { name: 'realtor_propose_log_activity', source: RSRC, write: true,
    description: 'PROPOSE logging a communication with a realtor (does NOT save yet). type = Phone Call, Voicemail, Email, Text, In Person, Open House (we stopped by their open house; note = the Zillow link), Lunch & Learn (we booked a lunch & learn with their realty team; note = when and which office), or Note. note = what was discussed. Optionally next_follow_up (natural date) and status (only if the user indicated it). This bundles the activity, Last Contacted = today, and any follow-up/status change together. After approval, call commit_action.',
    input_schema: { type: 'object', properties: { name: { type: 'string' }, id: { type: 'string' }, type: { type: 'string' }, note: { type: 'string' }, next_follow_up: { type: 'string' }, status: { type: 'string' } }, required: ['name', 'type'] },
    handler: realtorProposeLogActivity },
  { name: 'client_propose_create', source: CSRC, write: true,
    description: 'PROPOSE adding a new homeowner client (does NOT save yet). Extract first/last name (or full name), phone, email, address, salesperson. Returns a confirmation summary or an existing duplicate. After approval, call commit_action.',
    input_schema: { type: 'object', properties: { name: { type: 'string' }, first_name: { type: 'string' }, last_name: { type: 'string' }, phone: { type: 'string' }, email: { type: 'string' }, address: { type: 'string' }, salesperson: { type: 'string' } } },
    handler: clientProposeCreate },
  { name: 'client_propose_update', source: CSRC, write: true,
    description: 'PROPOSE updating an existing client (does NOT save yet): phone, email, address, salesperson. Resolves by name; if several match, returns them to ask which. After approval, call commit_action.',
    input_schema: { type: 'object', properties: { name: { type: 'string' }, id: { type: 'string' }, phone: { type: 'string' }, email: { type: 'string' }, address: { type: 'string' }, salesperson: { type: 'string' } } },
    handler: clientProposeUpdate },
  { name: 'intake_propose', source: 'LIBERTY', write: true,
    description: 'INTAKE from a screenshot, pasted text, or voice note that describes a new lead / referral / appointment (does NOT save yet). Extract everything at once and call this ONE tool. CRUCIAL role rules: the person who SENT an email/text is often the REALTOR (referral source), and the HOMEOWNER named inside is the CLIENT — never make the sender the client. Put the homeowner in the client_* fields and the agent in the realtor_* fields. Pass appointment_date as written ("October 8", "tomorrow", "10/8") — the backend resolves it and shows the real date. Flag anything unclear in uncertainties instead of guessing. This stages a single confirmation covering: add/update the client, link the referring realtor (adding her to Realtor Outreach if new), and schedule the appointment. After it returns, show the summary and ask the user to confirm; on approval call commit_action.',
    input_schema: { type: 'object', properties: {
      client_first_name: { type: 'string' }, client_last_name: { type: 'string' }, client_name: { type: 'string' },
      client_phone: { type: 'string' }, client_email: { type: 'string' }, client_address: { type: 'string' },
      project: { type: 'string', description: 'what they want, e.g. "Carpet quote"' },
      appointment_date: { type: 'string' }, appointment_time: { type: 'string' }, appointment_purpose: { type: 'string' }, appointment_location: { type: 'string' },
      realtor_name: { type: 'string' }, realtor_agency: { type: 'string' }, realtor_phone: { type: 'string' }, realtor_email: { type: 'string' },
      add_realtor_if_missing: { type: 'boolean' }, salesperson: { type: 'string' },
      uncertainties: { type: 'array', items: { type: 'string' } },
    } },
    handler: intakePropose },
  { name: 'commit_action', source: 'LIBERTY', write: true,
    description: 'Save the pending proposed change for this conversation (a single change OR a full intake bundle). Call this ONLY after the user explicitly approves (e.g. "yes", "do it", "save it", "add her", "confirm"). It executes exactly what was proposed and returns what was saved.',
    input_schema: { type: 'object', properties: {} }, handler: commitAction },
  { name: 'cancel_action', source: 'LIBERTY', write: true,
    description: 'Discard the pending proposed change for this conversation (user said no / never mind).',
    input_schema: { type: 'object', properties: {} }, handler: cancelAction },
];
