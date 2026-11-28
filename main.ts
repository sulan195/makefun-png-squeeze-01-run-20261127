// png-squeeze-01-run-20261127 — lossless PNG re-encoder.
// Reads 8 screenshots (1280x720 RGBA) from MAKEFUN_INPUT_DIR and writes a
// small lossless PNG of each (the smallest among the screened candidates) to
// MAKEFUN_OUTPUT_DIR/<id>/image.png.
// Node 22, standard library only. Fully deterministic: no clock, no random,
// every budget is a work count, so two runs write byte-identical output.
//
// Method: decode -> analyse (opaque/grey/palette/transparent-key) -> try
// colour-type forms (palette by count / by luminance, grey, RGB/RGBA) ->
// per-row filter search (fixed / min-sum / fewest-pairs / brute-force) ->
// deflate candidates (zlib level 9, several strategies, plus Carbon's
// bounded optimal-parse deflate on the best form) -> smallest among the
// tried candidates wins.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------- CRC32 (PNG chunk checksums, polynomial 0xEDB88320) ----------
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u32be(buf: Uint8Array, off: number): number {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

// ---------- PNG decoding (to RGBA) ----------
interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function paethPredictor(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

/** Unfilter one scanline. `cur` holds filtered bytes, `prev` the previous raw row (or null). */
function unfilterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? out[x - bpp] : 0;
    const up = prev !== null ? prev[x] : 0;
    const upLeft = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let v = cur[x];
    if (type === 1) v += left;
    else if (type === 2) v += up;
    else if (type === 3) v += (left + up) >> 1;
    else if (type === 4) v += paethPredictor(left, up, upLeft);
    else throw new Error('unknown PNG filter type ' + type);
    out[x] = v & 0xff;
  }
}

function decodePng(buf: Uint8Array): DecodedImage {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error('not a PNG file');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colourType = 0;
  let interlace = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  while (off + 8 <= buf.length) {
    const len = u32be(buf, off);
    const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) throw new Error('truncated PNG chunk ' + type);
    if (type === 'IHDR') {
      width = u32be(buf, dataStart);
      height = u32be(buf, dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colourType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === 'PLTE') {
      plte = buf.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = buf.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    off = dataEnd + 4;
  }
  if (width === 0 || height === 0) throw new Error('PNG has no IHDR');
  if (bitDepth !== 8) throw new Error('unsupported bit depth ' + bitDepth);
  if (interlace !== 0) throw new Error('interlaced PNG not supported');
  const channels: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = channels[colourType];
  if (bpp === undefined) throw new Error('unsupported colour type ' + colourType);
  let total = 0;
  for (const p of idatParts) total += p.length;
  const compressed = new Uint8Array(total);
  let at = 0;
  for (const p of idatParts) {
    compressed.set(p, at);
    at += p.length;
  }
  const raw = inflateSync(compressed);
  const stride = width * bpp;
  const expected = height * (stride + 1);
  if (raw.length < expected) throw new Error('inflated PNG data too short');
  const samples = new Uint8Array(height * stride);
  let prev: Uint8Array | null = null;
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const ftype = raw[rowStart];
    const cur = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    const outRow = samples.subarray(y * stride, (y + 1) * stride);
    unfilterRow(ftype, cur, prev, bpp, outRow);
    prev = outRow;
  }
  // Expand samples to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    // F1 fix: honour the tRNS transparent key (was dropped: alpha forced 255).
    const keyR = trns !== null ? trns[1] : -1;
    const keyG = trns !== null ? trns[3] : -1;
    const keyB = trns !== null ? trns[5] : -1;
    for (let i = 0, d = 0, s = 0; i < width * height; i++, d += 4, s += 3) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = samples[s] === keyR && samples[s + 1] === keyG && samples[s + 2] === keyB ? 0 : 255;
    }
  } else if (colourType === 0) {
    // F1 fix: honour the tRNS transparent key (was dropped: alpha forced 255).
    const key = trns !== null ? trns[1] : -1;
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0, s = 0; i < width * height; i++, d += 4, s += 2) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    if (plte === null) throw new Error('palette PNG without PLTE');
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const idx = samples[i];
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- Image analysis ----------
interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Map<number, number> | null; // word -> count, null when >256 colours
  transparentKey: number | null; // packed RGB (or grey value) usable as tRNS key
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size >= 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  // One fully-transparent value usable as a tRNS key: every non-opaque pixel
  // has alpha 0 and the same RGB/grey value, and no opaque pixel has it.
  let key: number | null = null;
  let keyCandidate = -1;
  let keyOk = true;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) {
      keyOk = false;
      break;
    }
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (keyCandidate === -1) keyCandidate = v;
    else if (keyCandidate !== v) {
      keyOk = false;
      break;
    }
  }
  if (keyOk && keyCandidate !== -1) {
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] !== 255) continue;
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (v === keyCandidate) {
        keyOk = false;
        break;
      }
    }
    if (keyOk) key = keyCandidate;
  }
  return { opaque, grey, colours: many ? null : counts, transparentKey: key };
}

// ---------- Colour-type forms ----------
interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  kind: 'paletteCount' | 'paletteLuminance' | 'channel';
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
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

interface ColourEntry {
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
  word: number;
}

function paletteForm(rgba: Uint8Array, counts: Map<number, number>, order: 'count' | 'luminance'): Form {
  const entries: ColourEntry[] = [];
  for (const [word, count] of counts) {
    const b = new Uint8Array(new Uint32Array([word]).buffer);
    entries.push({ r: b[0], g: b[1], b: b[2], a: b[3], count, word });
  }
  const lum = (c: ColourEntry): number => 299 * c.r + 587 * c.g + 114 * c.b;
  entries.sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return {
    colourType: 3,
    bpp: 1,
    samples: indices,
    plte,
    trns,
    kind: order === 'count' ? 'paletteCount' : 'paletteLuminance',
  };
}

function formsOf(rgba: Uint8Array, an: Analysis): Form[] {
  const forms: Form[] = [];
  if (an.colours !== null) {
    forms.push(paletteForm(rgba, an.colours, 'count'));
    forms.push(paletteForm(rgba, an.colours, 'luminance'));
    if (!an.grey) return forms;
  }
  const key = an.opaque ? null : an.transparentKey;
  let ct: number;
  let trns: Uint8Array | null = null;
  if (an.grey) {
    ct = an.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of((key >> 8) & 0xff, key & 0xff);
  } else {
    ct = an.opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, (key >> 16) & 0xff, 0, (key >> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, kind: 'channel' });
  return forms;
}

// ---------- PNG row filters ----------
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev !== null ? prev[x] : 0;
    const upLeft = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let v = cur[x];
    if (type === 0) {
      // unchanged
    } else if (type === 1) v -= left;
    else if (type === 2) v -= up;
    else if (type === 3) v -= (left + up) >> 1;
    else v -= paethPredictor(left, up, upLeft);
    out[x] = v & 0xff;
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const b = row[i];
    s += b >= 128 ? 256 - b : b;
  }
  return s;
}

function distinctPairs(row: Uint8Array, seen: Uint32Array, stamp: number): number {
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

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/**
 * Filter every row of `samples` by `choice`. `choice` is a fixed filter type
 * (0-4) or a per-row strategy. Returns the filtered stream (filter byte +
 * filtered row per row).
 */
function filteredData(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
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
    let type = 0;
    let best = Infinity;
    if (choice === 'brute') {
      const before = raw.subarray(Math.max(0, at - 32768), at);
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        const cost =
          before.length === 0
            ? deflateSync(trial[t], { level: 4, memLevel: 9 }).length
            : deflateSync(trial[t], { level: 4, memLevel: 9, dictionary: before }).length;
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    } else {
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t].subarray(1));
        const cost = choice === 'minsum' ? signedSum(trial[t].subarray(1)) : distinctPairs(trial[t].subarray(1), seen, ++stamp);
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

function strategiesFor(form: Form): FilterChoice[] {
  if (form.kind === 'paletteCount') return [0];
  // V6: 'brute' dropped for paletteLuminance — measured slot 3: it never
  // changes the winner on palette rows (1 byte/px indices, filter 0 dominates)
  // and costs ~3.3 s CPU of per-row deflateSync calls. Score unchanged.
  if (form.kind === 'paletteLuminance') return [0, 'minsum'];
  // 'brute' kept: it wins i004-grey by ~4 KB over pairs/minsum (measured).
  return [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];
}

// ---------- Optimal-parse DEFLATE (zopfli-style, bounded) ----------
// Built by Gemini 4 Carbon (Antigravity) in this recorded session from a
// Muse-written specification, and verified by Muse against node:zlib on the
// practice set before integration: byte-exact roundtrips on all 8 streams,
// beats zlib level-9 best-of-6 on 7 of 8 streams at chainLimit 64.
// Design: hash-chain LZ77 (max match 258, bounded chain), shortest-path DP
// with fixed then dynamic Huffman costs, boundary package-merge
// length-limited Huffman (Kraft-complete, max 15 bits), adaptive block
// splitting with per-block fixed/dynamic/stored choice. All budgets are
// work counts (chain steps, block counts, DP passes) — no clock, no random,
// fully deterministic.
// optimalDeflate.ts
// Self-contained bounded optimal-parse DEFLATE + zlib encoder (RFC 1950 / RFC 1951).
// Pure TypedArray implementation, zero imports, Node 22 erasable TypeScript syntax.

interface DeflateBudget {
  chainLimit?: number;
  maxBlocks?: number;
  passes?: 1 | 2;
  fullSublen?: boolean;
}

const WINDOW_SIZE = 32768;
const WINDOW_MASK = 32767;
// V4 tail-risk cap (Luna review): match-interval storage is capped so a
// denser-than-practice scored set cannot grow it without bound. Practice
// images use at most ~4.6M intervals per chunk; the cap (12M = 48 MiB)
// only binds on much denser data, where positions past the cap simply get
// fewer recorded matches (DP stays correct: literal-only fallback).
const MAX_MATCH_INTERVALS = 12_000_000;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const COST_SCALE = 16;
const COST_INF = 0xffffffff;
const DEFAULT_CHUNK_CAP = 1_048_576; // V5: back to 1 MB — the 4 MB cap (V4) cost +~1.6 s CPU and +~50 MiB RSS for +1,280 pts; server CPU is slower than this VM's, so margin wins (see slot log)
const ABS_MAX_CHUNK_CAP = 4_194_304; // 4 MB hard ceiling when maxBlocks < 4

// --- RFC 1951 Section 3.2.5 Length & Distance Tables ---

const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const LEN_BASE = new Uint16Array(29);
const LEN_TO_SYM = new Uint16Array(259);
const LEN_TO_EXTRA = new Uint8Array(259);

{
  let length = 3;
  for (let s = 0; s < 28; s++) {
    LEN_BASE[s] = length;
    const eb = LEN_EXTRA[s];
    const span = 1 << eb;
    for (let j = 0; j < span; j++) {
      LEN_TO_SYM[length] = 257 + s;
      LEN_TO_EXTRA[length] = eb;
      length++;
    }
  }
  LEN_BASE[28] = 258;
  LEN_TO_SYM[258] = 285;
  LEN_TO_EXTRA[258] = 0;
}

const DIST_EXTRA = new Uint8Array(30);
const DIST_BASE = new Uint16Array(30);
const DIST_TO_CODE = new Uint8Array(32769);

{
  let dist = 1;
  for (let s = 0; s < 30; s++) {
    const eb = s < 4 ? 0 : (s >> 1) - 1;
    DIST_EXTRA[s] = eb;
    DIST_BASE[s] = dist;
    const span = 1 << eb;
    for (let j = 0; j < span; j++) {
      DIST_TO_CODE[dist++] = s;
    }
  }
}

// RFC 1951 Section 3.2.7 code-length alphabet order
const CL_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

// Length-code bucket midpoints & tops in (34, 258] for bounded sublength mode
const BUCKET_SUBLENS = new Uint16Array([
  38, 42, 46, 50, 54, 58, 62, 66, 74, 82, 90, 98, 106, 114, 122, 130,
  146, 162, 178, 194, 210, 226, 242, 257, 258,
]);

function reverseBits(code: number, len: number): number {
  let res = 0;
  for (let i = 0; i < len; i++) {
    res = (res << 1) | (code & 1);
    code >>>= 1;
  }
  return res;
}

const canonBlCount = new Uint16Array(16);
const canonNextCode = new Uint16Array(16);

function buildCanonicalCodes(
  lens: Uint8Array,
  numSyms: number,
  maxBits: number,
  outCodes: Uint16Array,
): void {
  canonBlCount.fill(0);
  for (let i = 0; i < numSyms; i++) {
    const l = lens[i];
    if (l > 0) canonBlCount[l]++;
  }
  let code = 0;
  canonNextCode[0] = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + canonBlCount[bits - 1]) << 1;
    canonNextCode[bits] = code;
  }
  for (let n = 0; n < numSyms; n++) {
    const len = lens[n];
    if (len > 0) {
      outCodes[n] = reverseBits(canonNextCode[len]++, len);
    } else {
      outCodes[n] = 0;
    }
  }
}

