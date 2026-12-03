'use strict';
/**
 * Dependency-free PDF text extractor (fallback used when `pdftotext` is absent).
 * Uses only Node's built-in zlib.
 *
 * Handles modern, digitally-produced PDFs — including Microsoft Word / LibreOffice
 * "Export to PDF" output (PDF 1.5+), which uses:
 *   - compressed cross-reference + OBJECT STREAMS (/ObjStm) that pack most objects,
 *   - embedded SUBSET fonts whose glyph codes are only meaningful via a /ToUnicode CMap.
 * So this extractor: expands object streams, walks the real page tree, decodes ONLY
 * page content streams (never font/image binaries), and maps character codes back to
 * text through each font's ToUnicode CMap. It is best-effort and never throws — it
 * returns whatever text it recovered; the ingestion pipeline decides if that's enough.
 *
 * It does NOT do OCR. Image-only/scanned PDFs still yield little text (and ingestion
 * will reject them). Primary extraction remains poppler's pdftotext (see pdfExtract.js).
 */
const zlib = require('zlib');

function latin1(buf) { return buf.latin1Slice(0, buf.length); }

function inflate(raw) {
  try { return zlib.inflateSync(raw); }
  catch (e) { try { return zlib.inflateRawSync(raw); } catch (e2) { return null; } }
}

// ---- locate top-level "N G obj ... endobj" objects with correct BYTE offsets ----
function scanTopObjects(buf) {
  const s = latin1(buf);
  const objs = Object.create(null);
  const order = [];
  const re = /(\d+)\s+\d+\s+obj\b/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const num = parseInt(m[1], 10);
    const bodyStart = re.lastIndex;                       // byte offset (latin1 == bytes)
    const endObj = s.indexOf('endobj', bodyStart);
    const end = endObj < 0 ? s.length : endObj;
    // stream?
    let dict = s.slice(bodyStart, end);
    let streamRaw = null;
    const sPos = dict.indexOf('stream');
    if (sPos >= 0) {
      // dict is everything before 'stream'
      const dictOnly = dict.slice(0, sPos);
      let dataStart = bodyStart + sPos + 6;               // after 'stream'
      if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
      else if (buf[dataStart] === 0x0a || buf[dataStart] === 0x0d) dataStart += 1;
      const esPos = s.indexOf('endstream', dataStart);
      const dataEnd = esPos < 0 ? end : esPos;
      streamRaw = buf.slice(dataStart, dataEnd);
      dict = dictOnly;
    }
    objs[num] = { num: num, dict: dict, streamRaw: streamRaw, at: m.index };
    order.push(num);
  }
  return { objs: objs, order: order };
}

function hasFlate(dict) { return /\/FlateDecode/.test(dict); }

function decodeStream(o) {
  if (!o || !o.streamRaw) return null;
  if (hasFlate(o.dict)) return inflate(o.streamRaw);
  return o.streamRaw; // unfiltered
}

// ---- expand /ObjStm so objects packed inside them become resolvable ----
function expandObjStreams(top) {
  const extra = Object.create(null);
  Object.keys(top.objs).forEach(function (k) {
    const o = top.objs[k];
    if (!/\/Type\s*\/ObjStm/.test(o.dict)) return;
    const data = decodeStream(o);
    if (!data) return;
    const txt = latin1(data);
    const nM = o.dict.match(/\/N\s+(\d+)/);
    const firstM = o.dict.match(/\/First\s+(\d+)/);
    if (!nM || !firstM) return;
    const N = parseInt(nM[1], 10), First = parseInt(firstM[1], 10);
    // header: N pairs of "objnum offset"
    const header = txt.slice(0, First).trim().split(/\s+/).map(Number);
    for (let i = 0; i < N; i++) {
      const onum = header[i * 2], off = header[i * 2 + 1];
      if (onum == null || off == null) continue;
      const bodyStart = First + off;
      const bodyEnd = (i + 1 < N) ? (First + header[(i + 1) * 2 + 1]) : txt.length;
      extra[onum] = { num: onum, dict: txt.slice(bodyStart, bodyEnd), streamRaw: null, fromObjStm: true };
    }
  });
  return extra;
}

