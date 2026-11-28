// Squeeze screenshots into the smallest PNG.
//
// A lossless PNG encoder written for make.fun's png-squeeze-01-run-20261127.
// v2: the representation screen (palette / grey / grey+alpha / RGB / RGBA,
// fixed filters + minsum + pairs + brute-force row choice, weighed by
// zlib-6) is followed by a zopfli-style optimal-parse DEFLATE: a hash-chain
// scanner collects record-breaking (length, distance) pairs per position, a
// shortest-path DP parses each ~256 KiB row-aligned segment under the
// block's real Huffman costs (iterated: parse -> recompute code lengths ->
// re-parse, package-merge for optimal length-limited codes), and blocks
// are emitted with a recursive split that keeps a split only when the two
// halves' exact bit costs beat the whole. The screen's own zlib-6 stream
// is kept as a floor, so the output never exceeds the screen winner.
//
// Runs as: node /bot/main.ts            (reads /input/<id>/image.png,
//                                        writes /output/<id>/image.png)
// Local test: node main.ts <input-dir> <output-dir>
// Deterministic: fixed work counts only, no clock, no randomness, no
// environment-dependent variation. Node 22, built-in modules only.

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const W = 1280;
const H = 720;
// Input/output directories: the grader's process driver hands them over as
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR (its stand-ins for the /input
// and /output mounts); the docker sandbox mounts /input and /output, so
// those are the defaults. Command-line paths win when given (local runs).
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? process.argv[2] ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? process.argv[3] ?? '/output';

// ---------------------------------------------------------------- PNG decode

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p - a < 0 ? a - p : p - a;
  const pb = p - b < 0 ? b - p : p - b;
  const pc = p - c < 0 ? c - p : p - c;
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function unfilter(f, row, out, up, bpp) {
  const n = row.length;
  if (f === 0) { out.set(row); return; }
  if (f === 1) {
    for (let i = 0; i < n; i++) out[i] = (row[i] - (i >= bpp ? row[i - bpp] : 0)) & 255;
    return;
  }
  if (f === 2) {
    if (!up) { out.set(row); return; }
    for (let i = 0; i < n; i++) out[i] = (row[i] - up[i]) & 255;
    return;
  }
  if (f === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = up ? up[i] : 0;
      out[i] = (row[i] - ((a + b) >> 1)) & 255;
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = up ? up[i] : 0;
    const c = i >= bpp && up ? up[i - bpp] : 0;
    out[i] = (row[i] - paeth(a, b, c)) & 255;
  }
}

function decodePng(buf) {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50) throw new Error('not a PNG');
  let pos = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || colorType !== 6) throw new Error('input must be 8-bit RGBA');
  if (w !== W || h !== H) throw new Error('input must be 1280x720');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * 4;
  const rgba = new Uint8Array(w * h * 4);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    const up = y > 0 ? rgba.subarray((y - 1) * stride, y * stride) : null;
    unfilter(f, row, out, up, 4);
  }
  return rgba;
}

function adler32(data) {
  const MOD = 65521;
  let a = 1, b = 0;
  let i = 0;
  while (i < data.length) {
    const end = Math.min(i + 5552, data.length);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= MOD; b %= MOD;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG write
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// Assemble the output PNG: IHDR, PLTE/tRNS when palette, one IDAT holding
// the single zlib stream, IEND. Bit depth is always 8, never interlaced.

function wrapDeflate(deflateBytes, filtered) {
  const zlib = new Uint8Array(2 + deflateBytes.length + 4);
  zlib[0] = 0x78; zlib[1] = 0x9c;
  zlib.set(deflateBytes, 2);
  new DataView(zlib.buffer).setUint32(2 + deflateBytes.length, adler32(filtered));
  return zlib;
}

// Encode one screenshot's RGBA pixels into a complete PNG file.
// Candidates: every palette order x every filter plan (five fixed, one
// adaptive). Rank them with the built-in zlib level 9 (fast), run this
// encoder's own DEFLATE on the best two, and keep the smallest PNG —
// the built-in's stream included, as a safety net for unusual data.

// ---------------------------------------------------------------- image forms

/** The image's pixels as 32-bit words (a copy when its bytes do not start on a word boundary). */
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** What the image holds: whether every pixel is opaque, whether every pixel is grey, and its colours when at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  // A colour as [r, g, b, a] whatever the platform's byte order: read back from the bytes, never from the word.
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS instead of an alpha channel: every pixel
 * opaque or that exact value at alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** A palette's entries in the order a trial writes them: the transparent ones first (by alpha), then by `order`. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

/** The palette form: {plte, trns, indices}. */
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** The sum of a filtered row's bytes read as signed (-128 to 127), absolute: the minimum-sum heuristic's cost. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

const BRUTE_CONTEXT = 32768;

const BRUTE_LEVEL = 4;

/** The fewest-distinct-pairs heuristic's cost: how many distinct pairs of neighbouring bytes a filtered row holds. */
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples), each row behind its filter byte, by
 * `choice`: a filter type (0 to 4) for every row, or 'minsum', 'pairs' or 'brute' (the header), the lower type on a tie;
 * written into `raw` when it is given.
 */
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/** The filter choices each form is screened with. */
const FILTERS = Object.freeze({
  palette: Object.freeze([0]),
  paletteByLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 4, 'minsum', 'pairs', 'brute']),
});

