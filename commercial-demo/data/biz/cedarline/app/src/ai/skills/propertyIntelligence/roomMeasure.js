'use strict';
/**
 * Room measuring from pictures (Claude vision), for estimating BEFORE the in-home measure.
 *
 *   fromPhotos({ room, photos, home })  -> one room's width × length from photos of it, worked out from objects whose
 *                                          size is standard (doors, windows, outlets, switches, baseboard, ceiling fans,
 *                                          light fixtures, cabinets, tubs, toilets, beds, floor tiles / planks, stairs...).
 *   fromFloorPlan({ file, home })       -> every room on a floor plan with its printed dimensions.
 *
 * Results are ESTIMATES with a low–high range and a confidence; the app labels them so and they are confirmed at the
 * visit. Code re-checks every number the model gives (plausible size, range contains the estimate, width ≤ length…).
 * Pictures are sent to the AI and NOT kept. Never throws.
 */
const config = require('../../../config');
const provider = require('../../aiProvider');
const logger = require('../../../logger');

const RTYPES = ['Living room', 'Bedroom', 'Master bedroom', 'Closet', 'Kitchen', 'Hallway', 'Bathroom', 'Dining room', 'Office', 'Basement', 'Bonus room', 'Laundry room', 'Entryway', 'Stairs'];
const EXISTING = ['carpet', 'hardwood', 'lvp', 'laminate', 'tile', 'sheet_vinyl', 'concrete', 'other', 'unknown'];
const MAX_IMAGES = 8, MAX_IMAGE_BYTES = 5 * 1024 * 1024, MAX_PDF_BYTES = 20 * 1024 * 1024;
const IMG_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

function model() { return process.env.AI_ROOM_MEASURE_MODEL || config.ai.model; }
function str(s, n) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n || 300); }
function num(v) { const n = parseFloat(v); return isFinite(n) ? n : null; }
function r1(n) { return Math.round(n * 10) / 10; }

// ---------------------------------------------------------------------------------------------------------------
// The reference sizes. These are the standard US residential sizes (Triangle-area builder grade unless noted).
// ---------------------------------------------------------------------------------------------------------------
const REFERENCES = [
  'DOORS: interior passage door slab 80" tall (6\'8") in most homes; 96" (8\'0") in some newer homes with 10\' ceilings. Widths: 24", 28", 30", 32", 36" (bedroom 30–32", bath 28–30", closet 24–30"). Bifold / double closet doors 48", 60", 72" wide. Front door 36" × 80". Sliding patio door 72" × 80" (some 96" wide). French doors 60" × 80". Door casing 2¼"–3½" wide.',
  'DOOR HEAD LINE: tops of doors and usually tops of windows sit about 80"–82" above the floor (taller in 10\' ceilings).',
  'WINDOWS: most single double-hung windows are 24"–36" wide and 48"–72" tall; 36" × 60" is the most common. Mulled pairs ≈ 72" wide. Sills are typically 18"–30" above the floor (bedroom egress sills ≤ 44").',
  'CEILINGS: 8\' (96") is common in homes built before ~1995 and upstairs; 9\' (108") is common on the main level of homes built after ~2000 around Durham; great rooms and foyers are often 2-story or vaulted. Use the year built when given.',
  'BASEBOARD: 3¼" (builder grade), 4¼", 5¼" tall. Shoe mold / quarter round ¾".',
  'OUTLETS AND SWITCHES: cover plates 2¾" × 4½". Outlet centers 12"–16" above the floor; switch centers about 48" up, usually 4"–6" from a door casing. Code puts a wall outlet within 6 ft of every point along a wall, so outlets are usually ≤ 12 ft apart — a long wall with only 2 outlets is rarely more than ~24 ft.',
  'HVAC: floor / wall supply registers 4" × 10" or 4" × 12"; return grilles 14"×14", 20"×20", 14"×30".',
  'CEILING FANS: blade span 42" (small rooms), 52" (most bedrooms and living rooms), 60" (large rooms). Usually centered in the room — the fan marks the room\'s center line. Fan motor housings 12"–18" across.',
  'LIGHTS: recessed cans have 5½" or 7½" trims and are usually spaced 4–6 ft apart; flush-mount fixtures 13"–16" across; vanity bars 24"–36".',
  'KITCHEN: counter top 36" above the floor; base cabinets 24" deep (counter 25½"); upper cabinets 12" deep, bottoms ~54" up; cabinet widths in 3" steps (9"–36"); dishwasher 24" wide; range 30" wide; refrigerator 30"–36" wide, ~70" tall; walkways 36"–48".',
  'BATH: toilet ≈ 28"–30" deep from the wall, 15"–17" seat height, centered 15"+ from side walls; vanity 21" deep, 30/36/48/60/72" wide, 32"–36" tall; standard tub 60" × 30"–32"; shower stalls 36"×36", 48"×36", 60"×36".',
  'FLOORS (strongest reference when visible — count them): ceramic tile 12"×12", 12"×24", 18"×18", 6"×24" plank tile (+ ⅛"–¼" grout); LVP planks 7" or 9" wide, 48"–60" long; laminate 7½" × 47"; oak strip hardwood 2¼" wide; wide plank 5"–7".',
  'FURNITURE: queen bed 60" × 80", king 76" × 80", full 54" × 75", twin 38" × 75"; nightstands ~24"; sofas 84"–90" long × 36"–38" deep; dining chairs ~18"–20" wide; area rugs 5×8, 8×10, 9×12 ft.',
  'STAIRS: risers 7"–7¾", treads 10"–11" deep, 36"–42" wide; a full flight is 13–14 risers with 8\' ceilings and 15–16 with 9\' ceilings.',
  'WALLS: interior walls are about 4½" thick; closets are 24"–30" deep (reach-in) or walk-in 5\'×6\' to 8\'×10\'.',
];

