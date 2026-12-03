'use strict';
/**
 * Liberty AI Skills — the plug-in point for capabilities that go BEYOND Oak & Stone's
 * own data (the web, licensed data providers, mapping…).
 *
 * A SKILL is one folder under src/ai/skills/ that exports:
 *   {
 *     id, name, description,
 *     tools: [ ...same tool shape as src/ai/tools (name, description, input_schema, source, handler) ],
 *     promptGuidance(ctx) -> [ 'line', ... ]   // how Liberty AI should use this skill
 *     status() -> { ready: bool, notes: [..] } // for Diagnostics; never includes secrets
 *   }
 *
 * To add a skill (Property Intelligence, Manufacturer Intelligence, …):
 *   1. create src/ai/skills/<yourSkill>/index.js exporting the shape above
 *   2. add its folder name to SKILL_MODULES below
 * Nothing else changes — the chat loop, the prompt and Diagnostics pick it up.
 *
 * Shared building blocks every skill can use:
 *   ../research/webResearch   look something up on the public web, with sources
 *   ../research/intelStore    cache what was found, with a "last checked" time
 *   ../../serviceArea/serviceArea   Oak & Stone's service area definition
 *
 * Skills are READ-ONLY. If a skill finds something that could improve a Oak & Stone
 * record it may SUGGEST it; the actual change goes through the existing
 * propose → user approves → commit flow in tools/writeTools.js.
 */
const logger = require('../../logger');

const SKILL_MODULES = [
  './realtorIntelligence',
  './productIntelligence',
  './propertyIntelligence',
];

let loaded = null;
function all() {
  if (loaded) return loaded;
  loaded = [];
  SKILL_MODULES.forEach(function (m) {
    try {
      const s = require(m);
      if (!s || !s.id || !Array.isArray(s.tools)) throw new Error('skill must export { id, tools }');
      loaded.push(s);
    } catch (e) { logger.warn('skill failed to load', { module: m, msg: e && e.message }); }
  });
  return loaded;
}

/** Register every skill's tools with the Liberty AI tool registry. */
function registerAll(registry) {
  all().forEach(function (s) {
    registry.register(s.tools.map(function (t) { return Object.assign({ skill: s.id }, t); }));
  });
}

/** Extra system-prompt lines contributed by the skills. */
function promptGuidance(ctx) {
  const out = [];
  all().forEach(function (s) {
    try {
      const lines = (typeof s.promptGuidance === 'function') ? s.promptGuidance(ctx || {}) : [];
      if (lines && lines.length) { out.push('', 'SKILL — ' + String(s.name || s.id).toUpperCase() + ':'); lines.forEach(function (l) { out.push(l); }); }
    } catch (e) { logger.warn('skill prompt guidance failed', { skill: s.id, msg: e && e.message }); }
  });
  return out;
}

/** Diagnostics summary (no secrets). */
function status() {
  return all().map(function (s) {
    let st = { ready: true, notes: [] };
    try { if (typeof s.status === 'function') st = s.status() || st; } catch (e) { st = { ready: false, notes: ['status check failed'] }; }
    return { id: s.id, name: s.name || s.id, description: s.description || '', tools: s.tools.map(function (t) { return t.name; }), ready: !!st.ready, notes: st.notes || [] };
  });
}

module.exports = { all: all, registerAll: registerAll, promptGuidance: promptGuidance, status: status };
