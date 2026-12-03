'use strict';
/**
 * Removes the two outside-system integrations from a demo copy (Nov 25 directive §2): the supplier/ERP system
 * ("RollMaster") and the field-service system ("Jobber"). The business workflows they support stay and run on
 * Liberty OS's own local records (the catalog through src/demoLocal/catalogBackend.js).
 *
 *  1. Screens: the Jobber page is deleted; integration-only controls (push to / pull from / import from / connect /
 *     test / settings / quote import) are taken out of the app by a small script loaded with the page
 *     (public/demo-standalone.js), which also hides them when the app draws them later. Reports read Liberty OS's
 *     own records (the Jobber source is not offered).
 *  2. Server: integration endpoints (connect, import, write, sync, probes, customer/quote/order reads) answer
 *     404 "not part of the standalone demo" before any handler runs.
 *  3. Wording: the integrations' names are replaced in everything the copy shows (pages, messages, labels).
 *     Internal code names (function names, the /api/rollmaster/ path, field names such as rmCatseq) are kept, so
 *     the code is the operating app's code; they are listed as known residue.
 *  4. scanLeftovers(): finds the integrations' names in shown text, data and documents (not in code identifiers).
 */
const fs = require('fs');
const path = require('path');

const BLOCK_RE = '^\\/(jobber(\\.html)?(\\/|$)|api\\/jobber\\/|api\\/rollmaster\\/(write|quote-import|quote-read|order-read|order-refs|customer-|catalog\\/sync|catalog-get|test-connection|token-test|probe|price-probe|shiptocodes|customer-tax|tax-info|labor\\/discover|labor\\/styles|health|diagnostics|cache)|api\\/clients\\/import|api\\/ar\\/legacy)';
const GUARD = [
  '',
  '// ---- COMMERCIAL DEMO (standalone): integration endpoints are not part of this copy ----',
  "const __DEMO_BLOCK = new RegExp('" + BLOCK_RE + "');",
  'function __demoBlocked(req, res) {',
  "  if (process.env.COMMERCIAL_DEMO !== '1') return false;",
  "  const p = String(req.url || '').split('?')[0];",
  '  if (!__DEMO_BLOCK.test(p)) return false;',
  // Reports read the app's own quotes and jobs through this route (?source=app): that part is Liberty OS itself
  "  if (p === '/api/jobber/report' && /[?&]source=app(&|$)/.test(String(req.url))) return false;",
  "  res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });",
  "  res.end(JSON.stringify({ error: 'not_in_demo', message: 'Not part of the standalone Liberty OS demo: this business keeps these records in Liberty OS itself.' }));",
  '  return true;',
  '}',
  '',
].join('\n');

// Shown wording: integration names → standalone wording. Applied to pages and server messages.
const WORDING = [
  [/Financials \(from Jobber\)/g, 'Financials'],
  [/Quotes and jobs from Jobber — totals by period and salesperson/g, 'Quotes and jobs — totals by period and salesperson'],
  [/RollMaster customer ID/g, 'customer number'], [/RollMaster quote #/g, 'quote #'], [/RollMaster #/g, 'customer #'],
  [/(?:the |a )?live RollMaster price/gi, 'catalog price'], [/RollMaster's /g, 'the catalog’s '], [/RollMaster’s /g, 'the catalog’s '],
  [/\bin RollMaster\b/g, 'in the catalog'], [/\bto RollMaster\b/g, 'to the catalog'], [/\bfrom RollMaster\b/g, 'from the catalog'], [/\bRollMaster\b/g, 'Catalog'],
  [/\bROLLMASTER\b/g, 'CATALOG'],
  [/\bfrom Jobber\b/g, 'from the old system'], [/\bin Jobber\b/g, 'in the old system'], [/\bJobber\b/g, 'Imported'],
];

const HIDE_SCRIPT = [
  '/* COMMERCIAL DEMO (standalone Liberty OS): integration-only controls are removed from the screens. */',
  // After "Reset demo data" the server has a new data epoch: this browser's saved copies from before are dropped first,
  // so nothing from before the reset comes back (the app keeps copies of its records in the browser and syncs them).
  '(function () {',
  '  try {',
  "    var x = new XMLHttpRequest(); x.open('GET', '/api/demo/epoch', false); x.send(null);",
  "    var ep = x.status === 200 ? (JSON.parse(x.responseText).epoch || '') : '';",
  "    if (ep && localStorage.getItem('demo_epoch') !== ep) {",
  '      localStorage.clear(); try { sessionStorage.clear(); } catch (e) {}',
  "      try { if (indexedDB.databases) indexedDB.databases().then(function (l) { l.forEach(function (d) { if (d && d.name) indexedDB.deleteDatabase(d.name); }); }); } catch (e) {}",
  "      localStorage.setItem('demo_epoch', ep);",
  '    }',
  '  } catch (e) {}',
  '})();',
  '(function () {',
  "  var FN = /\\b(rmPushClient|rmPullForClient|rmSendQuote|rmSaveSettings|rmRunTest|rmRenderDiag|rmImpAsk|rmImpDel|rmCatalogSync|rmSync|jbt[A-Za-z]*|jobber[A-Za-z]*|clientJobber[A-Za-z]*|rptSetSource|cimp[A-Za-z]*|rltOpenReview)\\s*\\(/;",
  "  var IDS = ['rm-backend-url','rm-source','rm-settings','rm-diag','lai-int-jobber','rmimp','rm-imp','cimp'];",
  '  function sweep(root) {',
  '    try {',
  "      (root || document).querySelectorAll('[onclick]').forEach(function (el) { if (FN.test(el.getAttribute('onclick') || '')) { el.style.display = 'none'; el.setAttribute('data-demo-removed', 'integration'); } });",
  "      IDS.forEach(function (id) { var el = document.getElementById(id); if (el) { var box = el.closest('.card,.lai-int,.set-card,.rm-card,section,fieldset') || el; box.style.display = 'none'; box.setAttribute('data-demo-removed', 'integration'); } });",
  "      document.querySelectorAll('.lai-int-future,.rpt-src').forEach(function (el) { el.style.display = 'none'; });",
  '    } catch (e) { /* never break the app */ }',
  '  }',
  "  try { localStorage.setItem('rpt_source', 'app'); localStorage.setItem('lfs_report_source', 'app'); } catch (e) {}",
  "  document.addEventListener('DOMContentLoaded', function () { sweep(); new MutationObserver(function () { sweep(); }).observe(document.body, { childList: true, subtree: true }); });",
  '})();',
  '',
].join('\n');

function walk(d, out) { out = out || []; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p, out); else out.push(p); } return out; }