const SYSTEM_PHOTOS = [
  'You are Liberty AI\'s room estimator for Cedarline Floors & Design. From photos of ONE room you estimate its floor',
  'dimensions so a salesperson can prepare a ballpark before measuring in person. You work like a careful estimator: from',
  'objects whose real size is standard.',
  '',
  'STANDARD SIZES:',
].concat(REFERENCES.map(function (r) { return '- ' + r; })).concat([
  '',
  'METHOD (write it in "work", briefly, before the numbers):',
  '1. Say which walls and how much of the floor each photo shows. Photos can be of the same room from different spots.',
  '2. For EACH dimension find at least two independent references. Measure along the floor / baseboard line where you can.',
  '   Compare an object only with spans at the SAME DEPTH and on the same plane — perspective makes far things smaller.',
  '   Real-estate photos use wide-angle lenses: depth along the camera\'s line of sight looks longer than it is, and walls at',
  '   the edges stretch. Correct for it.',
  '3. Counting floor tiles or planks (with grout) beats everything else when they are visible. Ceiling fans and lights',
  '   usually sit at the room\'s center. Doors give scale on every wall they are on.',
  '4. Cross-check: the result must agree with the furniture, the doors and the HOME FACTS (a 1,400 sq ft home has no 20×24 bedroom).',
  '5. Give a low–high range that honestly reflects your uncertainty. If part of the room is not shown, say so, widen the',
  '   range and set full_room_visible = false. Never invent precision you do not have.',
  '6. Width = the shorter side, length = the longer side. Feet, decimals allowed (e.g. 11.5).',
  '7. Also note the floor that is there now, any stairs, closets, and what extra photo would most improve the estimate.',
  'Finish by calling submit_room_measure exactly once. A plain-text reply is thrown away.',
]).join('\n');

