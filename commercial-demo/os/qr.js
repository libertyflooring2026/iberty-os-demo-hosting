'use strict';
/**
 * QR code encoder with no dependencies, for the hosted demo's presenter screen (the visitor scans it to start a demo).
 * Byte mode, error correction level M, versions 1–10 (up to 213 bytes: plenty for an invitation link).
 *
 *   matrix(text)          → array of rows of booleans (true = dark), without the quiet zone
 *   svg(text, opts)       → an SVG string with a 4-module quiet zone ({ size: pixels, dark, light })
 *
 * Follows ISO/IEC 18004: Reed–Solomon over GF(256) (poly 0x11D), the eight data masks with the standard penalty
 * rules, BCH-coded format and version information.
 */

// [data codewords, EC codewords per block, blocks in group 1, data per block g1, blocks in group 2, data per block g2]
const M_TABLE = [null,
  [16, 10, 1, 16, 0, 0], [28, 16, 1, 28, 0, 0], [44, 26, 1, 44, 0, 0], [64, 18, 2, 32, 0, 0], [86, 24, 2, 43, 0, 0],
  [108, 16, 4, 27, 0, 0], [124, 18, 4, 31, 0, 0], [154, 22, 2, 38, 2, 39], [182, 22, 3, 36, 2, 37], [216, 26, 4, 43, 1, 44]];
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
const REMAINDER = [0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0];

function gfMul(x, y) { let z = 0; for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((y >>> i) & 1) * x; } return z & 0xFF; }
function rsDivisor(degree) {
  const r = new Array(degree).fill(0); r[degree - 1] = 1; let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < r.length; j++) { r[j] = gfMul(r[j], root); if (j + 1 < r.length) r[j] ^= r[j + 1]; }
    root = gfMul(root, 0x02);
  }
  return r;
}
function rsRemainder(data, div) {
  const r = new Array(div.length).fill(0);
  for (const b of data) { const f = b ^ r.shift(); r.push(0); for (let i = 0; i < div.length; i++) r[i] ^= gfMul(div[i], f); }
  return r;
}

function codewords(bytes) {
  let v = 1; while (v <= 10 && bytes.length > Math.floor((M_TABLE[v][0] * 8 - 4 - (v < 10 ? 8 : 16)) / 8)) v++;
  if (v > 10) throw new Error('QR: text too long (' + bytes.length + ' bytes; the maximum is 213)');
  const T = M_TABLE[v], cap = T[0] * 8, bits = [];
  const put = function (val, n) { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(4, 4); put(bytes.length, v < 10 ? 8 : 16); for (const b of bytes) put(b, 8);
  put(0, Math.min(4, cap - bits.length)); while (bits.length % 8) bits.push(0);
  const data = []; for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let p = 0; data.length < T[0]; p ^= 1) data.push(p ? 0x11 : 0xEC);
  const blocks = [], div = rsDivisor(T[1]); let k = 0;
  for (let g = 0; g < 2; g++) for (let b = 0; b < T[2 + g * 2]; b++) { const d = data.slice(k, k + T[3 + g * 2]); k += d.length; blocks.push({ d: d, e: rsRemainder(d, div) }); }
  const out = [], maxD = Math.max.apply(null, blocks.map(function (b) { return b.d.length; }));
  for (let i = 0; i < maxD; i++) for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
  for (let i = 0; i < T[1]; i++) for (const b of blocks) out.push(b.e[i]);
  return { version: v, words: out };
}

function bch(value, poly, polyBits) {   // remainder of value · x^(polyBits-1) divided by poly
  let r = value << (polyBits - 1);
  for (let i = 31 - Math.clz32(r); i >= polyBits - 1; i--) if ((r >>> i) & 1) r ^= poly << (i - (polyBits - 1));
  return r;
}

