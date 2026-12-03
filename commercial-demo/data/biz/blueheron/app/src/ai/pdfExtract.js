'use strict';
/**
 * PDF -> per-page plain text, with full diagnostics.
 *
 * Primary:  `pdftotext -layout` (poppler-utils) when found — fast, accurate, handles
 *   Word/LibreOffice "Export to PDF" (object streams, subset fonts) out of the box.
 *   Poppler is located robustly: PDFTOTEXT_CMD, then PATH, then the common install
 *   locations (Homebrew on Apple Silicon /opt/homebrew/bin and Intel /usr/local/bin,
 *   and /usr/bin) — because a GUI-launched Node often has a minimal PATH that omits
 *   Homebrew, which otherwise looks like "poppler isn't installed".
 * Fallback:  a dependency-free pure-Node reader (./pdfTextJs) that expands object
 *   streams, walks the page tree, decodes only content streams, and maps codes via
 *   each font's ToUnicode CMap. Works for text-based Word/LibreOffice PDFs with no
 *   system binary at all.
 *
 * Returns { pages:[{page,text}], extractor, diagnostics }.
 * diagnostics is always populated (even on failure) so callers can log/surface exactly
 * what happened: bytes, %PDF header, poppler path, per-extractor char counts, sample text.
 */
const { execFile, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../config');
const logger = require('../logger');

const POPPLER_CANDIDATES = [
  config.ai.pdftotextCmd,
  'pdftotext',
  '/opt/homebrew/bin/pdftotext',   // macOS Apple Silicon (Homebrew)
  '/usr/local/bin/pdftotext',      // macOS Intel (Homebrew) / many Linux
  '/usr/bin/pdftotext',            // Linux distro package
  '/opt/local/bin/pdftotext',      // MacPorts
];

let _popplerPath; // cached ('' = checked, not found)
function findPdftotext() {
  if (config.ai.disablePoppler) return '';
  if (_popplerPath !== undefined) return _popplerPath;
  _popplerPath = '';
  for (let i = 0; i < POPPLER_CANDIDATES.length; i++) {
    const cand = POPPLER_CANDIDATES[i];
    if (!cand) continue;
    try {
      if (cand.indexOf('/') >= 0) { if (fs.existsSync(cand)) { execFileSync(cand, ['-v'], { stdio: 'ignore', timeout: 5000 }); _popplerPath = cand; break; } }
      else { execFileSync(cand, ['-v'], { stdio: 'ignore', timeout: 5000 }); _popplerPath = cand; break; } // resolved via PATH
    } catch (e) { /* try next */ }
  }
  return _popplerPath;
}
function popplerAvailable() { return !!findPdftotext(); }

function runPdftotext(pdfPath) {
  const bin = findPdftotext();
  if (!bin) return Promise.reject(new Error('poppler_not_found'));
  return new Promise(function (resolve, reject) {
    const outFile = path.join(os.tmpdir(), 'lai_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.txt');
    execFile(bin, ['-layout', '-enc', 'UTF-8', pdfPath, outFile], { timeout: 120000, maxBuffer: 64 * 1024 * 1024 }, function (err) {
      if (err) { try { fs.unlinkSync(outFile); } catch (e) {} return reject(err); }
      try { const txt = fs.readFileSync(outFile, 'utf8'); fs.unlinkSync(outFile); resolve(txt); }
      catch (e) { reject(e); }
    });
  });
}

function splitPages(fullText) {
  const parts = fullText.split('\f');
  while (parts.length > 1 && parts[parts.length - 1].trim() === '') parts.pop();
  return parts.map(function (t, i) { return { page: i + 1, text: t }; });
}
function nonSpaceChars(pages) { return pages.reduce(function (n, p) { return n + (p.text || '').replace(/\s+/g, '').length; }, 0); }
function sampleOf(pages, len) {
  const joined = pages.map(function (p) { return p.text; }).join(' ').replace(/\s+/g, ' ').trim();
  return joined.slice(0, len || 200);
}

/** Quick structural probe independent of extraction (for diagnostics). */
function probe(buffer) {
  const head = buffer.slice(0, 1024).latin1Slice(0, Math.min(1024, buffer.length));
  const headerIdx = head.indexOf('%PDF-');
  const version = headerIdx >= 0 ? head.substr(headerIdx, 8) : null;
  const latinAll = buffer.latin1Slice(0, buffer.length);
  const pageCount = (latinAll.match(/\/Type\s*\/Page\b(?!s)/g) || []).length; // rough; ObjStm-packed pages won't all show
  const hasObjStm = /\/ObjStm/.test(latinAll);
  const encrypted = /\/Encrypt\b/.test(latinAll);
  return { bytes: buffer.length, pdfHeader: version, looksPdf: headerIdx === 0, approxPageMarkers: pageCount, objectStreams: hasObjStm, encrypted: encrypted };
}

/** Full extraction with diagnostics. Throws NO_TEXT (err.diagnostics attached) only after trying everything. */
async function extractBufferDiag(buffer) {
  const diag = { stage: 'upload', bytes: buffer ? buffer.length : 0, poppler: { available: popplerAvailable(), path: findPdftotext() || null }, attempts: [] };
  if (!buffer || !buffer.length) { diag.stage = 'upload'; const e = new Error('empty_upload'); e.code = 'EMPTY'; e.diagnostics = diag; throw e; }
  Object.assign(diag, probe(buffer));
  if (!diag.looksPdf) { const e = new Error('not_a_pdf'); e.code = 'NOT_PDF'; e.diagnostics = diag; throw e; }
  if (diag.encrypted) logger.warn('pdf_extract: document advertises /Encrypt — extraction may be partial');

  diag.stage = 'extract';
  const tmp = path.join(os.tmpdir(), 'lai_in_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.pdf');
  fs.writeFileSync(tmp, buffer);
  let pages = null, extractor = null;
  try {
    // 1) poppler
    if (popplerAvailable()) {
      try {
        const txt = await runPdftotext(tmp);
        const p = splitPages(txt); const chars = nonSpaceChars(p);
        diag.attempts.push({ extractor: 'pdftotext', path: findPdftotext(), pages: p.length, chars: chars, sample: sampleOf(p) });
        if (chars > 200) { pages = p; extractor = 'pdftotext'; }
      } catch (e) {
        diag.attempts.push({ extractor: 'pdftotext', error: String(e && e.message || e) });
      }
    } else {
      diag.attempts.push({ extractor: 'pdftotext', skipped: 'poppler_not_found' });
    }
    // 2) pure-Node fallback
    if (!pages) {
      try {
        const js = require('./pdfTextJs');
        const p = js.extract(buffer); const chars = nonSpaceChars(p);
        diag.attempts.push({ extractor: 'pdftextjs', pages: p.length, chars: chars, sample: sampleOf(p) });
        if (chars > 200) { pages = p; extractor = 'pdftextjs'; }
      } catch (e) {
        diag.attempts.push({ extractor: 'pdftextjs', error: String(e && e.message || e) });
      }
    }
  } finally { try { fs.unlinkSync(tmp); } catch (e) {} }

  if (!pages) {
    diag.stage = 'extract_failed';
    const e = new Error('no_extractable_text');
    e.code = 'NO_TEXT';
    e.diagnostics = diag;
    throw e;
  }
  diag.stage = 'extracted';
  diag.chosenExtractor = extractor;
  diag.pageCount = pages.length;
  diag.charCount = nonSpaceChars(pages);
  diag.sample = sampleOf(pages);
  logger.info('pdf_extract ok', { extractor: extractor, pages: diag.pageCount, chars: diag.charCount, poppler: diag.poppler.path, sample: diag.sample.slice(0, 120) });
  return { pages: pages, extractor: extractor, diagnostics: diag };
}

async function extractBuffer(buffer) { return extractBufferDiag(buffer); }
async function extractFile(pdfPath) { return extractBufferDiag(fs.readFileSync(pdfPath)); }

/** Non-throwing diagnostic run for the admin self-test endpoint. */
async function diagnose(buffer) {
  try { const r = await extractBufferDiag(buffer); return { ok: true, extractor: r.extractor, diagnostics: r.diagnostics }; }
  catch (e) { return { ok: false, error: (e && e.code) || 'error', message: String(e && e.message || e), diagnostics: (e && e.diagnostics) || null }; }
}

module.exports = {
  extractFile: extractFile, extractBuffer: extractBuffer, diagnose: diagnose,
  popplerAvailable: popplerAvailable, findPdftotext: findPdftotext, probe: probe, splitPages: splitPages,
};
