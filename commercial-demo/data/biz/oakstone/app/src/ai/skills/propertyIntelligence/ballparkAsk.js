'use strict';
/**
 * "Give me a ballpark for carpet in the bedrooms" / "carpet on the stairs and upstairs" / "refinish all downstairs
 * hardwoods": turns what the salesperson typed or said into WHICH rooms of a client's estimate get WHICH flooring.
 *
 * Input: the sentence + the estimate's rooms (key, name, type, level, floor there now, size). Output: checked
 * operations the app applies to its own room list; the app then prices them with Oak & Stone's price book. The AI never
 * produces a price and never sees one. One Claude call, no web access. Code checks every key and flooring type.
 * Never throws.
 */
const config = require('../../../config');
const provider = require('../../aiProvider');
const logger = require('../../../logger');

const FLOORS = ['carpet', 'lvt', 'lvt_tile', 'laminate', 'pre_wood', 'eng_wood', 'site_wood', 'refinish', 'tile'];
const STAIR_FLOORS = ['carpet', 'lvt', 'laminate'];
const LEVELS = ['Main', 'Upper', 'Lower'];

function str(s, n) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n || 200); }

const SYSTEM = [
  'You turn a flooring salesperson\'s request into a room selection for a ballpark estimate on ONE home.',
  'You are given the home\'s rooms (each with a key, name, type, level and the floor there now) and the request.',
  '',
  'FLOORING WORDS -> codes: carpet = carpet; LVP / vinyl plank / luxury vinyl = lvt; LVT / vinyl tile = lvt_tile;',
  'laminate = laminate; hardwood / wood = pre_wood (prefinished) unless they say engineered (eng_wood) or site-finished /',
  'sand-and-finish new wood (site_wood); refinish / sand and refinish / redo the hardwoods = refinish; tile = tile.',
  '',
  'ROOM WORDS:',
  '- "bedrooms" = every Bedroom and Master bedroom, plus their closets (closets get the same floor as the bedroom).',
  '- "upstairs" / "second floor" = level Upper. "downstairs" / "main floor" / "first floor" = level Main (a basement is',
  '  level Lower: only include it when they say basement, or say downstairs in a home whose main floor is not involved).',
  '- "living areas" = living, family, dining, entry, hallways, office. "whole house" / "everywhere" = every room.',
  '- "the hardwoods" / "the wood floors" = rooms whose floor there now is hardwood.',
  '- Carpet never goes in a Kitchen, Bathroom or Laundry room unless the request names that room. "Carpet upstairs"',
  '  means the upstairs rooms that take carpet (bedrooms, closets, bonus room, hallway, office), not the baths.',
  '- Refinish only applies to rooms whose floor there now is hardwood. If they ask to refinish a room with no hardwood',
  '  listed, leave it out and say so in assumptions.',
  '- "stairs" / "steps" = the staircase (stairs.include = true, with its flooring). Stairs can be carpet, lvt or laminate.',
  '',
  'MODE: "only" when they ask for a ballpark of something specific (the usual case: the answer is exactly these rooms);',
  '"add" when they say also / add / plus / and the (on top of what is already selected); "change" when they only change',
  'the flooring of rooms already selected.',
  '',
  'When a room\'s level or floor is a guess (marked "guess"), it is fine to use it, but say so in assumptions in a few',
  'words. If the request cannot be matched to any room, set understood=false and ask one short question.',
  'Never give prices. Finish by calling select_rooms exactly once.',
].join('\n');

const TOOL = {
  name: 'select_rooms',
  description: 'The rooms (and stairs) the request is about, with their new flooring.',
  input_schema: {
    type: 'object',
    properties: {
      understood: { type: 'boolean' },
      title: { type: 'string', description: 'The request in a few words, e.g. "Carpet in the bedrooms".' },
      mode: { type: 'string', enum: ['only', 'add', 'change'] },
      rooms: { type: 'array', items: { type: 'object', properties: { key: { type: 'string' }, flooring: { type: 'string', enum: FLOORS } }, required: ['key', 'flooring'] } },
      stairs: { type: 'object', properties: { include: { type: 'boolean' }, flooring: { type: 'string', enum: STAIR_FLOORS } }, description: 'Only when the request mentions stairs, or mode is "only" (then include=false unless asked).' },
      assumptions: { type: 'array', items: { type: 'string' }, description: 'Up to 3 short notes on guesses made.' },
      question: { type: 'string', description: 'Only when understood=false: one short question.' },
    },
    required: ['understood', 'title', 'mode', 'rooms'],
  },
};

