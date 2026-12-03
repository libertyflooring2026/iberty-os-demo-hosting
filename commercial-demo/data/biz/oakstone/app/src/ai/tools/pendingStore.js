'use strict';
/**
 * Pending write proposals, kept between chat turns so "propose -> (user says yes)
 * -> commit" works. One pending proposal per conversation (a re-propose replaces
 * it). Short TTL. File-backed on the persistent disk.
 *
 *   proposal = { id, conversationId, createdAt, expiresAt, action, args, summary, audit }
 */
const path = require('path');
const config = require('../../config');
const store = require('../store'); // atomic readJSON/writeJSON

const FILE = path.join(path.dirname(config.ai.dataDir), 'ai_pending.json');
const TTL_MS = 10 * 60 * 1000;      // proposals expire after 10 minutes
const KEEP_COMMITTED_MS = 3 * 60 * 1000; // remember a just-saved result for ~3 min (idempotent "yes")

function load() { const d = store.readJSON(FILE, null); return (d && typeof d === 'object') ? d : { pending: {}, committed: {} }; }
function save(d) { store.writeJSON(FILE, d); }
function rid() { return 'prop_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8); }

// Create/replace the pending proposal for a conversation.
function put(conversationId, proposal) {
  const d = load();
  proposal.id = rid();
  proposal.conversationId = conversationId || '_';
  proposal.createdAt = new Date().toISOString();
  proposal.expiresAt = new Date(Date.now() + TTL_MS).toISOString();
  d.pending[proposal.conversationId] = proposal;
  delete d.committed[proposal.conversationId]; // a new proposal supersedes any just-saved idempotency marker
  save(d);
  return proposal;
}

function getPending(conversationId) {
  const d = load();
  const p = d.pending[conversationId || '_'];
  if (!p) return null;
  if (Date.parse(p.expiresAt) < Date.now()) { delete d.pending[conversationId || '_']; save(d); return null; }
  return p;
}

// Record a committed result (so a repeated "yes" is idempotent) and clear pending.
function markCommitted(conversationId, summary, result) {
  const d = load();
  delete d.pending[conversationId || '_'];
  d.committed[conversationId || '_'] = { at: new Date().toISOString(), summary: summary, result: result };
  save(d);
}
function recentlyCommitted(conversationId) {
  const d = load();
  const c = d.committed[conversationId || '_'];
  if (!c) return null;
  if (Date.now() - Date.parse(c.at) > KEEP_COMMITTED_MS) return null;
  return c;
}
function clear(conversationId) { const d = load(); delete d.pending[conversationId || '_']; delete d.committed[conversationId || '_']; save(d); }

module.exports = { put: put, getPending: getPending, markCommitted: markCommitted, recentlyCommitted: recentlyCommitted, clear: clear };