/** The forms the reference screens for an image: each {colourType, bpp, samples, plte, trns, filters}. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks take in its file (each 12 bytes of length, type and CRC around its data). */
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/**
 * The screen's winner for an image (the header's `screen`): its form, filter choice and filtered data, zlib's stream of
 * it at SCREEN and its weight (that stream's bytes and its form's PLTE and tRNS chunks); the first on a tie. Brute force
 * is screened unless `brute` is false.
 */
function screen(rgba, width, height, { brute = true } = {}) {
  let best = null;
  // The buffer the next choice is filtered into: a loser's, written again by a later choice of its size.
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      if (!brute && choice === 'brute') continue;
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      } else spare = data;
    }
  }
  return best;
}


/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
function pngOfForm(form, idat) {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W);
  dv.setUint32(4, H);
  ihdr[8] = 8;
  ihdr[9] = form.colourType;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), pngChunk('IHDR', ihdr)];
  if (form.plte !== null) parts.push(pngChunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(pngChunk('tRNS', form.trns));
  parts.push(pngChunk('IDAT', idat));
  parts.push(pngChunk('IEND', new Uint8Array(0)));
  return concatBytes(parts);
}

// ---------------------------------------------------------------- DEFLATE support

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Length code (257..285) for a match length, with its extra bits.

function lenCode(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (LEN_BASE[m] <= len) lo = m; else hi = m - 1; }
  return [257 + lo, LEN_EXTRA[lo], len - LEN_BASE[lo]];
}
function distCode(d) {
  let lo = 0, hi = 29;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (DIST_BASE[m] <= d) lo = m; else hi = m - 1; }
  return [lo, DIST_EXTRA[lo], d - DIST_BASE[lo]];
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  // Append `len` bits of `value`, least-significant bit first.
  writeBits(value, len) {
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 255);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  // Write a Huffman code: codes are emitted most-significant bit first,
  // so reverse the bits, then append least-significant bit first.
  writeCode(code, len) {
    let r = 0;
    for (let i = 0; i < len; i++) r = (r << 1) | ((code >> i) & 1);
    this.writeBits(r, len);
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 255);
    return Uint8Array.from(this.bytes);
  }
}

// Build length-limited Huffman code lengths from symbol frequencies.
// Two-queue tree build (leaves sorted by frequency, ties by symbol for
// determinism). Returns null when the tree is deeper than maxLen: a
// length-limited repair would leave the code incomplete, which the
// DEFLATE decoder rejects, so the caller falls back to fixed Huffman.

function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  // Node: [freq, symbol or -1, left, right]. Internal nodes go in q2.
  const nodes = [];
  const q1 = syms.map((s) => { nodes.push([freq[s], s, -1, -1]); return nodes.length - 1; });
  const q2 = [];
  let i1 = 0, i2 = 0;
  const takeMin = () => {
    if (i2 >= q2.length || (i1 < q1.length && nodes[q1[i1]][0] < nodes[q2[i2]][0])) return q1[i1++];
    if (i1 >= q1.length) return q2[i2++];
    // Equal frequencies: prefer the leaf (q1) for determinism.
    return nodes[q1[i1]][0] <= nodes[q2[i2]][0] ? q1[i1++] : q2[i2++];
  };
  while (q1.length - i1 + (q2.length - i2) > 1) {
    const a = takeMin();
    const b = takeMin();
    nodes.push([nodes[a][0] + nodes[b][0], -1, a, b]);
    q2.push(nodes.length - 1);
  }
  const root = q2.length - i2 === 1 ? q2[i2] : q1[i1];
  const stack = [[root, 0]];
  let maxDepth = 0;
  while (stack.length) {
    const [ni, d] = stack.pop();
    const nd = nodes[ni];
    if (nd[1] >= 0) { lengths[nd[1]] = d; if (d > maxDepth) maxDepth = d; }
    else { stack.push([nd[2], d + 1]); stack.push([nd[3], d + 1]); }
  }
  if (maxDepth > maxLen) return null;
  return lengths;
}

function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l) { codes[s] = nextCode[l]; nextCode[l]++; }
  }
  return codes;
}

// The order the code-length code's lengths are written in.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// RLE-encode the literal/length + distance code lengths with the
// code-length alphabet (16 = repeat previous 3-6, 17 = 3-10 zeros,
// 18 = 11-138 zeros). Returns the symbol stream and its frequencies.

function encodeCodeLengths(litLen, distLen) {
  const all = new Uint8Array(litLen.length + distLen.length);
  all.set(litLen, 0);
  all.set(distLen, litLen.length);
  const syms = [];
  const freq = new Uint32Array(19);
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        syms.push(18); syms.push(take - 11); freq[18]++;
        run -= take; i += take;
      }
      if (run >= 3) {
        syms.push(17); syms.push(run - 3); freq[17]++;
        i += run; run = 0;
      }
      while (run > 0) { syms.push(0); freq[0]++; i++; run--; }
    } else {
      syms.push(v); freq[v]++; i++;
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        syms.push(16); syms.push(take - 3); freq[16]++;
        run -= take; i += take;
      }
      while (run > 0) { syms.push(v); freq[v]++; i++; run--; }
    }
  }
  return { syms, freq };
}

