'use strict';
/**
 * Audit log for the Financial Command Center: every sign-in, failed sign-in, upload, download, export,
 * approval, correction and reversal. Entries are hash-chained (each entry's hash covers the previous
 * hash), so a deleted or edited entry breaks the chain and verify() reports where.
 *
 * Details may contain amounts and before/after values (this log lives in the private finance database,
 * readable only by Marcus). They must NEVER contain passphrases, codes, keys or tokens.
 */
const crypto = require('crypto');
const db = require('./db');

const FORBIDDEN = /(pass(word|phrase)?|secret|token|code|key|pin)$/i;

function scrub(v) {
  if (v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(scrub);
  const out = {};
  Object.keys(v).forEach(function (k) { out[k] = FORBIDDEN.test(k) && !/^(status|kind)$/i.test(k) ? '[not recorded]' : scrub(v[k]); });
  return out;
}

function hashOf(prev, e) {
  return crypto.createHash('sha256').update(prev + '|' + [e.at, e.actor, e.action, e.entity || '', e.entity_id || '', e.details || ''].join('|')).digest('hex');
}

function record(actor, action, entity, entityId, details) {
  return db.tx(function (d) {
    const last = d.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get();
    const e = { at: db.nowISO(), actor: String(actor || 'system'), action: String(action), entity: entity || null, entity_id: entityId || null,
      details: details == null ? null : JSON.stringify(scrub(details)) };
    const prev = last ? last.hash : 'genesis';
    const h = hashOf(prev, e);
    d.prepare('INSERT INTO audit_log (at, actor, action, entity, entity_id, details, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(e.at, e.actor, e.action, e.entity, e.entity_id, e.details, prev, h);
    return h;
  });
}

function list(limit, beforeId) {
  const rows = beforeId
    ? db.all('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?', [beforeId, Math.min(limit || 100, 500)])
    : db.all('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?', [Math.min(limit || 100, 500)]);
  return rows.map(function (r) { return { id: r.id, at: r.at, actor: r.actor, action: r.action, entity: r.entity, entityId: r.entity_id, details: r.details ? JSON.parse(r.details) : null }; });
}

/** Walk the whole chain. { ok, entries, brokenAt } */
function verify() {
  let prev = 'genesis', n = 0;
  const rows = db.all('SELECT * FROM audit_log ORDER BY id ASC');
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.prev_hash !== prev || hashOf(prev, r) !== r.hash) return { ok: false, entries: rows.length, brokenAt: r.id };
    prev = r.hash; n++;
  }
  return { ok: true, entries: n, brokenAt: null };
}

module.exports = { record: record, list: list, verify: verify, scrub: scrub };