function build(version, words, mask) {
  const n = version * 4 + 17;
  const m = []; const fn = [];
  for (let y = 0; y < n; y++) { m.push(new Array(n).fill(false)); fn.push(new Array(n).fill(false)); }
  const set = function (x, y, dark) { m[y][x] = !!dark; fn[y][x] = true; };
  for (let i = 0; i < n; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }   // timing
  const finder = function (cx, cy) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy; if (x < 0 || y < 0 || x >= n || y >= n) continue;
      const d = Math.max(Math.abs(dx), Math.abs(dy)); set(x, y, d !== 2 && d !== 4);
    }
  };
  finder(3, 3); finder(n - 4, 3); finder(3, n - 4);
  const al = ALIGN[version];
  for (const ay of al) for (const ax of al) {
    if ((ax === 6 && ay === 6) || (ax === 6 && ay === al[al.length - 1]) || (ax === al[al.length - 1] && ay === 6)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  // format (level M = 00) and version information
  const fmtData = (0 << 3) | mask, fmt = ((fmtData << 10) | bch(fmtData, 0x537, 11)) ^ 0x5412;
  const fb = function (i) { return (fmt >>> i) & 1; };
  for (let i = 0; i <= 5; i++) set(8, i, fb(i));
  set(8, 7, fb(6)); set(8, 8, fb(7)); set(7, 8, fb(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, fb(i));
  for (let i = 0; i < 8; i++) set(n - 1 - i, 8, fb(i));
  for (let i = 8; i < 15; i++) set(8, n - 15 + i, fb(i));
  set(8, n - 8, true);
  if (version >= 7) {
    const vb = (version << 12) | bch(version, 0x1F25, 13);
    for (let i = 0; i < 18; i++) { const bit = (vb >>> i) & 1, a = n - 11 + (i % 3), b = Math.floor(i / 3); set(a, b, bit); set(b, a, bit); }
  }
  // data, in the two-column zigzag
  const total = words.length * 8 + REMAINDER[version]; let i = 0;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j, up = ((right + 1) & 2) === 0, y = up ? n - 1 - vert : vert;
      if (fn[y][x] || i >= total) continue;
      m[y][x] = i < words.length * 8 ? ((words[i >>> 3] >>> (7 - (i & 7))) & 1) === 1 : false; i++;
    }
  }
  const MASK = [
    function (x, y) { return (x + y) % 2 === 0; }, function (x, y) { return y % 2 === 0; }, function (x) { return x % 3 === 0; },
    function (x, y) { return (x + y) % 3 === 0; }, function (x, y) { return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; },
    function (x, y) { return (x * y) % 2 + (x * y) % 3 === 0; }, function (x, y) { return ((x * y) % 2 + (x * y) % 3) % 2 === 0; },
    function (x, y) { return ((x + y) % 2 + (x * y) % 3) % 2 === 0; }][mask];
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!fn[y][x] && MASK(x, y)) m[y][x] = !m[y][x];
  return m;
}

function penalty(m) {
  const n = m.length; let p = 0, dark = 0;
  const lines = function (get) {
    for (let a = 0; a < n; a++) {
      let run = 1;
      for (let b = 1; b <= n; b++) {
        if (b < n && get(a, b) === get(a, b - 1)) { run++; continue; }
        if (run >= 5) p += 3 + (run - 5); run = 1;
      }
      for (let b = 0; b + 7 <= n; b++) {   // 1:1:3:1:1 finder-like pattern with 4 light modules on one side
        const s = [0, 1, 2, 3, 4, 5, 6].map(function (k) { return get(a, b + k); });
        if (s[0] && !s[1] && s[2] && s[3] && s[4] && !s[5] && s[6]) {
          const lightBefore = b >= 4 && [1, 2, 3, 4].every(function (k) { return !get(a, b - k); });
          const lightAfter = b + 11 <= n && [7, 8, 9, 10].every(function (k) { return !get(a, b + k); });
          if (lightBefore || lightAfter) p += 40;
        }
      }
    }
  };
  lines(function (y, x) { return m[y][x]; }); lines(function (x, y) { return m[y][x]; });
  for (let y = 0; y + 1 < n; y++) for (let x = 0; x + 1 < n; x++) { const c = m[y][x]; if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) p += 3; }
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (m[y][x]) dark++;
  p += Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10;
  return p;
}

function matrix(text) {
  const cw = codewords(Array.from(Buffer.from(String(text), 'utf8')));
  let best = null, bestP = Infinity;
  for (let mask = 0; mask < 8; mask++) { const m = build(cw.version, cw.words, mask), p = penalty(m); if (p < bestP) { bestP = p; best = m; } }
  return best;
}

function svg(text, opts) {
  opts = opts || {};
  const m = matrix(text), n = m.length, q = 4, size = opts.size || 320, dark = opts.dark || '#000', light = opts.light || '#fff';
  let d = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (m[y][x]) d += 'M' + (x + q) + ' ' + (y + q) + 'h1v1h-1z';
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + (n + 2 * q) + ' ' + (n + 2 * q) + '" width="' + size + '" height="' + size + '" shape-rendering="crispEdges" role="img" aria-label="QR code">' +
    '<rect width="100%" height="100%" fill="' + light + '"/><path d="' + d + '" fill="' + dark + '"/></svg>';
}

module.exports = { matrix, svg };
