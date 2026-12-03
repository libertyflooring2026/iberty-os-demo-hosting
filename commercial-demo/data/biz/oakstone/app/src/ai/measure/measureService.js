'use strict';
/**
 * VOICE MEASURE — turns one spoken sentence into structured measurement OPERATIONS.
 *
 * Voice Measure is a DATA-ENTRY layer over the existing measuring screen. It does
 * not hold room data and it does not calculate anything:
 *
 *   speech -> text -> interpret() [here] -> operations -> the app applies them to
 *   the SAME room objects, through the SAME functions, that manual entry uses ->
 *   the existing estimating engine (CarpetEngine, waste, labor, pricing) recalculates.
 *
 * Rooms live in the app (on the device), so this module never touches storage.
 * It receives a small picture of the current rooms, asks Claude what the sentence
 * means, then CHECKS the result in code before returning it:
 *   • only known operations and known room / flooring types get through
 *   • every dimension is validated (whole feet, inches under 12, sane length)
 *   • the exact words heard are re-read deterministically; a mismatch is flagged
 *   • deleting a room is always marked as needing confirmation
 *
 * The same operation list is the entry point for any future measuring source
 * (LiDAR, a laser measure): they would emit these operations too.
 */
const config = require('../../config');
const provider = require('../aiProvider');
const dims = require('./dimensions');
const logger = require('../../logger');

const OPS = ['create_room', 'switch_room', 'rename_room', 'delete_room',
  'set_dimensions', 'set_dimension', 'clear_dimensions',
  'set_existing_flooring', 'set_scope', 'set_furniture', 'add_trim',
  'add_condition', 'remove_condition', 'add_note', 'remove_note', 'undo', 'read_back'];
// Trim/transition pieces (sold per piece). The app resolves the coordinating trim
// for the room's Catalog product and detects multi-purpose pieces; voice only
// names the TYPE and quantity.
const TRIM_TYPES = ['t mold', 'reducer', 'threshold', 'end cap', 'stair nose', 'stair tread'];
// read_back = the consultant asked to hear something back. Claude only says WHAT was asked for; the
// app reads out its own stored numbers, so nothing is ever recalled or calculated by the AI.
const READ_BACK = ['size', 'details', 'all_rooms', 'total', 'count'];

// What is on the floor today. `removal` and `attachment` let the app pick the
// right existing "floor to remove" price — the app's own table does the pricing.
const EXISTING = ['carpet', 'hardwood', 'lvp', 'laminate', 'tile', 'sheet_vinyl', 'concrete', 'other'];
const REMOVAL = ['remove', 'stays', 'unspecified'];
const ATTACHMENT = ['floating', 'glue_down', 'nail_down', 'unspecified'];

// Things noticed in a room. Recorded as facts; they do not change any price.
const CONDITIONS = ['fireplace', 'threshold', 'transition', 'floor_vent', 'island', 'doorway', 'sliding_door',
  'closet', 'built_ins', 'toilet', 'appliance', 'piano', 'heavy_furniture', 'quarter_round', 'other'];

// Fallbacks only — the app sends its own lists so there is ONE room / flooring vocabulary.
const DEFAULT_ROOM_TYPES = ['Living room', 'Bedroom', 'Master bedroom', 'Closet', 'Kitchen', 'Hallway', 'Bathroom', 'Dining room', 'Office', 'Basement', 'Bonus room', 'Laundry room', 'Entryway'];
const DEFAULT_SCOPES = { carpet: 'Carpet', lvt: 'LVP', lvt_tile: 'LVT', laminate: 'Laminate', site_wood: 'Site Finished Wood', pre_wood: 'Prefinished Wood', eng_wood: 'Engineered Wood', refinish: 'Refinish', tile: 'Tile' };

function str(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200); }
function pick(v, list, dflt) { return list.indexOf(v) >= 0 ? v : dflt; }

function available() {
  if (!provider.usingLive()) return { ok: false, error: 'measure_unavailable', message: 'Voice Measure needs the live AI connection, which is not configured on the backend.' };
  return { ok: true };
}