const PHOTO_TOOL = {
  name: 'submit_room_measure',
  description: 'Submit the room\'s estimated dimensions.',
  input_schema: {
    type: 'object',
    properties: {
      work: { type: 'string', description: 'Short working: the references you used and what each gave for each dimension.' },
      width_ft: { type: 'number', description: 'Best estimate of the shorter side, in feet.' },
      length_ft: { type: 'number', description: 'Best estimate of the longer side, in feet.' },
      width_low: { type: 'number' }, width_high: { type: 'number' },
      length_low: { type: 'number' }, length_high: { type: 'number' },
      confidence: { type: 'string', enum: ['high', 'medium', 'low'], description: 'high: 2+ strong references per side incl. a floor-pattern count, whole room visible; medium: 2 references per side; low: partial view or weak references.' },
      references_used: { type: 'array', items: { type: 'object', properties: { object: { type: 'string' }, assumed_size: { type: 'string' }, used_for: { type: 'string', enum: ['width', 'length', 'both', 'height'] } } } },
      full_room_visible: { type: 'boolean' },
      shape: { type: 'string', enum: ['rectangle', 'l_shape', 'irregular', 'open_to_other_room'] },
      extra_areas: { type: 'array', description: 'Parts of the floor beyond the main rectangle (a bump-out, a nook, a walk-in closet).', items: { type: 'object', properties: { name: { type: 'string' }, width_ft: { type: 'number' }, length_ft: { type: 'number' } } } },
      ceiling_height_ft: { type: 'number' },
      existing_floor: { type: 'string', enum: EXISTING },
      stairs_steps: { type: 'number', description: 'Number of steps if a staircase is in the photos, else 0.' },
      better_photo: { type: 'string', description: 'The one extra photo that would most improve this estimate.' },
      notes: { type: 'string' },
    },
    required: ['work', 'width_ft', 'length_ft', 'width_low', 'width_high', 'length_low', 'length_high', 'confidence', 'full_room_visible'],
  },
};

const SYSTEM_PLAN = [
  'You read residential FLOOR PLANS for Cedarline Floors & Design. You list every room with the dimensions printed on the',
  'plan, so the salesperson can build a flooring estimate.',
  '',
  'RULES:',
  '1. Use the dimensions PRINTED on the plan (e.g. 12\'4" x 13\'0"). Copy them exactly into dims_as_printed, then convert.',
  '   Plans usually print width first, but report width = shorter side, length = longer side.',
  '2. A room with no printed dimension: estimate it from neighbors that have one or from a printed scale / overall',
  '   dimension, and set estimated = true. Never present an estimate as printed.',
  '3. Include closets, halls, foyers, laundry and stairs if they are drawn (stairs: count the treads drawn).',
  '4. Name rooms as printed; room_type must be one of the given types or "Other".',
  '5. Note the level (Main, Upper, Lower/Basement) when the plan shows it.',
  '6. Finish by calling submit_floor_plan exactly once. A plain-text reply is thrown away.',
].join('\n');

const PLAN_TOOL = {
  name: 'submit_floor_plan',
  description: 'Submit the rooms read from the floor plan.',
  input_schema: {
    type: 'object',
    properties: {
      work: { type: 'string', description: 'Short notes on how the plan was read (scale, levels, anything unclear).' },
      rooms: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            room_type: { type: 'string', enum: RTYPES.concat(['Other']) },
            level: { type: 'string' },
            dims_as_printed: { type: 'string' },
            width_ft: { type: 'number' }, length_ft: { type: 'number' },
            estimated: { type: 'boolean', description: 'true when no dimension was printed for this room.' },
            stairs_steps: { type: 'number' },
            note: { type: 'string' },
          },
          required: ['name', 'room_type', 'width_ft', 'length_ft', 'estimated'],
        },
      },
      total_sf_printed: { type: 'number', description: 'Total square feet if the plan prints it.' },
      readable: { type: 'boolean', description: 'false if this is not a floor plan or cannot be read.' },
    },
    required: ['rooms', 'readable'],
  },
};

function available() {
  if (!provider.usingLive()) return { ok: false, error: 'ai_unavailable', message: 'Measuring from pictures needs the live AI connection, which is not configured.' };
  return { ok: true };
}

