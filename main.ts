// Squeeze screenshots into the smallest PNG.
//
// A lossless PNG encoder written for make.fun's png-squeeze-01-run-20261127:
// it reads 1280x720 RGBA screenshots, picks the smallest colour type
// (palette / grey / grey+alpha / RGB / RGBA), chooses one PNG filter per
// row, and compresses the filtered bytes with its own DEFLATE encoder
// (greedy-lazy LZ77, cost-aware re-parse, dynamic Huffman, block split).
//
// Runs as: node /bot/main.ts            (reads /input/<id>/image.png,
//                                        writes /output/<id>/image.png)
// Local test: node main.ts <input-dir> <output-dir>
// Deterministic: fixed work counts only, no clock, no randomness, no
// environment-dependent variation. Node 22, built-in modules only.

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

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

// ---------------------------------------------------------------- analysis
// One pass over the pixels: distinct RGBA colours with counts, whether the
// image is grey, whether alpha is always 255.
function analyze(rgba) {
  const n = W * H;
  const counts = new Map();
  let grey = true;
  let alpha255 = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) alpha255 = false;
    const k = r * 16777216 + g * 65536 + b * 256 + a;
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return { counts, grey, alpha255 };
}

// Order palette entries so neighbouring indices hold similar colours: a
// greedy nearest-neighbour walk through RGBA space, starting from the most
// frequent colour. Close indices make the Sub/Paeth residuals small.
function orderPalette(entries) {
  const m = entries.length;
  const used = new Uint8Array(m);
  const order = new Int32Array(m);
  let best = 0;
  for (let i = 1; i < m; i++) if (entries[i].count > entries[best].count) best = i;
  order[0] = best;
  used[best] = 1;
  let cur = best;
  for (let k = 1; k < m; k++) {
    let bi = -1;
    let bd = Infinity;
    const c = entries[cur];
    for (let i = 0; i < m; i++) {
      if (used[i]) continue;
      const e = entries[i];
      const dr = e.r - c.r, dg = e.g - c.g, db = e.b - c.b, da = (e.a - c.a) * 2;
      const d = dr * dr + dg * dg + db * db + da * da;
      if (d < bd) { bd = d; bi = i; }
    }
    order[k] = bi;
    used[bi] = 1;
    cur = bi;
  }
  return order;
}

function byLuminance(entries) {
  const idx = entries.map((e, i) => i);
  idx.sort((a, b) => {
    const ea = entries[a], eb = entries[b];
    const la = ea.r * 3 + ea.g * 6 + ea.b + ea.a * 2;
    const lb = eb.r * 3 + eb.g * 6 + eb.b + eb.a * 2;
    return la - lb || ea.r - eb.r || ea.g - eb.g || ea.b - eb.b || ea.a - eb.a;
  });
  return Int32Array.from(idx);
}

// Pick the representation: palette (<=256 distinct colours), grey,
// grey+alpha, RGB or RGBA. Returns {type, bpp, palette, index} where
// palette is a Uint8Array of RGBA entries (palette type only) and index
// maps a colour key to its palette slot.
function chooseRepresentation(rgba) {
  const { counts, grey, alpha255 } = analyze(rgba);
  // Greyscale with opaque alpha is always type 0: the pixel byte IS the
  // grey level, so there is no PLTE chunk to pay for (a palette of the
  // same grey values costs the PLTE bytes and compresses no better).
  if (grey && alpha255) return { type: 0, bpp: 1, entries: null, counts };
  if (counts.size <= 256) {
    const entries = [];
    for (const [k, count] of counts) {
      entries.push({
        r: (k / 16777216) | 0, g: ((k / 65536) | 0) & 255,
        b: ((k / 256) | 0) & 255, a: k & 255, count,
      });
    }
    return { type: 3, bpp: 1, entries, counts };
  }
  if (grey) return { type: alpha255 ? 0 : 4, bpp: alpha255 ? 1 : 2, entries: null, counts };
  return { type: alpha255 ? 2 : 6, bpp: alpha255 ? 3 : 4, entries: null, counts };
}