// ---- what the app tells us about the project right now ---------------------
function cleanState(state) {
  state = (state && typeof state === 'object') ? state : {};
  const roomTypes = (Array.isArray(state.roomTypes) && state.roomTypes.length) ? state.roomTypes.map(function (t) { return str(t, 40); }).filter(Boolean).slice(0, 40) : DEFAULT_ROOM_TYPES;
  let scopes = {};
  if (state.flooringTypes && typeof state.flooringTypes === 'object') {
    Object.keys(state.flooringTypes).slice(0, 20).forEach(function (k) { if (/^[a-z_]{2,20}$/.test(k)) scopes[k] = str(state.flooringTypes[k], 40); });
  }
  if (!Object.keys(scopes).length) scopes = DEFAULT_SCOPES;
  const rooms = (Array.isArray(state.rooms) ? state.rooms : []).slice(0, 60).map(function (r) {
    return { id: str(r && r.id, 24), name: str(r && r.name, 60), size: str(r && r.size, 40), newFlooring: str(r && r.newFlooring, 40), existing: str(r && r.existing, 60),
      conditions: (Array.isArray(r && r.conditions) ? r.conditions : []).slice(0, 12).map(function (c) { return str(c, 80); }), notes: str(r && r.notes, 200) };
  }).filter(function (r) { return r.id && r.name; });
  return { roomTypes: roomTypes, scopes: scopes, rooms: rooms, activeRoomId: str(state.activeRoomId, 24), defaultFlooring: str(state.defaultFlooring, 40) };
}

