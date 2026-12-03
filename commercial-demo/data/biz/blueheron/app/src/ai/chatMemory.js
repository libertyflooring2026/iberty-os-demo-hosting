'use strict';
/**
 * Chat memory — a server-side record of Liberty AI conversations so the assistant
 * can RECALL earlier chats ("the realtor I asked about yesterday", "what did we
 * decide about the Wooten quote?").
 *
 * The chat screen keeps its own copy on the device for display. This copy lives
 * on the persistent disk and is what the past_chats_* tools search.
 *
 * Ownership: each record belongs to ONE owner — the signed-in employee when the
 * app knows who that is, otherwise the device the chat happened on. One owner's
 * chats are never returned to another.
 *
 *   file  = <data root>/ai_chats/<owner>.json
 *   shape = { owner, conversations: { <id>: { id, title, startedAt, updatedAt, turns: [{ at, q, a }] } } }
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const store = require('./store');
const date = require('./tools/dateService');

const DIR = path.join(path.dirname(config.ai.dataDir), 'ai_chats');
// Nothing is thrown away: every conversation stays on the persistent disk (the caps are only a runaway guard).
const MAX_CONVERSATIONS = 20000, MAX_TURNS = 5000, MAX_TEXT = 12000;

function ensure() { try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) { /* ignore */ } }
function clean(s, max) { return String(s == null ? '' : s).replace(/\r/g, '').trim().slice(0, max || MAX_TEXT); }
function fileFor(owner) {
  const slug = String(owner).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'owner';
  return path.join(DIR, slug + '-' + crypto.createHash('sha1').update(String(owner)).digest('hex').slice(0, 10) + '.json');
}
function load(owner) {
  const d = store.readJSON(fileFor(owner), null);
  return (d && d.conversations && typeof d.conversations === 'object') ? d : { owner: String(owner), conversations: {} };
}
function save(owner, d) {
  ensure();
  const ids = Object.keys(d.conversations).sort(function (a, b) { return String(d.conversations[b].updatedAt).localeCompare(String(d.conversations[a].updatedAt)); });
  ids.slice(MAX_CONVERSATIONS).forEach(function (id) { delete d.conversations[id]; });
  store.writeJSON(fileFor(owner), d);
}
function titleOf(q) { return clean(q, 70).replace(/\s+/g, ' '); }

/** Remember one exchange. Best effort: never throws. */
function record(owner, conversationId, question, answer, at) {
  try {
    if (!owner || !conversationId) return false;
    const q = clean(question), a = clean(answer);
    if (!q || !a) return false;
    const d = load(owner), now = at || new Date().toISOString();
    const c = d.conversations[conversationId] || (d.conversations[conversationId] = { id: String(conversationId), title: titleOf(q), startedAt: now, updatedAt: now, turns: [] });
    c.turns.push({ at: now, q: q, a: a });
    if (c.turns.length > MAX_TURNS) c.turns = c.turns.slice(-MAX_TURNS);
    c.updatedAt = now;
    save(owner, d);
    return true;
  } catch (e) { return false; }
}

/** One-time upload of the chats a device already has. Conversations the server already knows are left alone. */
function importChats(owner, chats) {
  if (!owner || !Array.isArray(chats)) return { imported: 0 };
  const d = load(owner); let n = 0;
  chats.slice(0, 60).forEach(function (ch) {
    const id = clean(ch && ch.convId, 80); if (!id || d.conversations[id]) return;
    const msgs = Array.isArray(ch.messages) ? ch.messages : [], turns = [];
    const when = new Date(Number(ch.createdAt) || Date.now()).toISOString();
    let q = null;
    msgs.forEach(function (m) {
      if (!m) return;
      if (m.role === 'user') q = clean(m.content);
      else if (m.role === 'assistant' && q && clean(m.content)) { turns.push({ at: when, q: q, a: clean(m.content) }); q = null; }
    });
    if (!turns.length) return;
    d.conversations[id] = { id: id, title: titleOf(turns[0].q), startedAt: when, updatedAt: when, turns: turns.slice(-MAX_TURNS) };
    n++;
  });
  if (n) save(owner, d);
  return { imported: n };
}

const STOP = { the: 1, a: 1, an: 1, and: 1, or: 1, of: 1, to: 1, in: 1, on: 1, for: 1, is: 1, was: 1, we: 1, i: 1, you: 1, it: 1, that: 1, this: 1, about: 1, with: 1, did: 1, what: 1, me: 1, my: 1, our: 1, at: 1, be: 1, do: 1, have: 1, had: 1, were: 1, from: 1 };
function words(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter(function (w) { return w.length > 1 && !STOP[w]; }); }
function summary(c) { return { conversationId: c.id, title: c.title, date: date.toYMD(c.updatedAt), started: date.toYMD(c.startedAt), messages: c.turns.length * 2 }; }

/** Most recent conversations (newest first). */
function recent(owner, opts) {
  opts = opts || {};
  if (!owner) return [];
  const d = load(owner);
  let list = Object.keys(d.conversations).map(function (k) { return d.conversations[k]; }).filter(function (c) { return c.id !== opts.excludeId && c.turns.length; });
  if (opts.period) { const p = date.resolvePeriod(opts.period); list = list.filter(function (c) { return c.turns.some(function (t) { return date.inRange(t.at, p.start, p.end); }); }); }
  list.sort(function (a, b) { return String(b.updatedAt).localeCompare(String(a.updatedAt)); });
  return list.slice(0, Math.min(Math.max(parseInt(opts.limit, 10) || 10, 1), 30)).map(summary);
}

