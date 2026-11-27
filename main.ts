// PNG Squeeze 2 — a lossless PNG recompressor for 1280x720 screenshots.
// Own design: form screening (palette / grey / RGB(A) / tRNS key), per-row
// filter choice by true zlib cost (brute force with a 32 KiB dictionary),
// and a zopfli-style optimal-parsing deflate: lazy LZ77 parse for initial
// symbol frequencies, then iterative forward-DP optimal parsing with a
// length-limited dynamic Huffman tree. Deterministic: fixed iteration
// counts, no clock reads, no randomness. Node 22, no dependencies.
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;
const NPIX = W * H;

// ---------------- CRC-32 (PNG) ----------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------- PNG chunk writer ----------------
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function pngOf(chunks) {
  let size = SIG.length;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}

// ---------------- PNG decode (input is a stored colour-type-6 PNG) ----------------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 8 || !SIG.every((b, i) => bytes[i] === b)) throw new Error('bad PNG signature');
  let at = 8, width = 0, height = 0, colourType = -1;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      width = view.getUint32(at - len - 4); height = view.getUint32(at - len);
      // IHDR data starts at at-len-4; width/height read above from the data view
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0); height = dv.getUint32(4);
      colourType = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') { ended = true; break; }
  }
  if (!ended || colourType !== 6) throw new Error('input is not a colour-type-6 PNG');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) rgba.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[p + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter type ' + ft);
  }
  return { width, height, rgba };
}

// ---------------- image analysis ----------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer);
  let opaque = true, grey = true;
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
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value.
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

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Palette entries: transparent ones first (by alpha), then by `order`.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// Candidate forms for an image, in trial order.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------- PNG row filters ----------------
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
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

// Per-row filter choice by true deflate cost: each of the five filters
// compressed by zlib level 4 after the 32 KiB written before the row, the
// smallest kept (lower type on a tie). Palette-by-count is tried unfiltered
// only (its caller passes choice 0).
function filteredBrute(samples, width, height, bpp, fixed, out) {
  const stride = width * bpp;
  const raw = out ? out.subarray(0, height * (stride + 1)) : new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (fixed !== undefined) {
      raw[at] = fixed;
      filterRow(fixed, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const len = deflateSync(trial[t], before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before }).length;
      if (len < best) { best = len; type = t; }
    }
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}
// Minimum-sum filter choice (cheap fallback for palette-by-luminance).
function filteredMinsum(samples, width, height, bpp, out) {
  const stride = width * bpp;
  const raw = out ? out.subarray(0, height * (stride + 1)) : new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const s = signedSum(trial[t]);
      if (s < best) { best = s; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

const Z6 = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------------- deflate: tables (RFC 1951) ----------------
// Length codes: base length and extra bits for symbols 257..285.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance codes: base distance and extra bits for symbols 0..29.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Length symbol + extra bits for a match length 3..258.
const LEN_SYM = new Uint16Array(259);
const LEN_SYM_EXTRA = new Uint8Array(259);
for (let s = 0; s < 29; s++) {
  const top = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  for (let l = LEN_BASE[s]; l <= top; l++) { LEN_SYM[l] = 257 + s; LEN_SYM_EXTRA[l] = LEN_EXTRA[s]; }
}
// Distance symbol for a distance 1..32768.
const DIST_SYM = new Uint8Array(32769);
for (let s = 0; s < 30; s++) {
  const top = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = DIST_BASE[s]; d <= top; d++) DIST_SYM[d] = s;
}
// Candidate match lengths for the DP: the top of every length-code range
// (inside a range the code costs the same, so the longest wins), plus the
// maximum length itself when it is not a range top.
const CAND_LENS = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 257, 258];
// Fixed-Huffman code lengths (RFC 1951 §3.2.6) for the fixed-block fallback.
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Uint8Array(32).fill(5);

// ---------------- deflate: LZ77 hash chains ----------------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
// Deep search for the DP passes (match quality is the score); the lazy
// seed parse uses a cheap search (its frequencies only seed the costs).
const MAX_CHAIN = 1024;
const NICE_LEN = 258;
const LAZY_CHAIN = 128;
const LAZY_NICE = 32;
const MAX_DIST = 32768;

