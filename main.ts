// png-squeeze v1: lossless PNG re-encoder.
// Pipeline: decode stored RGBA PNG -> choose best colour type (palette / grey /
// grey+alpha / RGB / RGBA) -> per-row best filter by sum-of-|signed-byte| cost
// -> zlib level 9 deflate -> minimal PNG chunks (IHDR, PLTE, tRNS, IDAT, IEND).
// Pure Node stdlib, deterministic (no clock, no randomness, no env variation).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC32 (PNG chunk checksums) ----
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf, start = 0, end = buf.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function ihdr(width, height, bitDepth, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height);
  d[8] = bitDepth; d[9] = colourType; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}
function concat(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---- Decode the stored input PNG (colour type 6, rows unfiltered) ----
function decodePng(bytes) {
  let pos = 8; // skip signature
  let width = 0, height = 0, colourType = 0, bitDepth = 0;
  const idat = [];
  while (pos < bytes.length) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + pos, 12);
    const len = dv.getUint32(0);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const d2 = new DataView(data.buffer, data.byteOffset, 13);
      width = d2.getUint32(0); height = d2.getUint32(4);
      bitDepth = data[8]; colourType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (colourType !== 6 || bitDepth !== 8) throw new Error('unsupported input png');
  const raw = inflateSync(Buffer.concat(idat.map((b) => Buffer.from(b))));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  // Rows are stored unfiltered (filter byte 0 each row).
  for (let y = 0; y < height; y++) {
    const src = y * (stride + 1) + 1;
    rgba.set(raw.subarray(src, src + stride), y * stride);
  }
  return { rgba, width, height };
}

// ---- Analysis: unique colours (cap 257), grey?, alpha? ----
function analyse(rgba, n) {
  const seen = new Map();
  let grey = true, alphaFull = true, alphaSeen = false;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) { alphaFull = false; if (a !== 0) alphaSeen = true; }
    if (seen.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!seen.has(key)) seen.set(key, (seen.get(key) ?? 0) + 1);
      else seen.set(key, seen.get(key) + 1);
    }
  }
  return { unique: seen, grey, alphaFull, alphaSeen };
}

// ---- Paeth predictor ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Filter one row with the given filter id into `out` (length stride).
// costOnly: if true, only compute sum-of-|signed| cost, do not write.
function filterRow(row, prev, stride, bpp, filter, out) {
  let cost = 0;
  if (filter === 0) {
    if (out) out.set(row);
    for (let x = 0; x < stride; x++) { const v = row[x]; cost += v < 128 ? v : 256 - v; }
    return cost;
  }
  for (let x = 0; x < stride; x++) {
    const left = x >= bpp ? row[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = left;
    else if (filter === 2) pred = up;
    else if (filter === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    const v = (row[x] - pred) & 0xff;
    if (out) out[x] = v;
    cost += v < 128 ? v : 256 - v;
  }
  return cost;
}

// Encode one image's pixel data (already reduced to `bpp` bytes/px, `data`).
function encodeImage(data, width, height, bpp, colourType, plte, trns) {
  const stride = width * bpp;
  const filtered = new Uint8Array((stride + 1) * height);
  const rowBuf = new Uint8Array(stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    // Pick best filter by cost heuristic.
    let bestF = 0, bestCost = Infinity;
    for (let f = 0; f < 5; f++) {
      const c = filterRow(row, prev, stride, bpp, f, null);
      if (c < bestCost) { bestCost = c; bestF = f; }
    }
    const dst = y * (stride + 1);
    filtered[dst] = bestF;
    filterRow(row, prev, stride, bpp, bestF, rowBuf);
    filtered.set(rowBuf, dst + 1);
    prev = row;
  }
  const compressed = deflateSync(filtered, { level: 9 });
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, chunk('IHDR', ihdr(width, height, 8, colourType))];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', new Uint8Array(compressed)));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return concat(parts);
}

function processOne(rgba, width, height) {
  const n = width * height;
  const { unique, grey, alphaFull } = analyse(rgba, n);
  // Palette path: <= 256 unique colours.
  if (unique.size <= 256) {
    // Sort palette by colour value so similar colours get neighbouring indices
    // (gradients then filter to small residuals); frequency order scrambles them.
    const entries = [...unique.entries()].sort((a, b) => (a[0] >>> 0) - (b[0] >>> 0));
    const indexOf = new Map();
    const plte = new Uint8Array(entries.length * 3);
    const trns = new Uint8Array(entries.length);
    let needTrns = false;
    entries.forEach(([key,], i) => {
      indexOf.set(key, i);
      plte[i * 3] = (key >>> 24) & 0xff;
      plte[i * 3 + 1] = (key >>> 16) & 0xff;
      plte[i * 3 + 2] = (key >>> 8) & 0xff;
      const a = key & 0xff;
      trns[i] = a;
      if (a !== 255) needTrns = true;
    });
    const data = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
      data[i] = indexOf.get(key);
    }
    // Trim trailing fully-opaque tRNS entries (PNG allows shorter tRNS).
    let trnsTrim = null;
    if (needTrns) {
      let last = entries.length - 1;
      while (last > 0 && trns[last] === 255) last--;
      trnsTrim = trns.subarray(0, last + 1);
    }
    return encodeImage(data, width, height, 1, 3, plte, trnsTrim);
  }
  if (grey && alphaFull) {
    const data = new Uint8Array(n);
    for (let i = 0; i < n; i++) data[i] = rgba[i * 4];
    return encodeImage(data, width, height, 1, 0, null, null);
  }
  if (grey) {
    const data = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) { data[i * 2] = rgba[i * 4]; data[i * 2 + 1] = rgba[i * 4 + 3]; }
    return encodeImage(data, width, height, 2, 4, null, null);
  }
  if (alphaFull) {
    const data = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      data[i * 3] = rgba[i * 4]; data[i * 3 + 1] = rgba[i * 4 + 1]; data[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return encodeImage(data, width, height, 3, 2, null, null);
  }
  return encodeImage(rgba, width, height, 4, 6, null, null);
}

for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const out = processOne(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