function makeResolver(top, extra) {
  return function resolve(num) { return top.objs[num] || extra[num] || null; };
}

function parseRefs(str) {
  const refs = []; const rr = /(\d+)\s+\d+\s+R/g; let m;
  while ((m = rr.exec(str)) !== null) refs.push(parseInt(m[1], 10));
  return refs;
}

// ---- page tree ----
function collectPages(resolve, top, extra) {
  // find catalog
  let catalog = null;
  [top.objs, extra].forEach(function (set) {
    for (const k in set) { if (!catalog && /\/Type\s*\/Catalog/.test(set[k].dict)) catalog = set[k]; }
  });
  const pages = [];
  const seen = new Set();
  function walk(num, depth) {
    if (depth > 50 || seen.has(num)) return; seen.add(num);
    const o = resolve(num); if (!o) return;
    if (/\/Type\s*\/Pages\b/.test(o.dict)) {
      const kidsM = o.dict.match(/\/Kids\s*\[([^\]]*)\]/);
      if (kidsM) parseRefs(kidsM[1]).forEach(function (kn) { walk(kn, depth + 1); });
    } else if (/\/Type\s*\/Page\b/.test(o.dict)) {
      pages.push(o);
    }
  }
  if (catalog) {
    const pm = catalog.dict.match(/\/Pages\s+(\d+)\s+\d+\s+R/);
    if (pm) walk(parseInt(pm[1], 10), 0);
  }
  if (pages.length) return pages;
  // fallback: all /Page objects, top-level in document order then objstm ones
  const fb = [];
  top.order.forEach(function (num) { const o = top.objs[num]; if (o && /\/Type\s*\/Page\b/.test(o.dict) && !/\/Type\s*\/Pages\b/.test(o.dict)) fb.push(o); });
  Object.keys(extra).forEach(function (k) { const o = extra[k]; if (/\/Type\s*\/Page\b/.test(o.dict) && !/\/Type\s*\/Pages\b/.test(o.dict)) fb.push(o); });
  return fb;
}

// ---- ToUnicode CMap parsing ----
function hexToStr(hex) {
  hex = hex.replace(/\s+/g, ''); if (hex.length % 2) hex += '0';
  let out = '';
  for (let i = 0; i + 3 < hex.length + 1 && i + 4 <= hex.length; i += 4) {
    out += String.fromCharCode(parseInt(hex.substr(i, 4), 16));
  }
  if (hex.length % 4 !== 0) { /* trailing 2 hex -> single byte char */ const tail = hex.slice(hex.length - (hex.length % 4)); if (tail.length === 2) out += String.fromCharCode(parseInt(tail, 16)); }
  return out;
}
function parseToUnicode(txt) {
  const map = new Map();
  let codeBytes = 1;
  // bfchar
  let m;
  const bcRe = /beginbfchar([\s\S]*?)endbfchar/g;
  while ((m = bcRe.exec(txt)) !== null) {
    const body = m[1];
    const pairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g; let p;
    while ((p = pairRe.exec(body)) !== null) {
      const src = p[1]; codeBytes = Math.max(codeBytes, Math.ceil(src.length / 2));
      map.set(parseInt(src, 16), hexToStr(p[2]));
    }
  }
  // bfrange
  const brRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = brRe.exec(txt)) !== null) {
    const body = m[1];
    // form A: <lo> <hi> <dst>
    const aRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g; let a;
    while ((a = aRe.exec(body)) !== null) {
      const lo = parseInt(a[1], 16), hi = parseInt(a[2], 16); codeBytes = Math.max(codeBytes, Math.ceil(a[1].length / 2));
      let dst = parseInt(a[3], 16);
      for (let c = lo; c <= hi && c - lo < 65536; c++) { map.set(c, String.fromCharCode(dst + (c - lo))); }
    }
    // form B: <lo> <hi> [ <d0> <d1> ... ]
    const bRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([\s\S]*?)\]/g; let b;
    while ((b = bRe.exec(body)) !== null) {
      const lo = parseInt(b[1], 16); codeBytes = Math.max(codeBytes, Math.ceil(b[1].length / 2));
      const dsts = b[3].match(/<([0-9A-Fa-f]+)>/g) || [];
      dsts.forEach(function (d, i) { map.set(lo + i, hexToStr(d.replace(/[<>]/g, ''))); });
    }
  }
  return { map: map, codeBytes: codeBytes };
}