function apply(app) {
  const r = { removedFiles: [], wordingFiles: 0 };
  ['jobber.html'].forEach(function (f) { const p = path.join(app, 'public', f); if (fs.existsSync(p)) { fs.rmSync(p); r.removedFiles.push('public/' + f); } });
  // server guard, called first thing for every request
  const sp = path.join(app, 'server.js');
  let s = fs.readFileSync(sp, 'utf8');
  const at = s.indexOf('const server = http.createServer(function (req, res) {');
  if (at < 0) throw new Error('integrations: server.js request handler not found — update os/integrations.js');
  s = s.slice(0, at) + GUARD + s.slice(at).replace('const server = http.createServer(function (req, res) {', 'const server = http.createServer(function (req, res) {\n  if (__demoBlocked(req, res)) return;');
  fs.writeFileSync(sp, s);
  // page script
  fs.writeFileSync(path.join(app, 'public', 'demo-standalone.js'), HIDE_SCRIPT);
  const idx = path.join(app, 'public', 'index.html');
  let h = fs.readFileSync(idx, 'utf8');
  if (h.indexOf('/demo-standalone.js') < 0) h = h.replace('</head>', '<script src="/demo-standalone.js"></script>\n</head>');
  // the demo has a year of history: every app feature that switched on at a recent go-live date applies to all of it
  h = h.replace(/var PO_AUTO_SINCE='[0-9T:\-Z]+';/, "var PO_AUTO_SINCE='2020-01-01T00:00:00Z';");
  // the customer sees the app's own quote number (the operating app showed the outside system's quote number here)
  h = h.replace("qn:(q&&q.rmQuoteNo)?String(q.rmQuoteNo):String(Math.floor(Math.random()*9000)+1000),", "qn:(q&&q.rmQuoteNo)?String(q.rmQuoteNo):(q&&q.quoteNo?String(q.quoteNo):String(Math.floor(Math.random()*9000)+1000)),");
  // Management screens that exist only to bring records in from the outside system
  h = h.replace(/function reg\(\)\{ if\(typeof window\.lfsMgmtRegister==='function'\)window\.lfsMgmtRegister\(\{ id:NAV, icon:'📥', label:'Import customers'/, "function reg(){ return; if(typeof window.lfsMgmtRegister==='function')window.lfsMgmtRegister({ id:NAV, icon:'📥', label:'Import customers'");
  fs.writeFileSync(idx, h);
  // wording in everything the copy shows (whole words only: code names such as rmCatseq, ROLLMASTER_MOCK, clientJobberBlockHTML stay)
  walk(app).forEach(function (f) {
    if (!/\.(html|js|json|css|txt|webmanifest)$/.test(f) || /pdfjs/.test(f)) return;
    const t = fs.readFileSync(f, 'utf8'); let n = t;
    WORDING.forEach(function (w) { n = n.replace(new RegExp('(?<![A-Za-z0-9_$])(?:' + w[0].source + ')(?![A-Za-z0-9_$])', w[0].flags), w[1]); });
    if (n !== t) { fs.writeFileSync(f, n); r.wordingFiles++; }
  });
  return r;
}

/** The integrations' names where people or records would see them: page text and data, not code identifiers or comments. */
function scanLeftovers(dirs) {
  const hits = [];
  dirs.forEach(function (d) {
    if (!fs.existsSync(d)) return;
    walk(d).forEach(function (f) {
      if (!/\.(html|js|json|jsonl|txt|csv|ndjson)$/.test(f) || /pdfjs/.test(f)) return;
      let t = fs.readFileSync(f, 'utf8');
      if (/\.js$/.test(f) || /\.html$/.test(f)) t = t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1');   // comments are not shown
      const re = /(?<![A-Za-z0-9_$])(RollMaster|Jobber)(?![A-Za-z0-9_$])/g; let m;
      while ((m = re.exec(t))) { hits.push({ file: path.relative(d, f), text: t.slice(Math.max(0, m.index - 50), m.index + 60).replace(/\n/g, ' ') }); if (hits.length > 500) return; }
    });
  });
  return hits;
}

module.exports = { apply, scanLeftovers, BLOCK_RE };
