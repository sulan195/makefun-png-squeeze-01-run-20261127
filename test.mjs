// Edge-case test suite for main.ts (run: node test.mjs).
// Builds synthetic 1280x720 images covering the edge cases from Fase 2,
// runs main.ts on them twice, and verifies: exact lossless pixels (including
// the RGB of fully transparent pixels), valid strict PNGs, determinism,
// and the 4 MiB per-file cap. Exits non-zero on any failure.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const W = 1280;
const H = 720;
const ROOT = new URL('.', import.meta.url).pathname;
const TMP = join(ROOT, '.test-tmp');

function crcTable() {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
}
const TABLE = crcTable();
function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
// Stored PNG (colour type 6, unfiltered) — the same shape as the real inputs.
function writeStoredPng(path, rgba) {
  const stride = W * 4;
  const raw = new Uint8Array(H * (stride + 1));
  for (let y = 0; y < H; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 0 });
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W);
  dv.setUint32(4, H);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const parts = [chunk('IHDR', ihdr), chunk('IDAT', new Uint8Array(idat)), chunk('IEND', new Uint8Array(0))];
  let total = 8;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let at = 8;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  writeFileSync(path, out);
}
// Minimal strict PNG decoder (same rules as the contest checker).
function paeth(l, u, ul) {
  const p = l + u - ul;
  const pa = Math.abs(p - l), pb = Math.abs(p - u), pc = Math.abs(p - ul);
  if (pa <= pb && pa <= pc) return l;
  if (pb <= pc) return u;
  return ul;
}
function decodeStrict(buf) {
  if (buf[0] !== 0x89) throw new Error('not PNG');
  let off = 8;
  let width = 0, height = 0, ct = 0, bitDepth = 0, interlace = 0;
  let plte = null, trns = null;
  const idat = [];
  const allowed = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (!allowed.has(type)) throw new Error('forbidden chunk ' + type);
    const data = buf.subarray(off + 8, off + 8 + len);
    const crc = buf.readUInt32BE(off + 8 + len);
    if (crc32(buf, off + 4, off + 8 + len) !== crc) throw new Error('bad CRC ' + type);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      ct = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') {
      if (ct === 0 && len !== 2) throw new Error('tRNS length must be 2 for colour type 0');
      if (ct === 2 && len !== 6) throw new Error('tRNS length must be 6 for colour type 2');
      trns = data;
    }
    else if (type === 'IDAT') idat.push(data);
    else break;
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('bad bit depth/interlace');
  if (![0, 2, 3, 4, 6].includes(ct)) throw new Error('bad colour type ' + ct);
  if (ct === 3 && plte === null) throw new Error('palette without PLTE');
  if (ct !== 3 && plte !== null) throw new Error('PLTE without palette type');
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
  const stride = width * bpp;
  const samples = new Uint8Array(height * stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const rs = y * (stride + 1);
    const ft = raw[rs];
    const cur = raw.subarray(rs + 1, rs + 1 + stride);
    const out = samples.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? out[x - bpp] : 0;
      const up = prev !== null ? prev[x] : 0;
      const ul = prev !== null && x >= bpp ? prev[x - bpp] : 0;
      let v = cur[x];
      if (ft === 1) v += left;
      else if (ft === 2) v += up;
      else if (ft === 3) v += (left + up) >> 1;
      else if (ft === 4) v += paeth(left, up, ul);
      else if (ft !== 0) throw new Error('bad filter ' + ft);
      out[x] = v & 0xff;
    }
    prev = out;
  }
  const rgba = new Uint8Array(width * height * 4);
  const key0 = trns !== null && ct === 0 ? trns[1] : -1;
  const key2 = trns !== null && ct === 2 ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) for (let i = 0, d = 0, s = 0; i < width * height; i++, d += 4, s += 3) { rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key2 ? 0 : 255; }
  else if (ct === 0) for (let i = 0, d = 0; i < width * height; i++, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i]; rgba[d + 3] = samples[i] === key0 ? 0 : 255; }
  else if (ct === 4) for (let i = 0, d = 0, s = 0; i < width * height; i++, d += 4, s += 2) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; }
  else if (ct === 3) for (let i = 0, d = 0; i < width * height; i++, d += 4) { const k = samples[i]; rgba[d] = plte[k * 3]; rgba[d + 1] = plte[k * 3 + 1]; rgba[d + 2] = plte[k * 3 + 2]; rgba[d + 3] = trns !== null && k < trns.length ? trns[k] : 255; }
  return { width, height, rgba };
}