const FIXED_LIT_LEN = new Uint8Array(288);
for (let s = 0; s < 144; s++) FIXED_LIT_LEN[s] = 8;
for (let s = 144; s < 256; s++) FIXED_LIT_LEN[s] = 9;
for (let s = 256; s < 280; s++) FIXED_LIT_LEN[s] = 7;
for (let s = 280; s < 288; s++) FIXED_LIT_LEN[s] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
// Blocks that fell back to fixed Huffman (diagnostic counter).
let fixedFallbackBlocks = 0;

// Write one fixed-Huffman DEFLATE block for tokens [start, end).

// ---------------------------------------------------------------- optimal-parse DEFLATE

// ------------------------------------------------------------ package-merge
// Optimal length-limited Huffman code lengths (package-merge algorithm).
// freq: array of counts (any length). maxLen: length limit (15 or 7).
// Returns Uint8Array of code lengths (0 for unused symbols). Guarantees a
// complete prefix code whenever >= 2 symbols are used.
function packageMergeLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) syms.push(s);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  // Items: { w, sym } leaf (sym >= 0) or { w, l, r } package (sym === -1).
  // lists[level] for level = maxLen .. 1; we build from the deepest up.
  // A_L = leaves sorted by weight. A_{i} = merge(leaves, package(A_{i+1})).
  let cur = syms.map((s) => ({ w: freq[s], sym: s, l: null, r: null }));
  for (let level = maxLen - 1; level >= 1; level--) {
    // package cur: pair consecutive items (0,1), (2,3), ... (drop odd tail)
    const pkgs = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      pkgs.push({ w: cur[i].w + cur[i + 1].w, sym: -1, l: cur[i], r: cur[i + 1] });
    }
    // merge pkgs with the leaf list (both sorted by weight; leaves win ties
    // so that shallower symbols are preferred deterministically)
    const leaves = syms.map((s) => ({ w: freq[s], sym: s, l: null, r: null }));
    const merged = [];
    let a = 0, b = 0;
    while (a < leaves.length || b < pkgs.length) {
      if (b >= pkgs.length || (a < leaves.length && leaves[a].w <= pkgs[b].w)) merged.push(leaves[a++]);
      else merged.push(pkgs[b++]);
    }
    cur = merged;
  }
  // Take the first 2*used-2 items of A_1; each leaf occurrence in their
  // trees adds 1 to that symbol's code length.
  const take = 2 * syms.length - 2;
  const stack = [];
  for (let i = 0; i < take; i++) stack.push(cur[i]);
  while (stack.length) {
    const it = stack.pop();
    if (it.sym >= 0) lengths[it.sym]++;
    else { stack.push(it.l); stack.push(it.r); }
  }
  return lengths;
}

// ------------------------------------------------------------ length/dist tables
const LEN_SYM = new Int32Array(259);
const LEN_EXT = new Int32Array(259);
{
  const LB = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const LE = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  for (let s = 0; s < 29; s++) {
    const top = s === 28 ? 258 : LB[s] + (1 << LE[s]) - 1;
    for (let l = LB[s]; l <= top; l++) { LEN_SYM[l] = 257 + s; LEN_EXT[l] = LE[s]; }
  }
}
const DIST_SYM = new Int32Array(32769);
const DIST_EXT = new Int32Array(32769);
{
  const DB = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const DE = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  for (let s = 0; s < 30; s++) {
    const top = DB[s] + (1 << DE[s]) - 1;
    for (let d = DB[s]; d <= top; d++) { DIST_SYM[d] = s; DIST_EXT[d] = DE[s]; }
  }
}

// ------------------------------------------------------------ match scan
const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const MAX_DIST = 32768;

function hash3(d, i) {
  return (Math.imul((d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2], 2654435761) >>> 16) & HASH_MASK;
}

class Scanner {
  constructor(data, chainLimit = 4096, caps = null) {
    this.data = data;
    this.chainLimit = chainLimit;
    this.caps = caps; // [t32, t64, t128, t192] remaining-tries caps by bestLen
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length);
    this.inserted = 0; // positions [0, inserted) are in the table
    // scratch pair buffers for scan()
    this.pLen = new Uint16Array(300);
    this.pDist = new Uint16Array(300);
  }
  insertUpTo(pos) {
    const d = this.data;
    const n = d.length;
    while (this.inserted < pos) {
      const p = this.inserted++;
      if (p + 2 < n) {
        const h = hash3(d, p);
        this.prev[p] = this.head[h];
        this.head[h] = p;
      } else {
        this.prev[p] = -1;
      }
    }
  }
  // Find the record-breaking (length, distance) pairs at pos: pairs are in
  // order of increasing distance and strictly increasing length; pair k
  // covers match lengths (prevLen, len] at its distance. Returns count;
  // pairs are in this.pLen/this.pDist [0, count). `budget` optionally
  // overrides the walk: { chain, caps }.
  scan(pos, budget = null) {
    const chainLimit = budget?.chain ?? this.chainLimit;
    const caps = budget?.caps ?? this.caps;
    const d = this.data;
    const n = d.length;
    const cap = Math.min(258, n - pos);
    if (cap < 3 || pos + 2 >= n) return 0;
    let cand = this.head[hash3(d, pos)];
    const limit = pos - MAX_DIST;
    let bestLen = 2;
    let np = 0;
    let tries = chainLimit;
    let visited = 0;
    while (cand >= 0 && cand >= limit && tries-- > 0) {
      visited++;
      // Desperation caps: a long walk that has produced only a short
      // match is in near-random data; the record-breaker it might still
      // hide is not worth the walk.
      if (visited >= 384 && bestLen <= 6) break;
      if (visited >= 1024 && bestLen <= 12) break;
      if (visited >= 2048 && bestLen <= 24) break;
      // Quick reject: to beat bestLen, the candidate must match at
      // pos+bestLen (and pos+bestLen-1). bestLen < cap here because we
      // break out as soon as bestLen reaches cap.
      if (d[cand + bestLen] === d[pos + bestLen] && d[cand + bestLen - 1] === d[pos + bestLen - 1]) {
        let len = 0;
        while (len < cap && d[cand + len] === d[pos + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          this.pLen[np] = len;
          this.pDist[np] = pos - cand;
          np++;
          if (len >= cap) break;
          // Graduated budget: once a long match is in hand, extra
          // candidates can only extend it, at a worse distance — the
          // remaining walk gets a shrinking allowance.
          if (caps) {
            if (len >= 192) tries = Math.min(tries, caps[3]);
            else if (len >= 128) tries = Math.min(tries, caps[2]);
            else if (len >= 64) tries = Math.min(tries, caps[1]);
            else if (len >= 32) tries = Math.min(tries, caps[0]);
          }
        }
      }
      cand = this.prev[cand];
    }
    return np;
  }
}