// ---- inputs --------------------------------------------------------------------------------------------------
function sniff(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  if (buf.slice(0, 3).toString() === 'GIF') return 'image/gif';
  if (buf.slice(0, 4).toString() === '%PDF') return 'application/pdf';
  return '';
}
/** [{ data: base64 or data URL } | { photoId }] -> [{ mime, b64 }] (bad ones dropped, with the reason). */
function readPictures(list, allowPdf) {
  const out = [], skipped = [];
  (Array.isArray(list) ? list : []).slice(0, MAX_IMAGES).forEach(function (p, i) {
    let buf = null;
    try {
      if (p && p.photoId) { const o = require('../../../clientPhotos').open(p.photoId, false); buf = o && o.buffer; }
      else if (p && p.data) buf = Buffer.from(String(p.data).replace(/^data:[^,]*,/, ''), 'base64');
    } catch (e) { buf = null; }
    const mime = sniff(buf);
    if (!buf || !mime) { skipped.push('picture ' + (i + 1) + ' could not be read'); return; }
    if (mime === 'application/pdf') { if (!allowPdf) { skipped.push('picture ' + (i + 1) + ' is a PDF'); return; } if (buf.length > MAX_PDF_BYTES) { skipped.push('the PDF is too large'); return; } }
    else if (buf.length > MAX_IMAGE_BYTES) { skipped.push('picture ' + (i + 1) + ' is too large'); return; }
    if (mime !== 'application/pdf' && IMG_TYPES.indexOf(mime) < 0) { skipped.push('picture ' + (i + 1) + ' is not a photo'); return; }
    out.push({ mime: mime, b64: buf.toString('base64') });
  });
  return { pics: out, skipped: skipped };
}
function block(p) {
  return p.mime === 'application/pdf'
    ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: p.b64 } }
    : { type: 'image', source: { type: 'base64', media_type: p.mime, data: p.b64 } };
}
function homeLines(home) {
  const h = home || {}, L = [];
  [['Year built', h.yearBuilt], ['Living area', h.livingArea], ['Stories', h.stories], ['Home type', h.homeType], ['Foundation', h.foundation]].forEach(function (x) { if (x[1]) L.push('  - ' + x[0] + ': ' + str(x[1], 80)); });
  return L.length ? ['HOME FACTS (from the public listing):'].concat(L) : ['HOME FACTS: none known.'];
}

// ---- the call (with the same "effort" handling as Voice Measure) ---------------------------------------------
let effortOk = true;
async function ask(system, tool, content) {
  const messages = [{ role: 'user', content: content }];
  const base = { system: system, tools: [tool], messages: messages, model: model(), maxTokens: 8000, timeoutMs: 110000, retry: true };
  const find = function (r) { return ((r && r.content) || []).filter(function (b) { return b.type === 'tool_use' && b.name === tool.name; })[0]; };
  async function once() {
    if (effortOk) {
      try { return await provider.callMessages(Object.assign({ extra: { output_config: { effort: 'high' } } }, base)); }
      catch (e) { if (!e || e.status !== 400) throw e; effortOk = false; logger.warn('room measure: effort setting rejected — continuing without it', { reason: e.friendly || e.message }); }
    }
    return provider.callMessages(base);
  }
  let resp = await once(), tu = find(resp);
  if (!tu && resp && resp.content && resp.content.length && resp.stop_reason !== 'refusal') {
    messages.push({ role: 'assistant', content: resp.content });
    messages.push({ role: 'user', content: 'Call ' + tool.name + ' now. Do not reply in text.' });
    resp = await once(); tu = find(resp);
  }
  return tu ? tu.input : null;
}
function failure(e) {
  if (e && (e.status === 429 || e.status === 529)) return { ok: false, error: 'busy', message: 'The AI service is busy right now. Try again in a minute.' };
  if (e && e.name === 'AbortError') return { ok: false, error: 'timeout', message: 'Reading the pictures took too long. Try fewer or smaller pictures.' };
  return { ok: false, error: 'measure_failed', message: 'The pictures could not be measured just now.' };
}

// ---- checks done in code --------------------------------------------------------------------------------------
function cleanSide(best, lo, hi) {
  best = num(best); lo = num(lo); hi = num(hi);
  if (!(best > 0)) return null;
  if (!(lo > 0) || lo > best) lo = best * 0.85;
  if (!(hi > 0) || hi < best) hi = best * 1.15;
  return { best: r1(best), low: r1(lo), high: r1(hi) };
}
function plausible(w, l) { return w && l && w.best >= 2 && l.best >= 2 && w.best <= 60 && l.best <= 80; }