// ---- Synthetic edge cases (full 1280x720) ----
function solid(r, g, b, a) {
  const img = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) { img[i * 4] = r; img[i * 4 + 1] = g; img[i * 4 + 2] = b; img[i * 4 + 3] = a; }
  return img;
}
const cases = {};
cases['solid-opaque'] = solid(200, 30, 90, 255);
cases['solid-transparent-colour'] = solid(200, 100, 50, 0); // RGB must survive alpha 0
{
  // Flat 23 colours in blocks + sharp 8x8 text-like edges.
  const img = new Uint8Array(W * H * 4);
  const palette = [];
  for (let k = 0; k < 23; k++) palette.push([(k * 37) % 256, (k * 91) % 256, (k * 53) % 256, 255]);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const block = ((x >> 4) + (y >> 4) * 7) % 23;
      const c = palette[block];
      const i = (y * W + x) * 4;
      // 8x8 checker text-like pattern on top of blocks
      const bit = ((x >> 3) + (y >> 3)) % 2 === 0 ? 0 : 255;
      img[i] = (c[0] + bit) & 0xff; img[i + 1] = c[1]; img[i + 2] = c[2]; img[i + 3] = 255;
    }
  }
  cases['flat-blocks-text'] = img;
}
{
  // Transparent RGB preserved: half the pixels fully transparent with
  // nonzero RGB, half opaque; transparent value unused by opaque pixels.
  const img = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if ((x + y) % 3 === 0) { img[i] = 200; img[i + 1] = 100; img[i + 2] = 50; img[i + 3] = 0; }
      else { img[i] = (x * 7) % 256; img[i + 1] = (y * 3) % 256; img[i + 2] = 128; img[i + 3] = 255; }
    }
  }
  cases['transparent-rgb-mixed'] = img;
}
{
  // Grey gradient, all 256 grey levels, opaque.
  const img = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const g = Math.floor((x / W) * 256) % 256;
      const i = (y * W + x) * 4;
      img[i] = g; img[i + 1] = g; img[i + 2] = g; img[i + 3] = 255;
    }
  }
  cases['grey-gradient'] = img;
}
{
  // Grey + alpha with a single transparent grey value (tRNS key case).
  const img = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (x < 100) { img[i] = img[i + 1] = img[i + 2] = 77; img[i + 3] = 0; }
      else { const g = 100 + ((x + y) % 100); img[i] = img[i + 1] = img[i + 2] = g; img[i + 3] = 255; }
    }
  }
  cases['grey-alpha-key'] = img;
}
{
  // Rich noise: >256 colours + smooth alpha gradient (no palette possible).
  const img = new Uint8Array(W * H * 4);
  let seed = 123456789;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % 256; };
  for (let i = 0; i < W * H * 4; i += 4) {
    img[i] = rnd(); img[i + 1] = rnd(); img[i + 2] = rnd();
    img[i + 3] = 128 + ((i >> 2) % 128);
  }
  cases['rich-noise-alpha'] = img;
}

// ---- Run ----
rmSync(TMP, { recursive: true, force: true });
const inputDir = join(TMP, 'input');
const ids = Object.keys(cases);
ids.forEach((id, k) => {
  const dir = join(inputDir, 'i' + String(k + 1).padStart(3, '0'));
  mkdirSync(dir, { recursive: true });
  writeStoredPng(join(dir, 'image.png'), cases[id]);
});
const out1 = join(TMP, 'out1');
const out2 = join(TMP, 'out2');
const env1 = { ...process.env, MAKEFUN_INPUT_DIR: inputDir, MAKEFUN_OUTPUT_DIR: out1 };
const env2 = { ...process.env, MAKEFUN_INPUT_DIR: inputDir, MAKEFUN_OUTPUT_DIR: out2 };
execFileSync(process.execPath, [join(ROOT, 'main.ts')], { env: env1, stdio: 'inherit' });
execFileSync(process.execPath, [join(ROOT, 'main.ts')], { env: env2, stdio: 'inherit' });

let failures = 0;
ids.forEach((id, k) => {
  const inst = 'i' + String(k + 1).padStart(3, '0');
  const a = readFileSync(join(out1, inst, 'image.png'));
  const b = readFileSync(join(out2, inst, 'image.png'));
  const label = id + ' (' + inst + ')';
  if (!a.equals(b)) { console.log('FAIL ' + label + ': runs differ (nondeterministic)'); failures++; return; }
  if (a.length > 4 * 1024 * 1024) { console.log('FAIL ' + label + ': output over 4 MiB'); failures++; return; }
  let decoded;
  try {
    decoded = decodeStrict(a);
  } catch (e) {
    console.log('FAIL ' + label + ': strict decode error: ' + e.message); failures++; return;
  }
  if (decoded.width !== W || decoded.height !== H) { console.log('FAIL ' + label + ': wrong size'); failures++; return; }
  const want = cases[id];
  let differ = 0;
  for (let i = 0; i < want.length; i++) if (decoded.rgba[i] !== want[i]) differ++;
  if (differ > 0) { console.log('FAIL ' + label + ': ' + differ + ' bytes differ from input'); failures++; return; }
  console.log('PASS ' + label + ': exact, ' + a.length + ' bytes, deterministic');
});
if (failures > 0) { console.log(failures + ' FAILURES'); process.exit(1); }
console.log('ALL ' + ids.length + ' EDGE CASES PASS');