// --- RFC 1951 Section 3.2.6 Fixed Huffman Tables ---
// Note: 288 entries (including 286..287 of length 8) are required when computing canonical codes.
const FIXED_LIT_LENS = new Uint8Array(288);
FIXED_LIT_LENS.fill(8, 0, 144);
FIXED_LIT_LENS.fill(9, 144, 256);
FIXED_LIT_LENS.fill(7, 256, 280);
FIXED_LIT_LENS.fill(8, 280, 288);
const FIXED_LIT_CODES = new Uint16Array(288);
buildCanonicalCodes(FIXED_LIT_LENS, 288, 15, FIXED_LIT_CODES);

const FIXED_DIST_LENS = new Uint8Array(32);
FIXED_DIST_LENS.fill(5, 0, 32);
const FIXED_DIST_CODES = new Uint16Array(32);
buildCanonicalCodes(FIXED_DIST_LENS, 32, 15, FIXED_DIST_CODES);

// Precomputed Pass 1 Fixed-Huffman DP costs (scaled by COST_SCALE = 16)
const PASS1_LIT_COST = new Uint32Array(256);
const PASS1_LEN_COST = new Uint32Array(259);
const PASS1_DIST_CODE_COST = new Uint32Array(30);

{
  for (let b = 0; b < 256; b++) {
    PASS1_LIT_COST[b] = FIXED_LIT_LENS[b] * COST_SCALE;
  }
  for (let k = MIN_MATCH; k <= MAX_MATCH; k++) {
    const sym = LEN_TO_SYM[k];
    PASS1_LEN_COST[k] = (FIXED_LIT_LENS[sym] + LEN_TO_EXTRA[k]) * COST_SCALE;
  }
  for (let d = 0; d < 30; d++) {
    // Sub-bit tie-breaker (+ (d >> 1)) favors closer distances on Fixed ties,
    // sharpening the distance histogram for Pass 2 Dynamic Huffman.
    PASS1_DIST_CODE_COST[d] = (5 + DIST_EXTRA[d]) * COST_SCALE + (d >> 1);
  }
}

// --- Exact Length-Limited Huffman via Boundary Package-Merge ---
// Max active symbols m <= 286 => list length at every level is strictly <= 2*m - 1 <= 571.
const PM_STRIDE = 572;
const pmActiveSyms = new Uint16Array(288);
const pmSymW = new Float64Array(288);
const pmListW = new Float64Array(16 * PM_STRIDE);
const pmIsPkg = new Uint8Array(16 * PM_STRIDE);
const pmListLen = new Uint16Array(16);

function buildLimitedLengths(
  freqs: Uint32Array,
  numSyms: number,
  maxBits: number,
  outLens: Uint8Array,
): void {
  outLens.fill(0, 0, numSyms);
  let m = 0;
  for (let s = 0; s < numSyms; s++) {
    if (freqs[s] > 0) {
      pmActiveSyms[m++] = s;
    }
  }

  // Always emit a Kraft-complete tree (sum 2^-l_i = 1) even for 0 or 1 active symbol
  if (m === 0) {
    if (numSyms >= 2) {
      outLens[0] = 1;
      outLens[1] = 1;
    } else if (numSyms === 1) {
      outLens[0] = 1;
    }
    return;
  }
  if (m === 1) {
    const s0 = pmActiveSyms[0];
    outLens[s0] = 1;
    if (numSyms >= 2) {
      outLens[s0 === 0 ? 1 : 0] = 1;
    }
    return;
  }

  // Stable insertion sort by ascending frequency, tie-broken by symbol index
  for (let i = 1; i < m; i++) {
    const sym = pmActiveSyms[i];
    const f = freqs[sym];
    let j = i - 1;
    while (
      j >= 0 &&
      (freqs[pmActiveSyms[j]] > f ||
        (freqs[pmActiveSyms[j]] === f && pmActiveSyms[j] > sym))
    ) {
      pmActiveSyms[j + 1] = pmActiveSyms[j];
      j--;
    }
    pmActiveSyms[j + 1] = sym;
  }

  for (let i = 0; i < m; i++) {
    pmSymW[i] = freqs[pmActiveSyms[i]];
    pmListW[i] = pmSymW[i];
    pmIsPkg[i] = 0;
  }
  pmListLen[0] = m;

  // Forward levels 1 .. maxBits - 1
  for (let d = 1; d < maxBits; d++) {
    const prevBase = (d - 1) * PM_STRIDE;
    const prevLen = pmListLen[d - 1];
    const numPkgs = prevLen >>> 1;
    const curBase = d * PM_STRIDE;

    let si = 0;
    let pi = 0;
    let outIdx = 0;

    while (si < m && pi < numPkgs) {
      const sw = pmSymW[si];
      const pw = pmListW[prevBase + (pi << 1)] + pmListW[prevBase + (pi << 1) + 1];
      if (sw <= pw) {
        pmListW[curBase + outIdx] = sw;
        pmIsPkg[curBase + outIdx] = 0;
        si++;
      } else {
        pmListW[curBase + outIdx] = pw;
        pmIsPkg[curBase + outIdx] = 1;
        pi++;
      }
      outIdx++;
    }
    while (si < m) {
      pmListW[curBase + outIdx] = pmSymW[si++];
      pmIsPkg[curBase + outIdx] = 0;
      outIdx++;
    }
    while (pi < numPkgs) {
      const pw = pmListW[prevBase + (pi << 1)] + pmListW[prevBase + (pi << 1) + 1];
      pmListW[curBase + outIdx] = pw;
      pmIsPkg[curBase + outIdx] = 1;
      pi++;
      outIdx++;
    }
    pmListLen[d] = outIdx;
  }

  // Retroactive selection of 2*m - 2 items at finest level
  let numActive = 2 * m - 2;
  for (let d = maxBits - 1; d >= 0; d--) {
    const base = d * PM_STRIDE;
    let sCount = 0;
    let pCount = 0;
    for (let i = 0; i < numActive; i++) {
      if (pmIsPkg[base + i] === 1) {
        pCount++;
      } else {
        sCount++;
      }
    }
    for (let i = 0; i < sCount; i++) {
      outLens[pmActiveSyms[i]]++;
    }
    numActive = pCount << 1;
  }
}

// --- Code-Length RLE & Exact Block Bit-Cost Calculators ---

const rleCombined = new Uint8Array(320);
const rleSyms = new Uint8Array(320);
const rleExtras = new Uint8Array(320);
const clFreq = new Uint32Array(19);
const clLens = new Uint8Array(19);
const clCodes = new Uint16Array(19);
const dynLitCodes = new Uint16Array(286);
const dynDistCodes = new Uint16Array(30);

function trimLitLenCount(litLens: Uint8Array): number {
  let n = 286;
  while (n > 257 && litLens[n - 1] === 0) n--;
  return n;
}

function trimDistCount(distLens: Uint8Array): number {
  let n = 30;
  while (n > 1 && distLens[n - 1] === 0) n--;
  return n;
}