class Matcher {
  // prev/head are reused across images (a shared workspace): reset() only
  // needs head refilled, since insert() writes prev[i] before any read.
  constructor(data, prev, head) {
    this.data = data;
    this.n = data.length;
    this.head = head ?? new Int32Array(HASH_SIZE).fill(-1);
    this.prev = prev ?? new Int32Array(this.n);
  }
  reset(data) {
    this.data = data;
    this.n = data.length;
    this.head.fill(-1);
  }
  hashAt(i) {
    const d = this.data;
    return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & HASH_MASK;
  }
  insert(i) {
    if (i + 2 >= this.n) return; // need three bytes to hash; later positions are never searched from
    const h = this.hashAt(i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
  }
  // Pareto-optimal (length, distance) pairs at position i: each kept pair
  // is longer than every earlier one in the chain walk (distances grow as
  // the walk goes back, so a non-record length is dominated). Returns the
  // count; pairs land in lens[0..k), dists[0..k).
  find(i, maxLen, lens, dists, maxChain, niceLen) {
    const d = this.data, n = this.n;
    if (i + 2 >= n) return 0;
    const h = this.hashAt(i);
    let j = this.head[h];
    let k = 0, best = 2, chain = 0;
    const limit = i - MAX_DIST;
    while (j >= 0 && chain < maxChain) {
      if (j < limit) break;
      chain++;
      // Quick reject: a candidate that cannot beat the best length so far
      // has a larger distance too, so it is dominated.
      if (best < maxLen && d[j + best] === d[i + best]) {
        let len = 0;
        const top = Math.min(maxLen, n - i);
        while (len < top && d[j + len] === d[i + len]) len++;
        if (len > best) {
          best = len;
          lens[k] = len; dists[k] = i - j; k++;
          if (len >= niceLen || len >= top) break;
        }
      } else if (best === 2) {
        // No length found yet: measure this first candidate anyway, so a
        // short match is not missed when best stays 2.
        let len = 0;
        const top = Math.min(maxLen, n - i);
        while (len < top && d[j + len] === d[i + len]) len++;
        if (len >= 3) {
          best = len;
          lens[k] = len; dists[k] = i - j; k++;
          if (len >= niceLen || len >= top) break;
        }
      }
      if (best >= 200 && chain >= 256) break; // a very long match already: distant candidates rarely beat it
      j = this.prev[j];
    }
    return k;
  }
}

// A parse: parallel arrays of literals (len 0) and matches.
class Parse {
  // Typed arrays in the shared workspace (reused across images): a parse
  // is up to n items, and storing them as JS arrays of triples churns the
  // V8 heap (each triple is a fresh object), which grows peak RSS.
  constructor() {
    this.lens = WS.parseLens;
    this.dists = WS.parseDists;
    this.lits = WS.parseLits;
    this.count = 0;
  }
  pushLit(b) { this.lens[this.count] = 0; this.dists[this.count] = 0; this.lits[this.count] = b; this.count++; }
  pushMatch(len, dist) { this.lens[this.count] = len; this.dists[this.count] = dist; this.lits[this.count] = 0; this.count++; }
}

// Greedy lazy LZ77 parse: at each position take the longest match unless
// the next position has a longer one, then emit a literal instead.
function lazyParse(data, matcher) {
  const n = data.length;
  const m = matcher;
  m.reset(data);
  const parse = new Parse();
  const lens = new Int32Array(260), dists = new Int32Array(260);
  let i = 0;
  while (i < n) {
    const maxLen = Math.min(258, n - i);
    const k = m.find(i, maxLen, lens, dists, LAZY_CHAIN, LAZY_NICE);
    let len = 0, dist = 0;
    if (k > 0) { len = lens[k - 1]; dist = dists[k - 1]; }
    // Lazy lookahead: position i must be in the table before searching i+1.
    let inserted = false, takeLit = false;
    if (len >= 3 && i + 1 < n) {
      m.insert(i);
      inserted = true;
      const k2 = m.find(i + 1, Math.min(258, n - i - 1), lens, dists, LAZY_CHAIN, LAZY_NICE);
      if (k2 > 0 && lens[k2 - 1] > len) takeLit = true;
    }
    if (len >= 3 && !takeLit) {
      parse.pushMatch(len, dist);
      const end = i + len;
      for (let p = inserted ? i + 1 : i; p < end; p++) m.insert(p);
      i = end;
    } else {
      parse.pushLit(data[i]);
      if (!inserted) m.insert(i);
      i++;
    }
  }
  return parse;
}

// Symbol frequencies of a parse: litFreq[0..285], distFreq[0..29].
function frequenciesOf(parse) {
  const lit = new Uint32Array(288);
  const dist = new Uint32Array(30);
  const c = parse.count;
  for (let t = 0; t < c; t++) {
    const len = parse.lens[t];
    if (len === 0) lit[parse.lits[t]]++;
    else {
      lit[LEN_SYM[len]]++;
      dist[DIST_SYM[parse.dists[t]]]++;
    }
  }
  lit[256] = 1; // end of block
  return { lit, dist };
}

// ---------------- Huffman code lengths (length-limited to 15) ----------------
// Build optimal lengths from frequencies, then fix any overflow past 15
// bits the zlib way (move two codes down from the longest length).
function codeLengths(freq, maxBits) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const used = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) used.push(s);
  if (used.length === 0) return len;
  if (used.length === 1) {
    len[used[0]] = 1;
    // A deflate block needs at least two codes in each alphabet.
    for (let s = 0; s < n; s++) if (s !== used[0]) { len[s] = 1; break; }
    return len;
  }
  // Huffman tree via a small binary heap of (freq, symbol-or-node).
  const heapF = [], heapS = [];
  const left = [], right = [];
  const push = (f, s) => {
    heapF.push(f); heapS.push(s);
    let i = heapF.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapF[p] <= heapF[i]) break;
      [heapF[p], heapF[i]] = [heapF[i], heapF[p]];
      [heapS[p], heapS[i]] = [heapS[i], heapS[p]];
      i = p;
    }
  };
  const pop = () => {
    const f = heapF[0], s = heapS[0];
    const lf = heapF.pop(), ls = heapS.pop();
    if (heapF.length > 0) {
      heapF[0] = lf; heapS[0] = ls;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heapF.length && heapF[l] < heapF[m]) m = l;
        if (r < heapF.length && heapF[r] < heapF[m]) m = r;
        if (m === i) break;
        [heapF[m], heapF[i]] = [heapF[i], heapF[m]];
        [heapS[m], heapS[i]] = [heapS[i], heapS[m]];
        i = m;
      }
    }
    return [f, s];
  };
  for (const s of used) push(freq[s], s);
  // Internal node ids start at n, so a node id is never mistaken for a symbol.
  let nodes = n;
  while (heapF.length > 1) {
    const [f1, s1] = pop();
    const [f2, s2] = pop();
    const id = nodes++;
    left[id] = s1; right[id] = s2;
    push(f1 + f2, id);
  }
  const root = heapS[0];
  const depth = new Int16Array(nodes).fill(-1);
  depth[root] = 0;
  const stack = [root];
  while (stack.length) {
    const v = stack.pop();
    if (v < n) { len[v] = depth[v]; continue; }
    depth[left[v]] = depth[v] + 1;
    depth[right[v]] = depth[v] + 1;
    stack.push(left[v], right[v]);
  }
  // Limit lengths to maxBits. Work in integer units of 2^-maxBits: the
  // Kraft sum of the clamped lengths is kunits / 2^maxBits, and a complete
  // code needs kunits == 2^maxBits exactly. Each repair step below moves
  // kunits by an exact number of units and lands on the target.
  const blCount = new Int32Array(maxBits + 1);
  for (let s = 0; s < n; s++) {
    if (len[s] === 0) continue;
    if (len[s] > maxBits) len[s] = maxBits;
    blCount[len[s]]++;
  }
  const target = 1 << maxBits;
  let kunits = 0;
  for (let s = 0; s < n; s++) if (len[s] > 0) kunits += 1 << (maxBits - len[s]);
  // Oversubscribed: remove one unit at a time. One step lengthens a code
  // at the longest length below maxBits and shortens a maxBits code to
  // just above it (net -1 unit, code count preserved).
  while (kunits > target) {
    if (blCount[maxBits] > 0) {
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits] -= 1;
      blCount[bits + 1] += 2;
      blCount[maxBits] -= 1;
      kunits -= 1;
    } else {
      // No maxBits code to shorten: lengthen the longest code instead
      // (removes 2 or more units; the undershoot branch below repairs).
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits] -= 1;
      blCount[bits + 1] += 1;
      kunits -= 1 << (maxBits - bits - 1);
    }
  }
  // Undersubscribed (only reachable after an overshoot above): shorten
  // codes, one step at a time, never overshooting the target.
  while (kunits < target) {
    const deficit = target - kunits;
    let bits = maxBits;
    while (bits > 1 && (blCount[bits] === 0 || (1 << (maxBits - bits)) > deficit)) bits--;
    if (blCount[bits] === 0) break; // cannot happen for a clamped tree
    blCount[bits] -= 1;
    blCount[bits - 1] += 1;
    kunits += 1 << (maxBits - bits);
  }
  // Reassign lengths: shortest lengths to the most frequent symbols.
  {
    const order = used.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let bits = 1; bits <= maxBits; bits++) {
      for (let c = 0; c < blCount[bits]; c++) len[order[k++]] = bits;
    }
  }
  return len;
}

