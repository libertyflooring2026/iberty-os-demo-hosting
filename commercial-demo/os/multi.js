'use strict';
/**
 * Builds the THREE demo businesses from the real Liberty OS code (Nov 25 directive).
 *
 *   node os/multi.js [key ...]      → data/biz/<key>/app   (the business's own copy of the app)
 *                                     data/biz/<key>/data  (its own data folder: catalog, team, seeded history)
 *
 * One base copy is built and scrubbed by build.js (Liberty Flooring Solutions' content removed, the supplier catalog
 * replaced by a local one). Each business then gets its own copy of that base with its own name, people, phone,
 * address and logo, the integration screens removed (integrations.js), and its own data folder. Separate copies and
 * separate data folders mean one business can never see another's records.
 *
 * Product brand: Liberty OS (app shell, browser tab, launcher). Retailer brand: the business (header line,
 * customer quote / invoice / installer pages, documents).
 */
const fs = require('fs');
const path = require('path');
const base = require('./build');
const scrub = require('./scrub');
const standalone = require('./standalone');
const catalog = require('./local/catalog');
const integrations = require('./integrations');
const simulations = require('./simulations');
const region = require('./region');
const neutral = require('./neutral');
const { BUSINESSES, byKey } = require('./businesses');

const BIZ = path.join(base.DATA, 'biz');
function appDir(key) { return path.join(BIZ, key, 'app'); }
function dataDir(key) { return path.join(BIZ, key, 'data'); }
function seedDir(key) { return path.join(__dirname, 'seed-data', key); }

function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); }
function retailerLogo(p, white) {
  const fg = white ? '#ffffff' : p.dark, accent = white ? p.light : p.color;
  const name = p.short.length > 12 ? 40 : 46;
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 560 120"><g fill="none" stroke="' + accent + '" stroke-width="6">' +
    '<path d="M60 14 L100 38 L100 82 L60 106 L20 82 L20 38 Z"/><path d="M60 14 L60 106 M20 38 L100 82 M100 38 L20 82" opacity=".55"/></g>' +
    '<text x="124" y="66" font-family="Georgia,serif" font-size="' + name + '" font-weight="700" fill="' + fg + '">' + esc(p.short) + '</text>' +
    '<text x="126" y="98" font-family="Arial,sans-serif" font-size="19" letter-spacing="5" fill="' + accent + '">' + esc(p.tagline) + '</text></svg>';
}
// Liberty OS product mark (app shell badge).
function productMark(white) {
  const c = white ? '#ffffff' : '#0e2a47';
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect x="8" y="8" width="104" height="104" rx="26" fill="' + (white ? 'none' : '#e8f0fa') + '" stroke="' + c + '" stroke-width="6"/>' +
    '<text x="60" y="76" text-anchor="middle" font-family="Arial,sans-serif" font-size="44" font-weight="800" fill="' + c + '">OS</text></svg>';
}

function walk(d, out) { out = out || []; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p, out); else out.push(p); } return out; }
function textFiles(d) { return walk(d).filter(function (f) { return /\.(js|html|css|json|webmanifest|svg|txt)$/i.test(f) && !/pdfjs/.test(f); }); }