function rleEncodeCodeLengths(
  litLens: Uint8Array,
  numLitLen: number,
  distLens: Uint8Array,
  numDist: number,
): number {
  const total = numLitLen + numDist;
  for (let i = 0; i < numLitLen; i++) rleCombined[i] = litLens[i];
  for (let i = 0; i < numDist; i++) rleCombined[numLitLen + i] = distLens[i];

  clFreq.fill(0);
  let outCount = 0;
  let i = 0;

  while (i < total) {
    const val = rleCombined[i];
    let run = 1;
    while (i + run < total && rleCombined[i + run] === val) {
      run++;
    }
    i += run;

    if (val === 0) {
      while (run > 0) {
        if (run >= 11) {
          const take = run > 138 ? 138 : run;
          rleSyms[outCount] = 18;
          rleExtras[outCount] = take - 11;
          clFreq[18]++;
          outCount++;
          run -= take;
        } else if (run >= 3) {
          rleSyms[outCount] = 17;
          rleExtras[outCount] = run - 3;
          clFreq[17]++;
          outCount++;
          run = 0;
        } else {
          rleSyms[outCount] = 0;
          rleExtras[outCount] = 0;
          clFreq[0]++;
          outCount++;
          run--;
        }
      }
    } else {
      rleSyms[outCount] = val;
      rleExtras[outCount] = 0;
      clFreq[val]++;
      outCount++;
      run--;

      while (run >= 3) {
        const take = run > 6 ? 6 : run;
        rleSyms[outCount] = 16;
        rleExtras[outCount] = take - 3;
        clFreq[16]++;
        outCount++;
        run -= take;
      }
      while (run > 0) {
        rleSyms[outCount] = val;
        rleExtras[outCount] = 0;
        clFreq[val]++;
        outCount++;
        run--;
      }
    }
  }

  return outCount;
}

function computeFixedBlockBits(
  litFreq: Uint32Array,
  distFreq: Uint32Array,
  extraBitsTotal: number,
): number {
  let bits = 3 + extraBitsTotal; // BFINAL (1) + BTYPE=01 (2)
  for (let s = 0; s < 286; s++) {
    const f = litFreq[s];
    if (f > 0) bits += f * FIXED_LIT_LENS[s];
  }
  for (let d = 0; d < 30; d++) {
    const f = distFreq[d];
    if (f > 0) bits += f * 5;
  }
  return bits;
}

function computeDynamicBlockBitsFromLens(
  litFreq: Uint32Array,
  distFreq: Uint32Array,
  extraBitsTotal: number,
  litLens: Uint8Array,
  distLens: Uint8Array,
): number {
  const numLitLen = trimLitLenCount(litLens);
  const numDist = trimDistCount(distLens);
  rleEncodeCodeLengths(litLens, numLitLen, distLens, numDist);
  buildLimitedLengths(clFreq, 19, 7, clLens);

  let numClCodes = 19;
  while (numClCodes > 4 && clLens[CL_ORDER[numClCodes - 1]] === 0) {
    numClCodes--;
  }

  // 3 (BFINAL+BTYPE) + 5 (HLIT) + 5 (HDIST) + 4 (HCLEN) = 17 bits
  let bits = 17 + numClCodes * 3 + extraBitsTotal;
  for (let c = 0; c < 19; c++) {
    const cf = clFreq[c];
    if (cf > 0) bits += cf * clLens[c];
  }
  bits += clFreq[16] * 2 + clFreq[17] * 3 + clFreq[18] * 7;

  for (let s = 0; s < 286; s++) {
    const f = litFreq[s];
    if (f > 0) bits += f * litLens[s];
  }
  for (let d = 0; d < 30; d++) {
    const f = distFreq[d];
    if (f > 0) bits += f * distLens[d];
  }
  return bits;
}

function computeStoredBlockBits(rawByteLen: number, bitCountMod8: number): number {
  const numSubBlocks = rawByteLen === 0 ? 1 : Math.ceil(rawByteLen / 65535);
  const firstPad = (8 - ((bitCountMod8 + 3) & 7)) & 7;
  return 3 + firstPad + 32 + (numSubBlocks - 1) * 40 + rawByteLen * 8;
}

// --- LSB-First Bit Writer ---

class BitWriter {
  buf: Uint8Array;
  pos: number = 0;
  bitBuf: number = 0;
  bitCount: number = 0;