const IS_CAND_LEN = new Uint8Array(259);
{
  const LB = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const LE = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  for (let l = 3; l <= 13; l++) IS_CAND_LEN[l] = 1;
  for (let s = 0; s < 29; s++) {
    IS_CAND_LEN[LB[s]] = 1;
    IS_CAND_LEN[Math.min(258, LB[s] + (1 << LE[s]) - 1)] = 1;
  }
  IS_CAND_LEN[258] = 1;
}
const CAND_LENS = [];
for (let l = 3; l <= 258; l++) if (IS_CAND_LEN[l]) CAND_LENS.push(l);

function dpParse(data, start, end, scanPairs, litCost, distCost) {
  const m = end - start;
  const dp = new Float64Array(m + 1).fill(Infinity);
  const stepLen = new Uint16Array(m + 1); // step that reaches j: its length
  const stepDist = new Uint16Array(m + 1); // 0 = literal
  dp[0] = 0;
  const { off, len: pLen, dist: pDist } = scanPairs;
  // Precompute per-length match cost component (length symbol + extra).
  const lenCostOf = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCostOf[l] = litCost[LEN_SYM[l]] + LEN_EXT[l];
  for (let i = 0; i < m; i++) {
    const base = dp[i];
    if (base === Infinity) continue;
    const pos = start + i;
    // literal
    const cl = base + litCost[data[pos]];
    if (cl < dp[i + 1]) { dp[i + 1] = cl; stepLen[i + 1] = 1; stepDist[i + 1] = 0; }
    // matches
    const np = off[i + 1] - off[i];
    if (np === 0) continue;
    let prevL = 2;
    for (let k = 0; k < np; k++) {
      const L = pLen[off[i] + k];
      const D = pDist[off[i] + k];
      const dc = distCost[DIST_SYM[D]] + DIST_EXT[D];
      const maxL = Math.min(L, m - i);
      const lo = prevL + 1;
      if (maxL >= lo) {
        // Evaluate exactly the candidate lengths in [lo, maxL] plus
        // maxL itself (same set as scanning every l and filtering).
        for (let ci = 0; ci < CAND_LENS.length; ci++) {
          const l = CAND_LENS[ci];
          if (l < lo) continue;
          if (l > maxL) break;
          const c = base + dc + lenCostOf[l];
          if (c < dp[i + l]) { dp[i + l] = c; stepLen[i + l] = l; stepDist[i + l] = D; }
        }
        if (!IS_CAND_LEN[maxL]) {
          const c = base + dc + lenCostOf[maxL];
          if (c < dp[i + maxL]) { dp[i + maxL] = c; stepLen[i + maxL] = maxL; stepDist[i + maxL] = D; }
        }
      }
      prevL = L;
      if (L >= m - i) break;
    }
  }
  // Reconstruct tokens backwards.
  let count = 0;
  for (let j = m; j > 0;) { j -= stepLen[j]; count++; }
  const isMatch = new Uint8Array(count);
  const lit = new Uint8Array(count);
  const mlen = new Uint16Array(count);
  const mdist = new Uint16Array(count);
  const pos = new Uint32Array(count);
  let idx = count;
  for (let j = m; j > 0;) {
    const l = stepLen[j];
    const D = stepDist[j];
    idx--;
    pos[idx] = j - l;
    if (D === 0) { isMatch[idx] = 0; lit[idx] = data[start + j - 1]; }
    else { isMatch[idx] = 1; mlen[idx] = l; mdist[idx] = D; }
    j -= l;
  }
  return { isMatch, lit, mlen, mdist, pos, count };
}

// Scan a whole segment once: returns the scanPairs structure for dpParse.
// Positions whose derived match (the previous position's match shifted
// by one byte) is still long (>= skipThreshold) reuse the derived pairs
// instead of walking the hash chain again: in flat screenshot regions
// nearly every position sits inside a long match, so this skips the
// great majority of chain walks at a small quality cost.