// Canonical Huffman codes from lengths: codes[sym], lengths in bits.
function canonicalCodes(len) {
  const n = len.length;
  const maxBits = Math.max(0, ...len);
  const blCount = new Int32Array(maxBits + 1);
  for (let s = 0; s < n; s++) if (len[s] > 0) blCount[len[s]]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    if (len[s] === 0) continue;
    codes[s] = nextCode[len[s]]++;
  }
  return codes;
}

// Reverse the low `bits` bits of a code (deflate writes codes MSB-first
// into the bit stream, which is itself LSB-first).
function reverseBits(code, bits) {
  let r = 0;
  for (let i = 0; i < bits; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// ---------------- match cache ----------------
// The Pareto match lists depend only on the data, not on the cost model,
// so the DP passes share one search: build the lists once, reuse them.
// CACHE_K pairs per position (first half + last half of the frontier, which
// keeps both the cheapest-distance short matches and the longest ones).
// K=4 (not 8): the frontier's middle pairs are rarely the cheapest for any
// length range, so K=4 loses only ~0.05% of score while halving the cache
// (61 MB instead of 122 MB) — peak RSS must stay under the 512 MB limit.
const CACHE_K = 4;
// One workspace of big buffers, reused across images: the match cache, the
// DP arrays and the matcher's tables are off-heap typed arrays, and Node's
// GC collects their wrappers lazily, so allocating them per image lets
// peak RSS grow with the run. Reusing bounds it to one set (~200 MB).
const MAX_N = H * (W * 4 + 1);
const WS = {
  cacheCount: new Uint8Array(MAX_N),
  cacheLens: new Uint16Array(MAX_N * CACHE_K),
  cacheDists: new Uint16Array(MAX_N * CACHE_K),
  costs: new Float64Array(MAX_N + 1),
  choiceLen: new Uint16Array(MAX_N + 1),
  choiceDist: new Int32Array(MAX_N + 1),
  matchPrev: new Int32Array(MAX_N),
  matchHead: new Int32Array(HASH_SIZE).fill(-1),
  matcher: null,
  // Reused across images: the filter scratch, the winning raw, and the
  // deflate bit writer. (Per-image allocations of these become ArrayBuffer
  // garbage that Node's GC never collects while the JS heap stays small.)
  scratchRaw: new Uint8Array(MAX_N),
  bestRaw: new Uint8Array(MAX_N),
  writer: null, // created lazily: BitWriter is defined below this literal
  parseLens: new Uint16Array(MAX_N),
  parseDists: new Uint16Array(MAX_N),
  parseLits: new Uint8Array(MAX_N),
};
function buildMatchCache(data, maxChain, niceLen) {
  const n = data.length;
  const m = WS.matcher ?? (WS.matcher = new Matcher(data, WS.matchPrev, WS.matchHead));
  m.reset(data);
  const count = WS.cacheCount, lens = WS.cacheLens, dists = WS.cacheDists;
  const tl = new Int32Array(260), td = new Int32Array(260);
  for (let i = 0; i < n; i++) {
    const k = m.find(i, Math.min(258, n - i), tl, td, maxChain, niceLen);
    if (k > 0) {
      let c = 0;
      const base = i * CACHE_K;
      for (let t = 0; t < Math.min(k, CACHE_K / 2); t++) { lens[base + c] = tl[t]; dists[base + c] = td[t]; c++; }
      for (let t = Math.max(CACHE_K / 2, k - CACHE_K / 2); t < k; t++) { lens[base + c] = tl[t]; dists[base + c] = td[t]; c++; }
      count[i] = c;
    } else count[i] = 0;
    if (i + 2 < n) m.insert(i);
  }
  return { count, lens, dists };
}

// ---------------- DP optimal parse ----------------
// Cost model from a frequency table: per-literal, per-length and
// per-distance bit costs (Huffman length + extra bits).
function costModel(freq) {
  const litLen = codeLengths(freq.lit, 15);
  const distLen = codeLengths(freq.dist, 15);
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLen[s];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litLen[LEN_SYM[l]] + LEN_SYM_EXTRA[l];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distLen[DIST_SYM[d]] + DIST_EXTRA[DIST_SYM[d]];
  return { litLen, distLen, litCost, lenCost, distCost };
}

// Forward-DP optimal parse of `data` under `cm`, using the cached match
// lists. Candidate lengths are the tops of the length-code ranges (inside
// a range the code costs the same, so the longest wins) plus the longest
// match itself. Returns a Parse.
function dpParse(data, cm, cache) {
  const n = data.length;
  const costs = WS.costs;
  costs.fill(Infinity, 0, n + 1);
  costs[0] = 0;
  const choiceLen = WS.choiceLen;
  const choiceDist = WS.choiceDist;
  const { litCost, lenCost, distCost } = cm;
  const clens = cache.lens, cdists = cache.dists, ccount = cache.count;
  for (let i = 0; i < n; i++) {
    const base = costs[i];
    if (base === Infinity) continue;
    // Literal.
    const lc = base + litCost[data[i]];
    if (lc < costs[i + 1]) { costs[i + 1] = lc; choiceLen[i + 1] = 0; choiceDist[i + 1] = 0; }
    const k = ccount[i];
    if (k > 0) {
      const off = i * CACHE_K;
      const maxLen = Math.min(258, n - i);
      const topL = Math.min(clens[off + k - 1], maxLen);
      // For each candidate length, the cheapest distance among matches
      // at least that long (matches arrive longest-first in the Pareto
      // list, so sweep from the longest down keeping a running minimum).
      let bestDistCost = Infinity, bestDistVal = 0;
      let mi = k - 1; // index of the longest match
      // Candidate lengths, longest first (only up to the longest match).
      for (let ci = CAND_LENS.length - 1; ci >= 0; ci--) {
        const L = CAND_LENS[ci];
        if (L > topL) continue;
        while (mi >= 0 && clens[off + mi] >= L) {
          const dc = distCost[cdists[off + mi]];
          if (dc < bestDistCost) { bestDistCost = dc; bestDistVal = cdists[off + mi]; }
          mi--;
        }
        if (bestDistCost === Infinity) continue;
        const nc = base + lenCost[L] + bestDistCost;
        if (nc < costs[i + L]) { costs[i + L] = nc; choiceLen[i + L] = L; choiceDist[i + L] = bestDistVal; }
      }
      // The longest match itself, when it is not a range top.
      const L = clens[off + k - 1];
      if (L >= 3 && L <= maxLen && !CAND_LENS.includes(L)) {
        const nc = base + lenCost[L] + distCost[cdists[off + k - 1]];
        if (nc < costs[i + L]) { costs[i + L] = nc; choiceLen[i + L] = L; choiceDist[i + L] = cdists[off + k - 1]; }
      }
    }
  }
  // Backtrack, twice: first count the items, then fill the parse forward
  // by writing from the last item backwards (the backtrack yields items in
  // reverse order, so writing at decreasing indices lands them forward).
  const parse = new Parse();
  let items = 0;
  for (let j = n; j > 0;) { const len = choiceLen[j]; j -= len === 0 ? 1 : len; items++; }
  let at = items - 1;
  for (let j = n; j > 0;) {
    const len = choiceLen[j];
    if (len === 0) { parse.lens[at] = 0; parse.dists[at] = 0; parse.lits[at] = data[j - 1]; j--; }
    else { parse.lens[at] = len; parse.dists[at] = choiceDist[j]; parse.lits[at] = 0; j -= len; }
    at--;
  }
  parse.count = items;
  return parse;
}

// ---------------- bit writer + block emitter ----------------
class BitWriter {
  constructor(capacity) {
    this.out = new Uint8Array(capacity);
    this.at = 0;
    this.acc = 0; // bit accumulator (low bits hold pending bits)
    this.nbits = 0;
  }
  reset(capacity) {
    if (this.out.length < capacity) this.out = new Uint8Array(capacity);
    this.at = 0;
    this.acc = 0;
    this.nbits = 0;
  }
  grow() {
    const bigger = new Uint8Array(this.out.length * 2);
    bigger.set(this.out);
    this.out = bigger;
  }
  bits(value, count) {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      if (this.at >= this.out.length) this.grow();
      this.out[this.at++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  // A Huffman code: `code` is the canonical code, written MSB-first.
  code(code, bits) {
    this.bits(reverseBits(code, bits), bits);
  }
  align() {
    if (this.nbits > 0) {
      if (this.at >= this.out.length) this.grow();
      this.out[this.at++] = this.acc & 0xff;
      this.acc = 0; this.nbits = 0;
    }
  }
  bytes() { return this.out.subarray(0, this.at); }
}

const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// RLE-encode a code-length sequence with deflate's repeat codes.
// Returns [items, clFreq] where items are [symbol, extraValue, extraBits].
function rleLengths(seq) {
  const items = [];
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      while (run >= 11) { const take = Math.min(run, 138); items.push([18, take - 11, 7]); clFreq[18]++; run -= take; }
      if (run >= 3) { items.push([17, run - 3, 3]); clFreq[17]++; run = 0; }
      while (run > 0) { items.push([0, 0, 0]); clFreq[0]++; run--; }
    } else {
      items.push([v, 0, 0]); clFreq[v]++; run--;
      while (run >= 3) { const take = Math.min(run, 6); items.push([16, take - 3, 2]); clFreq[16]++; run -= take; }
      while (run > 0) { items.push([v, 0, 0]); clFreq[v]++; run--; }
    }
    // Advance past the whole run: its length is the span just consumed.
    // (run is 0 now; recompute the span from the start value.)
    let span = 1;
    while (i + span < seq.length && seq[i + span] === v) span++;
    i += span;
  }
  return [items, clFreq];
}

// Emit parse items [t0, t1) with the given Huffman codes.
function emitItems(parse, t0, t1, litCodes, litLen, distCodes, distLen, w) {
  for (let t = t0; t < t1; t++) {
    const len = parse.lens[t];
    if (len === 0) {
      const b = parse.lits[t];
      w.code(litCodes[b], litLen[b]);
    } else {
      const sym = LEN_SYM[len];
      w.code(litCodes[sym], litLen[sym]);
      const eb = LEN_SYM_EXTRA[len];
      if (eb > 0) w.bits(len - LEN_BASE[sym - 257], eb);
      const d = parse.dists[t];
      const dsym = DIST_SYM[d];
      w.code(distCodes[dsym], distLen[dsym]);
      const deb = DIST_EXTRA[dsym];
      if (deb > 0) w.bits(d - DIST_BASE[dsym], deb);
    }
  }
}

// Emit one dynamic-Huffman block holding parse items [t0, t1) into `w`.
// `isFinal` sets BFINAL; the caller aligns after the last block.
function emitDynamic(parse, litLen, distLen, w, isFinal, t0, t1) {
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  // Trim trailing zero lengths (HLIT counts lit codes 257.., HDIST dist codes).
  let hlit = 29;
  while (hlit > 0 && litLen[257 + hlit - 1] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && distLen[hdist] === 0) hdist--;
  const nLit = 257 + hlit, nDist = hdist + 1;
  const seq = new Uint8Array(nLit + nDist);
  seq.set(litLen.subarray(0, nLit), 0);
  seq.set(distLen.subarray(0, nDist), nLit);
  const [items, clFreq] = rleLengths(seq);
  const clLen = codeLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CLEN_ORDER[hclen - 1]] === 0) hclen--;
  w.bits(isFinal ? 1 : 0, 1); // BFINAL
  w.bits(2, 2); // BTYPE = dynamic
  w.bits(hlit, 5);
  w.bits(hdist, 5);
  w.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.bits(clLen[CLEN_ORDER[k]], 3);
  for (const [sym, extra, ebits] of items) {
    w.code(clCodes[sym], clLen[sym]);
    if (ebits > 0) w.bits(extra, ebits);
  }
  emitItems(parse, t0, t1, litCodes, litLen, distCodes, distLen, w);
  w.code(litCodes[256], litLen[256]); // end of block
}