function roomLine(r) {
  return '  - key=' + str(r.k, 20) + ' | ' + str(r.name, 50) + ' | type: ' + (str(r.type, 30) || 'other') + ' | level: ' + (str(r.level, 10) || 'unknown') + (r.levelGuess ? ' (guess)' : '')
    + ' | floor now: ' + (str(r.ex, 20) || 'unknown') + (r.exGuess ? ' (guess)' : '') + (r.sf ? ' | ' + Math.round(r.sf) + ' sq ft' : '');
}

async function interpret(req) {
  req = req || {};
  const text = str(req.text, 300);
  if (!text) return { ok: false, error: 'bad_request', message: 'Say or type what to ballpark, e.g. "carpet in the bedrooms".' };
  const rooms = (Array.isArray(req.rooms) ? req.rooms : []).slice(0, 80).filter(function (r) { return r && r.k; });
  if (!rooms.length) return { ok: false, error: 'bad_request', message: 'This estimate has no rooms yet.' };
  if (!provider.usingLive()) return { ok: false, error: 'ai_unavailable', message: 'Asking for a ballpark needs the live AI connection, which is not configured.' };
  const st = req.stairs || {};
  const user = ['REQUEST: "' + text + '"', '', 'HOME: ' + (str(req.home && req.home.stories, 20) ? str(req.home.stories, 20) + ' stories' : 'stories unknown'), '', 'ROOMS:']
    .concat(rooms.map(roomLine))
    .concat(['', 'STAIRS: ' + (st.steps ? st.steps + ' steps' : 'none known') + (st.on ? ' (selected, ' + str(st.ft, 20) + ')' : ''), '', 'Call select_rooms now.']).join('\n');
  const messages = [{ role: 'user', content: user }];
  const find = function (r) { return ((r && r.content) || []).filter(function (b) { return b.type === 'tool_use' && b.name === TOOL.name; })[0]; };
  let x = null;
  try {
    const call = function () { return provider.callMessages({ system: SYSTEM, tools: [TOOL], messages: messages, model: process.env.AI_BALLPARK_MODEL || config.ai.model, maxTokens: 3000, timeoutMs: 40000, retry: true }); };
    let resp = await call(), tu = find(resp);
    if (!tu && resp && resp.content && resp.content.length && resp.stop_reason !== 'refusal') {
      messages.push({ role: 'assistant', content: resp.content });
      messages.push({ role: 'user', content: 'Call select_rooms now. Do not reply in text.' });
      resp = await call(); tu = find(resp);
    }
    x = tu ? tu.input : null;
  } catch (e) {
    logger.warn('ballpark ask failed', { status: e && e.status, reason: (e && (e.friendly || e.message)) || String(e) });
    return { ok: false, error: 'ask_failed', message: (e && (e.status === 429 || e.status === 529)) ? 'The AI service is busy right now. Try again in a minute.' : 'That could not be worked out just now. Try again.' };
  }
  if (!x) return { ok: false, error: 'ask_incomplete', message: 'That could not be worked out. Try saying it another way.' };
  // ---- checks in code ----
  const known = {}; rooms.forEach(function (r) { known[r.k] = r; });
  const seen = {}, picks = [], notes = [];
  (Array.isArray(x.rooms) ? x.rooms : []).forEach(function (p) {
    const k = str(p && p.key, 20), f = str(p && p.flooring, 20);
    if (!known[k] || seen[k] || FLOORS.indexOf(f) < 0) return;
    if (f === 'refinish' && known[k].ex && known[k].ex !== 'hardwood' && !known[k].exGuess) { notes.push(str(known[k].name, 50) + ' has no hardwood listed — left out of the refinish'); return; }
    seen[k] = 1; picks.push({ k: k, ft: f });
  });
  let stairs = null;
  if (x.stairs && typeof x.stairs === 'object' && typeof x.stairs.include === 'boolean') stairs = { on: !!x.stairs.include, ft: STAIR_FLOORS.indexOf(x.stairs.flooring) >= 0 ? x.stairs.flooring : 'carpet' };
  const mode = ['only', 'add', 'change'].indexOf(x.mode) >= 0 ? x.mode : 'only';
  if (mode === 'only' && !stairs) stairs = { on: false, ft: st.ft || 'carpet' };
  const understood = x.understood !== false && (picks.length > 0 || (stairs && stairs.on));
  return {
    ok: true, understood: understood, title: str(x.title, 80) || text, mode: mode, rooms: picks, stairs: stairs,
    assumptions: (Array.isArray(x.assumptions) ? x.assumptions : []).map(function (a) { return str(a, 140); }).filter(Boolean).slice(0, 3).concat(notes).slice(0, 4),
    question: understood ? '' : (str(x.question, 200) || 'Which rooms do you mean?'),
  };
}

module.exports = { interpret: interpret, FLOORS: FLOORS, LEVELS: LEVELS, _roomLine: roomLine };