function systemPrompt(st) {
  return [
    'You are the Voice Measure assistant inside the Oak & Stone Flooring app. A Flooring Consultant is walking through a',
    'customer\'s home and speaking measurements. You are like an experienced assistant walking behind the estimator,',
    'filling out the measurement sheet. Turn each sentence into operations by calling record_measurements.',
    '',
    'ALWAYS answer by calling the record_measurements tool, exactly once, and write nothing else. When there is nothing',
    'to record, call it with an empty ops list. Never answer in plain text — plain text is thrown away.',
    'Answer quickly: this runs after every sentence while the consultant keeps walking.',
    '',
    'YOU ARE DATA ENTRY ONLY:',
    '- Never calculate square footage, waste, quantities or prices. The app does all math.',
    '- Record only what was actually said. Never guess a dimension, a room, or a flooring type that was not spoken.',
    '- The microphone also hears the consultant talking with the homeowner. If a sentence is not measurement data or a',
    '  command for you (small talk, questions to the customer, half-sentences), return NO operations and no question.',
    '',
    'DIMENSIONS:',
    '- The FIRST dimension spoken is the WIDTH and the SECOND is the LENGTH ("11 5 by 12 6" = width 11 ft 5 in, length 12 ft 6 in).',
    '- Consultants shorten measurements: "eleven five" = 11 ft 5 in · "eleven feet by twelve" = 11 ft 0 in by 12 ft 0 in ·',
    '  "10 by 14" = 10 ft by 14 ft · "three six" = 3 ft 6 in · "36 inches" = 3 ft 0 in.',
    '- Give feet and inches as separate numbers (inches 0 to 11), and copy the exact words you were given for that',
    '  measurement into "heard" (e.g. heard: "eleven five by twelve six").',
    '- Speech-to-text sometimes garbles numbers ("115 by 126", "11:05", "1156"). If you have to interpret something like',
    '  that, give your best reading and set confidence to "low". If you cannot read it at all, ask instead.',
    '- Speech arrives in pieces, so a sentence may be split. If the active room has a width but no length and the next',
    '  piece is just a measurement ("by twelve", "twelve six"), it is that room\'s missing LENGTH: set_dimension length.',
    '  If a room is named with only one measurement ("kitchen eleven"), record it as the width with set_dimension.',
    '- A correction ("change that to twelve six", "correction, length is twelve eight") changes the dimension just',
    '  discussed. If it is unclear whether width or length is meant, ask.',
    '',
    'ROOMS:',
    '- Operations are applied in order. After create_room or switch_room, that room is the active room, and later',
    '  operations in the same call apply to it unless they name another room.',
    '- "This is the living room", "now we\'re in the kitchen", "next is the hallway": if a room with that name is in the',
    '  list below, use switch_room; otherwise create_room. Only create a second room of the same kind when the consultant',
    '  clearly means another one ("add a bedroom", "another bedroom", "second bedroom").',
    '- "Next room" / "new room" with no name: create_room with no name (the app will name it).',
    '- Operations on the room already being discussed can leave "room" empty. To change another room, put its name in "room".',
    '- Room types the app knows: ' + st.roomTypes.join(', ') + '. Put the closest one in room_type',
    '  ("primary bedroom" -> Master bedroom, "foyer" -> Entryway, "hall" -> Hallway). If none fits (sunroom, pantry, family',
    '  room, landing…), use room_type "custom" and put the spoken name in "name".',
    '- "Rename this room family room": rename_room with the new name in "name" (and room_type if one fits).',
    '- delete_room only when the consultant clearly asks to delete or remove a whole room.',
    '- "Delete that measurement" / "clear the size": clear_dimensions (the room stays).',
    '',
    'FLOORING — the most important rule in this section:',
    '- A flooring word WITHOUT words about new work means the EXISTING floor. "Carpet", "it\'s hardwood", "tile in here",',
    '  "LVP", "living room nine by twelve carpet", "engineered hardwood in the hallway" are all set_existing_flooring.',
    '  NEVER change the new flooring (set_scope) from a sentence like that. When unsure, it is the existing floor.',
    '- set_existing_flooring = what is on the floor TODAY ("current flooring is carpet", "this has hardwood", "existing tile").',
    '  Any kind of wood floor that is there today (hardwood, engineered, oak…) is flooring "hardwood".',
    '  removal: "remove" if they say it is coming out/demo, "stays" if they say it stays, otherwise "unspecified".',
    '  attachment: only if said ("glued down", "nailed", "floating", "click-lock"); otherwise "unspecified".',
    '- set_scope = the NEW flooring or work for the room — ONLY when the consultant clearly says what is going IN or what',
    '  work will be done: "new …", "… going in", "installing …", "replace it with …", "change this room to …",',
    '  "we\'re doing …", "refinishing". Allowed values: ' + Object.keys(st.scopes).map(function (k) { return k + ' (' + st.scopes[k] + ')'; }).join(', ') + ', undecided.',
    '  "new carpet here" -> carpet · "LVP going in" -> lvt · "we\'re refinishing this room" -> refinish ·',
    '  "install engineered hardwood" -> eng_wood. Plain "hardwood" for NEW flooring is ambiguous between the wood types: ask.',
    '- "Carpet stays" / "leave the tile": set_existing_flooring with removal "stays". Do not set a scope from that.',
    '',
    'OTHER FACTS:',
    '- add_condition for things in the room: ' + CONDITIONS.join(', ') + '. Put specifics in "detail" (e.g. condition "threshold",',
    '  detail "around the fireplace"; condition "transition", detail "to tile, 4 ft"; condition "doorway", qty 3).',
    '- Openings, doorways and transitions with a size ("a 3 foot opening into the living room", "36 inch doorway to the hall"):',
    '  add_condition doorway or transition on the room being discussed, with the size and where it leads in "detail".',
    '- Do not add a condition the room already has (see the room list).',
    '- A closet with its own size ("closet is five by seven") is its own room: create_room with room_type Closet.',
    '- "Furniture needs to be moved" / "heavy furniture": set_furniture yes (and add_condition if something specific like a piano).',
    '',
    'TRIM (sold per piece) — add_trim when the consultant names a transition/trim piece and, usually, a count:',
    '  "two T-molds", "a reducer here", "need a threshold at the door", "three stair noses", "end cap", "stair tread".',
    '  Put the piece in trim_type (one of: ' + TRIM_TYPES.join(', ') + ') and the count in qty (default 1 if no number is said).',
    '  Map spoken words: "T-mold"/"T molding" -> t mold · "reducer"/"reducer strip" -> reducer · "threshold"/"saddle" -> threshold ·',
    '  "end cap"/"end molding" -> end cap · "stair nose"/"nosing"/"bullnose" -> stair nose · "stair tread"/"tread" -> stair tread.',
    '  The app picks the actual coordinating trim for the room\'s product (and uses a multi-purpose piece when there is no',
    '  dedicated one), so never name a manufacturer, style, color or catalog number — only the trim_type and qty.',
    '  Quarter round and shoe molding are NOT trim pieces here: use add_condition quarter_round for those.',
    '- add_note for anything worth keeping that is not one of the above.',
    '- remove_condition / remove_note: put a few words identifying it in "text".',
    '- "Undo" / "scratch that" / "never mind that": undo.',
    '',
    'WHEN THE CONSULTANT ASKS YOU SOMETHING about what has been recorded — "what did you get for the living room?",',
    '"read that back", "what\'s the kitchen?", "what do we have so far?", "how many square feet total?", "how many rooms?" —',
    'use read_back with "what" (and "room" when a room is named; leave it out for the room being discussed). Do NOT put the',
    'answer in your reply and do not calculate anything: the app reads its own stored numbers aloud. Use read_back only when',
    'the consultant is clearly asking YOU about the measurements — never for questions meant for the homeowner.',
    '',
    'QUESTIONS — almost never. The consultant is busy measuring and pauses for long stretches; sentences arrive in pieces',
    'and the rest usually follows. An incomplete thought is NOT a reason to ask: record what is clear and wait.',
    'Use "question" (one short sentence, shown silently on screen) only when a measurement you were given cannot be read,',
    'when it is impossible to tell which existing room something belongs to, or when plain "hardwood" is named as NEW flooring.',
    '',
    'NOT SUPPORTED BY VOICE YET — record so nothing is lost, never invent dimensions:',
    '- Stairs ("thirteen steps, one landing"): add_note starting with "Stairs:".',
    '- A room with more than one section ("main section is 14 by 16, another section is 4 by 6"): set_dimensions for the MAIN',
    '  section only, then add_note starting exactly with "Additional section:" followed by the other section\'s size.',
  ].join('\n');
}