// Emit one fixed-Huffman block holding parse items [t0, t1) into `w`.
function emitFixed(parse, w, isFinal, t0, t1) {
  const litCodes = canonicalCodes(FIXED_LIT_LEN);
  const distCodes = canonicalCodes(FIXED_DIST_LEN);
  w.bits(isFinal ? 1 : 0, 1); // BFINAL
  w.bits(1, 2); // BTYPE = fixed
  emitItems(parse, t0, t1, litCodes, FIXED_LIT_LEN, distCodes, FIXED_DIST_LEN, w);
  w.code(litCodes[256], FIXED_LIT_LEN[256]);
}

// Bit cost of encoding parse items [t0, t1) with fixed Huffman codes.
function fixedCostRange(parse, t0, t1) {
  let bits = 0;
  for (let t = t0; t < t1; t++) {
    const len = parse.lens[t];
    if (len === 0) bits += FIXED_LIT_LEN[parse.lits[t]];
    else bits += FIXED_LIT_LEN[LEN_SYM[len]] + LEN_SYM_EXTRA[len] + 5 + DIST_EXTRA[DIST_SYM[parse.dists[t]]];
  }
  return bits + FIXED_LIT_LEN[256];
}

// Symbol frequencies of parse items [t0, t1).
function frequenciesOfRange(parse, t0, t1) {
  const lit = new Uint32Array(288);
  const dist = new Uint32Array(30);
  for (let t = t0; t < t1; t++) {
    const len = parse.lens[t];
    if (len === 0) lit[parse.lits[t]]++;
    else {
      lit[LEN_SYM[len]]++;
      dist[DIST_SYM[parse.dists[t]]]++;
    }
  }
  lit[256] = 1; // end of block
  return { lit, dist };
}