function scanSegment(scanner, start, end, skipThreshold = 32) {
  const m = end - start;
  const off = new Int32Array(m + 1);
  let cap = 1 << 15;
  let len = new Uint16Array(cap);
  let dist = new Uint16Array(cap);
  let total = 0;
  scanner.insertUpTo(start);
  let carryL = [];
  let carryD = [];
  for (let i = 0; i < m; i++) {
    const pos = start + i;
    scanner.insertUpTo(pos);
    let pL, pD, np;
    if (carryL.length > 0 && carryL[carryL.length - 1] >= skipThreshold) {
      pL = carryL; pD = carryD; np = carryL.length;
    } else {
      np = scanner.scan(pos);
      pL = scanner.pLen; pD = scanner.pDist;
    }
    if (total + np > cap) {
      const nc = cap * 2;
      const a = new Uint16Array(nc); a.set(len); len = a;
      const b = new Uint16Array(nc); b.set(dist); dist = b;
      cap = nc;
    }
    for (let k = 0; k < np; k++) { len[total + k] = pL[k]; dist[total + k] = pD[k]; }
    total += np;
    off[i + 1] = total;
    // Derive the next position's pairs: a match of length L at distance
    // D here is a match of length L-1 at the same distance one byte on.
    const nL = [];
    const nD = [];
    for (let k = 0; k < np; k++) {
      if (pL[k] - 1 >= 3) { nL.push(pL[k] - 1); nD.push(pD[k]); }
    }
    carryL = nL; carryD = nD;
    scanner.insertUpTo(pos + 1);
  }
  return { off, len: len.subarray(0, total), dist: dist.subarray(0, total) };
}

const FAST_BUDGET = { chain: 256, caps: [128, 64, 32, 16] };
const FULL_BUDGET = { chain: 4096, caps: [4096, 2048, 512, 160] };

function canonicalPairs(cands) {
  cands.sort((a, b) => b[0] - a[0]);
  const out = [];
  let bestDist = Infinity;
  for (const [l, d] of cands) {
    if (d < bestDist) { bestDist = d; out.push([l, d]); }
  }
  out.reverse();
  return out;
}

// Two-tier segment scan. Sweep 1 (fast budget) greedy-parses the
// segment; positions deep inside a greedy match (>= 3 bytes in, >= 10
// bytes remaining) are "deep": the final parse overwhelmingly continues
// the covering match there, so sweep 2 gives them derived pairs (the
// covering match's continuation, the previous position's pairs shifted
// by one, a shallow real scan, and direct probes at row-stride
// distances — the vertical repeats screenshots are built from) instead
// of a full chain walk. Every other position gets the full-budget scan.
// Returns scanPairs for dpParse.


// Two-tier segment scan. Sweep 1 (fast budget) greedy-parses the
// segment; positions deep inside a greedy match (>= 3 bytes in, >= 10
// bytes remaining) are "deep": the final parse overwhelmingly continues
// the covering match there, so sweep 2 gives them derived pairs (the
// covering match's continuation, the previous position's pairs shifted
// by one, and a shallow real scan) instead of a full chain walk. Every
// other position gets the full-budget scan. Returns scanPairs for
// dpParse.
function scanSegmentTiered(scannerA, scannerB, data, start, end, deepChain = 64, fullBudget = null) {
  const m = end - start;
  const coverDist = new Uint16Array(m);
  const coverRem = new Uint16Array(m);
  const coverStart = new Int32Array(m).fill(-1);
  scannerA.insertUpTo(start);
  let i = 0;
  while (i < m) {
    const pos = start + i;
    scannerA.insertUpTo(pos);
    const np = scannerA.scan(pos, FAST_BUDGET);
    let stepped = false;
    if (np > 0) {
      const L = Math.min(scannerA.pLen[np - 1], m - i);
      const D = scannerA.pDist[np - 1];
      if (L >= 3) {
        for (let k = 0; k < L; k++) {
          coverDist[i + k] = D;
          coverRem[i + k] = L - k;
          coverStart[i + k] = i;
        }
        i += L;
        stepped = true;
      }
    }
    if (!stepped) i += 1;
  }
  scannerA.insertUpTo(end);
  const off = new Int32Array(m + 1);
  let cap = 1 << 15;
  let len = new Uint16Array(cap);
  let dist = new Uint16Array(cap);
  let total = 0;
  scannerB.insertUpTo(start);
  let carry = [];
  for (let j = 0; j < m; j++) {
    const pos = start + j;
    scannerB.insertUpTo(pos);
    const deep = coverDist[j] > 0 && j - coverStart[j] >= 3 && coverRem[j] >= 10;
    let pairs;
    if (deep) {
      // Derived pairs from the covering match and the shifted carry,
      // merged with a shallow real scan (the nearest candidates are
      // where cheaper distances for the same lengths live).
      const cands = [[coverRem[j], coverDist[j]]];
      for (const [l, d] of carry) cands.push([l, d]);
      const np = scannerB.scan(pos, { chain: deepChain, caps: null });
      for (let k = 0; k < np; k++) cands.push([scannerB.pLen[k], scannerB.pDist[k]]);
      pairs = canonicalPairs(cands);
    } else {
      const np = scannerB.scan(pos, fullBudget ?? FULL_BUDGET);
      pairs = [];
      for (let k = 0; k < np; k++) pairs.push([scannerB.pLen[k], scannerB.pDist[k]]);
    }
    if (total + pairs.length > cap) {
      const nc = cap * 2;
      const a = new Uint16Array(nc); a.set(len); len = a;
      const b = new Uint16Array(nc); b.set(dist); dist = b;
      cap = nc;
    }
    for (const [l, d] of pairs) { len[total] = l; dist[total] = d; total++; }
    off[j + 1] = total;
    carry = [];
    for (const [l, d] of pairs) if (l - 1 >= 3) carry.push([l - 1, d]);
    scannerB.insertUpTo(pos + 1);
  }
  return { off, len: len.subarray(0, total), dist: dist.subarray(0, total) };
}

