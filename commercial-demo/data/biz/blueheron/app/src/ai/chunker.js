'use strict';
/**
 * Structure-aware chunker.
 *
 * Turns extracted pages into retrieval chunks that preserve the manual's real
 * structure (Section / Sub-section / Phase / Appendix / Appendix-item) and the
 * page each chunk came from. Chunk boundaries follow HEADINGS, not arbitrary
 * character counts, so a procedure and its conditions/exceptions stay together.
 * Over-long sections are split on paragraph boundaries with small overlap.
 *
 * Every chunk carries full source metadata — never an anonymous chunk:
 *   { chunkId, documentId, docKey, documentTitle, documentVersion,
 *     section, subsection, headingPath, pageStart, pageEnd, pageNumber, text }
 */
const config = require('../config');

const DASH = '[—–\\-]';
const RE = {
  section:   new RegExp('^\\s*Section\\s+(\\d+)\\s*' + DASH + '\\s*(.+?)\\s*$'),
  appendix:  new RegExp('^\\s*Appendix\\s+([A-Z])\\s*' + DASH + '\\s*(.+?)\\s*$'),
  subsec:    new RegExp('^\\s*(\\d+\\.\\d+(?:\\.\\d+)?)\\s*' + DASH + '\\s*(.+?)\\s*$'),
  appitem:   new RegExp('^\\s*([A-Z]\\.\\d+)\\s*' + DASH + '\\s*(.+?)\\s*$'),
  phase:     new RegExp('^\\s*Phase\\s+(\\d+)\\s*' + DASH + '\\s*(.+?)\\s*$'),
  topnamed:  new RegExp('^\\s*(How to Use This Manual|Closing\\s*' + DASH + '\\s*.+|Appendices)\\s*$'),
};
const HEADER_NOISE = /BLUE HERON FLOORING GROUP\s*\|\s*Flooring Consultant Operating Manual/i;

// A Table-of-Contents page: many lines are entries ending in a page number — either
// with dot-leaders (pdftotext -layout) or bare (the pure-Node fallback, which drops
// the leaders). Detecting both keeps page citations correct whichever extractor ran.
function isTocPage(text) {
  const lines = text.split('\n').filter(function (l) { return l.trim(); });
  if (!lines.length) return false;
  const dotted = lines.filter(function (l) { return /\.{4,}\s*\d+\s*$/.test(l); }).length;
  const tocEntry = lines.filter(function (l) {
    return /(Section\s+\d+|Appendix\s+[A-Z]|Phase\s+\d+|\d+\.\d+|[A-Z]\.\d+)\b.*\s\d{1,3}\s*$/.test(l);
  }).length;
  // dot-leader RUNS (>=6 dots) — the fallback puts leaders on their own lines, so this
  // catches TOC pages even when the page number is on a separate line.
  const dotLeaderLines = lines.filter(function (l) { return /\.{6,}/.test(l); }).length;
  const titled = /^\s*Table of Contents\s*$/m.test(text);
  return (dotted / lines.length > 0.3) || (tocEntry >= 5) || (dotLeaderLines >= 5) || (titled && dotLeaderLines >= 1);
}
// A heading line that ALSO ends in a page number (dot-leaders or bare) is a TOC entry,
// not a real section heading — never start a chunk from it.
function looksLikeTocEntry(line) {
  return /\.{4,}\s*\d+\s*$/.test(line) || /—.*\s\d{1,3}\s*$/.test(line) || /—.*\s\d{1,3}\s*$/.test(line);
}

function cleanLine(l) {
  return l.replace(/\s+$/,'').replace(/^\s+/,'');
}
function isFooterPageNum(l) { return /^\s*\d{1,3}\s*$/.test(l); }

