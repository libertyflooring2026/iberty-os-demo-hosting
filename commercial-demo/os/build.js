'use strict';
/**
 * Builds the isolated Liberty OS commercial instance from the REAL application code.
 *
 *   node os/build.js            → commercial-demo/data/os-app/   (copy of "liberty backend 2.0", white-labelled)
 *                                  commercial-demo/data/os-data/  (its own empty data folder, fictional team)
 *
 * The production folder is only READ (copied). Nothing in "liberty backend 2.0/" is changed.
 * Excluded from the copy: data/ (anything the repo carries), seed/ (Liberty's internal operating manual),
 * .env files, node_modules, and any *.pem / *.key.
 * Everything Liberty-specific is removed or replaced in the COPY by os/scrub.js (terms, programs, outreach, scripts,
 * names, commission/labor/margin values, suppliers, URLs) and the price book by os/sanitize.js; then a confidentiality
 * scan of the copy and its data folder must come back clean or the build stops. Code structure is untouched.
 */
const fs = require('fs');
const path = require('path');
const sanitizer = require('./sanitize');
const scrub = require('./scrub');
const standalone = require('./standalone');

const ROOT = path.join(__dirname, '..');
// Source of the real app. Default: this checkout. For the event build use the production code on main:
//   git archive origin/main "liberty backend 2.0" | tar -x -C /tmp/main && LIBERTY_OS_SRC="/tmp/main/liberty backend 2.0" node os/build.js
const SRC = process.env.LIBERTY_OS_SRC || path.join(ROOT, '..', 'liberty backend 2.0');
const DATA = process.env.DEMO_DATA_DIR || path.join(ROOT, 'data');
const APP = path.join(DATA, 'os-app');
const OSDATA = path.join(DATA, 'os-data');
const REPORT = path.join(DATA, 'os-sanitization-report.json');

// Fictional retailer the real app is branded as (Retailer A in the demo).
const BRAND = {
  company: 'Oak & Stone Flooring Co.',
  short: 'Oak & Stone',
  owner: 'Dana Whitfield',
  ownerFirst: 'Dana',
  city: 'Durham, NC',
  phone: '(555) 010-2000',
  email: 'hello@oakandstone.example',
  domain: 'oakandstone.example',
};

const SKIP_DIRS = new Set(['data', 'node_modules', 'seed', '.git']);
function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
    if (ent.isDirectory() && SKIP_DIRS.has(ent.name) && from === SRC) continue;
    if (/^\.env/.test(ent.name) || /\.(pem|key)$/i.test(ent.name)) continue;
    const a = path.join(from, ent.name), b = path.join(to, ent.name);
    if (ent.isDirectory()) copyDir(a, b); else if (ent.isFile()) fs.copyFileSync(a, b);
  }
}

function brandLogo(white) {
  const fg = white ? '#ffffff' : '#1d3a34', accent = white ? '#cfe8de' : '#1b6f5a';
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 120"><g fill="none" stroke="' + accent + '" stroke-width="6">' +
    '<path d="M60 14 L100 38 L100 82 L60 106 L20 82 L20 38 Z"/><path d="M60 14 L60 106 M20 38 L100 82 M100 38 L20 82" opacity=".55"/></g>' +
    '<text x="124" y="66" font-family="Georgia,serif" font-size="46" font-weight="700" fill="' + fg + '">Oak &amp; Stone</text>' +
    '<text x="126" y="98" font-family="Arial,sans-serif" font-size="20" letter-spacing="6" fill="' + accent + '">FLOORING CO.</text></svg>';
}
function brandMark(white) {
  const accent = white ? '#ffffff' : '#1b6f5a';
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><g fill="none" stroke="' + accent + '" stroke-width="7"><path d="M60 8 L104 34 L104 86 L60 112 L16 86 L16 34 Z"/><path d="M60 8 L60 112 M16 34 L104 86 M104 34 L16 86" opacity=".55"/></g></svg>';
}

