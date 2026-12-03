'use strict';
/**
 * Deep confidentiality scrub of the isolated Liberty OS COPY (P0, Nov 25 directive).
 *
 * The real app carries Liberty Flooring Solutions' own business content as code: customer contract terms, the
 * Seller's Solutions Program, realtor outreach strategies, sales scripts, staff and installer names, the commission
 * table, labor minimums, margins and costs, supplier names, the office address, production URLs.
 * This module removes or replaces all of it IN THE COPY (files on disk, so also every API response and page the copy
 * serves), never in "liberty backend 2.0/":
 *
 *   removeNonRuntime()   scripts/ (tests, fixtures, tools), *.md, render.yaml — not needed to run the app
 *   scrubProse()         contract terms, outreach strategies and script wording → fictional demo wording
 *                        (string literals are found with a small lexer, so the code itself is unchanged)
 *   POLICY               commission table, labor minimums, margins, cost constants → fictional values (each target
 *                        must be found exactly as expected, otherwise the build stops: the app changed)
 *   TEXT                 names, program name, places, address, suppliers, URLs, phone → fictional, in every text file
 *   scan()               deny-list confidentiality scan of every file in the copy and its data folder; the build
 *                        fails on any hit that is not on the reviewed allow-list (ALLOW)
 *
 * Real staff contact details are never written here: they are read from the source at build time
 * (team/teamStore.js DEFAULT_CONTACTS) and must not appear anywhere in the copy. Surnames are stored only as hashes.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TEXT_EXT = /\.(js|html|css|json|webmanifest|svg|txt|yaml|yml|csv|md|mjs|cjs)$/i;
const VENDOR = /pdfjs-|LICENSE-pdfjs/;

// ---------------------------------------------------------------------------------------------- walking
function walk(dir, out) {
  out = out || [];
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const e of ents) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p, out); else if (e.isFile()) out.push(p); }
  return out;
}

// ---------------------------------------------------------------------------------------------- 1. not needed to run
function removeNonRuntime(app) {
  const removed = [];
  for (const rel of ['scripts', 'render.yaml', 'docs', '.github']) {
    const p = path.join(app, rel); if (fs.existsSync(p)) { fs.rmSync(p, { recursive: true, force: true }); removed.push(rel); }
  }
  for (const f of walk(app)) if (/\.md$/i.test(f)) { fs.rmSync(f); removed.push(path.relative(app, f)); }
  return removed;
}

// ---------------------------------------------------------------------------------------------- 2. prose
/** String literals ('…' and "…") between from and to, outside comments, template literals and regex literals. */
function jsStrings(code, from, to) {
  const out = []; let i = from, prev = '';
  while (i < to) {
    const c = code[i], n = code[i + 1];
    if (c === '/' && n === '/') { const j = code.indexOf('\n', i); i = j < 0 || j > to ? to : j; continue; }
    if (c === '/' && n === '*') { const j = code.indexOf('*/', i + 2); i = j < 0 ? to : j + 2; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1; while (j < to && code[j] !== c && code[j] !== '\n') { if (code[j] === '\\') j++; j++; }
      out.push({ s: i, e: j + 1, q: c, raw: code.slice(i + 1, j) }); i = j + 1; prev = 'a'; continue;
    }
    if (c === '`') { let j = i + 1; while (j < to && code[j] !== '`') { if (code[j] === '\\') j++; j++; } i = j + 1; prev = 'a'; continue; }
    if (c === '/') {
      const before = code.slice(Math.max(from, i - 10), i).replace(/\s+$/, '');
      if (prev === '' || /[(,=:[!&|?{};+\-*%~^<>]/.test(prev) || /\b(return|typeof|case|in|of)$/.test(before)) {
        let j = i + 1, cls = false;
        while (j < to) { const d = code[j]; if (d === '\\') { j += 2; continue; } if (d === '\n') break; if (d === '[') cls = true; else if (d === ']') cls = false; else if (d === '/' && !cls) break; j++; }
        j++; while (j < to && /[a-z]/i.test(code[j])) j++;
        i = j; prev = 'a'; continue;
      }
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out;
}
function words(raw) { return (String(raw).replace(/\\n/g, ' ').match(/[A-Za-z’']{2,}/g) || []).length; }
function hashN(s) { return parseInt(crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 8), 16); }
function lit(text, q) { return q + String(text).replace(/\\/g, '\\\\').split(q).join('\\' + q).replace(/\n/g, '\\n') + q; }

const TERMS_POOL = [
  'Your project manager reviews the rooms with you before work begins and notes any existing conditions.',
  'Final product, color and layout are confirmed with you in writing before materials are ordered.',
  'Natural products vary in shade and texture; the installed floor may differ slightly from samples.',
  'If a hidden condition needs extra work, we explain it and get your approval before we continue.',
  'Please keep children and pets away from the work area while the crew is installing.',
  'Allow the floor to settle for the time on your care sheet before moving heavy furniture back.',
  'We leave usable extra material with you for future repairs when the order allows it.',
  'Scheduling dates can move with product delivery; we will tell you as soon as anything changes.',
  'Please clear small items, decor and valuables from the rooms before installation day.',
  'Our crew cleans up and removes packaging and old flooring from the work area when finished.',
  'Report any concern within seven days of completion so we can come back and look at it.',
  'Manufacturer warranties apply as written by the manufacturer; your care sheet explains how to keep them valid.',
];
const TERMS_NOTICE = 'These are fictional demonstration terms for Oak & Stone Flooring Co.; each retailer uses its own attorney-reviewed terms.';
const GUIDE_POOL = [
  'Sample step for the demo: each retailer writes its own guidance here.',
  'Fictional demo guidance. Your team decides what to do at this step.',
  'Demo placeholder: describe what the consultant should do and record.',
  'Example wording only; a retailer edits every step in the Strategy Builder.',
];
const MSG_POOL = [
  'this is a sample message from the Oak & Stone demo. Every retailer writes its own wording.',
  'thanks for your time. This is fictional demo wording; each retailer edits its own scripts.',
  'here is a quick update from our team (sample text for the demo).',
  'just following up. This message is example wording for the demonstration.',
];
const KEEP_KEYS = /^(title|label|name|group|ch|id|key|heading)$/;   // names of things stay; their wording does not
const GUIDE_KEYS = /^(when|instructions|objective|record|nextAction|description|desc|note|hint|help|why|purpose)$/;
const MSG_KEYS = /^(text|script|body|sms|message|emailSubject|subject)$/;

function tokensOf(raw) {
  const t = [], re = /\[([^\[\]\n]{1,40})\](?!\()/g; let m;
  while ((m = re.exec(raw))) if (t.indexOf(m[1]) < 0) t.push(m[1]);
  if (/\]\(\[Program Link\]\)/.test(raw) && t.indexOf('Program Link') < 0) t.push('Program Link');
  return t;
}
function fictionalMessage(raw, key) {
  const toks = tokensOf(raw), h = hashN(raw);
  if (key === 'emailSubject' || key === 'subject') return toks.indexOf('Project') >= 0 ? 'About [Project]' : 'A note from Oak & Stone Flooring Co. (demo)';
  const rest = toks.filter(function (x) { return x !== 'First Name'; }).map(function (x) { return '[' + x + ']'; });
  return (toks.indexOf('First Name') >= 0 ? 'Hi [First Name], ' : 'Hello, ') + MSG_POOL[h % MSG_POOL.length] + (rest.length ? '\n\n' + rest.join(' · ') : '');
}
function keyBefore(code, s) { const m = code.slice(Math.max(0, s - 60), s).match(/([A-Za-z_$][\w$]*)\s*:\s*$/); return m ? m[1] : ''; }

/** Replaces prose string literals (≥ minWords words) between from and to. kind: 'terms' | 'outreach' | 'scripts'. */
function scrubProse(code, from, to, kind, minWords) {
  const hits = jsStrings(code, from, to).filter(function (x) { return words(x.raw) >= (minWords || 6) && !KEEP_KEYS.test(keyBefore(code, x.s)); });
  let out = code, n = 0;
  for (let k = hits.length - 1; k >= 0; k--) {
    const x = hits[k], key = keyBefore(code, x.s);
    let text;
    if (kind === 'terms') text = /^\s|^[a-z]/.test(x.raw) ? ' is required to schedule your project (fictional demo wording).' : (k === 0 ? TERMS_NOTICE : TERMS_POOL[(k - 1) % TERMS_POOL.length]);
    else if (MSG_KEYS.test(key) || (kind === 'scripts' && /\[[A-Z]/.test(x.raw))) text = fictionalMessage(x.raw, key);
    else if (GUIDE_KEYS.test(key) || kind === 'outreach') text = GUIDE_POOL[hashN(x.raw) % GUIDE_POOL.length];
    else text = kind === 'scripts' ? 'Sample wording for the demo.' : TERMS_POOL[hashN(x.raw) % TERMS_POOL.length];
    out = out.slice(0, x.s) + lit(text, x.q) + out.slice(x.e); n++;
  }
  return { code: out, replaced: n };
}

function cut(code, startMarker, endMarker, what) {
  const s = code.indexOf(startMarker); if (s < 0) throw new Error('scrub: ' + what + ' not found (' + startMarker + ') — the app changed; update os/scrub.js');
  const e = code.indexOf(endMarker, s + startMarker.length); if (e < 0) throw new Error('scrub: end of ' + what + ' not found');
  return { s: s, e: e + endMarker.length };
}
function replaceSpan(code, startMarker, endMarker, what, replacement) { const r = cut(code, startMarker, endMarker, what); return code.slice(0, r.s) + replacement + code.slice(r.e); }

// The fictional program that takes the Seller's Solutions Program's place in the copy.
const LISTING_READY = [
  "const LISTING_READY = [",
  "  ['Listing Ready Program (fictional demo program)',",
  "    'This sample program shows how a retailer can offer a pre-listing flooring package. Oak & Stone Flooring Co. and this program are fictional.',",
  "    'A participating retailer defines its own eligibility, deposit, timing and payment rules, reviewed by its own attorney.'],",
  "  ['How it works in the demo',",
  "    ['The homeowner chooses the Listing Ready option on the quote.', 'The deposit shown is the retailer’s own setting.', 'Payment timing follows the retailer’s own program terms.']],",
  "];",
].join('\n');
const QUOTE_TERMS_FUNCS = {
  depositText: "function depositText(opt) {\n  const dep = Number(opt && opt.dep) || 0;\n  if (opt && opt.cashCarry === true) { const t = Number(opt.total) || 0; return 'This is a materials-only order. Payment' + (t > 0 ? ' of ' + money(t) : '') + ' is due when you place it (fictional demo wording; each retailer sets its own payment and cancellation terms).'; }\n  return (dep > 0 ? 'A deposit of ' + money(dep) : 'A deposit') + ' and your signature confirm the order (fictional demo wording; each retailer sets its own deposit and cancellation terms).';\n}\n",
  matDepositText: "function matDepositText(opt) {\n  const dep = Number(opt && opt.dep) || 0;\n  return (dep > 0 ? 'A deposit of ' + money(dep) : 'A deposit') + ' and your signature confirm the materials order (fictional demo wording).';\n}\n",
  sellersSolDepositText: "function sellersSolDepositText(opt) {\n  const dep = Number(opt && opt.dep) || 0;\n  return (dep > 0 ? 'A deposit of ' + money(dep) : 'The program deposit') + ' secures the Listing Ready Program order (fictional demo program; each retailer sets its own terms).';\n}\n",
};

function scrubQuoteTerms(code) {
  const a = code.indexOf('const GENERAL = ['), b = code.indexOf('function catsFor(');
  if (a < 0 || b < 0) throw new Error('scrub: quoteTerms.js layout changed — update os/scrub.js');
  const r = scrubProse(code, a, b, 'terms', 6);   // every clause → fictional wording (first, so the overrides below stay as written)
  let c = r.code;
  if (KEEP_CONTENT) {   // the program's own terms stay (Jimmy asked for the Seller's Solutions Program); every other clause is fictional
    const orig = function (start, end) { const x = cut(code, start, end, start); return code.slice(x.s, x.e); };
    c = replaceSpan(c, 'const SELLERS_SOL = [', '\n];', 'Seller’s Solutions terms', orig('const SELLERS_SOL = [', '\n];'));
    const fin = code.match(/const FINAL_SELLERS_SOL = '[^\n]*';/); if (fin) c = c.replace(/const FINAL_SELLERS_SOL = '[^\n]*';/, function () { return fin[0]; });
    for (const name of Object.keys(QUOTE_TERMS_FUNCS)) c = replaceSpan(c, 'function ' + name + '(opt) {', '\n}\n', name, name === 'sellersSolDepositText' ? orig('function ' + name + '(opt) {', '\n}\n') : QUOTE_TERMS_FUNCS[name]);
  } else {
  c = replaceSpan(c, 'const SELLERS_SOL = [', '\n];', 'Seller’s Solutions terms', LISTING_READY);
  c = c.replace(/const FINAL_SELLERS_SOL = '[^\n]*';/, "const FINAL_SELLERS_SOL = 'The balance is due as described in the retailer’s own program terms (fictional demo program).';");
  for (const name of Object.keys(QUOTE_TERMS_FUNCS)) c = replaceSpan(c, 'function ' + name + '(opt) {', '\n}\n', name, QUOTE_TERMS_FUNCS[name]);
  }
  // comments in the content block describe the company's own wording decisions: drop them
  const a2 = c.indexOf('const GENERAL = ['), b2 = c.indexOf('function catsFor(');
  c = c.slice(0, a2) + c.slice(a2, b2).replace(/^\s*\/\/[^\n]*\n/gm, '').replace(/\/\*[\s\S]*?\*\//g, '') + c.slice(b2);
  c = c.replace(/^'use strict';\n\/\*\*[\s\S]*?\*\//, "'use strict';\n/** Terms shown with every customer quote — fictional demo wording in this copy (each retailer writes its own). */");
  c = c.replace(/src: 'jimmy'/g, "src: 'company'").replace(/'jimmy'/g, "'company'");
  return { code: c, replaced: r.replaced };
}

/** Outreach strategies, rebuilt from their DATA: the module is loaded, every text field replaced, and written back as
 *  plain data with the same exports. Ids, step ids, methods and outcome keys stay (the app refers to them). */
function scrubPlaybooks(file) {
  delete require.cache[require.resolve(file)];
  const m = require(file);
  delete require.cache[require.resolve(file)];
  const P = JSON.parse(JSON.stringify(m.PLAYBOOKS));
  let n = 0, days = 0;
  P.forEach(function (pb) {
    if (pb.description) { pb.description = 'Fictional demo strategy — each retailer builds its own steps, timing and wording.'; n++; }
    (pb.steps || []).forEach(function (st) {
      ['objective', 'instructions', 'record', 'nextAction'].forEach(function (k) { if (st[k]) { st[k] = GUIDE_POOL[hashN(pb.id + st.id + k) % GUIDE_POOL.length]; n++; } });
      if (st.script) { st.script = fictionalMessage(st.script, 'script'); n++; }
      if (st.emailSubject) { st.emailSubject = 'A note from Oak & Stone Flooring Co. (demo)'; n++; }
      if (typeof st.day === 'number' && st.day > 1) { st.day = st.day + 1 + (hashN(st.id) % 3); days++; }
      (st.outcomes || []).forEach(function (o) { if (o.addTask && o.addTask.name) o.addTask.name = o.addTask.name; });
    });
  });
  const FIRST_LINK = "\n\nHere's our program for your clients:\n[View the Listing Ready Program]([Program Link])";
  const code = "'use strict';\n/** Starting outreach strategies — FICTIONAL demo strategies in this commercial preview copy (each retailer builds its own). */\n" +
    'const FIRST_LINK = ' + JSON.stringify(FIRST_LINK) + ';\n' +
    'const OUTCOMES = ' + JSON.stringify(m.OUTCOMES) + ';\n' +
    'const OUTCOME_LABEL = {}; OUTCOMES.forEach(function (o) { OUTCOME_LABEL[o[0]] = o[1]; });\n' +
    'const PLAYBOOKS = ' + JSON.stringify(P, null, 1) + ';\n' +
    'module.exports = { FIRST_LINK: FIRST_LINK, PLAYBOOKS: PLAYBOOKS, OUTCOMES: OUTCOMES, OUTCOME_LABEL: OUTCOME_LABEL };\n';
  const keys = Object.keys(m).sort().join(',');
  if (keys !== 'FIRST_LINK,OUTCOMES,OUTCOME_LABEL,PLAYBOOKS') throw new Error('scrub: defaultPlaybooks.js exports changed (' + keys + ') — update os/scrub.js');
  return { code: code, replaced: n, days: days };
}

function scrubScriptCatalog(html) {
  const a = html.indexOf('var CAT=['), b = html.indexOf('var BYID={}');
  if (a < 0 || b < 0 || b < a) throw new Error('scrub: script catalog (var CAT=[) not found — update os/scrub.js');
  return scrubProse(html, a, b, 'scripts', 4);
}

/** Outreach data copied from a snapshot carries the strategy wording it was created from: same treatment, by key. */
function scrubOutreachJSON(obj) {
  let n = 0;
  (function walkJ(o) {
    if (Array.isArray(o)) return o.forEach(walkJ);
    if (!o || typeof o !== 'object') return;
    for (const k of Object.keys(o)) {
      const v = o[k];
      if (typeof v === 'string' && words(v) >= 5 && (MSG_KEYS.test(k) || GUIDE_KEYS.test(k))) { o[k] = MSG_KEYS.test(k) ? fictionalMessage(v, k) : GUIDE_POOL[hashN(v) % GUIDE_POOL.length]; n++; }
      else walkJ(v);
    }
  })(obj);
  return n;
}

// ---------------------------------------------------------------------------------------------- 3. policy values
function scaler(seed) {
  let a = seed >>> 0;
  const r = function () { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return function (numStr) {
    const n = Number(numStr); if (!isFinite(n) || n === 0) return numStr;
    const decimals = (String(numStr).split('.')[1] || '').length;
    let f = 0.8 + r() * 0.4; if (Math.abs(f - 1) < 0.07) f += 0.12;
    let v = decimals ? Number((n * f).toFixed(Math.max(decimals, 2))) : Math.max(1, Math.round(n * f));
    if (v === n) v = decimals ? Number((n * 1.13).toFixed(2)) : n + 1;
    return String(v);
  };
}
const FAKE_COMM = '{min:44,rate:12},{min:38,rate:8},{min:33,rate:4},';
// [file, regex, replacement (string or fn), expected matches]
function policyTargets() {
  const sc = scaler(20261201);
  const scalarDecl = function (names) { return new RegExp('\\b((?:let|var|const) +(?:' + names.join('|') + ') *= *)(-?[0-9]+(?:\\.[0-9]+)?)', 'g'); };
  const SCALARS = ['QR_MAT_COST', 'SHOE_MAT_COST', 'MOLD_LAB_COST', 'SHOE_LAB_COST', 'CP_QR_COST', 'CP_STAIR_COST', 'PAINT_MIN_LABOR', 'VB_ROLL_COST', 'CARPET_STAIR_LABOR_PER_STEP', 'PREFINISH_UPCHARGE', 'BLEACH_COST', 'UL_ROLL_COST', 'PU_BUCKET_COST'];
  const IDX = 'public/index.html';
  return [
    ['src/payroll.js', /const COMM_TABLE = \[\{ min: 46, rate: 15 \}, \{ min: 40, rate: 10 \}, \{ min: 36, rate: 5 \}, /g, 'const COMM_TABLE = [{ min: 44, rate: 12 }, { min: 38, rate: 8 }, { min: 33, rate: 4 }, ', 1, 'commission table (server)'],
    [IDX, /const COMM_TABLE=\[\{min:46,rate:15\},\{min:40,rate:10\},\{min:36,rate:5\},/g, 'const COMM_TABLE=[' + FAKE_COMM, 1, 'commission table (app)'],
    [IDX, /(\{key:'carpet', +label:'Carpet', min:)250(,)/g, '$1225$2', 1, 'labor minimum: carpet'],
    [IDX, /(\{key:'floor', +label:'LVT \/ Laminate \/ Hardwood', min:)350(,)/g, '$1325$2', 1, 'labor minimum: hard surface'],
    [IDX, /(\{key:'tile', +label:'Tile', min:)550(,)/g, '$1495$2', 1, 'labor minimum: tile'],
    [IDX, /(\{key:'refinish', label:'Refinish', min:)850(,)/g, '$1795$2', 1, 'labor minimum: refinish'],
    [IDX, /var PAD_UPGRADE_MARGIN=0\.52;/g, 'var PAD_UPGRADE_MARGIN=0.48;', 1, 'pad upgrade margin'],
    [IDX, /\b52% margin\b/g, '48% margin', -1, 'pad upgrade margin (text)'],
    [IDX, /const MG_FLOOR=38;/g, 'const MG_FLOOR=34;', 1, 'margin floor'],
    [IDX, /var RETAIL_MARGIN=45;/g, 'var RETAIL_MARGIN=42;', 1, 'retail comparison margin'],
    [IDX, /var CONTRACTOR_COMM_DEFAULT=3;/g, 'var CONTRACTOR_COMM_DEFAULT=2;', 1, 'contractor commission default'],
    [IDX, /RR_SERGE_MIN=250;/g, 'RR_SERGE_MIN=225;', 1, 'serging minimum'],
    [IDX, /var STRETCH=\{room:\{price:250,pay:125,/g, 'var STRETCH={room:{price:235,pay:110,', 1, 'restretch price/pay (room)'],
    [IDX, /hall:\{price:350,pay:175,/g, 'hall:{price:320,pay:150,', 1, 'restretch price/pay (hall)'],
    [IDX, scalarDecl(SCALARS), function (m, decl, num) { return decl + sc(num); }, SCALARS.length, 'cost constants'],
    [IDX, /(const REFINISH_TRIM=\[)([^\n]*)/g, function (m, head, rows) { return head + rows.replace(/,([0-9]+(?:\.[0-9]+)?),'(LF|EA|SF)'\]/g, function (mm, num, u) { return ',' + sc(num) + ",'" + u + "']"; }); }, 1, 'refinish extras (labor costs)'],
    [IDX, /\['Hector','Michael','Gracie','Luis'\]/g, "['Rafael','Miles','Grace','Leo']", 1, 'installer crew defaults'],
    ['src/team/teamStore.js', /const DEFAULT_TEAM = \[\{ name: 'Jimmy', role: 'admin' \}, \{ name: 'Josh', role: 'sales' \},\n  \{ name: 'Mark', role: 'sales' \}, \{ name: 'Admin', role: 'admin' \}\];/g,
      "const DEFAULT_TEAM = [{ name: 'Dana Whitfield', role: 'admin' }, { name: 'Avery Calloway', role: 'sales' },\n  { name: 'Jordan Prescott', role: 'sales' }, { name: 'Admin', role: 'admin' }];", 1, 'built-in team names'],
    ['src/team/teamStore.js', /const DEFAULT_CONTACTS = \{[\s\S]*?\n\};/g, 'const DEFAULT_CONTACTS = {};   // demo copy: no built-in contact details', 1, 'built-in staff contact details'],
  ];
}
function applyPolicy(app) {
  const done = [];
  const byFile = {};
  for (const t of policyTargets()) (byFile[t[0]] = byFile[t[0]] || []).push(t);
  for (const rel of Object.keys(byFile)) {
    const p = path.join(app, rel); let s = fs.readFileSync(p, 'utf8');
    for (const [, re, to, expect, what] of byFile[rel]) {
      const n = (s.match(re) || []).length;
      if (expect >= 0 && n !== expect) throw new Error('scrub: ' + what + ' — expected ' + expect + ' match(es) in ' + rel + ', found ' + n + '. The app changed; update os/scrub.js before building.');
      s = s.replace(re, to); done.push({ what: what, file: rel, replaced: n });
    }
    fs.writeFileSync(p, s);
  }
  return done;
}

// ---------------------------------------------------------------------------------------------- 4. text replacements
const BRAND_EMAIL = 'hello@oakandstone.example', BRAND_DOMAIN = 'oakandstone.example', BRAND_PHONE = '(555) 010-2000';
function caseLike(src, to) { if (src === src.toUpperCase() && /[A-Z]/.test(src)) return to.toUpperCase(); if (src[0] === src[0].toLowerCase()) return to[0].toLowerCase() + to.slice(1); return to; }
const TEXT = [
  // URLs, email, phone, review link, office address
  [/[A-Za-z0-9._%+-]+@libertyflooringsolutions\.com/gi, BRAND_EMAIL],
  [/https?:\/\/(www\.)?libertyflooringsolutions\.com[^\s"'<)\\]*/gi, 'https://' + BRAND_DOMAIN + '/'],
  [/libertyflooringsolutions\.com/gi, BRAND_DOMAIN],
  [/[A-Za-z0-9._%+-]+@libertyfloors\.app/gi, BRAND_EMAIL],
  [/libertyfloors\.app/gi, BRAND_DOMAIN],
  [/pay\.payrillagateway\.com\/libertyflooringsolutions/g, 'pay.example.com/oakandstone'],
  [/libertyflooringsolutions/gi, 'oakandstone'],
  [/LibertyFlooring/g, 'OakStoneDemo'],
  [/https:\/\/liberty-backend-70m2\.onrender\.com/g, 'http://127.0.0.1:4601'],
  [/liberty-backend-70m2\.onrender\.com/g, '127.0.0.1:4601'],
  [/[a-z0-9-]+\.onrender\.com/gi, '127.0.0.1'],
  [/g\.page\/r\/[A-Za-z0-9_-]+\/review/g, 'example.com/review'],
  [/980-55-FLOOR/g, BRAND_PHONE],
  [/\(?980\)?[ .-]?55[35][ .-]?\d{4}/g, BRAND_PHONE],
  [/\(704\) 555-01/g, '(919) 555-01'],
  [/2505 Old Monroe R(?:oa)?d\.?/gi, '410 Ninth St'],
  [/(Durham|Matthews), NC 2810[45]/g, 'Durham, NC 27701'],
  // company
  [/Liberty Flooring Solutions/g, 'Oak & Stone Flooring Co.'],
  [/LIBERTY FLOORING SOLUTIONS/g, 'OAK & STONE FLOORING CO.'],
  [/LIBERTY FLOORING/g, 'OAK & STONE FLOORING'],
  [/Liberty Flooring/g, 'Oak & Stone Flooring'],
  [/Liberty flooring type/g, 'Liberty OS flooring type'],
  [/Solutions You Can Stand On!?/g, 'Floors done right.'],
  [/Freedom, Family, Flooring/g, 'Craft, Care, Flooring'],
  [/"name": "liberty-backend"/g, '"name": "liberty-os-commercial-preview"'],
  [/Liberty Flooring backend/g, 'Liberty OS (commercial preview copy)'],
  // the program (kept as is in the KEEP_CONTENT profile: the hosted demo shows the real program and scripts)
  [/Sellers put just[^'"]*/g, 'A fictional pre-listing flooring program for the demo; each retailer sets its own terms.'],
  [/Seller\\u2019s Solutions Program/g, 'Listing Ready Program'],
  [/Seller[’'’]?s Solutions Program/gi, function (m) { return caseLike(m, 'Listing Ready Program'); }],
  [/Seller[’'’]?s Solutions?/gi, function (m) { return caseLike(m, 'Listing Ready'); }],
  [/sellers?[-_]solutions?/gi, 'listing-ready'],
  [/\$100[- ]Down/g, 'Listing Ready'], [/\$100[- ]down/g, 'Listing Ready'], [/\b100[- ]Down\b/g, 'Listing Ready'], [/\$100 DOWN/g, 'LISTING READY'],
  [/SELLERS_SOL/g, 'LISTING_READY'], [/sellersSol/g, 'listingReady'], [/SellersSol/g, 'ListingReady'],
  // people
  [/\bJimmy\b/g, 'Dana'], [/\bJIMMY\b/g, 'DANA'],
  [/\bJosh\b/g, 'Avery'], [/\bJOSH\b/g, 'AVERY'],
  [/\bMason\b/g, 'Morgan'], [/\bJunior\b/g, 'Blake'], [/\bChristian\b/g, 'Rowan'],
  [/\bHector Gomez\b/g, 'Rafael Ortiz'], [/\bHector\b/g, 'Rafael'], [/\bLuis O\b/g, 'Leo M'],
  [/>Mark</g, '>Jordan<'], [/value=(["'])Mark\1/g, 'value=$1Jordan$1'],
  [/'Mark'/g, "'Jordan'"], [/"Mark"/g, '"Jordan"'], [/\bMark(’s|'s)/g, 'Jordan$1'],
  [/\b(Avery|Dana|Jordan),? (and|&|or) Mark\b/g, '$1, $2 Jordan'], [/\bMark,? (and|&|or) (Avery|Dana)\b/g, 'Jordan $1 $2'],
  [/\b(to|with|ask|tell|from|for|by|like|e\.g\.|say|says|said|wants|when) Mark\b/g, '$1 Jordan'], [/\bMark (wants|asked|said|has|is|can|gets|sees|sold|needs)\b/g, 'Jordan $1'],
  // places and suppliers
  [/\bMatthews\b/g, 'Durham'], [/Charlotte-area/g, 'Triangle-area'], [/Charlotte area/g, 'Triangle area'], [/around Charlotte/g, 'around Durham'], [/\bCharlotte\b(?=,? (NC|North Carolina))/g, 'Durham'],
  [/Keller Williams/g, 'Summit Realty Group'],
  [/Engineered Floors/g, 'Demo Mills'], [/Titan Surfaces/g, 'Summit Surfaces'],
  [/src:'jimmy'/g, "src:'company'"],
  [/\bKnight(’s|'s)?\b/g, function (m) { return m.replace('Knight', 'Northgate'); }], [/\bKNIGHT\b/g, 'NORTHGATE'],
  [/\bGuardian\b/g, 'Comfortline'], [/\bGUARDIAN\b/g, 'COMFORTLINE'],
];
// The hosted session demo (Dec 2 directive) shows the app's real communication scripts, realtor outreach strategies and
// the Seller's Solutions Program, as Jimmy asked. Set DEMO_KEEP_CONTENT=1: those rules and their scans are skipped; real
// people, the company, contacts, places, contract terms and the compensation policy are still replaced.
const KEEP_CONTENT = process.env.DEMO_KEEP_CONTENT === '1';
const PROGRAM_RULE = function (re) { return /Seller|sellers|SELLERS_SOL|100\[- \]Down|100\[- \]down|100 DOWN|Sellers put/.test(re.source); };
function textRules() { return KEEP_CONTENT ? TEXT.filter(function (r) { return !PROGRAM_RULE(r[0]); }) : TEXT; }
// Surnames are matched by hash only, so this file holds none of them. sha256(lower-case word) → replacement.
const HASHED = { '9e37a60ee41a6b09': 'Whitfield' };
function hashWord(w) { return crypto.createHash('sha256').update(w.toLowerCase()).digest('hex').slice(0, 16); }

/** Real staff contact details (emails, phone digits) as found in the SOURCE — used to replace and to scan; never stored. */
function sourceContacts(src) {
  const out = { emails: [], phones: [] };
  let s = ''; try { s = fs.readFileSync(path.join(src, 'src', 'team', 'teamStore.js'), 'utf8'); } catch (e) { return out; }
  const m = s.match(/const DEFAULT_CONTACTS = \{[\s\S]*?\n\};/); if (!m) return out;
  (m[0].match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/g) || []).forEach(function (e) { if (out.emails.indexOf(e) < 0) out.emails.push(e); });
  (m[0].match(/phone:\s*'([^']+)'/g) || []).forEach(function (p) { const d = p.replace(/\D/g, ''); if (d.length >= 10 && out.phones.indexOf(d.slice(-10)) < 0) out.phones.push(d.slice(-10)); });
  return out;
}
function phoneRe(d) { return new RegExp('\\(?' + d.slice(0, 3) + '\\)?[ .-]?' + d.slice(3, 6) + '[ .-]?' + d.slice(6), 'g'); }

function replaceText(s, contacts) {
  for (const e of contacts.emails) s = s.split(e).join(BRAND_EMAIL);
  for (const d of contacts.phones) s = s.replace(phoneRe(d), BRAND_PHONE);
  for (const [re, to] of textRules()) s = s.replace(re, to);
  s = s.replace(/[A-Za-z]{4,}/g, function (w) { const r = HASHED[hashWord(w)]; return r ? caseLike(w, r) : w; });
  return s;
}
function textFiles(dir) { return walk(dir).filter(function (f) { return TEXT_EXT.test(f) && !VENDOR.test(f); }); }
function replaceAll(dir, contacts) {
  let changed = 0;
  for (const f of textFiles(dir)) { const s = fs.readFileSync(f, 'utf8'), t = replaceText(s, contacts); if (t !== s) { fs.writeFileSync(f, t); changed++; } }
  return changed;
}

// ---------------------------------------------------------------------------------------------- 5. the scan
const DENY = [
  ['company name', /Liberty Flooring|LIBERTY FLOORING|libertyflooring|libertyfloors/i],
  ['production host', /onrender\.com|liberty-backend-70m2/i],
  ['company phone', /(?<![\d.$,])\(?980\)?[-. ]{1,2}55(?:\d|-FLOOR)/],   // not inside a dollar amount such as 11980.55
  ['review link', /g\.page\//],
  ['office address', /Old Monroe/i],
  ['original program name', /Seller[’'’]?s Solutions?|sellers?-solutions|sellersSol|SELLERS_SOL/i],
  ['original program deposit wording', /\$100[- ]down/i],
  ['owner first name', /\bJimmy\b/i],
  ['staff name', /\bJosh\b|\bMason\b|\bJunior\b|\bChristian\b|\bHector\b/],
  ['staff name (Mark)', />Mark<|value=["']Mark["']|'Mark'|"Mark"|\bMark(’s|'s)|\b(and|&|or|to|with|ask|tell|from|for|by) Mark\b|\bMark (and|&|or|wants|asked|said)\b/],
  ['home town', /\bMatthews\b/],
  ['suppliers', /Engineered Floors|Titan Surfaces|\bKnight\b|\bKNIGHT\b|\bGuardian\b|\bGUARDIAN\b/],
  ['brokerage', /Keller Williams/],
  ['original program pitch', /sellers put just/i],
  ['commission table', /min:\s*46,\s*rate:\s*15/],
  ['pad margin', /PAD_UPGRADE_MARGIN=0\.52/],
];
// Reviewed exceptions: identifiers that are not shown as names, and public government data.
const ALLOW = [
  { rule: 'owner first name', re: /emp_jimmy/g, why: "the app's internal owner id (an identifier, never shown); the owner in the copy is fictional" },
  { rule: 'owner first name', re: /lfs_jimmy[a-z_]*/g, why: 'browser storage key name (identifier)' },
  { rule: 'home town', re: /'MATTHEWS'/g, why: 'public NC tax table city key (NCDOR data, not Liberty data)' },
];
function scanText(rel, s, contacts) {
  const hits = [];
  for (const [rule, re] of DENY) {
    if (KEEP_CONTENT && /original program/.test(rule)) continue;
    let t = s;
    for (const a of ALLOW) if (a.rule === rule) t = t.replace(a.re, '');
    const g = new RegExp(re.source, re.flags.indexOf('g') >= 0 ? re.flags : re.flags + 'g'); let m;
    while ((m = g.exec(t))) { hits.push({ file: rel, rule: rule, match: m[0].slice(0, 40), at: m.index }); if (hits.length > 400) return hits; }
  }
  for (const e of contacts.emails) if (s.indexOf(e) >= 0) hits.push({ file: rel, rule: 'real staff email', match: '(redacted)' });
  for (const d of contacts.phones) if (phoneRe(d).test(s) || s.indexOf(d) >= 0) hits.push({ file: rel, rule: 'real staff phone', match: '(redacted)' });
  const ws = s.match(/[A-Za-z]{4,}/g) || [];
  for (const w of ws) if (HASHED[hashWord(w)]) { hits.push({ file: rel, rule: 'real surname', match: '(redacted)' }); break; }
  return hits;
}
/** Scans every file under the given folders. Binary files are scanned as latin1 text (catches embedded strings). */
function scan(dirs, contacts) {
  const hits = []; let files = 0;
  for (const d of dirs) for (const f of walk(d.path)) {
    if (VENDOR.test(f)) continue;
    files++;
    const buf = fs.readFileSync(f), s = TEXT_EXT.test(f) ? buf.toString('utf8') : buf.toString('latin1');
    hits.push.apply(hits, scanText(d.label + '/' + path.relative(d.path, f), s, contacts));
  }
  return { files: files, hits: hits, ok: hits.length === 0, rules: DENY.map(function (x) { return x[0]; }).concat(['real staff email', 'real staff phone', 'real surname']), allowed: ALLOW.map(function (a) { return { rule: a.rule, pattern: String(a.re), why: a.why }; }) };
}

// ---------------------------------------------------------------------------------------------- all of it, on the copy
function scrubCopy(app, src) {
  const report = { removed: removeNonRuntime(app) };
  const qt = path.join(app, 'src', 'quoteTerms.js'); let r = scrubQuoteTerms(fs.readFileSync(qt, 'utf8')); fs.writeFileSync(qt, r.code); report.contractTermsReplaced = r.replaced;
  const pb = path.join(app, 'src', 'outreach', 'defaultPlaybooks.js'); r = KEEP_CONTENT ? { code: fs.readFileSync(pb, 'utf8'), replaced: 0, days: 0 } : scrubPlaybooks(pb); fs.writeFileSync(pb, r.code); report.outreachTextReplaced = r.replaced; report.outreachStepDaysChanged = r.days;
  const idx = path.join(app, 'public', 'index.html'); r = KEEP_CONTENT ? { code: fs.readFileSync(idx, 'utf8'), replaced: 0 } : scrubScriptCatalog(fs.readFileSync(idx, 'utf8')); fs.writeFileSync(idx, r.code); report.salesScriptsReplaced = r.replaced;
  report.keepContent = KEEP_CONTENT;
  report.policy = applyPolicy(app);
  const contacts = sourceContacts(src);
  report.staffContactsFromSource = { emails: contacts.emails.length, phones: contacts.phones.length };
  report.textFilesChanged = replaceAll(app, contacts);
  return { report: report, contacts: contacts };
}

module.exports = { scrubCopy, scan, replaceAll, replaceText, scrubOutreachJSON, sourceContacts, jsStrings, scrubProse, hashWord, DENY, ALLOW, textFiles };