function classify(line) {
  let m;
  if ((m = RE.section.exec(line)))  return { kind: 'section',  label: 'Section ' + m[1] + ' — ' + m[2].trim() };
  if ((m = RE.appendix.exec(line))) return { kind: 'section',  label: 'Appendix ' + m[1] + ' — ' + m[2].trim() };
  if ((m = RE.phase.exec(line)))    return { kind: 'subsec',   label: 'Phase ' + m[1] + ' — ' + m[2].trim() };
  if ((m = RE.subsec.exec(line)))   return { kind: 'subsec',   label: m[1] + ' — ' + m[2].trim() };
  if ((m = RE.appitem.exec(line)))  return { kind: 'subsec',   label: m[1] + ' — ' + m[2].trim() };
  if ((m = RE.topnamed.exec(line))) return { kind: 'section',  label: m[1].trim() };
  return null;
}

function splitLong(text, target, overlap) {
  if (text.length <= target * 1.6) return [text];
  const paras = text.split(/\n{2,}/);
  const out = [];
  let cur = '';
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i];
    if (cur && (cur.length + p.length + 2) > target) {
      out.push(cur.trim());
      // small overlap: carry the tail of the previous chunk for context continuity
      const tail = cur.slice(Math.max(0, cur.length - overlap));
      cur = (tail + '\n\n' + p);
    } else {
      cur = cur ? (cur + '\n\n' + p) : p;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  // very long single paragraphs: hard-wrap as a last resort
  const final = [];
  out.forEach(function (c) {
    if (c.length <= target * 2) { final.push(c); return; }
    for (let j = 0; j < c.length; j += (target - overlap)) final.push(c.slice(j, j + target));
  });
  return final;
}

/**
 * @param pages  [{page, text}]
 * @param meta   { documentId, docKey, documentTitle, documentVersion }
 * @returns      array of chunk objects
 */
function chunk(pages, meta) {
  const target = config.ai.chunkTargetChars;
  const overlap = config.ai.chunkOverlapChars;

  let section = meta.documentTitle || 'Document';
  let subsection = '';
  const raw = []; // { section, subsection, lines:[], pageStart, pageEnd }
  let cur = null;

  function flush() {
    if (cur && cur.lines.join('').trim()) raw.push(cur);
    cur = null;
  }
  function start(pageNo) {
    cur = { section: section, subsection: subsection, lines: [], pageStart: pageNo, pageEnd: pageNo };
  }

  pages.forEach(function (pg) {
    if (isTocPage(pg.text)) return; // skip Table of Contents
    const lines = pg.text.split('\n');
    lines.forEach(function (rawLine) {
      const line = cleanLine(rawLine);
      if (!line) { if (cur) cur.lines.push(''); return; }
      if (HEADER_NOISE.test(line)) return;          // repeating running header
      if (isFooterPageNum(line)) return;            // bare page-number footer
      const h = looksLikeTocEntry(line) ? null : classify(line);
      if (h) {
        flush();
        if (h.kind === 'section') { section = h.label; subsection = ''; }
        else { subsection = h.label; }
        start(pg.page);
        cur.lines.push(h.label);                    // keep heading text inside the chunk
        return;
      }
      if (!cur) start(pg.page);
      cur.lines.push(line);
      cur.pageEnd = pg.page;
    });
  });
  flush();

  // materialise chunks (splitting over-long sections)
  const chunks = [];
  let seq = 0;
  raw.forEach(function (r) {
    const body = r.lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!body) return;
    const parts = splitLong(body, target, overlap);
    parts.forEach(function (text, pi) {
      seq++;
      const headingPath = [r.section, r.subsection].filter(Boolean).join(' › ');
      chunks.push({
        chunkId: meta.documentId + '::c' + String(seq).padStart(4, '0') + (parts.length > 1 ? ('_' + (pi + 1)) : ''),
        documentId: meta.documentId,
        docKey: meta.docKey,
        documentTitle: meta.documentTitle,
        documentVersion: meta.documentVersion,
        section: r.section || meta.documentTitle,
        subsection: r.subsection || '',
        headingPath: headingPath,
        pageStart: r.pageStart,
        pageEnd: r.pageEnd,
        pageNumber: r.pageStart,
        text: text,
      });
    });
  });
  return chunks;
}

module.exports = { chunk: chunk, classify: classify };