  constructor(initialCap: number) {
    this.buf = new Uint8Array(initialCap);
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed > this.buf.length) {
      let nextCap = this.buf.length * 2;
      if (nextCap < needed) nextCap = needed + 8192;
      const next = new Uint8Array(nextCap);
      next.set(this.buf.subarray(0, this.pos));
      this.buf = next;
    }
  }

  writeBits(val: number, count: number): void {
    this.bitBuf |= val << this.bitCount;
    this.bitCount += count;
    while (this.bitCount >= 8) {
      if (this.pos >= this.buf.length) this.ensure(256);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCount -= 8;
    }
  }

  flushToByte(): void {
    if (this.bitCount > 0) {
      this.ensure(1);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCount = 0;
    }
  }

  writeByte(b: number): void {
    this.ensure(1);
    this.buf[this.pos++] = b & 0xff;
  }

  writeRawBytes(src: Uint8Array, start: number, len: number): void {
    this.ensure(len);
    this.buf.set(src.subarray(start, start + len), this.pos);
    this.pos += len;
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

function emitTokens(
  writer: BitWriter,
  tokens: Uint32Array,
  tokStart: number,
  tokEnd: number,
  litCodes: Uint16Array,
  litLens: Uint8Array,
  distCodes: Uint16Array,
  distLens: Uint8Array,
): void {
  for (let i = tokStart; i < tokEnd; i++) {
    const tok = tokens[i];
    if (tok < 512) {
      writer.writeBits(litCodes[tok], litLens[tok]);
    } else {
      const len = tok & 0x1ff;
      const dist = tok >>> 9;
      const lSym = LEN_TO_SYM[len];
      const lIdx = lSym - 257;
      const lExtra = LEN_EXTRA[lIdx];
      writer.writeBits(litCodes[lSym], litLens[lSym]);
      if (lExtra > 0) {
        writer.writeBits(len - LEN_BASE[lIdx], lExtra);
      }
      const dSym = DIST_TO_CODE[dist];
      const dExtra = DIST_EXTRA[dSym];
      writer.writeBits(distCodes[dSym], distLens[dSym]);
      if (dExtra > 0) {
        writer.writeBits(dist - DIST_BASE[dSym], dExtra);
      }
    }
  }
  writer.writeBits(litCodes[256], litLens[256]);
}

function emitStoredBlock(
  writer: BitWriter,
  data: Uint8Array,
  byteStart: number,
  byteEnd: number,
  isFinalBlock: boolean,
): void {
  let offset = byteStart;
  let remaining = byteEnd - byteStart;
  do {
    const chunk = remaining > 65535 ? 65535 : remaining;
    remaining -= chunk;
    const bfinal = isFinalBlock && remaining === 0 ? 1 : 0;
    writer.writeBits(bfinal, 1);
    writer.writeBits(0, 2); // BTYPE = 00
    writer.flushToByte();
    const nlen = (~chunk) & 0xffff;
    writer.writeByte(chunk & 0xff);
    writer.writeByte((chunk >>> 8) & 0xff);
    writer.writeByte(nlen & 0xff);
    writer.writeByte((nlen >>> 8) & 0xff);
    if (chunk > 0) {
      writer.writeRawBytes(data, offset, chunk);
      offset += chunk;
    }
  } while (remaining > 0);
}

function emitFixedBlock(
  writer: BitWriter,
  tokens: Uint32Array,
  tokStart: number,
  tokEnd: number,
  isFinalBlock: boolean,
): void {
  writer.writeBits(isFinalBlock ? 1 : 0, 1);
  writer.writeBits(1, 2); // BTYPE = 01
  emitTokens(
    writer,
    tokens,
    tokStart,
    tokEnd,
    FIXED_LIT_CODES,
    FIXED_LIT_LENS,
    FIXED_DIST_CODES,
    FIXED_DIST_LENS,
  );
}

function emitDynamicBlock(
  writer: BitWriter,
  tokens: Uint32Array,
  tokStart: number,
  tokEnd: number,
  litLens: Uint8Array,
  distLens: Uint8Array,
  isFinalBlock: boolean,
): void {
  const numLitLen = trimLitLenCount(litLens);
  const numDist = trimDistCount(distLens);
  const rleCount = rleEncodeCodeLengths(litLens, numLitLen, distLens, numDist);
  buildLimitedLengths(clFreq, 19, 7, clLens);
  buildCanonicalCodes(clLens, 19, 7, clCodes);

  let numClCodes = 19;
  while (numClCodes > 4 && clLens[CL_ORDER[numClCodes - 1]] === 0) {
    numClCodes--;
  }

  writer.writeBits(isFinalBlock ? 1 : 0, 1);
  writer.writeBits(2, 2); // BTYPE = 10
  writer.writeBits(numLitLen - 257, 5);
  writer.writeBits(numDist - 1, 5);
  writer.writeBits(numClCodes - 4, 4);

  for (let i = 0; i < numClCodes; i++) {
    writer.writeBits(clLens[CL_ORDER[i]], 3);
  }
  for (let i = 0; i < rleCount; i++) {
    const sym = rleSyms[i];
    writer.writeBits(clCodes[sym], clLens[sym]);
    if (sym === 16) writer.writeBits(rleExtras[i], 2);
    else if (sym === 17) writer.writeBits(rleExtras[i], 3);
    else if (sym === 18) writer.writeBits(rleExtras[i], 7);
  }

  buildCanonicalCodes(litLens, 286, 15, dynLitCodes);
  buildCanonicalCodes(distLens, 30, 15, dynDistCodes);
  emitTokens(
    writer,
    tokens,
    tokStart,
    tokEnd,
    dynLitCodes,
    litLens,
    dynDistCodes,
    distLens,
  );
}

// --- Adler-32 & Early-Exit Incompressibility Heuristic ---

function computeAdler32(data: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  const len = data.length;
  let i = 0;
  // Chunk size 3800 keeps s2 strictly inside 31-bit signed SMI (< 2^31 - 1)
  while (i < len) {
    let end = i + 3800;
    if (end > len) end = len;
    while (i < end) {
      s1 += data[i++];
      s2 += s1;
    }
    s1 %= 65521;
    s2 %= 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

const pairBitset = new Uint32Array(2048); // 65536 bits = 8 KB
const sampleByteHist = new Uint32Array(256);

function isLikelyIncompressible(data: Uint8Array): boolean {
  const len = data.length;
  if (len < 4096) return false;
  pairBitset.fill(0);
  sampleByteHist.fill(0);

  const targetSamples = 8192;
  const maxIdx = len - 1;
  const stride = maxIdx > targetSamples ? Math.floor(maxIdx / targetSamples) : 1;
  let samples = 0;
  let distinctPairs = 0;

  for (let i = 0; i < maxIdx && samples < targetSamples; i += stride) {
    const b0 = data[i];
    const b1 = data[i + 1];
    sampleByteHist[b0]++;
    const pair = (b0 << 8) | b1;
    const wordIdx = pair >>> 5;
    const mask = 1 << (pair & 31);
    if ((pairBitset[wordIdx] & mask) === 0) {
      pairBitset[wordIdx] |= mask;
      distinctPairs++;
    }
    samples++;
  }

  if (distinctPairs < samples * 0.88) {
    return false;
  }

  let entropy = 0;
  const invN = 1 / samples;
  for (let b = 0; b < 256; b++) {
    const c = sampleByteHist[b];
    if (c > 0) {
      const p = c * invN;
      entropy -= p * Math.log2(p);
    }
  }
  return entropy > 7.85;
}

// --- Reusable Encoder Workspace (avoids GC churn across 8-16 calls) ---

class EncoderWorkspace {
  cap: number = 0;
  head: Int32Array = new Int32Array(WINDOW_SIZE);
  prev: Int32Array = new Int32Array(WINDOW_SIZE);

  matchOffsets: Uint32Array = new Uint32Array(0);
  matchIntervals: Uint32Array = new Uint32Array(0);
  rleAhead: Uint16Array = new Uint16Array(0);

  dpCost: Uint32Array = new Uint32Array(0);
  dpStep: Uint16Array = new Uint16Array(0);
  dpDist: Uint16Array = new Uint16Array(0);

  pass1Tokens: Uint32Array = new Uint32Array(0);
  pass1BytePos: Uint32Array = new Uint32Array(0);
  pass2Tokens: Uint32Array = new Uint32Array(0);

  dynLitCost: Uint32Array = new Uint32Array(256);
  dynLenCost: Uint32Array = new Uint32Array(259);
  dynDistCodeCost: Uint32Array = new Uint32Array(30);

  p1LitFreq: Uint32Array = new Uint32Array(286);
  p1DistFreq: Uint32Array = new Uint32Array(30);
  p1LitLens: Uint8Array = new Uint8Array(286);
  p1DistLens: Uint8Array = new Uint8Array(30);

  p2LitFreq: Uint32Array = new Uint32Array(286);
  p2DistFreq: Uint32Array = new Uint32Array(30);
  p2LitLens: Uint8Array = new Uint8Array(286);
  p2DistLens: Uint8Array = new Uint8Array(30);

  splitLitFreq: Uint32Array = new Uint32Array(286);
  splitDistFreq: Uint32Array = new Uint32Array(30);
  splitLitLens: Uint8Array = new Uint8Array(286);
  splitDistLens: Uint8Array = new Uint8Array(30);

  gridPrefixLit: Uint32Array = new Uint32Array(0);
  gridPrefixDist: Uint32Array = new Uint32Array(0);
  gridPrefixExtra: Uint32Array = new Uint32Array(0);

  ensureChunkCap(needed: number): void {
    if (needed <= this.cap) return;
    this.cap = needed;
    this.matchOffsets = new Uint32Array(needed + 1);
    const initIntervals = Math.max(65536, needed * 3);
    if (this.matchIntervals.length < initIntervals) {
      this.matchIntervals = new Uint32Array(initIntervals);
    }
    this.rleAhead = new Uint16Array(needed);
    this.dpCost = new Uint32Array(needed + 1);
    this.dpStep = new Uint16Array(needed + 1);
    this.dpDist = new Uint16Array(needed + 1);
    this.pass1Tokens = new Uint32Array(needed);
    this.pass1BytePos = new Uint32Array(needed + 1);
    this.pass2Tokens = new Uint32Array(needed);
  }

  ensureIntervalCap(minLen: number): void {
    if (minLen <= this.matchIntervals.length) return;
    let nextLen = this.matchIntervals.length * 2;
    if (nextLen < minLen) nextLen = minLen + 65536;
    if (nextLen > MAX_MATCH_INTERVALS) nextLen = MAX_MATCH_INTERVALS;
    if (nextLen <= this.matchIntervals.length) return;
    const next = new Uint32Array(nextLen);
    next.set(this.matchIntervals);
    this.matchIntervals = next;
  }

  ensureGridCap(numGrids: number): void {
    const reqLit = (numGrids + 1) * 286;
    if (this.gridPrefixLit.length < reqLit) {
      this.gridPrefixLit = new Uint32Array(reqLit);
      this.gridPrefixDist = new Uint32Array((numGrids + 1) * 30);
      this.gridPrefixExtra = new Uint32Array(numGrids + 1);
    }
  }
}

const ws = new EncoderWorkspace();

// --- Match Finder, Shortest-Path DP, and Adaptive Block Splitter ---

function findChunkMatches(
  data: Uint8Array,
  chunkStart: number,
  chunkEnd: number,
  chainLimit: number,
): void {
  const dataLen = data.length;
  const chunkLen = chunkEnd - chunkStart;
  const head = ws.head;
  const prev = ws.prev;
  const matchOffsets = ws.matchOffsets;
  const rleAhead = ws.rleAhead;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);

  let matchIntervals = ws.matchIntervals;
  let intervalCap = matchIntervals.length;
  let intervalCount = 0;
  let sameRunEnd = chunkStart;
  let runByte = 0;
  let prevByte = chunkStart > 0 ? data[chunkStart - 1] : -1;

  for (let p = 0; p < chunkLen; p++) {
    const pos = chunkStart + p;
    matchOffsets[p] = intervalCount;
    if (
      intervalCount + 260 > intervalCap &&
      intervalCap < MAX_MATCH_INTERVALS
    ) {
      ws.ensureIntervalCap(intervalCount + 260);
      matchIntervals = ws.matchIntervals;
      intervalCap = matchIntervals.length;
    }

    let b0: number;
    if (pos >= sameRunEnd) {
      b0 = data[pos];
      runByte = b0;
      let re = pos + 1;
      if (re < chunkEnd && data[re] === b0) {
        re++;
        const b4 = (b0 * 0x01010101) | 0;
        const chunkEnd4 = chunkEnd - 4;
        for (;;) {
          if (re > chunkEnd4) {
            while (re < chunkEnd && data[re] === b0) {
              re++;
            }
            break;
          }
          const diff = dv.getInt32(re, true) ^ b4;
          if (diff !== 0) {
            re += (31 - Math.clz32(diff & -diff)) >>> 3;
            break;
          }
          re += 4;
        }
      }
      sameRunEnd = re;
    } else {
      const fastEndP = sameRunEnd - MAX_MATCH - chunkStart;
      if (p < fastEndP) {
        for (;;) {
          const rem = sameRunEnd - (chunkStart + p);
          rleAhead[p] = rem > 65535 ? 65535 : rem;
          if (intervalCount < MAX_MATCH_INTERVALS) {
            matchIntervals[intervalCount++] = MAX_MATCH;
          }
          p++;
          if (p >= fastEndP) break;
          matchOffsets[p] = intervalCount;
          if (
            intervalCount + 260 > intervalCap &&
            intervalCap < MAX_MATCH_INTERVALS
          ) {
            ws.ensureIntervalCap(intervalCount + 260);
            matchIntervals = ws.matchIntervals;
            intervalCap = matchIntervals.length;
          }
        }
        p--;
        prevByte = runByte;
        continue;
      }
      b0 = runByte;
    }

    const remSame = sameRunEnd - pos;
    rleAhead[p] = remSame > 65535 ? 65535 : remSame;

    const remChunk = chunkEnd - pos;
    const maxLen = remChunk < MAX_MATCH ? remChunk : MAX_MATCH;

    if (maxLen >= 4) {
      let bestLen = MIN_MATCH - 1;

      // Fast exact check for distance 1 (RLE run)
      if (b0 === prevByte && remSame >= MIN_MATCH) {
        const rLen = remSame < maxLen ? remSame : maxLen;
        if (intervalCount < MAX_MATCH_INTERVALS) {
          matchIntervals[intervalCount++] = rLen;
          bestLen = rLen;
        }
      }

      const head4 = dv.getInt32(pos, true);
      const h =
        ((head4 << 10) ^ ((head4 >>> 3) & 0x1fe0) ^ ((head4 >>> 16) & 0xff)) &
        WINDOW_MASK;
      let cand = head[h];
      const firstCand = cand;
      const minCand = pos > WINDOW_SIZE ? pos - WINDOW_SIZE : 0;

      if (bestLen < maxLen && cand >= minCand && chainLimit > 0) {
        let steps = chainLimit;
        const maxLen4 = maxLen - 4;

        if (bestLen === 2) {
          const head4Low24 = head4 & 0x00ffffff;
          while (cand >= minCand && steps > 0) {
            steps--;
            const w0 = dv.getInt32(cand, true);
            if ((w0 & 0x00ffffff) === head4Low24) {
              let mLen = 3;
              if (w0 === head4) {
                mLen = 4;
                for (;;) {
                  if (mLen > maxLen4) {
                    while (
                      mLen < maxLen &&
                      data[cand + mLen] === data[pos + mLen]
                    ) {
                      mLen++;
                    }
                    break;
                  }
                  const diff =
                    dv.getInt32(cand + mLen, true) ^
                    dv.getInt32(pos + mLen, true);
                  if (diff !== 0) {
                    mLen += (31 - Math.clz32(diff & -diff)) >>> 3;
                    break;
                  }
                  mLen += 4;
                }
              }
              const dist = pos - cand;
              if (intervalCount < MAX_MATCH_INTERVALS) {
                matchIntervals[intervalCount++] = ((dist - 1) << 9) | mLen;
                bestLen = mLen;
              }
              if (bestLen === maxLen) break;
              if (bestLen >= 128) steps >>= 1;
              if (bestLen > 2) {
                const nextCand = prev[cand & WINDOW_MASK];
                cand = nextCand >= cand ? -1 : nextCand;
                break;
              }
            }
            const nextCand = prev[cand & WINDOW_MASK];
            if (nextCand >= cand) break;
            cand = nextCand;
          }
        }

        if (bestLen >= 3 && bestLen < maxLen && cand >= minCand && steps > 0) {
          let tailOff = bestLen - 3;
          let tail4 = dv.getInt32(pos + tailOff, true);
          while (cand >= minCand && steps > 0) {
            steps--;
            if (
              dv.getInt32(cand + tailOff, true) === tail4 &&
              dv.getInt32(cand, true) === head4
            ) {
              let mLen = 4;
              for (;;) {
                if (mLen > maxLen4) {
                  while (
                    mLen < maxLen &&
                    data[cand + mLen] === data[pos + mLen]
                  ) {
                    mLen++;
                  }
                  break;
                }
                const diff =
                  dv.getInt32(cand + mLen, true) ^
                  dv.getInt32(pos + mLen, true);
                if (diff !== 0) {
                  mLen += (31 - Math.clz32(diff & -diff)) >>> 3;
                  break;
                }
                mLen += 4;
              }
              if (mLen > bestLen) {
                const dist = pos - cand;
                if (intervalCount < MAX_MATCH_INTERVALS) {
                  matchIntervals[intervalCount++] = ((dist - 1) << 9) | mLen;
                  bestLen = mLen;
                  if (bestLen === maxLen) break;
                  tailOff = bestLen - 3;
                  tail4 = dv.getInt32(pos + tailOff, true);
                }
                if (bestLen >= 128) steps >>= 1;
              }
            }
            const nextCand = prev[cand & WINDOW_MASK];
            if (nextCand >= cand) break;
            cand = nextCand;
          }
        }
      }

      if (!(remSame > MAX_MATCH && p > 0 && b0 === prevByte)) {
        prev[pos & WINDOW_MASK] = firstCand;
        head[h] = pos;
      }
    } else {
      if (maxLen >= MIN_MATCH) {
        let bestLen = MIN_MATCH - 1;
        if (b0 === prevByte && remSame >= MIN_MATCH) {
          const rLen = remSame < maxLen ? remSame : maxLen;
          if (intervalCount < MAX_MATCH_INTERVALS) {
            matchIntervals[intervalCount++] = rLen;
            bestLen = rLen;
          }
        }
        if (bestLen < maxLen) {
          const h =
            ((b0 << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & WINDOW_MASK;
          let cand = head[h];
          const minCand = pos > WINDOW_SIZE ? pos - WINDOW_SIZE : 0;
          let steps = chainLimit;
          while (cand >= minCand && steps > 0) {
            steps--;
            if (
              data[cand + bestLen] === data[pos + bestLen] &&
              data[cand] === b0
            ) {
              let mLen = 0;
              while (mLen < maxLen && data[cand + mLen] === data[pos + mLen]) {
                mLen++;
              }
              if (mLen > bestLen) {
                const dist = pos - cand;
                if (intervalCount < MAX_MATCH_INTERVALS) {
                  matchIntervals[intervalCount++] = ((dist - 1) << 9) | mLen;
                  bestLen = mLen;
                }
                if (bestLen === maxLen) break;
                if (bestLen >= 128) steps >>= 1;
              }
            }
            const nextCand = prev[cand & WINDOW_MASK];
            if (nextCand >= cand) break;
            cand = nextCand;
          }
        }
      }

      if (pos + 2 < dataLen) {
        const skipInteriorRle =
          remSame > MAX_MATCH && p > 0 && b0 === prevByte;
        if (!skipInteriorRle) {
          const h =
            ((b0 << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & WINDOW_MASK;
          prev[pos & WINDOW_MASK] = head[h];
          head[h] = pos;
        }
      }
    }

    prevByte = b0;
  }

  matchOffsets[chunkLen] = intervalCount;
}

function runDpRange(
  data: Uint8Array,
  chunkStart: number,
  bStart: number,
  bEnd: number,
  litCost: Uint32Array,
  lenCost: Uint32Array,
  distCodeCost: Uint32Array,
  fullSublen: boolean,
): void {
  const span = bEnd - bStart;
  const dpCost = ws.dpCost;
  const dpStep = ws.dpStep;
  const dpDist = ws.dpDist;
  const matchOffsets = ws.matchOffsets;
  const matchIntervals = ws.matchIntervals;
  const rleAhead = ws.rleAhead;
  const distToCode = DIST_TO_CODE;
  const bucketSublens = BUCKET_SUBLENS;
  const bucketSublensLen = bucketSublens.length;

  dpCost[0] = 0;
  dpCost.fill(COST_INF, 1, span + 1);
  if (span <= 0) return;

  let maxLit = 0;
  if (litCost.length >= 256) {
    for (let i = 0; i < 256; i++) {
      const v = litCost[i];
      if (v > maxLit) maxLit = v;
    }
  } else {
    maxLit = COST_INF;
  }
  let maxLen = 0;
  if (lenCost.length > MAX_MATCH) {
    for (let i = MIN_MATCH; i <= MAX_MATCH; i++) {
      const v = lenCost[i];
      if (v > maxLen) maxLen = v;
    }
  } else {
    maxLen = COST_INF;
  }
  let maxDist = 0;
  if (distCodeCost.length >= 30) {
    for (let i = 0; i < 30; i++) {
      const v = distCodeCost[i];
      if (v > maxDist) maxDist = v;
    }
  } else {
    maxDist = COST_INF;
  }

  const safeUint32 =
    chunkStart >= 0 &&
    bStart >= 0 &&
    chunkStart + bEnd <= data.length &&
    chunkStart + bEnd <= 0x3fffffff &&
    span * maxLit + maxDist + maxLen < COST_INF;

  if (safeUint32) {
    const rle258Add = (distCodeCost[distToCode[1]] + lenCost[MAX_MATCH]) >>> 0;
    const basePos = (chunkStart + bStart) | 0;
    let iStart = matchOffsets[bStart];

    if (fullSublen) {
      for (let q = 0; q < span; q++) {
        const curCost = dpCost[q];
        const p = (bStart + q) | 0;
        const q1 = (q + 1) | 0;

        const litC = (curCost + litCost[data[(basePos + q) | 0]]) >>> 0;
        if (litC < dpCost[q1]) {
          dpCost[q1] = litC;
          dpStep[q1] = 1;
          dpDist[q1] = 0;
        }

        const curStart = iStart;
        const iEnd = matchOffsets[p + 1];
        iStart = iEnd;
        if (curStart === iEnd) continue;

        const maxAllowed = (span - q) | 0;
        let prevLen = MIN_MATCH - 1;

        for (let idx = curStart; idx < iEnd; idx++) {
          const packed = matchIntervals[idx];
          const endLen = packed & 0x1ff;
          const distMinus1 = packed >>> 9;
          const startLen = (prevLen + 1) | 0;
          prevLen = endLen;

          if (startLen > maxAllowed) break;
          const clampedEnd = endLen < maxAllowed ? endLen : maxAllowed;

          if (distMinus1 === 0 && clampedEnd === MAX_MATCH) {
            if (maxAllowed >= 520 && rleAhead[p] >= 520) {
              const c258 = (curCost + rle258Add) >>> 0;
              const dst258 = (q + MAX_MATCH) | 0;
              if (c258 < dpCost[dst258]) {
                dpCost[dst258] = c258;
                dpStep[dst258] = MAX_MATCH;
                dpDist[dst258] = 0;
              }
              continue;
            }
          }

          const baseCost =
            (curCost + distCodeCost[distToCode[(distMinus1 + 1) | 0]]) >>> 0;

          let k = startLen;
          const lim4 = (clampedEnd - 3) | 0;
          for (; k <= lim4; k = (k + 4) | 0) {
            const dst = (q + k) | 0;
            const c0 = (baseCost + lenCost[k]) >>> 0;
            if (c0 < dpCost[dst]) {
              dpCost[dst] = c0;
              dpStep[dst] = k;
              dpDist[dst] = distMinus1;
            }
            const k1 = (k + 1) | 0;
            const dst1 = (dst + 1) | 0;
            const c1 = (baseCost + lenCost[k1]) >>> 0;
            if (c1 < dpCost[dst1]) {
              dpCost[dst1] = c1;
              dpStep[dst1] = k1;
              dpDist[dst1] = distMinus1;
            }
            const k2 = (k + 2) | 0;
            const dst2 = (dst + 2) | 0;
            const c2 = (baseCost + lenCost[k2]) >>> 0;
            if (c2 < dpCost[dst2]) {
              dpCost[dst2] = c2;
              dpStep[dst2] = k2;
              dpDist[dst2] = distMinus1;
            }
            const k3 = (k + 3) | 0;
            const dst3 = (dst + 3) | 0;
            const c3 = (baseCost + lenCost[k3]) >>> 0;
            if (c3 < dpCost[dst3]) {
              dpCost[dst3] = c3;
              dpStep[dst3] = k3;
              dpDist[dst3] = distMinus1;
            }
          }
          for (; k <= clampedEnd; k++) {
            const dst = (q + k) | 0;
            const c = (baseCost + lenCost[k]) >>> 0;
            if (c < dpCost[dst]) {
              dpCost[dst] = c;
              dpStep[dst] = k;
              dpDist[dst] = distMinus1;
            }
          }
        }
      }
    } else {
      for (let q = 0; q < span; q++) {
        const curCost = dpCost[q];
        const p = (bStart + q) | 0;
        const q1 = (q + 1) | 0;

        const litC = (curCost + litCost[data[(basePos + q) | 0]]) >>> 0;
        if (litC < dpCost[q1]) {
          dpCost[q1] = litC;
          dpStep[q1] = 1;
          dpDist[q1] = 0;
        }

        const curStart = iStart;
        const iEnd = matchOffsets[p + 1];
        iStart = iEnd;
        if (curStart === iEnd) continue;

        const maxAllowed = (span - q) | 0;
        let prevLen = MIN_MATCH - 1;
        let bi = 0;

        for (let idx = curStart; idx < iEnd; idx++) {
          const packed = matchIntervals[idx];
          const endLen = packed & 0x1ff;
          const distMinus1 = packed >>> 9;
          const startLen = (prevLen + 1) | 0;
          if (endLen < prevLen) bi = 0;
          prevLen = endLen;

          if (startLen > maxAllowed) break;
          const clampedEnd = endLen < maxAllowed ? endLen : maxAllowed;

          if (distMinus1 === 0 && clampedEnd === MAX_MATCH) {
            if (maxAllowed >= 520 && rleAhead[p] >= 520) {
              const c258 = (curCost + rle258Add) >>> 0;
              const dst258 = (q + MAX_MATCH) | 0;
              if (c258 < dpCost[dst258]) {
                dpCost[dst258] = c258;
                dpStep[dst258] = MAX_MATCH;
                dpDist[dst258] = 0;
              }
              continue;
            }
          }

          const baseCost =
            (curCost + distCodeCost[distToCode[(distMinus1 + 1) | 0]]) >>> 0;

          const denseEnd = clampedEnd <= 34 ? clampedEnd : 34;
          if (startLen <= denseEnd) {
            let k = startLen;
            const lim4 = (denseEnd - 3) | 0;
            for (; k <= lim4; k = (k + 4) | 0) {
              const dst = (q + k) | 0;
              const c0 = (baseCost + lenCost[k]) >>> 0;
              if (c0 < dpCost[dst]) {
                dpCost[dst] = c0;
                dpStep[dst] = k;
                dpDist[dst] = distMinus1;
              }
              const k1 = (k + 1) | 0;
              const dst1 = (dst + 1) | 0;
              const c1 = (baseCost + lenCost[k1]) >>> 0;
              if (c1 < dpCost[dst1]) {
                dpCost[dst1] = c1;
                dpStep[dst1] = k1;
                dpDist[dst1] = distMinus1;
              }
              const k2 = (k + 2) | 0;
              const dst2 = (dst + 2) | 0;
              const c2 = (baseCost + lenCost[k2]) >>> 0;
              if (c2 < dpCost[dst2]) {
                dpCost[dst2] = c2;
                dpStep[dst2] = k2;
                dpDist[dst2] = distMinus1;
              }
              const k3 = (k + 3) | 0;
              const dst3 = (dst + 3) | 0;
              const c3 = (baseCost + lenCost[k3]) >>> 0;
              if (c3 < dpCost[dst3]) {
                dpCost[dst3] = c3;
                dpStep[dst3] = k3;
                dpDist[dst3] = distMinus1;
              }
            }
            for (; k <= denseEnd; k++) {
              const dst = (q + k) | 0;
              const c = (baseCost + lenCost[k]) >>> 0;
              if (c < dpCost[dst]) {
                dpCost[dst] = c;
                dpStep[dst] = k;
                dpDist[dst] = distMinus1;
              }
            }
          }

          if (clampedEnd > 34) {
            const bucketLimit = (clampedEnd - 3) | 0;
            while (bi < bucketSublensLen) {
              const bk = bucketSublens[bi];
              if (bk > bucketLimit) break;
              bi++;
              if (bk < startLen) continue;
              const dst = (q + bk) | 0;
              const c = (baseCost + lenCost[bk]) >>> 0;
              if (c < dpCost[dst]) {
                dpCost[dst] = c;
                dpStep[dst] = bk;
                dpDist[dst] = distMinus1;
              }
            }

            let tailStart = (clampedEnd - 2) | 0;
            if (tailStart < 35) tailStart = 35;
            if (tailStart < startLen) tailStart = startLen;
            for (let k = tailStart; k <= clampedEnd; k++) {
              const dst = (q + k) | 0;
              const c = (baseCost + lenCost[k]) >>> 0;
              if (c < dpCost[dst]) {
                dpCost[dst] = c;
                dpStep[dst] = k;
                dpDist[dst] = distMinus1;
              }
            }
          }
        }
      }
    }
    return;
  }

  for (let q = 0; q < span; q++) {
    const curCost = dpCost[q];
    if (curCost === COST_INF) continue;

    const p = bStart + q;
    const pos = chunkStart + p;

    const litC = curCost + litCost[data[pos]];
    if (litC < dpCost[q + 1]) {
      dpCost[q + 1] = litC;
      dpStep[q + 1] = 1;
      dpDist[q + 1] = 0;
    }

    const iStart = matchOffsets[p];
    const iEnd = matchOffsets[p + 1];
    if (iStart === iEnd) continue;

    const maxAllowed = span - q;
    let prevLen = MIN_MATCH - 1;

    for (let idx = iStart; idx < iEnd; idx++) {
      const packed = matchIntervals[idx];
      const endLen = packed & 0x1ff;
      const distMinus1 = packed >>> 9;
      const dist = distMinus1 + 1;
      const startLen = prevLen + 1;
      prevLen = endLen;

      if (startLen > maxAllowed) break;
      const clampedEnd = endLen < maxAllowed ? endLen : maxAllowed;
      const baseCost = curCost + distCodeCost[distToCode[dist]];

      if (dist === 1 && clampedEnd === MAX_MATCH) {
        const remRun = rleAhead[p] < maxAllowed ? rleAhead[p] : maxAllowed;
        if (remRun >= 520) {
          const c258 = baseCost + lenCost[MAX_MATCH];
          if (c258 < dpCost[q + MAX_MATCH]) {
            dpCost[q + MAX_MATCH] = c258;
            dpStep[q + MAX_MATCH] = MAX_MATCH;
            dpDist[q + MAX_MATCH] = 0;
          }
          continue;
        }
      }

      if (fullSublen || clampedEnd <= 34) {
        for (let k = startLen; k <= clampedEnd; k++) {
          const dst = q + k;
          const c = baseCost + lenCost[k];
          if (c < dpCost[dst]) {
            dpCost[dst] = c;
            dpStep[dst] = k;
            dpDist[dst] = distMinus1;
          }
        }
      } else {
        if (startLen <= 34) {
          for (let k = startLen; k <= 34; k++) {
            const dst = q + k;
            const c = baseCost + lenCost[k];
            if (c < dpCost[dst]) {
              dpCost[dst] = c;
              dpStep[dst] = k;
              dpDist[dst] = distMinus1;
            }
          }
        }
        const bucketLimit = clampedEnd - 3;
        for (let bi = 0; bi < bucketSublensLen; bi++) {
          const bk = bucketSublens[bi];
          if (bk < startLen) continue;
          if (bk > bucketLimit) break;
          const dst = q + bk;
          const c = baseCost + lenCost[bk];
          if (c < dpCost[dst]) {
            dpCost[dst] = c;
            dpStep[dst] = bk;
            dpDist[dst] = distMinus1;
          }
        }
        let tailStart = clampedEnd - 2;
        if (tailStart < 35) tailStart = 35;
        if (tailStart < startLen) tailStart = startLen;
        for (let k = tailStart; k <= clampedEnd; k++) {
          const dst = q + k;
          const c = baseCost + lenCost[k];
          if (c < dpCost[dst]) {
            dpCost[dst] = c;
            dpStep[dst] = k;
            dpDist[dst] = distMinus1;
          }
        }
      }
    }
  }
}

function reconstructTokens(
  data: Uint8Array,
  chunkStart: number,
  bStart: number,
  bEnd: number,
  outTokens: Uint32Array,
  outBytePos: Uint32Array | null,
): number {
  const span = bEnd - bStart;
  const dpStep = ws.dpStep;
  const dpDist = ws.dpDist;

  let count = 0;
  let cur = span;
  while (cur > 0) {
    count++;
    cur -= dpStep[cur];
  }

  let writeIdx = count - 1;
  cur = span;
  while (cur > 0) {
    const step = dpStep[cur];
    const prevCur = cur - step;
    if (step === 1) {
      outTokens[writeIdx] = data[chunkStart + bStart + prevCur];
    } else {
      outTokens[writeIdx] = ((dpDist[cur] + 1) << 9) | step;
    }
    if (outBytePos !== null) {
      outBytePos[writeIdx] = bStart + prevCur;
    }
    writeIdx--;
    cur = prevCur;
  }
  if (outBytePos !== null) {
    outBytePos[count] = bEnd;
  }
  return count;
}

function countTokenFreqs(
  tokens: Uint32Array,
  tokStart: number,
  tokEnd: number,
  outLitFreq: Uint32Array,
  outDistFreq: Uint32Array,
): number {
  outLitFreq.fill(0);
  outDistFreq.fill(0);
  outLitFreq[256] = 1; // End-of-block symbol
  let extraBits = 0;

  for (let i = tokStart; i < tokEnd; i++) {
    const tok = tokens[i];
    if (tok < 512) {
      outLitFreq[tok]++;
    } else {
      const len = tok & 0x1ff;
      const dist = tok >>> 9;
      const lSym = LEN_TO_SYM[len];
      const dSym = DIST_TO_CODE[dist];
      outLitFreq[lSym]++;
      outDistFreq[dSym]++;
      extraBits += LEN_TO_EXTRA[len] + DIST_EXTRA[dSym];
    }
  }
  return extraBits;
}

interface TokenSlice {
  tokStart: number;
  tokEnd: number;
}

interface GridSegment {
  gStart: number;
  gEnd: number;
  bits: number;
  done: boolean;
}

const SPLIT_GRID_TOKENS = 2048;

function evalGridSpanBits(gStart: number, gEnd: number): number {
  const litBaseA = gStart * 286;
  const litBaseB = gEnd * 286;
  const distBaseA = gStart * 30;
  const distBaseB = gEnd * 30;
  const pLit = ws.gridPrefixLit;
  const pDist = ws.gridPrefixDist;
  const litFreq = ws.splitLitFreq;
  const distFreq = ws.splitDistFreq;

  for (let s = 0; s < 286; s++) {
    litFreq[s] = pLit[litBaseB + s] - pLit[litBaseA + s];
  }
  litFreq[256] = 1;
  for (let d = 0; d < 30; d++) {
    distFreq[d] = pDist[distBaseB + d] - pDist[distBaseA + d];
  }
  const extraBits = ws.gridPrefixExtra[gEnd] - ws.gridPrefixExtra[gStart];

  const fixedBits = computeFixedBlockBits(litFreq, distFreq, extraBits);
  buildLimitedLengths(litFreq, 286, 15, ws.splitLitLens);
  buildLimitedLengths(distFreq, 30, 15, ws.splitDistLens);
  const dynBits = computeDynamicBlockBitsFromLens(
    litFreq,
    distFreq,
    extraBits,
    ws.splitLitLens,
    ws.splitDistLens,
  );
  return dynBits < fixedBits ? dynBits : fixedBits;
}

function splitChunkIntoBlocks(
  tokens: Uint32Array,
  numTokens: number,
  maxBlocksForChunk: number,
): TokenSlice[] {
  if (maxBlocksForChunk <= 1 || numTokens < SPLIT_GRID_TOKENS * 4) {
    return [{ tokStart: 0, tokEnd: numTokens }];
  }

  const numGrids = Math.ceil(numTokens / SPLIT_GRID_TOKENS);
  ws.ensureGridCap(numGrids);
  const pLit = ws.gridPrefixLit;
  const pDist = ws.gridPrefixDist;
  const pExtra = ws.gridPrefixExtra;

  pLit.fill(0, 0, 286);
  pDist.fill(0, 0, 30);
  pExtra[0] = 0;

  for (let g = 0; g < numGrids; g++) {
    const prevLitOff = g * 286;
    const curLitOff = (g + 1) * 286;
    const prevDistOff = g * 30;
    const curDistOff = (g + 1) * 30;

    pLit.set(pLit.subarray(prevLitOff, prevLitOff + 286), curLitOff);
    pDist.set(pDist.subarray(prevDistOff, prevDistOff + 30), curDistOff);
    let extra = pExtra[g];

    const tStart = g * SPLIT_GRID_TOKENS;
    let tEnd = tStart + SPLIT_GRID_TOKENS;
    if (tEnd > numTokens) tEnd = numTokens;

    for (let t = tStart; t < tEnd; t++) {
      const tok = tokens[t];
      if (tok < 512) {
        pLit[curLitOff + tok]++;
      } else {
        const len = tok & 0x1ff;
        const dist = tok >>> 9;
        pLit[curLitOff + LEN_TO_SYM[len]]++;
        pDist[curDistOff + DIST_TO_CODE[dist]]++;
        extra += LEN_TO_EXTRA[len] + DIST_EXTRA[DIST_TO_CODE[dist]];
      }
    }
    pExtra[g + 1] = extra;
  }

  const segments: GridSegment[] = [
    { gStart: 0, gEnd: numGrids, bits: evalGridSpanBits(0, numGrids), done: false },
  ];

  while (segments.length < maxBlocksForChunk) {
    let bestIdx = -1;
    let largestBits = -1;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (!seg.done && seg.gEnd - seg.gStart >= 4 && seg.bits > largestBits) {
        largestBits = seg.bits;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) break;

    const seg = segments[bestIdx];
    const gLen = seg.gEnd - seg.gStart;

    let bestMid = -1;
    let bestLeftBits = 0;
    let bestRightBits = 0;
    let bestGain = 64; // Require saving > 8 bytes strictly to justify a split

    let lastTestedMid = -1;
    for (let q = 1; q <= 7; q++) {
      let mid = seg.gStart + Math.round((gLen * q) / 8);
      if (mid < seg.gStart + 2) mid = seg.gStart + 2;
      if (mid > seg.gEnd - 2) mid = seg.gEnd - 2;
      if (mid === lastTestedMid) continue;
      lastTestedMid = mid;

      const lBits = evalGridSpanBits(seg.gStart, mid);
      const rBits = evalGridSpanBits(mid, seg.gEnd);
      const gain = seg.bits - (lBits + rBits);
      if (gain > bestGain) {
        bestGain = gain;
        bestMid = mid;
        bestLeftBits = lBits;
        bestRightBits = rBits;
      }
    }

    if (bestMid !== -1) {
      segments.splice(
        bestIdx,
        1,
        { gStart: seg.gStart, gEnd: bestMid, bits: bestLeftBits, done: false },
        { gStart: bestMid, gEnd: seg.gEnd, bits: bestRightBits, done: false },
      );
    } else {
      seg.done = true;
    }
  }

  const result: TokenSlice[] = new Array(segments.length);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    result[i] = {
      tokStart: seg.gStart * SPLIT_GRID_TOKENS,
      tokEnd: seg.gEnd === numGrids ? numTokens : seg.gEnd * SPLIT_GRID_TOKENS,
    };
  }
  return result;
}

function populateDynamicCostTables(
  litLens: Uint8Array,
  distLens: Uint8Array,
): void {
  const dynLitCost = ws.dynLitCost;
  const dynLenCost = ws.dynLenCost;
  const dynDistCodeCost = ws.dynDistCodeCost;

  for (let b = 0; b < 256; b++) {
    const l = litLens[b] > 0 ? litLens[b] : 15;
    dynLitCost[b] = l * COST_SCALE;
  }
  for (let k = MIN_MATCH; k <= MAX_MATCH; k++) {
    const s = LEN_TO_SYM[k];
    const l = litLens[s] > 0 ? litLens[s] : 15;
    dynLenCost[k] = (l + LEN_TO_EXTRA[k]) * COST_SCALE;
  }
  for (let d = 0; d < 30; d++) {
    const l = distLens[d] > 0 ? distLens[d] : 15;
    dynDistCodeCost[d] = (l + DIST_EXTRA[d]) * COST_SCALE;
  }
}

// --- Public Entry Point ---

function optimalDeflate(
  data: Uint8Array,
  budget?: DeflateBudget,
): Uint8Array {
  const dataLen = data.length;
  const adler = computeAdler32(data);

  // Zlib header (RFC 1950): CMF = 0x78 (Deflate, 32KB window), FLEVEL = 3 (max) => 0x78 0xDA
  const cmf = 0x78;
  const flgBase = 3 << 6;
  const rem = ((cmf << 8) | flgBase) % 31;
  const flg = flgBase | ((31 - rem) % 31);

  if (dataLen === 0) {
    const writer = new BitWriter(16);
    writer.writeByte(cmf);
    writer.writeByte(flg);
    writer.writeBits(1, 1); // BFINAL = 1
    writer.writeBits(1, 2); // BTYPE = 01 (Fixed)
    writer.writeBits(FIXED_LIT_CODES[256], FIXED_LIT_LENS[256]);
    writer.flushToByte();
    writer.writeByte((adler >>> 24) & 0xff);
    writer.writeByte((adler >>> 16) & 0xff);
    writer.writeByte((adler >>> 8) & 0xff);
    writer.writeByte(adler & 0xff);
    return writer.toUint8Array();
  }

  // Resolve budget defaults gracefully by stream size
  const isSmallStream = dataLen <= 1_200_000;
  const incompressible = isLikelyIncompressible(data);

  let chainLimit = budget?.chainLimit ?? (isSmallStream ? 16 : 6);
  if (chainLimit < 1) chainLimit = 1;
  if (chainLimit > 256) chainLimit = 256;
  if (incompressible && chainLimit > 2) chainLimit = 2;

  let maxBlocks = budget?.maxBlocks ?? (isSmallStream ? 12 : 20);
  if (maxBlocks < 1) maxBlocks = 1;

  const passes: 1 | 2 = incompressible ? 1 : (budget?.passes ?? 2);
  const fullSublen =
    budget?.fullSublen ?? (isSmallStream || chainLimit >= 12);

  // Choose super-chunk size so maxBlocks is strictly honored. Measured peak
  // RSS on the practice set is ~363 MiB for V4 (V3: ~314 MiB) against the
  // 512 MiB sandbox; match-interval storage is hard-capped at
  // MAX_MATCH_INTERVALS. V5 restores the 1 MB cap to cut both CPU and RSS.
  let chunkCap = DEFAULT_CHUNK_CAP;
  if (Math.ceil(dataLen / chunkCap) > maxBlocks) {
    const neededCap = Math.ceil(dataLen / maxBlocks);
    chunkCap = neededCap < ABS_MAX_CHUNK_CAP ? neededCap : ABS_MAX_CHUNK_CAP;
  }
  const numChunks = Math.ceil(dataLen / chunkCap);

  ws.head.fill(-1);
  const writer = new BitWriter(Math.min(dataLen + 64, Math.max(1024, dataLen >>> 2)));
  writer.writeByte(cmf);
  writer.writeByte(flg);

  let remainingBlocks = maxBlocks;

  for (let ci = 0; ci < numChunks; ci++) {
    const chunkStart = ci * chunkCap;
    let chunkEnd = chunkStart + chunkCap;
    if (chunkEnd > dataLen) chunkEnd = dataLen;
    const chunkLen = chunkEnd - chunkStart;

    ws.ensureChunkCap(chunkLen);

    // 1. Find & cache LZ77 sublength intervals across 32KB sliding window
    findChunkMatches(data, chunkStart, chunkEnd, chainLimit);

    // 2. Pass 1 DP with RFC 1951 Fixed Huffman bit costs
    runDpRange(
      data,
      chunkStart,
      0,
      chunkLen,
      PASS1_LIT_COST,
      PASS1_LEN_COST,
      PASS1_DIST_CODE_COST,
      fullSublen,
    );
    const numP1Tokens = reconstructTokens(
      data,
      chunkStart,
      0,
      chunkLen,
      ws.pass1Tokens,
      ws.pass1BytePos,
    );

    // 3. Adaptive block splitting within remaining block budget
    const chunksAfter = numChunks - 1 - ci;
    const maxAvail = Math.max(1, remainingBlocks - chunksAfter);
    const fairShare = Math.max(1, Math.ceil(remainingBlocks / (numChunks - ci)));
    const chunkBlockBudget = fairShare < maxAvail ? fairShare : maxAvail;

    const slices = splitChunkIntoBlocks(
      ws.pass1Tokens,
      numP1Tokens,
      chunkBlockBudget,
    );
    remainingBlocks = Math.max(chunksAfter, remainingBlocks - slices.length);

    // 4. Per-block Pass 2 Dynamic DP & exact min(Dynamic, Fixed, Stored) emission
    for (let bi = 0; bi < slices.length; bi++) {
      const slice = slices[bi];
      const bStart = ws.pass1BytePos[slice.tokStart];
      const bEnd = ws.pass1BytePos[slice.tokEnd];
      const rawBlockBytes = bEnd - bStart;
      const isFinalBlock = ci === numChunks - 1 && bi === slices.length - 1;

      const p1Extra = countTokenFreqs(
        ws.pass1Tokens,
        slice.tokStart,
        slice.tokEnd,
        ws.p1LitFreq,
        ws.p1DistFreq,
      );
      const p1FixedBits = computeFixedBlockBits(
        ws.p1LitFreq,
        ws.p1DistFreq,
        p1Extra,
      );
      buildLimitedLengths(ws.p1LitFreq, 286, 15, ws.p1LitLens);
      buildLimitedLengths(ws.p1DistFreq, 30, 15, ws.p1DistLens);
      const p1DynBits = computeDynamicBlockBitsFromLens(
        ws.p1LitFreq,
        ws.p1DistFreq,
        p1Extra,
        ws.p1LitLens,
        ws.p1DistLens,
      );
      const p1BestCompressed = p1DynBits < p1FixedBits ? p1DynBits : p1FixedBits;

      let usePass2 = false;
      let numP2Tokens = 0;
      let p2FixedBits = COST_INF;
      let p2DynBits = COST_INF;

      // Run Pass 2 unless budget is 1-pass or block is tiny/incompressible.
        // V6: two dynamic-cost DP iterations (measured +3,0k pts over 1;
        // affordable now that Carbon's DP rewrite cut ~5,5 s CPU — see slot
        // log). V5 ran a single iteration to save CPU after the V4 timeout.
      if (
        passes >= 2 &&
        rawBlockBytes >= 64 &&
        p1BestCompressed < rawBlockBytes * 8 * 0.97
      ) {
        let bestP2Bits = COST_INF;
        let bestP2TokensSnap: Uint32Array | null = null;
        let bestP2LitLens = new Uint8Array(286);
        let bestP2DistLens = new Uint8Array(30);
        let curLitLens: Uint8Array = ws.p1LitLens;
        let curDistLens: Uint8Array = ws.p1DistLens;
        for (let iter = 0; iter < 2; iter++) {
          populateDynamicCostTables(curLitLens, curDistLens);
          runDpRange(
            data,
            chunkStart,
            bStart,
            bEnd,
            ws.dynLitCost,
            ws.dynLenCost,
            ws.dynDistCodeCost,
            fullSublen,
          );
          const nTok = reconstructTokens(
            data,
            chunkStart,
            bStart,
            bEnd,
            ws.pass2Tokens,
            null,
          );
          const p2Extra = countTokenFreqs(
            ws.pass2Tokens,
            0,
            nTok,
            ws.p2LitFreq,
            ws.p2DistFreq,
          );
          const fBits = computeFixedBlockBits(
            ws.p2LitFreq,
            ws.p2DistFreq,
            p2Extra,
          );
          buildLimitedLengths(ws.p2LitFreq, 286, 15, ws.p2LitLens);
          buildLimitedLengths(ws.p2DistFreq, 30, 15, ws.p2DistLens);
          const dBits = computeDynamicBlockBitsFromLens(
            ws.p2LitFreq,
            ws.p2DistFreq,
            p2Extra,
            ws.p2LitLens,
            ws.p2DistLens,
          );
          const iterBest = dBits < fBits ? dBits : fBits;
          if (iterBest < bestP2Bits) {
            bestP2Bits = iterBest;
            bestP2TokensSnap = ws.pass2Tokens.slice(0, nTok);
            bestP2LitLens = ws.p2LitLens.slice();
            bestP2DistLens = ws.p2DistLens.slice();
            numP2Tokens = nTok;
            p2FixedBits = fBits;
            p2DynBits = dBits;
            curLitLens = ws.p2LitLens;
            curDistLens = ws.p2DistLens;
          } else {
            break;
          }
        }
        if (bestP2TokensSnap !== null) {
          ws.pass2Tokens.set(bestP2TokensSnap, 0);
          ws.p2LitLens.set(bestP2LitLens, 0);
          ws.p2DistLens.set(bestP2DistLens, 0);
          if (bestP2Bits < p1BestCompressed) {
            usePass2 = true;
          }
        }
      }

      const storedBits = computeStoredBlockBits(rawBlockBytes, writer.bitCount);

      if (usePass2) {
        const bestP2 = p2DynBits < p2FixedBits ? p2DynBits : p2FixedBits;
        if (storedBits <= bestP2) {
          emitStoredBlock(
            writer,
            data,
            chunkStart + bStart,
            chunkStart + bEnd,
            isFinalBlock,
          );
        } else if (p2DynBits < p2FixedBits) {
          emitDynamicBlock(
            writer,
            ws.pass2Tokens,
            0,
            numP2Tokens,
            ws.p2LitLens,
            ws.p2DistLens,
            isFinalBlock,
          );
        } else {
          emitFixedBlock(
            writer,
            ws.pass2Tokens,
            0,
            numP2Tokens,
            isFinalBlock,
          );
        }
      } else {
        if (storedBits <= p1BestCompressed) {
          emitStoredBlock(
            writer,
            data,
            chunkStart + bStart,
            chunkStart + bEnd,
            isFinalBlock,
          );
        } else if (p1DynBits < p1FixedBits) {
          emitDynamicBlock(
            writer,
            ws.pass1Tokens,
            slice.tokStart,
            slice.tokEnd,
            ws.p1LitLens,
            ws.p1DistLens,
            isFinalBlock,
          );
        } else {
          emitFixedBlock(
            writer,
            ws.pass1Tokens,
            slice.tokStart,
            slice.tokEnd,
            isFinalBlock,
          );
        }
      }
    }
  }

  writer.flushToByte();
  writer.writeByte((adler >>> 24) & 0xff);
  writer.writeByte((adler >>> 16) & 0xff);
  writer.writeByte((adler >>> 8) & 0xff);
  writer.writeByte(adler & 0xff);
  return writer.toUint8Array();
}

// ---------- Deflate candidates (zlib level 9; measured winners on practice) ----------
// V6: only {memLevel 6} — the {memLevel 7, Z_FILTERED} option never wins a
// byte on the practice set once optimal-parse runs (measured slot 3: trimming
// 2 -> 1 option loses 0 bytes, saves ~0.7 s CPU). The full 2-option list was
// kept through V5; see slot log.
function deflateCandidates(data: Uint8Array): Uint8Array {
  return deflateSync(data, { level: 9, memLevel: 6 });
}

// ---------- PNG writer ----------
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const out = new Uint8Array(13);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  out[8] = 8; // bit depth
  out[9] = colourType;
  out[10] = 0; // compression
  out[11] = 0; // filter
  out[12] = 0; // interlace
  return out;
}

function pngOf(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [chunk('IHDR', ihdrOf(width, height, form.colourType))];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(8 + total);
  out[0] = 0x89;
  out[1] = 0x50;
  out[2] = 0x4e;
  out[3] = 0x47;
  out[4] = 0x0d;
  out[5] = 0x0a;
  out[6] = 0x1a;
  out[7] = 0x0a;
  let at = 8;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------- Encode one image: screen EVERY filter strategy with level 6
// (level 1 mis-ranks i002-rich), keep each form's winner, run the full
// deflate candidates only on the best two forms, keep smallest total.
// All budgets are work counts, never wall-clock reads.
function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const an = analyse(rgba);
  const forms = formsOf(rgba, an);
  const winners: { form: Form; data: Uint8Array; l6: number; overhead: number }[] = [];
  for (const form of forms) {
    const overhead = 25 + 12 + (form.plte !== null ? 12 + form.plte.length : 0) + (form.trns !== null ? 12 + form.trns.length : 0);
    let bestFiltered: Uint8Array | null = null;
    let bestScreen = Infinity;
    for (const strategy of strategiesFor(form)) {
      const filtered = filteredData(form.samples, width, height, form.bpp, strategy);
      const screen = deflateSync(filtered, { level: 6 }).length;
      if (screen < bestScreen) {
        bestScreen = screen;
        bestFiltered = filtered;
      }
    }
    if (bestFiltered !== null) winners.push({ form, data: bestFiltered, l6: bestScreen, overhead });
  }
  winners.sort((a, b) => a.overhead + a.l6 - (b.overhead + b.l6));
  let bestPng: Uint8Array | null = null;
  let bestBytes = Infinity;
  for (let wi = 0; wi < Math.min(2, winners.length); wi++) {
    const w = winners[wi];
    let zlib = deflateCandidates(w.data);
    // Optimal-parse deflate on the best form only (its cost dominates the
    // runtime budget); keep whichever stream is smaller, zlib or optimal.
    // V6: chainLimit 256 (measured: +4,5k pts over 128; affordable now that
    // Carbon's DP rewrite cut ~5,5 s CPU — see slot log).
    if (wi === 0) {
      const opt = optimalDeflate(w.data, { chainLimit: 256 });
      if (opt.length < zlib.length) zlib = opt;
    }
    const total = w.overhead + zlib.length;
    if (total < bestBytes) {
      bestBytes = total;
      bestPng = pngOf(width, height, w.form, zlib);
    }
  }
  if (bestPng === null) throw new Error('no encoding produced');
  return bestPng;
}

// ---------- Main: answer every instance in one run ----------
// (Luna review: report required instances with no output at the end, so a
// skipped instance is visible instead of silently absent.)
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const done = new Set<string>();

for (const id of readdirSync(INPUT_DIR).sort()) {
  // F4 fix: only process real directories; a stray file in the input root
  // must not kill the whole set. A per-instance failure likewise skips that
  // instance (0 points for it) instead of failing all eight.
  if (id === '.' || id === '..' || id.includes('/') || id.includes('\\')) continue;
  try {
    if (!statSync(join(INPUT_DIR, id)).isDirectory()) continue;
  } catch {
    continue;
  }
  try {
    const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
    if (image.width !== 1280 || image.height !== 720) {
      console.error(id + '/image.png is ' + image.width + 'x' + image.height + ', expected 1280x720; skipping');
      continue;
    }
    const png = encodeImage(image.rgba, image.width, image.height);
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
    done.add(id);
  } catch (e) {
    console.error('skipping ' + id + ': ' + (e instanceof Error ? e.message : String(e)));
  }
}

for (let k = 1; k <= 8; k++) {
  const id = 'i' + String(k).padStart(3, '0');
  if (!done.has(id)) console.error('missing output for required instance ' + id);
}