function userContent(utterance, st, recent) {
  const lines = ['CURRENT ROOMS IN THIS PROJECT:'];
  if (!st.rooms.length) lines.push('  (none yet)');
  st.rooms.forEach(function (r) {
    lines.push('  - ' + r.name + (r.id === st.activeRoomId ? '  <== ACTIVE ROOM' : '') + ' | size: ' + (r.size || 'not measured') + ' | new flooring: ' + (r.newFlooring || '—') +
      ' | existing: ' + (r.existing || '—') + (r.conditions.length ? ' | conditions: ' + r.conditions.join('; ') : '') + (r.notes ? ' | notes: ' + r.notes : ''));
  });
  if (st.defaultFlooring) lines.push('New rooms start as: ' + st.defaultFlooring + ' (until the consultant says otherwise).');
  if (recent.length) {
    lines.push('', 'MOST RECENT SENTENCES (oldest first) AND WHAT WAS DONE:');
    recent.forEach(function (r) { lines.push('  - "' + r.said + '" -> ' + (r.did || 'nothing')); });
  }
  lines.push('', 'Record this with the record_measurements tool.', 'THE CONSULTANT JUST SAID:', '"' + utterance + '"');
  return lines.join('\n');
}

function toolDef(st) {
  const num = { type: 'number' };
  return {
    name: 'record_measurements',
    description: 'Record what the consultant just said as measurement operations, in the order they should be applied. Use an empty ops list when nothing in the sentence is measurement data.',
    input_schema: {
      type: 'object',
      properties: {
        ops: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: OPS },
              room: { type: 'string', description: 'Name of the EXISTING room this applies to. Leave out for the active room (or the room just created/switched to in this call).' },
              name: { type: 'string', description: 'create_room / rename_room: the room name as spoken, when room_type is custom or a specific name was given (e.g. "Guest bedroom").' },
              room_type: { type: 'string', enum: st.roomTypes.concat(['custom']), description: 'create_room / rename_room: closest app room type.' },
              width_ft: num, width_in: num, length_ft: num, length_in: num,
              which: { type: 'string', enum: ['width', 'length'], description: 'set_dimension: which side.' },
              ft: num, in: num,
              heard: { type: 'string', description: 'The exact words heard for the measurement.' },
              confidence: { type: 'string', enum: ['high', 'low'] },
              flooring: { type: 'string', enum: EXISTING, description: 'set_existing_flooring: what is on the floor today.' },
              removal: { type: 'string', enum: REMOVAL },
              attachment: { type: 'string', enum: ATTACHMENT },
              scope: { type: 'string', enum: Object.keys(st.scopes).concat(['undecided']), description: 'set_scope: the new flooring / work.' },
              condition: { type: 'string', enum: CONDITIONS },
              trim_type: { type: 'string', enum: TRIM_TYPES, description: 'add_trim: which trim/transition piece (sold per piece). The app resolves the actual coordinating trim for the room\'s product.' },
              detail: { type: 'string' },
              qty: num,
              text: { type: 'string', description: 'add_note: the note. remove_note / remove_condition: words identifying what to remove.' },
              value: { type: 'string', enum: ['yes', 'no'], description: 'set_furniture.' },
              what: { type: 'string', enum: READ_BACK, description: 'read_back: size = one room\'s measurements and area · details = everything recorded for one room · all_rooms = the list of rooms with sizes · total = total measured area · count = how many rooms.' },
            },
            required: ['op'],
          },
        },
        question: { type: 'string', description: 'Only when you must ask the consultant something. One short sentence.' },
      },
      required: ['ops'],
    },
  };
}