function fictionalTeam() {
  const now = new Date().toISOString();
  const placeholder = function (name, i) { return { id: 'emp_retired_' + i, name: name, role: 'sales', removed: true, contactSeeded: true, pinVer: 1, createdAt: now }; };
  return {
    employees: [
      // emp_jimmy is the app's internal OWNER id; the person is fictional.
      { id: 'emp_jimmy', name: BRAND.owner, role: 'admin', contactSeeded: true, pinVer: 1, createdAt: now, email: 'dana@oakandstone.example', phone: '(555) 010-2001' },
      { id: 'emp_avery', name: 'Avery Calloway', role: 'sales', contactSeeded: true, pinVer: 1, createdAt: now, email: 'avery@oakandstone.example', phone: '(555) 010-2002' },
      { id: 'emp_jordan', name: 'Jordan Prescott', role: 'sales', contactSeeded: true, pinVer: 1, createdAt: now, email: 'jordan@oakandstone.example' },
      { id: 'emp_office', name: 'Morgan Ellison', role: 'admin', contactSeeded: true, pinVer: 1, createdAt: now },
      // The copy's built-in team names are these fictional people plus 'Admin' (kept, removed).
      placeholder('Admin', 4),
    ],
  };
}

/** Snapshot data (fictional clients, realtors, outreach) gets the same text treatment as the app. */
function scrubData(dir, contacts) {
  scrub.replaceAll(dir, contacts);
  const ob = path.join(dir, 'outreach.json');
  if (fs.existsSync(ob)) { const o = JSON.parse(fs.readFileSync(ob, 'utf8')); if (scrub.scrubOutreachJSON(o)) fs.writeFileSync(ob, JSON.stringify(o, null, 1)); }
  const tf = path.join(dir, 'team.json');
  if (fs.existsSync(tf)) {   // placeholders for the real app's built-in names are not needed: the copy's built-in names are fictional
    const t = JSON.parse(fs.readFileSync(tf, 'utf8'));
    const keep = (t.employees || []).filter(function (e) { return !(e.removed && /^emp_retired_[123]$/.test(e.id)); });
    if (keep.length !== (t.employees || []).length) { t.employees = keep; fs.writeFileSync(tf, JSON.stringify(t, null, 1)); }
  }
}

