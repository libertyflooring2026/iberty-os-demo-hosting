'use strict';
/**
 * Append-only audit of every write Liberty AI performs. Captures who, what, and
 * before/after values — enough to review changes and to support "undo" later.
 */
const fs = require('fs');
const path = require('path');
const config = require('../../config');
const logger = require('../../logger');

const FILE = path.join(path.dirname(config.ai.dataDir), 'ai_writes.jsonl');

function record(entry) {
  const row = {
    at: new Date().toISOString(),
    source: 'Liberty AI',
    user: (entry && entry.user) || null,
    action: (entry && entry.action) || null,
    entityType: (entry && entry.entityType) || null,
    entityId: (entry && entry.entityId) || null,
    proposalId: (entry && entry.proposalId) || null,
    inputType: (entry && entry.inputType) || null,
    before: (entry && entry.before) || null,
    after: (entry && entry.after) || null,
  };
  try { fs.appendFileSync(FILE, JSON.stringify(row) + '\n'); }
  catch (e) { logger.warn('audit append failed', { msg: e && e.message }); }
  return row;
}

function recent(limit) {
  try {
    const lines = fs.readFileSync(FILE, 'utf8').split(/\n/).filter(Boolean);
    return lines.slice(-(limit || 100)).map(function (l) { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean).reverse();
  } catch (e) { return []; }
}

module.exports = { record: record, recent: recent };