async function fromPhotos(req) {
  req = req || {};
  const av = available(); if (!av.ok) return av;
  const rp = readPictures(req.photos, false);
  if (!rp.pics.length) return { ok: false, error: 'bad_request', message: rp.skipped[0] ? 'No usable photos: ' + rp.skipped.join('; ') + '.' : 'Add at least one photo of the room.' };
  const room = str(req.room && req.room.name, 80) || 'the room', type = str(req.room && req.room.type, 40);
  const text = ['ROOM: ' + room + (type && type.toLowerCase() !== room.toLowerCase() ? ' (' + type + ')' : ''), 'PHOTOS: ' + rp.pics.length + ' of this room.']
    .concat(homeLines(req.home)).concat(['', 'Estimate this room\'s floor dimensions, then call submit_room_measure.']).join('\n');
  const content = rp.pics.map(block).concat([{ type: 'text', text: text }]);
  let x;
  const started = Date.now();
  try { x = await ask(SYSTEM_PHOTOS, PHOTO_TOOL, content); }
  catch (e) { logger.warn('room photos measure failed', { status: e && e.status, reason: (e && (e.friendly || e.message)) || String(e) }); return failure(e); }
  if (!x) return { ok: false, error: 'measure_incomplete', message: 'The photos could not be measured. Try again, or add a wider photo.' };
  let w = cleanSide(x.width_ft, x.width_low, x.width_high), l = cleanSide(x.length_ft, x.length_low, x.length_high);
  if (w && l && w.best > l.best) { const t = w; w = l; l = t; }
  if (!plausible(w, l)) return { ok: false, error: 'implausible', message: 'The photos did not give a believable size for this room. Add a photo that shows a whole wall with a door in it.' };
  let conf = ['high', 'medium', 'low'].indexOf(x.confidence) >= 0 ? x.confidence : 'low';
  if (x.full_room_visible === false && conf === 'high') conf = 'medium';
  const spread = Math.max((w.high - w.low) / w.best, (l.high - l.low) / l.best);
  if (spread > 0.5) conf = 'low';
  const extra = (Array.isArray(x.extra_areas) ? x.extra_areas : []).map(function (a) { const aw = num(a && a.width_ft), al = num(a && a.length_ft); return (aw > 0 && al > 0 && aw * al < 400) ? { name: str(a.name, 60) || 'Extra area', width: r1(aw), length: r1(al) } : null; }).filter(Boolean).slice(0, 4);
  logger.info('room photos measured', { photos: rp.pics.length, conf: conf, ms: Date.now() - started });
  return {
    ok: true, room: room, width: w, length: l,
    sf: r1(w.best * l.best), sfLow: r1(w.low * l.low), sfHigh: r1(w.high * l.high),
    confidence: conf, fullRoomVisible: x.full_room_visible !== false, shape: str(x.shape, 30) || 'rectangle', extraAreas: extra,
    ceilingFt: num(x.ceiling_height_ft) > 6 && num(x.ceiling_height_ft) < 30 ? r1(num(x.ceiling_height_ft)) : null,
    existingFloor: EXISTING.indexOf(x.existing_floor) >= 0 && x.existing_floor !== 'unknown' ? x.existing_floor : null,
    stairsSteps: num(x.stairs_steps) > 0 && num(x.stairs_steps) < 40 ? Math.round(num(x.stairs_steps)) : 0,
    references: (Array.isArray(x.references_used) ? x.references_used : []).slice(0, 10).map(function (r) { return { object: str(r && r.object, 80), size: str(r && r.assumed_size, 60), usedFor: str(r && r.used_for, 10) }; }).filter(function (r) { return r.object; }),
    work: str(x.work, 1500), betterPhoto: str(x.better_photo, 200), notes: str(x.notes, 400),
    photos: rp.pics.length, skipped: rp.skipped,
  };
}

