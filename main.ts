// png-squeeze-01-run-20261127 — lossless PNG re-encoder.
// Reads 8 screenshots (1280x720 RGBA) from MAKEFUN_INPUT_DIR and writes the
// smallest lossless PNG of each to MAKEFUN_OUTPUT_DIR/<id>/image.png.
// Node 22, standard library only. Fully deterministic: no clock, no random,
// every budget is a work count, so two runs write byte-identical output.
//
// Method: decode -> analyse (opaque/grey/palette/transparent-key) -> try
// colour-type forms (palette by count / by luminance, grey, RGB/RGBA) ->
// per-row filter search (fixed / min-sum / fewest-pairs / brute-force) ->
// deflate candidates (zlib level 9, several strategies) -> smallest wins.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants as zlibConstants, deflateSync, inflateSync } from 'node:zlib';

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
    for (let i = 0, d = 0, s = 0; i < width * height; i++, d += 4, s += 3) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = 255;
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
  if (form.kind === 'paletteLuminance') return [0, 'minsum', 'brute'];
  // 'brute' kept: it wins i004-grey by ~4 KB over pairs/minsum (measured).
  return [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];
}

// ---------- Deflate candidates (zlib level 9; measured winners on practice) ----------
// memLevel 7 (default strategy) beat memLevel 8/9 by ~1% on most streams;
// Z_FILTERED at memLevel 8 won big on rich RGB (i006 pairs: 178,549 vs 183,151).
// Z_RLE and Z_HUFFMAN_ONLY measured far worse and are excluded.
function deflateCandidates(data: Uint8Array): Uint8Array {
  const opts = [
    { level: 9, memLevel: 7 },
    { level: 9, memLevel: 8, strategy: zlibConstants.Z_FILTERED },
    { level: 9, memLevel: 9 },
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED },
    { level: 9, memLevel: 7, strategy: zlibConstants.Z_FILTERED },
    { level: 9, memLevel: 6 },
  ];
  let best: Uint8Array | null = null;
  for (const o of opts) {
    const out = deflateSync(data, o);
    if (best === null || out.length < best.length) best = out;
  }
  return best as Uint8Array;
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
  for (const w of winners.slice(0, 2)) {
    const zlib = deflateCandidates(w.data);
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
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  // Defense in depth (review finding): readdir names cannot contain a
  // separator on POSIX, but never let a hostile directory name escape the
  // input/output roots if the layout is ever populated differently.
  if (id === '.' || id === '..' || id.includes('/') || id.includes('\\')) continue;
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  if (image.width !== 1280 || image.height !== 720) {
    throw new Error(id + '/image.png is ' + image.width + 'x' + image.height + ', expected 1280x720');
  }
  const png = encodeImage(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