/** Exchanges that mention the query words (best matches first, then newest). */
function search(owner, opts) {
  opts = opts || {};
  if (!owner) return [];
  const want = words(opts.query); if (!want.length) return [];
  const p = opts.period ? date.resolvePeriod(opts.period) : null;
  const d = load(owner), hits = [];
  Object.keys(d.conversations).forEach(function (k) {
    const c = d.conversations[k]; if (c.id === opts.excludeId) return;
    c.turns.forEach(function (t) {
      if (p && !date.inRange(t.at, p.start, p.end)) return;
      const hay = ' ' + words(t.q + ' ' + t.a).join(' ') + ' ';
      let score = 0, matched = 0;
      want.forEach(function (w) { if (hay.indexOf(' ' + w + ' ') >= 0) { score += 2; matched++; } else if (w.length > 3 && hay.indexOf(w) >= 0) { score += 1; matched++; } });
      // one or two words: all must appear; longer queries: at least half
      if (matched >= (want.length <= 2 ? want.length : Math.ceil(want.length / 2))) hits.push({ score: score, at: t.at, conversationId: c.id, title: c.title, date: date.toYMD(t.at), asked: t.q.slice(0, 400), answered: t.a.slice(0, 900) });
    });
  });
  hits.sort(function (a, b) { return b.score - a.score || String(b.at).localeCompare(String(a.at)); });
  return hits.slice(0, Math.min(Math.max(parseInt(opts.limit, 10) || 6, 1), 12)).map(function (h) { delete h.score; delete h.at; return h; });
}

/** One whole earlier conversation (most recent exchanges if it is very long). */
function read(owner, conversationId) {
  if (!owner || !conversationId) return null;
  const c = load(owner).conversations[conversationId]; if (!c) return null;
  return Object.assign(summary(c), { exchanges: c.turns.slice(-30).map(function (t) { return { date: date.toYMD(t.at), asked: t.q.slice(0, 1500), answered: t.a.slice(0, 2500) }; }) });
}

// ---- Owner (Marcus) view of everyone's conversations -------------------------------------------
// Files are named by owner; the owner is "user:<employee name>" when someone was signed in, or
// "device:<id>" for a phone / computer nobody signed in on.
function ownerLabel(owner) {
  const o = String(owner || '');
  if (o.indexOf('user:') === 0) return o.slice(5) || 'Unknown';
  if (o.indexOf('device:') === 0) return 'Not signed in (device ' + o.slice(7, 15) + ')';
  return o;
}
/** Everyone who has chatted: { owner, name, signedIn, conversations, messages, lastAt } — most recent first. */
function adminOwners() {
  let files = []; try { files = fs.readdirSync(DIR).filter(function (f) { return /\.json$/.test(f); }); } catch (e) { return []; }
  const out = [];
  files.forEach(function (f) {
    const d = store.readJSON(path.join(DIR, f), null); if (!d || !d.owner || !d.conversations) return;
    const cs = Object.keys(d.conversations).map(function (k) { return d.conversations[k]; }).filter(function (c) { return c.turns && c.turns.length; });
    if (!cs.length) return;
    const last = cs.reduce(function (m, c) { return String(c.updatedAt) > m ? String(c.updatedAt) : m; }, '');
    out.push({ owner: d.owner, name: ownerLabel(d.owner), signedIn: String(d.owner).indexOf('user:') === 0, conversations: cs.length,
      messages: cs.reduce(function (n, c) { return n + c.turns.length * 2; }, 0), lastAt: last });
  });
  out.sort(function (a, b) { return String(b.lastAt).localeCompare(String(a.lastAt)); });
  return out;
}
/** Every conversation one owner has had (newest first), with a first-question preview. */
function adminList(owner) {
  if (!owner) return [];
  const d = load(owner);
  return Object.keys(d.conversations).map(function (k) { return d.conversations[k]; }).filter(function (c) { return c.turns.length; })
    .sort(function (a, b) { return String(b.updatedAt).localeCompare(String(a.updatedAt)); })
    .map(function (c) { return { conversationId: c.id, title: c.title, startedAt: c.startedAt, updatedAt: c.updatedAt, messages: c.turns.length * 2, lastQuestion: c.turns[c.turns.length - 1].q.slice(0, 140) }; });
}
/** One whole conversation, every exchange, word for word. */
function adminRead(owner, conversationId) {
  if (!owner || !conversationId) return null;
  const c = load(owner).conversations[conversationId]; if (!c) return null;
  return { owner: owner, name: ownerLabel(owner), conversationId: c.id, title: c.title, startedAt: c.startedAt, updatedAt: c.updatedAt,
    turns: c.turns.map(function (t) { return { at: t.at, asked: t.q, answered: t.a }; }) };
}

module.exports = { adminOwners: adminOwners, adminList: adminList, adminRead: adminRead, ownerLabel: ownerLabel, record: record, importChats: importChats, recent: recent, search: search, read: read, _fileFor: fileFor };