// Turn the RGBA pixels into one plane of the chosen representation.
function buildPlane(rgba, rep, order) {
  const n = W * H;
  const plane = new Uint8Array(n * rep.bpp);
  if (rep.type === 3) {
    const index = new Map();
    for (let s = 0; s < order.length; s++) {
      const e = rep.entries[order[s]];
      index.set(e.r * 16777216 + e.g * 65536 + e.b * 256 + e.a, s);
    }
    for (let i = 0; i < n; i++) {
      plane[i] = index.get(rgba[i * 4] * 16777216 + rgba[i * 4 + 1] * 65536 + rgba[i * 4 + 2] * 256 + rgba[i * 4 + 3]);
    }
    return { plane, index };
  }
  if (rep.type === 0) {
    for (let i = 0; i < n; i++) plane[i] = rgba[i * 4];
  } else if (rep.type === 4) {
    for (let i = 0; i < n; i++) { plane[i * 2] = rgba[i * 4]; plane[i * 2 + 1] = rgba[i * 4 + 3]; }
  } else if (rep.type === 2) {
    for (let i = 0; i < n; i++) {
      plane[i * 3] = rgba[i * 4]; plane[i * 3 + 1] = rgba[i * 4 + 1]; plane[i * 3 + 2] = rgba[i * 4 + 2];
    }
  } else {
    plane.set(rgba);
  }
  return { plane, index: null };
}

// ---------------------------------------------------------------- filters
const ABS8 = new Uint8Array(256);
for (let i = 0; i < 256; i++) ABS8[i] = i < 128 ? i : 256 - i;