function tokenFreqs(toks, startTok, endTok) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let k = startTok; k < endTok; k++) {
    if (toks.isMatch[k]) {
      litFreq[LEN_SYM[toks.mlen[k]]]++;
      distFreq[DIST_SYM[toks.mdist[k]]]++;
    } else litFreq[toks.lit[k]]++;
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

// Exact bit cost of the dynamic header for the given code lengths:
// 14 bits of block header fields + 3 bits per CL length written +
// the RLE stream's bits under the CL code (itself package-merge, <= 7).
function dynamicHeaderBits(litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const { syms, freq } = encodeCodeLengths(
    litLen.subarray(0, hlit), distLen.subarray(0, hdist));
  const clLen = packageMergeLengths(freq, 7);
  let hclen = 19;
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 3 + 5 + 5 + 4 + 3 * hclen;
  for (let i = 0; i < syms.length; i++) {
    const s = syms[i];
    bits += clLen[s];
    if (s === 16) bits += 2;
    else if (s === 17) bits += 3;
    else if (s === 18) bits += 7;
    // the extra-bits values are the following entries in syms
    if (s >= 16) i++;
  }
  return bits;
}

// Exact bit cost of encoding toks[startTok, endTok) with given code
// lengths (excluding the 3-bit block header and BFINAL).
function tokenBits(toks, startTok, endTok, litLen, distLen) {
  let bits = litLen[256];
  for (let k = startTok; k < endTok; k++) {
    if (toks.isMatch[k]) {
      const l = toks.mlen[k];
      const d = toks.mdist[k];
      bits += litLen[LEN_SYM[l]] + LEN_EXT[l] + distLen[DIST_SYM[d]] + DIST_EXT[d];
    } else bits += litLen[toks.lit[k]];
  }
  return bits;
}

function writeDynamicBlockWithLengths(bw, toks, startTok, endTok, isLast, litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const { syms: clSyms, freq: clFreq } = encodeCodeLengths(litLen.subarray(0, hlit), distLen.subarray(0, hdist));
  const clLen = packageMergeLengths(clFreq, 7);
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const clCode = canonicalCodes(clLen);
  const litCode = canonicalCodes(litLen);
  const distCodeArr = canonicalCodes(distLen);
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(2, 2);
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.writeBits(clLen[CL_ORDER[i]], 3);
  for (let i = 0; i < clSyms.length; i++) {
    const s = clSyms[i];
    bw.writeCode(clCode[s], clLen[s]);
    if (s === 16) bw.writeBits(clSyms[++i], 2);
    else if (s === 17) bw.writeBits(clSyms[++i], 3);
    else if (s === 18) bw.writeBits(clSyms[++i], 7);
  }
  for (let k = startTok; k < endTok; k++) {
    if (toks.isMatch[k]) {
      const [lc, le, lv] = lenCode(toks.mlen[k]);
      bw.writeCode(litCode[lc], litLen[lc]);
      if (le) bw.writeBits(lv, le);
      const [dc, de, dv] = distCode(toks.mdist[k]);
      bw.writeCode(distCodeArr[dc], distLen[dc]);
      if (de) bw.writeBits(dv, de);
    } else {
      const b = toks.lit[k];
      bw.writeCode(litCode[b], litLen[b]);
    }
  }
  bw.writeCode(litCode[256], litLen[256]);
}

// Write one fixed-Huffman block for the tokens.
function writeFixedBlockTokens(bw, toks, startTok, endTok, isLast) {
  const litCode = canonicalCodes(FIXED_LIT_LEN);
  const distCodeArr = canonicalCodes(FIXED_DIST_LEN);
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(1, 2);
  for (let k = startTok; k < endTok; k++) {
    if (toks.isMatch[k]) {
      const [lc, le, lv] = lenCode(toks.mlen[k]);
      bw.writeCode(litCode[lc], FIXED_LIT_LEN[lc]);
      if (le) bw.writeBits(lv, le);
      const [dc, de, dv] = distCode(toks.mdist[k]);
      bw.writeCode(distCodeArr[dc], FIXED_DIST_LEN[dc]);
      if (de) bw.writeBits(dv, de);
    } else {
      const b = toks.lit[k];
      bw.writeCode(litCode[b], FIXED_LIT_LEN[b]);
    }
  }
  bw.writeCode(litCode[256], FIXED_LIT_LEN[256]);
}

function costsFromLengths(litLen, distLen) {
  const litCost = new Float64Array(286);
  const distCost = new Float64Array(30);
  for (let s = 0; s < 286; s++) litCost[s] = litLen[s] > 0 ? litLen[s] : 24;
  for (let s = 0; s < 30; s++) distCost[s] = distLen[s] > 0 ? distLen[s] : 24;
  return { litCost, distCost };
}

// Optimal-parse one segment. scanPairs precomputed. iterations of cost
// refinement. Returns { toks, litLen, distLen, bits } for the best
// iteration, where bits is the exact dynamic-block bit cost (incl.
// header, excl. the 3-bit block type/BFINAL bits) — or the fixed cost
// when that is smaller (flagged by fixed=true).

function optimalSegment(data, start, end, scanPairs, iterations) {
  // Initial model: greedy parse from the scan pairs -> frequencies.
  let toks = greedyFromScan(data, start, end, scanPairs);
  let best = null;
  let prevBits = Infinity;
  for (let it = 0; it < iterations; it++) {
    const { litFreq, distFreq } = tokenFreqs(toks, 0, toks.count);
    // Fast array-based lengths inside the loop; package-merge (optimal)
    // is applied to the winning tokens at the end.
    let litLen = huffmanLengths(litFreq, 15) ?? packageMergeLengths(litFreq, 15);
    let distLen = huffmanLengths(distFreq, 15) ?? packageMergeLengths(distFreq, 15);
    if (!distLen.some((v) => v > 0)) { distLen = new Uint8Array(30); distLen[0] = 1; }
    const dynBits = dynamicHeaderBits(litLen, distLen) + tokenBits(toks, 0, toks.count, litLen, distLen);
    const fixBits = tokenBits(toks, 0, toks.count, FIXED_LIT_LEN, FIXED_DIST_LEN);
    const cand = dynBits <= fixBits
      ? { toks, litLen, distLen, bits: dynBits, fixed: false }
      : { toks, litLen: FIXED_LIT_LEN, distLen: FIXED_DIST_LEN, bits: fixBits, fixed: true };
    if (!best || cand.bits < best.bits) best = cand;
    if (it === iterations - 1) break;
    // Convergence: once an iteration improves the block by less than
    // 0.02%, further cost-model rounds buy almost nothing here.
    if (it >= 2 && prevBits - cand.bits < prevBits * 0.0002) break;
    prevBits = cand.bits;
    const { litCost, distCost } = costsFromLengths(litLen, distLen);
    toks = dpParse(data, start, end, scanPairs, litCost, distCost);
  }
  // Final polish: optimal (package-merge) lengths for the best tokens.
  if (best && !best.fixed) {
    const { litFreq, distFreq } = tokenFreqs(best.toks, 0, best.toks.count);
    const litLen = packageMergeLengths(litFreq, 15);
    let distLen = packageMergeLengths(distFreq, 15);
    if (!distLen.some((v) => v > 0)) { distLen = new Uint8Array(30); distLen[0] = 1; }
    const bits = dynamicHeaderBits(litLen, distLen) + tokenBits(best.toks, 0, best.toks.count, litLen, distLen);
    if (bits < best.bits) best = { toks: best.toks, litLen, distLen, bits, fixed: false };
  }
  return best;
}

// Greedy parse using scan pairs: at each position take the longest
// pair's full length (smallest distance for that length is the LAST
// pair's... no: pair np-1 has the greatest length; use it whole).

function greedyFromScan(data, start, end, scanPairs) {
  const m = end - start;
  const isMatch = [];
  const lit = [];
  const mlen = [];
  const mdist = [];
  const pos = [];
  let i = 0;
  const { off, len: pLen, dist: pDist } = scanPairs;
  while (i < m) {
    const np = off[i + 1] - off[i];
    let stepped = false;
    if (np > 0) {
      const Lraw = pLen[off[i] + np - 1];
      const L = Math.min(Lraw, m - i);
      const D = pDist[off[i] + np - 1];
      if (L >= 3) {
        isMatch.push(1); lit.push(0); mlen.push(L); mdist.push(D); pos.push(i);
        i += L;
        stepped = true;
      }
    }
    if (!stepped) {
      isMatch.push(0); lit.push(data[start + i]); mlen.push(0); mdist.push(0); pos.push(i);
      i += 1;
    }
  }
  return {
    isMatch: Uint8Array.from(isMatch), lit: Uint8Array.from(lit),
    mlen: Uint16Array.from(mlen), mdist: Uint16Array.from(mdist),
    pos: Uint32Array.from(pos),
    count: isMatch.length,
  };
}

function rangeBits(toks, lo, hi) {
  const { litFreq, distFreq } = tokenFreqs(toks, lo, hi);
  const litLen = packageMergeLengths(litFreq, 15);
  let distLen = packageMergeLengths(distFreq, 15);
  if (!distLen.some((v) => v > 0)) { distLen = new Uint8Array(30); distLen[0] = 1; }
  const dyn = dynamicHeaderBits(litLen, distLen) + tokenBits(toks, lo, hi, litLen, distLen);
  const fix = tokenBits(toks, lo, hi, FIXED_LIT_LEN, FIXED_DIST_LEN);
  return dyn <= fix
    ? { bits: dyn, litLen, distLen, fixed: false }
    : { bits: fix, litLen: FIXED_LIT_LEN, distLen: FIXED_DIST_LEN, fixed: true };
}

// Emit toks[lo, hi) as one or more DEFLATE blocks: recursively try a
// split at the token nearest the byte midpoint; the split is kept when
// the halves (each with its own optimal lengths) beat the whole. This
// is the cheap half of zopfli's block splitting: the token stream is
// unchanged, only the Huffman models localize.
function emitRange(bw, toks, lo, hi, totalBytes, isLast, depth) {
  const whole = rangeBits(toks, lo, hi);
  const startByte = toks.pos[lo];
  const endByte = hi < toks.count ? toks.pos[hi] : totalBytes;
  if (depth < 4 && endByte - startByte >= 32768) {
    const midByte = startByte + (endByte - startByte) / 2;
    let a = lo, b = hi;
    while (a < b) { const mm = (a + b) >> 1; if (toks.pos[mm] < midByte) a = mm + 1; else b = mm; }
    const mid = a;
    if (mid > lo && mid < hi) {
      const left = rangeBits(toks, lo, mid);
      const right = rangeBits(toks, mid, hi);
      if (left.bits + right.bits < whole.bits) {
        emitRange(bw, toks, lo, mid, totalBytes, false, depth + 1);
        emitRange(bw, toks, mid, hi, totalBytes, isLast, depth + 1);
        return;
      }
    }
  }
  if (whole.fixed) writeFixedBlockTokens(bw, toks, lo, hi, isLast);
  else writeDynamicBlockWithLengths(bw, toks, lo, hi, isLast, whole.litLen, whole.distLen);
}

// Optimal-parse DEFLATE of the whole filtered stream. Segments are
// row-aligned chunks of about segBytes; each becomes one DEFLATE block.
// opts: { segBytes, iterations, chain }

function optimalDeflate(data, rowBytes, opts = {}) {
  const segBytes = opts.segBytes ?? 262144;
  const iterations = opts.iterations ?? 5;
  const chain = opts.chain ?? 4096;
  const scanner = new Scanner(data, chain, opts.caps ?? null);
  const scannerB = opts.tiered === false ? null : new Scanner(data, chain, null);
  // Segment boundaries at row boundaries.
  const rowSize = 1 + rowBytes;
  const bounds = [0];
  let target = segBytes;
  while (target < data.length) {
    const rows = Math.max(1, Math.round(target / rowSize));
    const b = Math.min(data.length, rows * rowSize);
    if (b <= bounds[bounds.length - 1]) break;
    bounds.push(b);
    target = b + segBytes;
  }
  bounds.push(data.length);
  const bw = new BitWriter();
  for (let s = 0; s < bounds.length - 1; s++) {
    const start = bounds[s];
    const end = bounds[s + 1];
    const scanPairs = scannerB
      ? scanSegmentTiered(scanner, scannerB, data, start, end, opts.deepChain ?? 64, opts.fullBudget ?? null)
      : scanSegment(scanner, start, end, opts.skip ?? 32);
    const seg = optimalSegment(data, start, end, scanPairs, iterations);
    const isLast = s === bounds.length - 2;
    emitRange(bw, seg.toks, 0, seg.toks.count, end - start, isLast, 0);
  }
  return bw.finish();
}

// Verify helper: inflate a raw deflate stream and compare.


// ---------------------------------------------------------------- driver
// Screen the image (zlib-6, no brute), then take the winning form's
// stream plus its brute-force variant when the form offers one, rank
// the two by zlib-6 size, and optimal-parse the winner. Effort scales
// with stream size: streams up to 1.2 MB get the full non-tiered scan
// (palette index streams get the deepest chains — their 3-grams are
// extremely crowded), larger streams the tiered scan. The screen's own
// PNG is the floor.
function encodeImage(rgba) {
  const s = screen(rgba, W, H, { brute: false });
  let bestPng = pngOfForm(s.form, s.zlib);
  const cands = [{ data: s.data, form: s.form, z6: s.zlib.length }];
  if (s.form.filters.includes('brute') && s.choice !== 'brute') {
    const bd = filtered(s.form.samples, W, H, s.form.bpp, 'brute');
    cands.push({ data: bd, form: s.form, z6: deflateSync(bd, SCREEN).length });
  }
  cands.sort((a, b) => a.z6 - b.z6);
  const c = cands[0];
  const small = c.data.length <= 1200000;
  const palette = c.form.colourType === 3;
  const raw = optimalDeflate(c.data, W * c.form.bpp, small
    ? (palette
      ? { iterations: 5, tiered: false, skip: 1000000000, chain: 4096, caps: [4096, 2048, 512, 160] }
      : { iterations: 5, tiered: false, skip: 1000000000, chain: 2048, caps: [2048, 1024, 384, 128] })
    : { iterations: 4, deepChain: 64, fullBudget: { chain: 2048, caps: [2048, 1024, 384, 128] } });
  const png = pngOfForm(c.form, wrapDeflate(raw, c.data));
  if (png.length < bestPng.length) bestPng = png;
  return bestPng;
}

function main() {
  const ids = readdirSync(INPUT_DIR).filter((d) => /^i\d{3}$/.test(d)).sort();
  for (const id of ids) {
    const buf = readFileSync(join(INPUT_DIR, id, 'image.png'));
    const rgba = decodePng(buf);
    const png = encodeImage(rgba);
    const outDir = join(OUTPUT_DIR, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'image.png'), png);
  }
}

if (import.meta.url === 'file://' + process.argv[1]) main();

export { decodePng, adler32, encodeImage };