/** Oak & Stone (what the base copy is branded as) → this business. Order matters: longest first. */
function rebrandRules(p) {
  const A = base.BRAND, sellers = p.staff.filter(function (s) { return s.sells; }).map(function (s) { return s.name; });
  const rules = [
    ['Oak &amp; Stone Flooring Co.', esc(p.name)], ['OAK & STONE FLOORING CO.', p.name.toUpperCase()], [A.company, p.name], ['Oak &amp; Stone', esc(p.short)], [A.short, p.short],
    ['here in Durham', 'here in ' + p.city], ['the Triangle area', 'the ' + (p.area || 'Triangle') + ' area'],   // the scripts name the retailer's own town and area
    ['hello@oakandstone.example', p.email], [A.domain, p.domain], ['(555) 010-2000', p.phone], ['410 Ninth St, Durham, NC 27701', p.locations[0].address], ['Durham, NC 27701', p.city + ', ' + p.state + ' ' + p.zip],
    ["['" + A.owner + "','Avery Calloway','Jordan Prescott']", JSON.stringify(sellers).replace(/"/g, "'")],
    ["{ name: 'Dana Whitfield', role: 'admin' }, { name: 'Avery Calloway', role: 'sales' },\n  { name: 'Jordan Prescott', role: 'sales' }", p.staff.slice(0, 3).map(function (s) { return "{ name: '" + s.name + "', role: '" + s.role + "' }"; }).join(', ')],
  ];
  return rules;
}
// "Liberty" meaning the company → the retailer; "Liberty OS" / "Liberty AI" (the product) stay.
const COMPANY_WORD = /\bLiberty\b(?! OS| AI| access| [Bb]ackend| app\b)/g;

/** One piece of text the way rebrand() leaves the app's own files: Oak & Stone → this business, "Liberty" the company → it. */
function rebrandText(n, p) {
  rebrandRules(p).forEach(function (r) { n = n.split(r[0]).join(r[1]); });
  n = n.replace(COMPANY_WORD, p.short).replace(/\bLiberty app\b/g, 'Liberty OS app');
  if (p.staff[0].name !== base.BRAND.owner) n = n.replace(/\bDana Whitfield\b/g, p.staff[0].name).replace(/\bDana\b/g, p.staff[0].name.split(' ')[0]);
  return n;
}
function rebrand(app, p) {
  const rules = rebrandRules(p); let changed = 0;
  textFiles(app).forEach(function (f) {
    const t = fs.readFileSync(f, 'utf8'); let n = t;
    rules.forEach(function (r) { n = n.split(r[0]).join(r[1]); });
    if (/\.(html|js)$/.test(f)) n = n.replace(COMPANY_WORD, p.short).replace(/\bLiberty app\b/g, 'Liberty OS app');
    if (p.staff[0].name !== base.BRAND.owner) n = n.replace(/\bDana Whitfield\b/g, p.staff[0].name).replace(/\bDana\b/g, p.staff[0].name.split(' ')[0]).replace(/\bDANA\b/g, p.staff[0].name.split(' ')[0].toUpperCase());
    if (n !== t) { fs.writeFileSync(f, n); changed++; }
  });
  // header line under the product name: the retailer
  const idx = path.join(app, 'public', 'index.html');
  let h = fs.readFileSync(idx, 'utf8');
  // the product name stays Liberty OS; the line under it is the retailer ("Oak & Stone" + "Flooring Co.")
  h = h.replace(/<span class="lib-mark">[^<]*<span class="lib-os">OS<\/span>/g, '<span class="lib-mark">Liberty <span class="lib-os">OS</span>');
  const rest = p.name.indexOf(p.short) === 0 ? p.name.slice(p.short.length).trim() : p.tagline;
  h = h.replace(/<span class="lib-mark-2-co">[^<]*<\/span>[^<]*/g, '<span class="lib-mark-2-co">' + esc(p.short) + ' </span>' + esc(rest));
  h = h.replace(/<title>Liberty OS<\/title>/, '<title>Liberty OS · ' + esc(p.short) + '</title>');
  fs.writeFileSync(idx, h);
  const brand = path.join(app, 'public', 'brand');
  fs.writeFileSync(path.join(brand, 'liberty-logo.svg'), retailerLogo(p, false));
  fs.writeFileSync(path.join(brand, 'liberty-logo-white.svg'), retailerLogo(p, true));
  fs.writeFileSync(path.join(brand, 'liberty-mark.svg'), productMark(false));
  fs.writeFileSync(path.join(brand, 'liberty-mark-white.svg'), productMark(true));
  return changed;
}

function teamFor(p) {
  const now = new Date().toISOString();
  return { employees: p.staff.map(function (s) { return { id: s.id, name: s.name, role: s.role, title: s.title, contactSeeded: true, pinVer: 1, createdAt: now,
    email: s.name.split(' ')[0].toLowerCase() + '@' + p.domain, phone: '(555) 01' + p.idDigit + '-' + String(5100 + p.staff.indexOf(s)) }; })
    .concat([{ id: 'emp_retired_4', name: 'Admin', role: 'admin', removed: true, contactSeeded: true, pinVer: 1, createdAt: now }]) };
}

/** Builds the base copy once, then every business (or the keys given). */
function buildAll(keys, opts) {
  opts = opts || {};
  const list = (keys && keys.length ? keys.map(byKey) : BUSINESSES).filter(Boolean);
  const r = base.build({ resetData: true });
  const contacts = scrub.sourceContacts(base.SRC);
  const out = [];
  list.forEach(function (p) {
    const app = appDir(p.key), data = dataDir(p.key);
    fs.rmSync(path.join(BIZ, p.key, 'app'), { recursive: true, force: true });
    fs.cpSync(base.APP, app, { recursive: true });
    const changed = rebrand(app, p);
    const integ = integrations.apply(app, p);
    integ.simulations = simulations.apply(app);
    integ.region = region.apply(app);
    integ.neutral = neutral.apply(app);
    if (opts.freshData !== false) {
      fs.rmSync(data, { recursive: true, force: true });
      const seeded = seedDir(p.key);
      if (opts.useSeed !== false && fs.existsSync(path.join(seeded, 'team.json'))) fs.cpSync(seeded, data, { recursive: true });
      else {
        fs.mkdirSync(path.join(data, 'knowledge'), { recursive: true });
        fs.writeFileSync(path.join(data, 'team.json'), JSON.stringify(teamFor(p), null, 1));
        catalog.generate(path.join(data, 'rollmaster'), { seed: p.seed, idDigit: p.idDigit, costFactor: p.costFactor }, standalone.laborCatalog(app));
      }
    }
    const s = scrub.scan([{ label: p.key + '/app', path: app }, { label: p.key + '/data', path: data }], contacts);
    if (!s.ok) { const e = new Error(p.key + ': confidentiality scan found ' + s.hits.length + ' marker(s): ' + s.hits.slice(0, 6).map(function (h) { return h.file + ' [' + h.rule + '] ' + h.match; }).join(' | ')); e.hits = s.hits; throw e; }
    const leftovers = integrations.scanLeftovers([app, data]);
    out.push({ key: p.key, app: app, data: data, filesRebranded: changed, integrations: integ, scan: { files: s.files, ok: s.ok }, integrationLeftovers: leftovers.length });
  });
  fs.writeFileSync(path.join(BIZ, 'build-report.json'), JSON.stringify({ builtAt: new Date().toISOString(), base: r.report.scrub, businesses: out }, null, 1));
  return out;
}

if (require.main === module) {
  const res = buildAll(process.argv.slice(2).filter(function (a) { return !/^--/.test(a); }), { useSeed: process.argv.indexOf('--no-seed') < 0 });
  res.forEach(function (x) { console.log(x.key, '→', x.app, '| files rebranded', x.filesRebranded, '| integration leftovers', x.integrationLeftovers, '| scan', x.scan.files, 'files OK'); });
}
module.exports = { buildAll, appDir, dataDir, seedDir, teamFor, rebrandText, BIZ };