function filterRow(f, row, up, bpp, out) {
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

// Per-row filter choice by minimum sum of absolute signed filtered bytes.
// Returns the filtered stream: for each row, one filter byte then the row.
function filterPlane(plane, bpp) {
  const rowBytes = W * bpp;
  const filtered = new Uint8Array(H * (1 + rowBytes));
  const cand = new Uint8Array(rowBytes);
  let bestScore;
  for (let y = 0; y < H; y++) {
    const row = plane.subarray(y * rowBytes, (y + 1) * rowBytes);
    const up = y > 0 ? plane.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    let bestF = 0;
    bestScore = Infinity;
    for (let f = 0; f < 5; f++) {
      filterRow(f, row, up, bpp, cand);
      let s = 0;
      for (let i = 0; i < rowBytes; i++) s += ABS8[cand[i]];
      if (s < bestScore) {
        bestScore = s;
        bestF = f;
      }
    }
    const dst = filtered.subarray(y * (1 + rowBytes), (y + 1) * (1 + rowBytes));
    dst[0] = bestF;
    filterRow(bestF, row, up, bpp, dst.subarray(1));
  }
  return filtered;
}

// One fixed filter for every row. Per-row adaptation breaks the
// cross-row LZ77 matches that screenshots live on, so a single filter
// often beats the adaptive choice; the driver tries all five.
function filterFixed(plane, bpp, f) {
  const rowBytes = W * bpp;
  const filtered = new Uint8Array(H * (1 + rowBytes));
  for (let y = 0; y < H; y++) {
    const row = plane.subarray(y * rowBytes, (y + 1) * rowBytes);
    const up = y > 0 ? plane.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    const dst = filtered.subarray(y * (1 + rowBytes), (y + 1) * (1 + rowBytes));
    dst[0] = f;
    filterRow(f, row, up, bpp, dst.subarray(1));
  }
  return filtered;
}

// Per-row filter choice by dynamic programming over the 5 PNG filters.
// Row cost is the sum of |signed byte| of the filtered row (the classic
// compressibility proxy); switching filters between adjacent rows costs
// `penalty`, which keeps the filter stable enough for LZ77 matches to
// span rows. Returns the filtered stream and the chosen filter per row.
function filterDP(plane, bpp, penalty) {
  const rowBytes = W * bpp;
  const filtered = new Uint8Array(H * (1 + rowBytes));
  const choice = new Uint8Array(H);
  const cand = new Uint8Array(rowBytes);
  const costs = new Float64Array(5);
  let dp = new Float64Array(5);
  const back = new Array(H);
  for (let y = 0; y < H; y++) {
    const row = plane.subarray(y * rowBytes, (y + 1) * rowBytes);
    const up = y > 0 ? plane.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    for (let f = 0; f < 5; f++) {
      filterRow(f, row, up, bpp, cand);
      let c = 0;
      for (let i = 0; i < rowBytes; i++) c += ABS8[cand[i]];
      costs[f] = c;
    }
    const ndp = new Float64Array(5);
    const b = new Int8Array(5);
    for (let f = 0; f < 5; f++) {
      let best = Infinity;
      let bg = 0;
      for (let g = 0; g < 5; g++) {
        const c = dp[g] + (y === 0 ? 0 : (g === f ? 0 : penalty));
        if (c < best) { best = c; bg = g; }
      }
      ndp[f] = best + costs[f];
      b[f] = bg;
    }
    back[y] = b;
    dp = ndp;
  }
  let f = 0;
  for (let g = 1; g < 5; g++) if (dp[g] < dp[f]) f = g;
  for (let y = H - 1; y >= 0; y--) {
    choice[y] = f;
    f = back[y][f];
  }
  for (let y = 0; y < H; y++) {
    const row = plane.subarray(y * rowBytes, (y + 1) * rowBytes);
    const up = y > 0 ? plane.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    const dst = filtered.subarray(y * (1 + rowBytes), (y + 1) * (1 + rowBytes));
    dst[0] = choice[y];
    filterRow(choice[y], row, up, bpp, dst.subarray(1));
  }
  return { filtered, choice };
}

// ---------------------------------------------------------------- DEFLATE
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

// ---------------------------------------------------------------- LZ77
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const CHAIN_LIMIT = 64;
const MAX_DIST = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

function hash3(d, i) {
  return (Math.imul((d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2], 2654435761) >>> 17) & HASH_MASK;
}

class Matcher {
  constructor(data, chainLimit) {
    this.data = data;
    this.chainLimit = chainLimit;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length);
  }
  insert(pos) {
    const h = hash3(this.data, pos);
    this.prev[pos] = this.head[h];
    this.head[h] = pos;
  }
  // Longest match of data[pos..] against earlier data (distance <= 32768).
  // Returns [length, distance]; length 0..2 means no match. The table must
  // already hold every position < pos (insert() is called by the parser).
  // The chain walk uses the classic quick reject: a candidate can only
  // beat the best length found so far if it matches at pos+bestLen (and
  // at pos+bestLen-1), so most candidates cost two byte compares. Once
  // a good match is found the chain is cut short; a very long match
  // ends the search at once.
  longest(pos, maxLen) {
    const d = this.data;
    const n = d.length;
    const cap = Math.min(maxLen, n - pos);
    if (cap < 3) return [0, 0];
    let cand = this.head[hash3(d, pos)];
    const limit = pos - MAX_DIST;
    let bestLen = 2;
    let bestDist = 0;
    let chain = this.chainLimit;
    while (cand >= 0 && cand >= limit && chain-- > 0) {
      if (d[cand + bestLen] === d[pos + bestLen] && d[cand + bestLen - 1] === d[pos + bestLen - 1]) {
        let len = 0;
        while (len < cap && d[cand + len] === d[pos + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = pos - cand;
          if (len >= cap) break;
        }
      }
      cand = this.prev[cand];
    }
    return [bestLen, bestDist];
  }
}

// Greedy-lazy LZ77 parse of the filtered stream.
// litCost/distCost (bit costs per symbol, or null) make the match-vs-
// literal decision cost-aware; without them the decision is by length.
// Returns tokens: isMatch, lit, mlen, mdist, tokPos (byte offset of each
// token in the stream), and the literal/length + distance frequencies.
function parse(data, matcher, litCost, distCost) {
  const n = data.length;
  let cap = 1 << 16;
  let isMatch = new Uint8Array(cap);
  let lit = new Uint8Array(cap);
  let mlen = new Uint16Array(cap);
  let mdist = new Uint16Array(cap);
  let tokPos = new Int32Array(cap);
  let count = 0;
  const grow = () => {
    const nc = cap * 2;
    const a = new Uint8Array(nc); a.set(isMatch); isMatch = a;
    const b = new Uint8Array(nc); b.set(lit); lit = b;
    const c = new Uint16Array(nc); c.set(mlen); mlen = c;
    const e = new Uint16Array(nc); e.set(mdist); mdist = e;
    const f = new Int32Array(nc); f.set(tokPos); tokPos = f;
    cap = nc;
  };
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  const emitLit = (pos) => {
    if (count === cap) grow();
    isMatch[count] = 0; lit[count] = data[pos]; tokPos[count] = pos; count++;
    litFreq[data[pos]]++;
  };
  const emitMatch = (pos, len, dist) => {
    if (count === cap) grow();
    isMatch[count] = 1; mlen[count] = len; mdist[count] = dist; tokPos[count] = pos; count++;
    litFreq[lenCode(len)[0]]++;
    distFreq[distCode(dist)[0]]++;
  };
  let pos = 0;
  while (pos < n) {
    if (pos + 2 >= n) { matcher.insert(pos); emitLit(pos); pos++; continue; }
    // Search before inserting: the table holds only positions < pos, so
    // every candidate is a real earlier position (distance >= 1).
    const [len1, dist1] = matcher.longest(pos, MAX_MATCH);
    if (len1 < MIN_MATCH) { matcher.insert(pos); emitLit(pos); pos++; continue; }
    // Lazy: a longer match starting one byte later wins over this one.
    // Insert pos first so the pos+1 search can reference it.
    matcher.insert(pos);
    if (len1 < MAX_MATCH && pos + 3 < n) {
      const [len2] = matcher.longest(pos + 1, MAX_MATCH);
      if (len2 > len1) { emitLit(pos); pos++; continue; }
    }
    if (litCost) {
      // Take the match only if it costs fewer bits than its literals.
      const [lc, le, lv] = lenCode(len1);
      const [dc, de, dv] = distCode(dist1);
      let mc = litCost[lc] + le + distCost[dc] + de;
      let lc2 = 0;
      for (let i = 0; i < len1; i++) lc2 += litCost[data[pos + i]];
      if (mc >= lc2) { emitLit(pos); pos++; continue; }
    }
    emitMatch(pos, len1, dist1);
    for (let i = 1; i < len1; i++) matcher.insert(pos + i);
    pos += len1;
  }
  return {
    isMatch: isMatch.subarray(0, count), lit: lit.subarray(0, count),
    mlen: mlen.subarray(0, count), mdist: mdist.subarray(0, count),
    tokPos: tokPos.subarray(0, count), litFreq, distFreq, count,
  };
}

// The fixed Huffman code lengths (RFC 1951): literals 0-143 take 8
// bits, 144-255 take 9, 256-279 take 7, 280-287 take 8; every distance
// code takes 5 bits. Used when a dynamic tree would be too deep, and as
// the cost model for the re-parse when no dynamic tree exists.
// The literal alphabet is 288 entries (0-287): codes 286-287 never occur
// in the data, but they MUST be present with length 8, or the canonical
// assignment shifts every 9-bit code down by 4 and the stream decodes
// to the wrong bytes.
const FIXED_LIT_LEN = new Uint8Array(288);
for (let s = 0; s < 144; s++) FIXED_LIT_LEN[s] = 8;
for (let s = 144; s < 256; s++) FIXED_LIT_LEN[s] = 9;
for (let s = 256; s < 280; s++) FIXED_LIT_LEN[s] = 7;
for (let s = 280; s < 288; s++) FIXED_LIT_LEN[s] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
// Blocks that fell back to fixed Huffman (diagnostic counter).
let fixedFallbackBlocks = 0;

// Write one fixed-Huffman DEFLATE block for tokens [start, end).
function writeFixedBlock(bw, toks, start, end, isLast) {
  fixedFallbackBlocks++;
  const litCode = canonicalCodes(FIXED_LIT_LEN);
  const distCodeArr = canonicalCodes(FIXED_DIST_LEN);
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(1, 2); // BTYPE = 01 fixed
  for (let k = start; k < end; k++) {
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

// A complete prefix code for the symbols with freq > 0, with max length
// ceil(log2(U)) <= maxLen. The (2^L - U) most frequent symbols get
// length L-1, the rest length L, so Kraft = 1 by construction and the
// code is complete and valid. Used as a fallback when a Huffman tree
// would be too deep for the format (which otherwise forces the whole
// block onto the fixed code — catastrophic for a large block). The
// lengths are frequency-ranked, so the common symbols still get the
// shorter codes.
function balancedLengths(freq, maxLen) {
  const used = [];
  for (let s = 0; s < freq.length; s++) if (freq[s] > 0) used.push(s);
  const U = used.length;
  const out = new Uint8Array(freq.length);
  if (U === 0) return out;
  if (U === 1) { out[used[0]] = 1; return out; }
  used.sort((a, b) => freq[b] - freq[a]);
  let L = 1;
  while ((1 << L) < U) L++;
  if (L > maxLen) L = maxLen;
  const nShort = (1 << L) - U;
  for (let i = 0; i < U; i++) out[used[i]] = i < nShort ? L - 1 : L;
  return out;
}

// Write one dynamic-Huffman DEFLATE block for tokens [start, end).
// If any of the three Huffman trees would be too deep for the format,
// a frequency-ranked balanced code is used for that tree instead, so
// the block stays dynamic (falling back to a fixed block for the whole
// stream would throw away the dynamic literal/distance codes).
function writeDynamicBlock(bw, toks, start, end, isLast) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let k = start; k < end; k++) {
    if (toks.isMatch[k]) {
      litFreq[lenCode(toks.mlen[k])[0]]++;
      distFreq[distCode(toks.mdist[k])[0]]++;
    } else {
      litFreq[toks.lit[k]]++;
    }
  }
  litFreq[256]++;
  const litLen = huffmanLengths(litFreq, 15) ?? balancedLengths(litFreq, 15);
  let distCount = 0;
  for (let s = 0; s < 30; s++) if (distFreq[s] > 0) distCount++;
  let distLen;
  if (distCount === 0) {
    distLen = new Uint8Array(30);
    distLen[0] = 1;
  } else {
    distLen = huffmanLengths(distFreq, 15) ?? balancedLengths(distFreq, 15);
  }
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const { syms: clSyms, freq: clFreq } = encodeCodeLengths(litLen.subarray(0, hlit), distLen.subarray(0, hdist));
  const clLen = huffmanLengths(clFreq, 7) ?? balancedLengths(clFreq, 7);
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
  for (let k = start; k < end; k++) {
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

// Split the token stream into blocks at row boundaries, each block
// covering about blockBytes of the filtered stream. Block boundaries
// never split a token: a token belongs to the block its first byte is in.
function splitBlocks(toks, rowBytes, blockBytes) {
  const bounds = [0];
  let blockStart = 0;
  let curBytes = 0;
  let curRow = -1;
  for (let k = 0; k < toks.count; k++) {
    const p = toks.tokPos[k];
    const row = Math.floor(p / (1 + rowBytes));
    if (row !== curRow) {
      curRow = row;
      if (curBytes >= blockBytes && k > blockStart) {
        bounds.push(k);
        blockStart = k;
        curBytes = 0;
      }
    }
    curBytes += toks.isMatch[k] ? toks.mlen[k] : 1;
  }
  bounds.push(toks.count);
  return bounds;
}

// Compress the filtered stream into one raw DEFLATE bitstream.
// opts: { chain, blockBytes, passes } — passes 1 = length-based lazy
// parse only; passes 2 = one cost-aware re-parse with pass-1 Huffman costs.
function deflateFiltered(filtered, rowBytes, opts) {
  const chain = opts?.chain ?? CHAIN_LIMIT;
  const blkBytes = opts?.blockBytes ?? 262144;
  const passes = opts?.passes ?? 2;
  const matcher = new Matcher(filtered, chain);
  // Pass 1: length-based lazy parse, for the frequency counts.
  const pass1 = parse(filtered, matcher, null, null);
  let toks = pass1;
  if (passes >= 2) {
    const litLen1 = huffmanLengths(pass1.litFreq, 15) ?? FIXED_LIT_LEN;
    const distLen1 = huffmanLengths(pass1.distFreq, 15) ?? FIXED_DIST_LEN;
    const litCost = new Float64Array(286);
    const distCost = new Float64Array(30);
    for (let s = 0; s < 286; s++) litCost[s] = litLen1[s] || 15;
    for (let s = 0; s < 30; s++) distCost[s] = distLen1[s] || 15;
    litCost[256] = litLen1[256] || 15;
    // Pass 2: cost-aware re-parse with the pass-1 Huffman costs.
    const matcher2 = new Matcher(filtered, chain);
    toks = parse(filtered, matcher2, litCost, distCost);
  }
  const bounds = splitBlocks(toks, rowBytes, blkBytes);
  const bw = new BitWriter();
  for (let b = 0; b < bounds.length - 1; b++) {
    writeDynamicBlock(bw, toks, bounds[b], bounds[b + 1], b === bounds.length - 2);
  }
  return bw.finish();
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
function writePng(rep, order, zlibStream) {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W);
  dv.setUint32(4, H);
  ihdr[8] = 8; // bit depth
  ihdr[9] = rep.type;
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr)];
  if (rep.type === 3) {
    const m = order.length;
    const plte = new Uint8Array(m * 3);
    const trns = [];
    let lastAlpha = -1;
    for (let s = 0; s < m; s++) {
      const e = rep.entries[order[s]];
      plte[s * 3] = e.r; plte[s * 3 + 1] = e.g; plte[s * 3 + 2] = e.b;
      trns.push(e.a);
      if (e.a < 255) lastAlpha = s;
    }
    parts.push(pngChunk('PLTE', plte));
    if (lastAlpha >= 0) parts.push(pngChunk('tRNS', Uint8Array.from(trns.slice(0, lastAlpha + 1))));
  }
  parts.push(pngChunk('IDAT', zlibStream));
  parts.push(pngChunk('IEND', new Uint8Array(0)));
  return concatBytes(parts);
}

// Wrap raw DEFLATE bytes in a zlib stream (header 0x78 0x9C + Adler-32
// of the uncompressed filtered data).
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
function encodeImage(rgba) {
  const rep = chooseRepresentation(rgba);
  const orders = rep.type === 3 ? [orderPalette(rep.entries), byLuminance(rep.entries)] : [null];
  const cands = [];
  for (const order of orders) {
    const { plane } = buildPlane(rgba, rep, order);
    for (let plan = 0; plan <= 5; plan++) {
      const filtered = plan === 5 ? filterPlane(plane, rep.bpp) : filterFixed(plane, rep.bpp, plan);
      cands.push({ order, filtered, z9: deflateSync(filtered, { level: 9 }) });
    }
  }
  cands.sort((a, b) => a.z9.length - b.z9.length);
  let best = null;
  for (const c of cands.slice(0, 1)) {
    const deflateBytes = deflateFiltered(c.filtered, W * rep.bpp, { chain: 16384, blockBytes: 262144, passes: 1 });
    const myPng = writePng(rep, c.order, wrapDeflate(deflateBytes, c.filtered));
    const z9Png = writePng(rep, c.order, c.z9);
    const png = myPng.length <= z9Png.length ? myPng : z9Png;
    if (!best || png.length < best.length) best = png;
  }
  return best;
}

// ---------------------------------------------------------------- driver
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

export { decodePng, analyze, orderPalette, byLuminance, chooseRepresentation, buildPlane, filterRow, filterPlane, filterFixed, filterDP, deflateFiltered, adler32, encodeImage, fixedFallbackBlocks, huffmanLengths, canonicalCodes, encodeCodeLengths, parse, Matcher, splitBlocks, lenCode, distCode, BitWriter, writeDynamicBlock, writeFixedBlock, FIXED_LIT_LEN, FIXED_DIST_LEN };