// ---- build per-page font -> ToUnicode map ----
function pageFonts(pageDict, resolve) {
  const fonts = Object.create(null);
  // /Resources may be inline or a ref
  let resStr = null;
  const rRef = pageDict.match(/\/Resources\s+(\d+)\s+\d+\s+R/);
  if (rRef) { const o = resolve(parseInt(rRef[1], 10)); if (o) resStr = o.dict; }
  if (!resStr) { const rInline = pageDict.match(/\/Resources\s*<<([\s\S]*?)>>\s*(?:\/|>>|$)/); if (rInline) resStr = rInline[1]; }
  if (!resStr) return fonts;
  // /Font << /F1 10 0 R ... >>  (inline) or ref
  let fontStr = null;
  const fRef = resStr.match(/\/Font\s+(\d+)\s+\d+\s+R/);
  if (fRef) { const o = resolve(parseInt(fRef[1], 10)); if (o) fontStr = o.dict; }
  if (!fontStr) { const fInline = resStr.match(/\/Font\s*<<([\s\S]*?)>>/); if (fInline) fontStr = fInline[1]; }
  if (!fontStr) return fonts;
  const entryRe = /\/([A-Za-z0-9_.+\-]+)\s+(\d+)\s+\d+\s+R/g; let e;
  while ((e = entryRe.exec(fontStr)) !== null) {
    const name = e[1]; const fo = resolve(parseInt(e[2], 10)); if (!fo) continue;
    const isCID = /\/Subtype\s*\/Type0\b/.test(fo.dict);
    let toUni = null, codeBytes = isCID ? 2 : 1;
    const tuM = fo.dict.match(/\/ToUnicode\s+(\d+)\s+\d+\s+R/);
    if (tuM) {
      const tuo = resolve(parseInt(tuM[1], 10));
      const data = tuo ? decodeStream(tuo) : null;
      if (data) { const parsed = parseToUnicode(latin1(data)); toUni = parsed.map; codeBytes = parsed.codeBytes || codeBytes; }
    }
    fonts[name] = { toUni: toUni, codeBytes: codeBytes, cid: isCID };
  }
  return fonts;
}

// ---- decode a PDF string's bytes to text using the current font ----
function mapString(bytes, font) {
  const cb = (font && font.codeBytes) || 1;
  const map = font && font.toUni;
  let out = '';
  if (cb === 2) {
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      const code = (bytes.charCodeAt(i) << 8) | bytes.charCodeAt(i + 1);
      out += (map && map.has(code)) ? map.get(code) : '';
    }
  } else {
    for (let i = 0; i < bytes.length; i++) {
      const code = bytes.charCodeAt(i) & 0xff;
      out += (map && map.has(code)) ? map.get(code) : String.fromCharCode(code);
    }
  }
  return out;
}

// ---- parse a literal (...) string into raw byte chars ----
function readLiteral(content, start) {
  let depth = 1, j = start, str = '';
  while (j < content.length && depth > 0) {
    const ch = content[j];
    if (ch === '\\') {
      const nx = content[j + 1];
      if (nx === 'n') str += '\n'; else if (nx === 'r') str += '\r'; else if (nx === 't') str += '\t';
      else if (nx === 'b') str += '\b'; else if (nx === 'f') str += '\f';
      else if (nx === '(' || nx === ')' || nx === '\\') str += nx;
      else if (nx >= '0' && nx <= '7') { let oct = nx, k = j + 2, c = 0; while (k < content.length && c < 2 && content[k] >= '0' && content[k] <= '7') { oct += content[k]; k++; c++; } str += String.fromCharCode(parseInt(oct, 8) & 0xff); j = k; continue; }
      else str += nx;
      j += 2; continue;
    }
    if (ch === '(') { depth++; str += ch; j++; continue; }
    if (ch === ')') { depth--; if (depth === 0) { j++; break; } str += ch; j++; continue; }
    str += ch; j++;
  }
  return { str: str, end: j };
}

