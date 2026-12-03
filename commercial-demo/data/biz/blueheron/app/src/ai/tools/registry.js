'use strict';
/**
 * Liberty AI Tool Registry — the single place every module exposes READ-ONLY
 * data tools to Claude. New modules register here without touching the chat loop.
 *
 * A tool definition:
 *   { name, description, input_schema, source, roles?, handler(input, ctx) -> { content, citations? } }
 *
 * Claude only ever sees name/description/input_schema. It never gets database
 * access — it asks for a named tool, the backend validates + queries + does the
 * math deterministically, and returns structured results.
 */
const logger = require('../../logger');

const TOOLS = {};

function register(defs) {
  (defs || []).forEach(function (d) {
    if (!d || !d.name || typeof d.handler !== 'function') return;
    TOOLS[d.name] = d;
  });
}

function has(name) { return !!TOOLS[name]; }
function list() { return Object.keys(TOOLS).map(function (n) { return TOOLS[n]; }); }

// Role gating (future-ready): a tool with `roles` is only offered to those roles.
// No roles, or no ctx.role, means available to everyone (current behavior).
function allowedFor(def, ctx) {
  if (!def.roles || !def.roles.length) return true;
  if (!ctx || !ctx.role) return true;
  return def.roles.indexOf(String(ctx.role).toLowerCase()) >= 0;
}

// The array Claude receives (Anthropic tool schema).
function anthropicTools(ctx) {
  return list().filter(function (d) { return allowedFor(d, ctx); })
    .map(function (d) { return { name: d.name, description: d.description, input_schema: d.input_schema }; });
}

// Run one tool. Always resolves (never throws) so one bad tool can't crash a turn.
async function exec(name, input, ctx) {
  const def = TOOLS[name];
  if (!def) return { source: 'none', isError: true, content: { error: 'unknown_tool', message: 'No such tool: ' + name } };
  if (!allowedFor(def, ctx)) return { source: def.source, isError: true, content: { error: 'not_permitted', message: 'Not available for this role.' } };
  try {
    const r = await def.handler(input || {}, ctx || {});
    const content = (r && r.content !== undefined) ? r.content : r;
    return { source: def.source, isError: !!(r && r.isError), content: content, citations: (r && r.citations) || null };
  } catch (e) {
    logger.warn('tool error', { tool: name, msg: e && (e.friendly || e.message) });
    return { source: def.source, isError: true, content: { error: 'tool_failed', message: (e && (e.friendly || e.message)) || 'Tool failed.' } };
  }
}

module.exports = { register: register, has: has, list: list, anthropicTools: anthropicTools, exec: exec };