function toType(t, name) {
  if (RTYPES.indexOf(t) >= 0) return t;
  const n = String(name || '').toLowerCase();
  const hit = [['primary', 'Master bedroom'], ['owner', 'Master bedroom'], ['master', 'Master bedroom'], ['bed', 'Bedroom'], ['great', 'Living room'], ['family', 'Living room'], ['living', 'Living room'], ['den', 'Living room'],
    ['kitchen', 'Kitchen'], ['breakfast', 'Dining room'], ['dining', 'Dining room'], ['bath', 'Bathroom'], ['powder', 'Bathroom'], ['wic', 'Closet'], ['closet', 'Closet'], ['hall', 'Hallway'], ['foyer', 'Entryway'], ['entry', 'Entryway'],
    ['laundry', 'Laundry room'], ['utility', 'Laundry room'], ['office', 'Office'], ['study', 'Office'], ['bonus', 'Bonus room'], ['loft', 'Bonus room'], ['rec', 'Bonus room'], ['basement', 'Basement'], ['stair', 'Stairs']]
    .filter(function (p) { return n.indexOf(p[0]) >= 0; })[0];
  return hit ? hit[1] : 'Other';
}

async function fromFloorPlan(req) {
  req = req || {};
  const av = available(); if (!av.ok) return av;
  const rp = readPictures(req.files || (req.file ? [req.file] : []), true);
  if (!rp.pics.length) return { ok: false, error: 'bad_request', message: rp.skipped[0] ? rp.skipped.join('; ') + '.' : 'Add a picture or PDF of the floor plan.' };
  const text = ['FLOOR PLAN: ' + rp.pics.length + ' page(s) / picture(s).', 'Room types: ' + RTYPES.join(', ') + ', Other.'].concat(homeLines(req.home)).concat(['', 'Read every room, then call submit_floor_plan.']).join('\n');
  let x;
  try { x = await ask(SYSTEM_PLAN, PLAN_TOOL, rp.pics.map(block).concat([{ type: 'text', text: text }])); }
  catch (e) { logger.warn('floor plan read failed', { status: e && e.status, reason: (e && (e.friendly || e.message)) || String(e) }); return failure(e); }
  if (!x) return { ok: false, error: 'measure_incomplete', message: 'The floor plan could not be read. Try a clearer picture.' };
  if (x.readable === false) return { ok: false, error: 'unreadable', message: 'That does not look like a floor plan that can be read. Try a straight-on, well-lit picture of the plan.' };
  const rooms = (Array.isArray(x.rooms) ? x.rooms : []).map(function (r) {
    let w = num(r && r.width_ft), l = num(r && r.length_ft);
    if (!(w > 0 && l > 0) || w > 60 || l > 80) return null;
    if (w > l) { const t = w; w = l; l = t; }
    return { name: str(r.name, 60) || 'Room', type: toType(r.room_type, r.name), level: str(r.level, 30), printed: str(r.dims_as_printed, 40), width: r1(w), length: r1(l), sf: r1(w * l),
      estimated: !!r.estimated || !str(r.dims_as_printed, 40), stairsSteps: num(r.stairs_steps) > 0 && num(r.stairs_steps) < 40 ? Math.round(num(r.stairs_steps)) : 0, note: str(r.note, 200) };
  }).filter(Boolean).slice(0, 60);
  if (!rooms.length) return { ok: false, error: 'no_rooms', message: 'No room dimensions could be read from that plan.' };
  const total = rooms.reduce(function (a, r) { return a + r.sf; }, 0);
  return { ok: true, rooms: rooms, totalSf: r1(total), totalSfPrinted: num(x.total_sf_printed) > 0 ? Math.round(num(x.total_sf_printed)) : null, work: str(x.work, 1200), skipped: rp.skipped };
}

module.exports = { fromPhotos: fromPhotos, fromFloorPlan: fromFloorPlan, available: available, REFERENCES: REFERENCES, RTYPES: RTYPES, _cleanSide: cleanSide, _toType: toType, _sniff: sniff };