// ---- extract text from a single page's content with font awareness ----
function extractPageText(content, fonts) {
  let out = '';
  let curFont = null;
  let lastName = null;
  const n = content.length;
  let i = 0;
  function emitStr(bytes) { out += mapString(bytes, curFont); }
  while (i < n) {
    const ch = content[i];
    // name token
    if (ch === '/') { let j = i + 1; let nm = ''; while (j < n && !/[\s/<>\[\]()]/.test(content[j])) { nm += content[j]; j++; } lastName = nm; i = j; continue; }
    // literal string
    if (ch === '(') { const r = readLiteral(content, i + 1); emitStr(r.str); i = r.end; continue; }
    // hex string or dict
    if (ch === '<') {
      if (content[i + 1] === '<') { i += 2; continue; } // dict open
      let j = i + 1, hex = ''; while (j < n && content[j] !== '>') { hex += content[j]; j++; }
      hex = hex.replace(/[^0-9A-Fa-f]/g, ''); if (hex.length % 2) hex += '0';
      let bytes = ''; for (let k = 0; k < hex.length; k += 2) bytes += String.fromCharCode(parseInt(hex.substr(k, 2), 16));
      emitStr(bytes); i = j + 1; continue;
    }
    // TJ array
    if (ch === '[') {
      let j = i + 1;
      while (j < n && content[j] !== ']') {
        if (content[j] === '(') { const r = readLiteral(content, j + 1); emitStr(r.str); j = r.end; continue; }
        if (content[j] === '<') { let k = j + 1, hex = ''; while (k < n && content[k] !== '>') { hex += content[k]; k++; } hex = hex.replace(/[^0-9A-Fa-f]/g, ''); if (hex.length % 2) hex += '0'; let bytes = ''; for (let q = 0; q < hex.length; q += 2) bytes += String.fromCharCode(parseInt(hex.substr(q, 2), 16)); emitStr(bytes); j = k + 1; continue; }
        // number -> big negative kerning means a space between words
        const numM = content.slice(j).match(/^\s*(-?\d+\.?\d*)/);
        if (numM) { const v = parseFloat(numM[1]); if (v <= -120) out += ' '; j += numM[0].length; continue; }
        j++;
      }
      i = j + 1; continue;
    }
    // operators (letters, possibly with *) — detect Tf / Td / TD / T* / Tj / ' / "
    if (/[A-Za-z']/.test(ch) || ch === '"') {
      let j = i; let op = ''; while (j < n && /[A-Za-z*'"\d]/.test(content[j])) { op += content[j]; j++; }
      if (op === 'Tf') { curFont = fonts[lastName] || curFont; }
      else if (op === 'Td' || op === 'TD' || op === 'T*') { out += '\n'; }
      else if (op === "'" || op === '"') { out += '\n'; }
      i = j; continue;
    }
    i++;
  }
  return out;
}

function cleanup(t) {
  return t.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function extract(buf) {
  let top, extra, resolve, pagesObjs;
  try {
    top = scanTopObjects(buf);
    extra = expandObjStreams(top);
    resolve = makeResolver(top, extra);
    pagesObjs = collectPages(resolve, top, extra);
  } catch (e) { return [{ page: 1, text: '' }]; }

  const pages = [];
  if (pagesObjs.length) {
    pagesObjs.forEach(function (po, idx) {
      let text = '';
      try {
        const fonts = pageFonts(po.dict, resolve);
        // /Contents: single ref or array of refs
        let contentNums = [];
        const cArr = po.dict.match(/\/Contents\s*\[([^\]]*)\]/);
        const cRef = po.dict.match(/\/Contents\s+(\d+)\s+\d+\s+R/);
        if (cArr) contentNums = parseRefs(cArr[1]);
        else if (cRef) contentNums = [parseInt(cRef[1], 10)];
        let content = '';
        contentNums.forEach(function (cn) { const o = resolve(cn); const d = decodeStream(o); if (d) content += latin1(d) + '\n'; });
        text = cleanup(extractPageText(content, fonts));
      } catch (e) { text = ''; }
      pages.push({ page: idx + 1, text: text });
    });
  } else {
    pages.push({ page: 1, text: '' });
  }
  return pages;
}

module.exports = { extract: extract, _parseToUnicode: parseToUnicode };