function build(opts) {
  opts = opts || {};
  if (!fs.existsSync(path.join(SRC, 'server.js'))) throw new Error('Liberty OS source not found at ' + SRC);
  if (fs.existsSync(APP)) fs.rmSync(APP, { recursive: true, force: true });
  copyDir(SRC, APP);
  // Deep confidentiality scrub: terms, program, outreach, scripts, names, policy values, URLs (os/scrub.js).
  const scrubbed = scrub.scrubCopy(APP, SRC);
  scrubbed.report.standalone = standalone.apply(APP);   // local catalog backend, fictional item numbers
  const pub = path.join(APP, 'public');
  // Replace Liberty's real price book (supplier costs, labor rates) with a fictional one — and prove it.
  const srcIndex = fs.readFileSync(path.join(SRC, 'public', 'index.html'), 'utf8');
  const idxPath = path.join(pub, 'index.html');
  let idx = sanitizer.sanitize(fs.readFileSync(idxPath, 'utf8'));
  // Built-in salesperson defaults: the fictional team's full names.
  idx = idx.split("['Dana','Avery','Jordan']").join("['" + BRAND.owner + "','Avery Calloway','Jordan Prescott']");
  idx = idx.replace(/<span class="lib-mark-2-co">(Liberty|Oak &amp; Stone|Oak & Stone) <\/span>(Flooring Solutions|Flooring Co\.)/g, '<span class="lib-mark-2-co">Oak &amp; Stone </span>Flooring Co.');
  fs.writeFileSync(idxPath, idx);
  const check = sanitizer.verify(srcIndex, idx);
  if (!check.ok) throw new Error('Price-book sanitization failed — the copy was NOT built for use: ' + check.problems.slice(0, 5).join('; '));
  const brand = path.join(pub, 'brand');
  if (fs.existsSync(brand)) {
    fs.writeFileSync(path.join(brand, 'liberty-logo.svg'), brandLogo(false));
    fs.writeFileSync(path.join(brand, 'liberty-logo-white.svg'), brandLogo(true));
    fs.writeFileSync(path.join(brand, 'liberty-mark.svg'), brandMark(false));
    fs.writeFileSync(path.join(brand, 'liberty-mark-white.svg'), brandMark(true));
    const assets = path.join(__dirname, 'brand-assets');   // fictional Oak & Stone icons (replace Liberty's PNG/ICO icons)
    for (const f of fs.readdirSync(assets)) fs.copyFileSync(path.join(assets, f), path.join(brand, f));
    for (const f of fs.readdirSync(brand)) if (/\.pdf$/i.test(f)) fs.rmSync(path.join(brand, f));   // program flyers
  }
  fs.writeFileSync(path.join(APP, 'COMMERCIAL-DEMO-COPY.txt'), 'Built ' + new Date().toISOString() + ' from "liberty backend 2.0" for the commercial demo. Fictional data only. Do not deploy.\n');
  // Fresh, separate data folder.
  if (opts.resetData !== false) { if (fs.existsSync(OSDATA)) fs.rmSync(OSDATA, { recursive: true, force: true }); }
  const snapshot = path.join(__dirname, 'snapshot');
  if (!fs.existsSync(path.join(OSDATA, 'team.json')) && fs.existsSync(snapshot) && opts.useSnapshot !== false) fs.cpSync(snapshot, OSDATA, { recursive: true });
  fs.mkdirSync(path.join(OSDATA, 'knowledge'), { recursive: true });
  if (!fs.existsSync(path.join(OSDATA, 'team.json'))) fs.writeFileSync(path.join(OSDATA, 'team.json'), JSON.stringify(fictionalTeam(), null, 1));
  scrubData(OSDATA, scrubbed.contacts);
  // Confidentiality scan of everything the copy holds and serves. Any hit stops the build.
  const scanRes = scrub.scan([{ label: 'os-app', path: APP }, { label: 'os-data', path: OSDATA }], scrubbed.contacts);
  const appr = require('./approval').status(APP);
  const report = Object.assign({ builtAt: new Date().toISOString(), approvedForExternalPresentation: appr.approved, approval: appr.approved ? 'Approved by ' + appr.by + ' on ' + appr.at + ' for this exact copy' : 'NOT approved: ' + appr.reason + '. Only the owner approves (node os/approval.js approve).', fingerprint: appr.fingerprint },
    check, { scrub: scrubbed.report, confidentialityScan: { ok: scanRes.ok, filesScanned: scanRes.files, rules: scanRes.rules, allowed: scanRes.allowed, hits: scanRes.hits.slice(0, 50) } });
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));   // kept OUTSIDE the copy
  if (!scanRes.ok) {
    const e = new Error('Confidentiality scan found ' + scanRes.hits.length + ' Liberty marker(s) in the copy — NOT built for use. First: ' + scanRes.hits.slice(0, 8).map(function (h) { return h.file + ' [' + h.rule + '] ' + h.match; }).join(' | '));
    e.hits = scanRes.hits; throw e;
  }
  return { app: APP, data: OSDATA, pagesBranded: scrubbed.report.textFilesChanged, report: report };
}

if (require.main === module) { const r = build(); console.log('Built isolated Liberty OS copy →', r.app, '\nData folder →', r.data, '\nPages branded:', r.pagesBranded); }
module.exports = { build, scrubData, SRC, APP, OSDATA, REPORT, BRAND, DATA, SNAPSHOT: path.join(__dirname, 'snapshot') };