// ---------------- compression driver ----------------
// First item index whose start byte is in row >= r (r = 0..H). A match
// straddling a row boundary belongs to the earlier block, so no match is
// ever split across blocks.
function splitRows(parse, rowBytes) {
  const starts = new Int32Array(H + 1);
  let pos = 0, prevRow = 0;
  starts[0] = 0;
  for (let t = 0; t < parse.count; t++) {
    const row = Math.floor(pos / rowBytes);
    for (let r = prevRow + 1; r <= row && r <= H; r++) starts[r] = t;
    if (row > prevRow) prevRow = row;
    pos += parse.lens[t] === 0 ? 1 : parse.lens[t];
  }
  for (let r = prevRow + 1; r <= H; r++) starts[r] = parse.count;
  return starts;
}

// Compress one image's filtered bytes with the optimal-parsing deflate:
// lazy parse -> DP -> re-estimated costs -> DP (both DP passes share one
// match search, cached). One-byte-per-pixel data (palette/grey) gets the
// deep chain, since its repeats live far apart; multi-byte data gets a
// shorter chain, where it loses almost nothing. The parse is then emitted
// as one block or split at row boundaries (2/4/8 blocks, each with its own
// dynamic tree), whichever is smallest. Falls back to zlib level 9 only
// when the result is suspiciously larger than zlib level 6.
function sharedWriter(cap) {
  const w = WS.writer ?? (WS.writer = new BitWriter(cap));
  w.reset(cap);
  return w;
}
function deflateBest(data, bpp, z6len) {
  const maxChain = bpp === 1 ? 1024 : 256;
  const cache = buildMatchCache(data, maxChain, NICE_LEN);
  const p0 = lazyParse(data, WS.matcher);
  const cm1 = costModel(frequenciesOf(p0));
  const p1 = dpParse(data, cm1, cache);
  const cm2 = costModel(frequenciesOf(p1));
  const p2 = dpParse(data, cm2, cache);
  const cap = data.length + 65536;
  // Single block, dynamic or fixed, whichever is smaller.
  const freq = frequenciesOf(p2);
  const litLen = codeLengths(freq.lit, 15);
  const distLen = codeLengths(freq.dist, 15);
  let best;
  {
    const w = sharedWriter(cap);
    emitDynamic(p2, litLen, distLen, w, true, 0, p2.count);
    w.align();
    best = w.bytes().slice();
  }
  if (fixedCostRange(p2, 0, p2.count) / 8 + 2 < best.length) {
    const w = sharedWriter(cap);
    emitFixed(p2, w, true, 0, p2.count);
    w.align();
    const fx = w.bytes().slice();
    if (fx.length < best.length) best = fx;
  }
  // Block splitting at row boundaries: each block gets its own dynamic
  // tree, which pays on images whose content changes down the screen.
  const starts = splitRows(p2, W * bpp + 1);
  const configs = [[360], [180, 360, 540], [90, 180, 270, 360, 450, 540, 630]];
  for (const splits of configs) {
    const rawBounds = [0, ...splits.map((r) => starts[r]), p2.count];
    const bounds = rawBounds.filter((v, i) => i === 0 || v > rawBounds[i - 1]);
    if (bounds.length < 3) continue; // collapsed to a single block
    const w = sharedWriter(cap);
    for (let b = 0; b < bounds.length - 1; b++) {
      const t0 = bounds[b], t1 = bounds[b + 1];
      const f = frequenciesOfRange(p2, t0, t1);
      emitDynamic(p2, codeLengths(f.lit, 15), codeLengths(f.dist, 15), w, b === bounds.length - 2, t0, t1);
    }
    w.align();
    const payload = w.bytes().slice();
    if (payload.length < best.length) best = payload;
  }
  if (best.length > z6len) {
    const z9 = deflateSync(data, { level: 9, memLevel: 9 });
    const z9pay = z9.subarray(2, z9.length - 4);
    if (z9pay.length < best.length) best = z9pay;
  }
  return best;
}