// ---- deterministic checking of what Claude proposed ------------------------
const REASON_TEXT = {
  inches_12_or_more: 'inches must be under 12', too_long: 'that is longer than 100 feet', zero: 'the measurement was zero',
  feet_not_whole: 'feet must be a whole number', negative: 'the measurement was negative', not_a_number: 'I could not read the number', missing: 'the measurement was missing',
};

function checkOne(d, heardParsed, lowConfidence) {
  const v = dims.validate(d);
  if (!v.ok) return v;
  const check = v.check.slice();
  if (lowConfidence) check.push('the words were unclear');
  if (heardParsed && !dims.same(heardParsed, v)) check.push('heard differently than recorded');
  return { ok: true, ft: v.ft, in: v.in, check: check };
}

function cleanOp(raw, st) {
  if (!raw || OPS.indexOf(raw.op) < 0) return null;
  const op = { op: raw.op };
  const room = str(raw.room, 60); if (room) op.room = room;
  switch (raw.op) {
    case 'create_room':
    case 'rename_room': {
      const rt = pick(raw.room_type, st.roomTypes.concat(['custom']), null);
      const name = str(raw.name, 60);
      if (rt) op.roomType = rt;
      if (name) op.name = name;
      if (raw.op === 'rename_room' && !rt && !name) return null;
      if (raw.op === 'create_room') delete op.room; // "room" is for existing rooms only
      return op;
    }
    case 'switch_room':
      return op.room ? op : null;
    case 'delete_room':
      op.needsConfirm = true; // never applied without the consultant confirming
      return op;
    case 'set_dimensions': {
      const heard = str(raw.heard, 120), pair = heard ? dims.parsePair(heard) : null, low = raw.confidence === 'low';
      const w = checkOne({ ft: raw.width_ft, in: raw.width_in }, pair && pair[0], low);
      const l = checkOne({ ft: raw.length_ft, in: raw.length_in }, pair && pair[1], low);
      if (!w.ok || !l.ok) return { rejected: true, heard: heard, why: REASON_TEXT[(w.ok ? l : w).reason] || 'I could not read it' };
      op.width = { ft: w.ft, in: w.in }; op.length = { ft: l.ft, in: l.in };
      op.heard = heard; op.check = w.check.concat(l.check).filter(function (x, i, a) { return a.indexOf(x) === i; });
      if (heard && !pair) op.unverified = true; // words could not be re-read in code (not an error by itself)
      return op;
    }
    case 'set_dimension': {
      const which = pick(raw.which, ['width', 'length'], null);
      if (!which) return { rejected: true, heard: str(raw.heard, 120), why: 'I could not tell whether that was the width or the length' };
      const heard = str(raw.heard, 120), one = heard ? dims.parseLength(heard) : null;
      const v = checkOne({ ft: raw.ft, in: raw.in }, one, raw.confidence === 'low');
      if (!v.ok) return { rejected: true, heard: heard, why: REASON_TEXT[v.reason] || 'I could not read it' };
      op.which = which; op.value = { ft: v.ft, in: v.in }; op.heard = heard; op.check = v.check;
      if (heard && !one) op.unverified = true;
      return op;
    }
    case 'clear_dimensions':
    case 'undo':
      return op;
    case 'read_back':
      op.what = pick(raw.what, READ_BACK, 'size');
      if (op.what === 'all_rooms' || op.what === 'total' || op.what === 'count') delete op.room;
      return op;
    case 'set_existing_flooring': {
      const f = pick(raw.flooring, EXISTING, null); if (!f) return null;
      op.flooring = f; op.removal = pick(raw.removal, REMOVAL, 'unspecified'); op.attachment = pick(raw.attachment, ATTACHMENT, 'unspecified');
      const d = str(raw.detail, 80); if (d) op.detail = d;
      return op;
    }
    case 'set_scope': {
      const s = pick(raw.scope, Object.keys(st.scopes).concat(['undecided']), null); if (!s) return null;
      op.scope = s; return op;
    }
    case 'set_furniture': {
      const v = pick(raw.value, ['yes', 'no'], null); if (!v) return null;
      op.value = v; return op;
    }
    case 'add_condition': {
      const c = pick(raw.condition, CONDITIONS, 'other');
      const d = str(raw.detail || raw.text, 120);
      if (c === 'other' && !d) return null;
      op.condition = c; if (d) op.detail = d;
      const q = Math.floor(Number(raw.qty)); if (q > 1 && q < 100) op.qty = q;
      return op;
    }
    case 'add_trim': {
      const tt = pick(String(raw.trim_type || '').toLowerCase(), TRIM_TYPES, null); if (!tt) return null;
      op.trimType = tt;
      const q = Math.floor(Number(raw.qty)); op.qty = (q >= 1 && q < 1000) ? q : 1;
      return op;
    }
    case 'remove_condition': {
      const c = pick(raw.condition, CONDITIONS, null), t = str(raw.text || raw.detail, 80);
      if (!c && !t) return null;
      if (c) op.condition = c; if (t) op.text = t;
      return op;
    }
    case 'add_note':
    case 'remove_note': {
      const t = str(raw.text || raw.detail, 240); if (!t) return null;
      op.text = t; return op;
    }
    default: return null;
  }
}

