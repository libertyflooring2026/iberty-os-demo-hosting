'use strict';
/**
 * Notes from the owner to a sales rep: "Notify Avery" on a Coach's call-out puts a pop-up on that rep's screen
 * (with an extra note from Marcus), and sends a phone notification too when the rep has them turned on.
 *   file = <data root>/rep_notices.json   { notices:[{ id, toId, to, fromId, from, at, title, detail, note, clientId, clientName, clients:[{id,name,sub,amount,phone}], ackedAt }] }
 * The rep sees each notice until they tap "Got it" (then ackedAt is set). Notices older than 60 days are dropped.
 */
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./ai/store');
const team = require('./team/teamStore');

const FILE = process.env.REP_NOTICES_FILE || path.join(path.dirname(config.ai.dataDir), 'rep_notices.json');
const KEEP_DAYS = 60;
function str(v, n) { v = v == null ? '' : String(v).trim(); return n ? v.slice(0, n) : v; }
function load() { const d = store.readJSON(FILE, null); return (d && Array.isArray(d.notices)) ? d : { notices: [] }; }
function first(n) { return str(n).toLowerCase().split(/\s+/)[0]; }

/** The employee a rep name ("Avery") means: exact name first, then first name. null when nobody matches or two people share a first name. */
function resolveRep(name) {
  const list = team.list(), want = str(name).toLowerCase(); if (!want) return null;
  const exact = list.filter(function (p) { return p.name.toLowerCase() === want; });
  if (exact.length === 1) return exact[0];
  const byFirst = list.filter(function (p) { return first(p.name) === first(want); });
  return byFirst.length === 1 ? byFirst[0] : null;
}

function create(me, o) {
  o = o || {};
  const rep = resolveRep(o.rep);
  if (!rep) { const e = new Error('unknown_rep'); e.friendly = 'I couldn’t tell which team member “' + str(o.rep) + '” is, so nothing was sent.'; e.status = 404; throw e; }
  const title = str(o.title, 200); if (!title) { const e = new Error('title_required'); e.friendly = 'There is nothing to send.'; e.status = 400; throw e; }
  const clients = (Array.isArray(o.clients) ? o.clients : []).slice(0, 25).map(function (c) {
    return { id: str(c && c.id, 80), name: str(c && c.name, 120), sub: str(c && c.sub, 200), amount: c && c.amount != null && isFinite(Number(c.amount)) ? Number(c.amount) : null, phone: str(c && c.phone, 30) };
  }).filter(function (c) { return c.name; });
  const d = load(), cut = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString();
  d.notices = d.notices.filter(function (n) { return (n.at || '') >= cut; });
  const n = { id: 'rn_' + crypto.randomBytes(6).toString('hex'), toId: rep.id, to: rep.name, fromId: me.id, from: me.name, at: new Date().toISOString(),
    title: title, detail: str(o.detail, 600), note: str(o.note, 1000), clientId: str(o.clientId, 80), clientName: str(o.clientName, 120), clients: clients, ackedAt: '' };
  d.notices.push(n); store.writeJSON(FILE, d);
  return n;
}
/** What this person still has to read, oldest first. */
function forUser(me) { return me ? load().notices.filter(function (n) { return n.toId === me.id && !n.ackedAt; }).sort(function (a, b) { return String(a.at).localeCompare(String(b.at)); }) : []; }
function ack(me, id) {
  const d = load(), n = d.notices.filter(function (x) { return x.id === id && me && x.toId === me.id; })[0];
  if (!n) return null; if (!n.ackedAt) { n.ackedAt = new Date().toISOString(); store.writeJSON(FILE, d); } return n;
}
/** Recent notices the owner sent, with whether each was read (for the "seen" line). */
function sentBy(me, limit) { return load().notices.filter(function (n) { return me && n.fromId === me.id; }).sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); }).slice(0, limit || 30); }

module.exports = { create: create, forUser: forUser, ack: ack, sentBy: sentBy, resolveRep: resolveRep, FILE: FILE };