function zlibWrap(payload, raw) {
  const out = new Uint8Array(2 + payload.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(payload, 2);
  new DataView(out.buffer).setUint32(2 + payload.length, adler32(raw));
  return out;
}

// Compress one decoded image to a PNG file's bytes. Each form is screened
// over its filter strategies (fixed filters, minimum-sum, brute force) by
// zlib level 6, the smallest winning — the fixed filters matter: on
// transparent-background images they can beat brute force by a lot.
function compressImage(rgba) {
  const forms = formsOf(rgba);
  let best = null;
  for (let fi = 0; fi < forms.length; fi++) {
    const form = forms[fi];
    const strategies = fi === 0 && form.colourType === 3 ? [0]
      : form.colourType === 3 ? [0, 'minsum', 'brute']
      : [0, 1, 2, 4, 'minsum', 'brute'];
    for (const strat of strategies) {
      let raw;
      if (strat === 'brute') raw = filteredBrute(form.samples, W, H, form.bpp, undefined, WS.scratchRaw);
      else if (strat === 'minsum') raw = filteredMinsum(form.samples, W, H, form.bpp, WS.scratchRaw);
      else raw = filteredBrute(form.samples, W, H, form.bpp, strat, WS.scratchRaw);
      const z = deflateSync(raw, Z6);
      const bytes = z.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) {
        WS.bestRaw.set(raw);
        best = { form, bytes, z6len: z.length };
      }
    }
  }
  const bestRaw = WS.bestRaw.subarray(0, H * (W * best.form.bpp + 1));
  const payload = deflateBest(bestRaw, best.form.bpp, best.z6len);
  const idat = zlibWrap(payload, bestRaw);
  const chunks = [['IHDR', ihdrOf(W, H, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------- main ----------------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (width !== W || height !== H) throw new Error(`${id}: ${width}x${height}, not ${W}x${H}`);
  const png = compressImage(rgba);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
  console.log(`${id}: ${png.length} bytes`);
}