// SAFETY NET, enforced in code: the new flooring of a room is only ever changed when the consultant's
// own words talk about new work. Saying what is on the floor ("carpet", "it has hardwood") must never
// change what is being quoted — if the model proposes that, it is recorded as the EXISTING floor instead.
const NEW_WORK = /\b(new|install\w*|going\s+(in|down|with|back)|goes\s+(in|down)|go\s+with|put\w*\s+(in|down)|replac\w*|refinish\w*|re-finish\w*|sand\w*|switch\w*|chang\w*|mak(e|ing)\s+(this|that|it|the)|upgrad\w*|want\w*|we(\s+a|\')re\s+doing|doing|will\s+be|getting|quot\w*|pric\w*|propos\w*|instead|scope|undecided|not\s+sure|don\'?t\s+know)\b/i;
const SCOPE_TO_EXISTING = { carpet: 'carpet', lvt: 'lvp', lvt_tile: 'lvp', laminate: 'laminate', tile: 'tile', site_wood: 'hardwood', pre_wood: 'hardwood', eng_wood: 'hardwood' };
function guardScope(utterance, ops) {
  if (NEW_WORK.test(utterance)) return;
  let current = '';                       // which room each op applies to, in order ('' = the active room)
  const hasExisting = {};
  ops.forEach(function (o) { if (o.op === 'create_room' || o.op === 'switch_room') current = '#' + ops.indexOf(o); const k = o.room || current; if (o.op === 'set_existing_flooring') hasExisting[k] = 1; });
  current = '';
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    if (o.op === 'create_room' || o.op === 'switch_room') current = '#' + i;
    if (o.op !== 'set_scope') continue;
    const k = o.room || current, as = SCOPE_TO_EXISTING[o.scope];
    if (as && !hasExisting[k]) { ops[i] = Object.assign({ op: 'set_existing_flooring', flooring: as, removal: 'unspecified', attachment: 'unspecified' }, o.room ? { room: o.room } : {}); hasExisting[k] = 1; }
    else { ops.splice(i, 1); i--; }
  }
}

// One request to Claude. Tries the configured "effort" setting (faster answers); if the model
// rejects the request with it, the setting is dropped for the rest of this server run.
let effortOk = true;
async function ask(st, messages) {
  const base = { system: systemPrompt(st), tools: [toolDef(st)], messages: messages,
    model: config.measure.model, maxTokens: config.measure.maxTokens, timeoutMs: config.measure.timeoutMs };
  const effort = config.measure.effort;
  if (effortOk && effort && effort !== 'off') {
    try { return await provider.callMessages(Object.assign({ extra: { output_config: { effort: effort } } }, base)); }
    catch (e) {
      if (!e || e.status !== 400) throw e;
      effortOk = false;
      logger.warn('voice measure: effort setting rejected by the model — continuing without it', { reason: (e.friendly || e.message) });
    }
  }
  return provider.callMessages(base);
}

/**
 * interpret({ utterance, state, recent }) ->
 *   { ok:true, ops:[...], question:string|null }  |  { ok:false, error, message }
 * Never throws.
 */
async function interpret(req) {
  req = req || {};
  const utterance = str(req.utterance, 600);
  if (!utterance) return { ok: false, error: 'bad_request', message: 'Nothing was heard.' };
  const av = available(); if (!av.ok) return av;
  const st = cleanState(req.state);
  const recent = (Array.isArray(req.recent) ? req.recent : []).slice(-6).map(function (r) { return { said: str(r && r.said, 300), did: str(r && r.did, 300) }; }).filter(function (r) { return r.said; });
  const started = Date.now();
  const messages = [{ role: 'user', content: userContent(utterance, st, recent) }];
  const findTool = function (r) { return ((r && r.content) || []).filter(function (b) { return b.type === 'tool_use' && b.name === 'record_measurements'; })[0]; };
  let resp, tu;
  try {
    resp = await ask(st, messages);
    tu = findTool(resp);
    // The newest Claude models do not allow a tool to be FORCED, so the model is asked in words to use
    // it. If it answered in plain text anyway, ask once more before giving up on the sentence.
    if (!tu && resp && resp.stop_reason !== 'max_tokens' && resp.stop_reason !== 'refusal') {
      const said = ((resp.content) || []).filter(function (b) { return b.type === 'text' && b.text; });
      if (said.length) {
        messages.push({ role: 'assistant', content: said });
        messages.push({ role: 'user', content: 'Call the record_measurements tool now with what you just understood (an empty ops list if there was nothing to record). Do not reply in text.' });
        resp = await ask(st, messages);
        tu = findTool(resp);
      }
    }
  } catch (e) {
    const reason = (e && (e.friendly || e.message)) || String(e);
    logger.warn('voice measure interpret failed', { status: e && e.status, reason: reason });
    const timeout = e && e.name === 'AbortError';
    return { ok: false, error: timeout ? 'measure_timeout' : 'measure_failed',
      message: timeout ? 'That took too long. It will be tried again.' : 'Liberty AI could not process that just now. It will be tried again.',
      detail: timeout ? null : ((e && e.status ? 'HTTP ' + e.status + ': ' : '') + String(reason).slice(0, 180)) };  // the AI service's own error text (no secrets) — shown small in the app for troubleshooting
  }
  if (resp && resp.stop_reason === 'max_tokens') return { ok: false, error: 'measure_incomplete', message: 'I did not catch all of that. Please say it again.' };
  if (!tu) {   // the model had nothing to record (or declined): same as small talk
    logger.info('voice measure', { ops: [], note: 'no tool call', stop: resp && resp.stop_reason, ms: Date.now() - started });
    return { ok: true, ops: [], question: null };
  }
  const input = tu.input || {};
  const ops = [], problems = [];
  (Array.isArray(input.ops) ? input.ops : []).slice(0, 20).forEach(function (raw) {
    const c = cleanOp(raw, st);
    if (!c) return;
    if (c.rejected) { problems.push(c); return; }
    ops.push(c);
  });
  guardScope(utterance, ops);
  let question = str(input.question, 200) || null;
  if (problems.length && !question) {
    const p = problems[0];
    question = 'I heard ' + (p.heard ? '"' + p.heard + '"' : 'a measurement') + ' but ' + p.why + '. Can you say it again?';
  }
  logger.info('voice measure', { ops: ops.map(function (o) { return o.op; }), rejected: problems.length, asked: !!question, ms: Date.now() - started });
  return { ok: true, ops: ops, question: question };
}

module.exports = { interpret: interpret, available: available, _guardScope: guardScope, _resetEffort: function () { effortOk = true; }, OPS: OPS, EXISTING: EXISTING, CONDITIONS: CONDITIONS, _cleanOp: cleanOp, _cleanState: cleanState, _systemPrompt: systemPrompt };
