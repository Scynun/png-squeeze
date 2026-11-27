// Quiet Squeeze — lossless PNG squeezer for make.fun png-squeeze-01-run-20261127.
// Pipeline: decode PNG -> screen forms/filters (palette/grey/RGB(A), brute-force
// per-row filters, zlib level 6) -> optimal-parsing deflate (zopfli-style,
// maxChain=128, 256 KiB blocks, 3 iterations) -> encode PNG (IHDR/PLTE/tRNS/IDAT/IEND).
// Stdlib only, deterministic (fixed params, no clock/random). Node 22: node /bot/main.ts
// Reads $MAKEFUN_INPUT_DIR (default /input)/<id>/image.png, writes
// $MAKEFUN_OUTPUT_DIR (default /output)/<id>/image.png.
// PNG codec + screen ported from the kit's MIT sources (program/generator/subject/{png,scale}.mjs);
// deflate ported from the verified prototype (zopfli-lite).
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// png-squeeze-01's PNG codec, make.fun's own (MIT): the one decoder the checker reads every answer with, and the pieces
// the generator, the reference and the house write PNGs with. It reads exactly the PNGs the contest accepts:
//
//   - the 8-byte signature, then chunks, each with its length, its type and a CRC-32 that matches;
//   - IHDR first: the image's width and height, bit depth 8, colour type 0 (grey), 2 (RGB), 3 (palette), 4 (grey and
//     alpha) or 6 (RGBA), compression 0, filter method 0, no interlace;
//   - PLTE only with colour type 3 (where it is required): 1 to 256 entries, before the first IDAT;
//   - tRNS at most once, before the first IDAT: with colour type 3 one alpha byte per palette entry (at most as many as
//     the palette has; the entries past it are opaque), with type 0 one grey sample and with type 2 one RGB triple (each
//     a two-byte sample of at most 255) marking the pixels of that exact value transparent; never with types 4 and 6;
//   - one or more IDAT chunks in a row, their data together one zlib stream that inflates to exactly height rows of a
//     filter byte (0 None, 1 Sub, 2 Up, 3 Average, 4 Paeth) and width x channels samples;
//   - IEND last, empty, and nothing after it.
// Any other chunk, ancillary or not, makes the file unread: a pixel means only its samples, never a gamma, a colour
// profile or a text. A palette index past the palette is unread too.


/** The PNG signature. */
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

/** Samples a pixel holds, by colour type (bit depth 8). */
const CHANNELS = Object.freeze({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 });

/** The chunk types the decoder reads; any other makes the file unread. */
const CHUNKS = Object.freeze(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

/** CRC-32 (ISO 3309, PNG's) of bytes[start, end). */
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** Adler-32 (zlib's) of bytes. */
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

/** A PNG file of `chunks`, each [type, data]: the signature, then each chunk with its length and CRC. */
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

/** IHDR's data: width, height, bit depth 8, the colour type, compression 0, filter 0, no interlace. */
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/** A zlib stream of `raw` in stored (uncompressed) deflate blocks of at most 65,535 bytes. */
function storedZlib(raw) {
  const blocks = Math.max(1, Math.ceil(raw.length / 65535));
  const out = new Uint8Array(2 + raw.length + 5 * blocks + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let at = 2;
  for (let k = 0; k < blocks; k++) {
    const from = k * 65535;
    const len = Math.min(65535, raw.length - from);
    out[at] = k === blocks - 1 ? 1 : 0;
    out[at + 1] = len & 0xff;
    out[at + 2] = len >>> 8;
    out[at + 3] = ~len & 0xff;
    out[at + 4] = (~len >>> 8) & 0xff;
    out.set(raw.subarray(from, from + len), at + 5);
    at += 5 + len;
  }
  new DataView(out.buffer).setUint32(at, adler32(raw));
  return out;
}

/** The rows of an RGBA image, each behind filter byte 0 (None): the raw data of a colour type 6 PNG. */
function unfilteredRgba(rgba, width, height) {
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  return raw;
}

/** The stored PNG of an RGBA image: colour type 6, every row unfiltered, the zlib stream in stored blocks. */
function storedPng(rgba, width, height) {
  return pngOf([
    ['IHDR', ihdrOf(width, height, 6)],
    ['IDAT', storedZlib(unfilteredRgba(rgba, width, height))],
    ['IEND', new Uint8Array(0)],
  ]);
}

/** The Paeth predictor of PNG's filter 4. */
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Row `cur` (stride samples, bpp a pixel, `prev` the row above or null) filtered by `type` into out[0, stride).
 */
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

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples): each row behind its filter byte.
 * `choose` is a filter type (0 to 4) for every row, or 'minsum': each row the type whose filtered bytes have the
 * least signedSum, the lower type on a tie.
 */
function filterImage(samples, width, height, bpp, choose) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type = choose;
    if (choose === 'minsum') {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const s = signedSum(trial[t]);
        if (s < best) {
          best = s;
          type = t;
        }
      }
      raw.set(trial[type], y * (stride + 1) + 1);
    } else {
      filterRow(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    }
    raw[y * (stride + 1)] = type;
  }
  return raw;
}

const fail = (why) => ({ ok: false, why });

/**
 * The image a PNG holds, as RGBA (4 bytes a pixel, rows top to bottom), or why it is not one the contest reads (the
 * header). `expect` {width, height}, when given, is the size the image must have.
 */
function decodePng(bytes, expect = null) {
  if (!(bytes instanceof Uint8Array)) return fail('it is not bytes');
  if (bytes.length < SIGNATURE.length || SIGNATURE.some((b, i) => bytes[i] !== b)) return fail('it does not start with the PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let idatDone = false;
  let ended = false;
  while (at < bytes.length) {
    if (ended) return fail('it holds bytes after IEND');
    if (at + 12 > bytes.length) return fail(`a chunk at byte ${at} is cut short`);
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail(`the chunk at byte ${at} claims ${len} bytes the file does not hold`);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return fail(`the chunk at byte ${at} has no chunk type (four letters)`);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail(`the ${type} chunk at byte ${at} fails its CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!CHUNKS.includes(type)) return fail(`it holds a ${type} chunk, and only ${CHUNKS.join(', ')} are read`);
    if (header === null && type !== 'IHDR') return fail(`its first chunk is ${type}, not IHDR`);
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null) return fail('it holds IHDR twice');
      if (len !== 13) return fail('its IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.width === 0 || header.height === 0) return fail('its width or height is 0');
      if (expect !== null && (header.width !== expect.width || header.height !== expect.height)) return fail(`it is ${header.width} x ${header.height}, not ${expect.width} x ${expect.height}`);
      if (header.depth !== 8) return fail(`its bit depth is ${header.depth}, not 8`);
      if (!Object.hasOwn(CHANNELS, header.colourType)) return fail(`its colour type is ${header.colourType}, not 0, 2, 3, 4 or 6`);
      if (header.compression !== 0 || header.filter !== 0) return fail('its compression or filter method is not 0');
      if (header.interlace !== 0) return fail('it is interlaced');
    } else if (type === 'PLTE') {
      if (palette !== null) return fail('it holds PLTE twice');
      if (header.colourType !== 3) return fail(`it holds PLTE with colour type ${header.colourType} (only type 3 takes one)`);
      if (idat.length > 0) return fail('its PLTE follows IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('its PLTE is not 1 to 256 entries of 3 bytes');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return fail('it holds tRNS twice');
      if (idat.length > 0) return fail('its tRNS follows IDAT');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null) return fail('its tRNS comes before PLTE');
        if (len > palette.length / 3) return fail('its tRNS holds more entries than its palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return fail(`its tRNS is not ${ct === 0 ? 2 : 6} bytes for colour type ${ct}`);
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) return fail('its tRNS names a sample over 255');
      } else return fail(`it holds tRNS with colour type ${ct}`);
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return fail('its IDAT chunks are not in a row');
      if (header.colourType === 3 && palette === null) return fail('its IDAT comes before PLTE (colour type 3 needs one)');
      idat.push(data);
    } else {
      if (len !== 0) return fail('its IEND is not empty');
      ended = true;
    }
  }
  if (!ended) return fail('it has no IEND');
  if (idat.length === 0) return fail('it has no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  if (!Number.isSafeInteger(expected) || expected > 1 << 30) return fail('its image is too large to read');
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch (err) {
    return fail(`its IDAT data is not one whole zlib stream of ${expected} bytes (${String(err && err.message).split('\n')[0]})`);
  }
  if (raw.length !== expected) return fail(`its IDAT data inflates to ${raw.length} bytes, not ${expected}`);

  // Unfilter in place, row by row.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return fail(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) return fail(`pixel (${i % width}, ${Math.floor(i / width)}) names palette entry ${e} of ${entries}`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { ok: true, width, height, colourType, rgba };
}
// png-squeeze-01's screen, make.fun's own (MIT): the forms and filters an image can be written in, each weighed by
// zlib, and the scale compressor the generator states each key from (generate.mjs scalePng). The reference compressor
// (reference/squeeze.mjs) screens the same way and writes its winner with its own deflate. Lossless: every pixel's four
// channels decode back exactly (png.mjs decodePng).
//
// The choices that hold the image exactly:
//   - the colour type: a palette (type 3, its transparent entries first so tRNS is short) when the image has at most
//     256 colours, its other entries by count or by luminance; grey (type 0) or grey and alpha (type 4) when every
//     pixel is grey; RGB (type 2) or RGBA (type 6) otherwise; with one fully transparent value that no opaque pixel
//     uses and every other pixel opaque, type 0 or 2 with a tRNS key instead of an alpha channel. A palette of an image
//     that is not grey holds it in a third of the bytes of RGB or less, so its RGB or RGBA form is not tried;
//   - the filters (FILTERS): every row unfiltered, or every row one fixed filter, or each row its own: the minimum-sum
//     heuristic (the PNG specification's section 12.8), the fewest distinct byte pairs, or brute force (each of the
//     five filters compressed by zlib after the 32 KiB written before it, the smallest kept). A palette by count is
//     tried unfiltered only, a palette by luminance unfiltered, by the minimum sum and by brute force.
// The screen (screen): each choice's filtered data compressed by zlib at SCREEN (level 6), the smallest the winner,
// the first on a tie, each weighed with its PLTE and tRNS chunks: one zlib run a choice, at a level whose match search
// visits at most 128 candidates a position, so its cost is bounded by the image's size.
//
// The scale (scalePng): the screen without brute force (the one choice that costs five zlib runs a row), its winner
// written with that zlib stream as it is. Its bytes are each key's scale_bytes: about 2 s a set of 8 at one CPU, so a
// draw stays well inside its wall. The reference screens brute force too and keeps its own deflate's stream only when
// it is smaller, so it never writes more bytes than the scale.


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

/** The zlib setting every choice is screened by, and the stream the scale's PNG holds. */
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

/** How many bytes written before a row brute force compresses its trials after. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at. */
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
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** The scale's PNG of the image (the header): the screen's winner without brute force, in zlib's stream at SCREEN. */
function scalePng(rgba, width, height) {
  const { form, zlib } = screen(rgba, width, height, { brute: false });
  return pngOfForm(width, height, form, zlib);
}
// zopfli-lite: optimal-parsing deflate (zopfli-style) for PNG filtered data.
// PROTOTYPE — not entry code. Verifies the algorithm before the entry is written.
// Fixes baked in (all verified 2026-11-27):
//  - package-merge length limiting (verified vs textbook example + 300 random
//    distributions: Kraft==1, max<=15, all symbols covered; cost within 0.03%
//    of unlimited Huffman on skewed data)
//  - costArrays: unused symbols cost 15 bits, NOT 0 (cost 0 made the DP emit
//    tens of thousands of spurious "free" literals on i001/i007)
//  - DP backpointers at destination + backtrack from block end
//  - Uint32 fast match extension when both offsets are word-aligned

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const FIX_LITLEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIX_LITLEN[i] = 8;
for (let i = 144; i < 256; i++) FIX_LITLEN[i] = 9;
for (let i = 256; i < 280; i++) FIX_LITLEN[i] = 7;
for (let i = 280; i < 288; i++) FIX_LITLEN[i] = 8;
const FIX_DIST = new Uint8Array(30).fill(5);

function lenCode(len) {
  for (let s = 28; s >= 0; s--) if (len >= LEN_BASE[s]) return [257 + s, LEN_EXT[s]];
  return [257, 0];
}
function distCode(d) {
  for (let s = 29; s >= 0; s--) if (d >= DIST_BASE[s]) return [s, DIST_EXT[s]];
  return [0, 0];
}

const HASH_SIZE = 1 << 15;
function findMatches(data, maxChain) {
  const n = data.length;
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const hash = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & (HASH_SIZE - 1));
  // 32-bit view for fast match extension when both offsets are word-aligned
  const u32 = new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2);
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = hash(i);
      let cand = head[h];
      let bl = 0, bd = 0;
      const maxLen = Math.min(258, n - i);
      const lim = Math.max(0, i - 32768);
      let steps = 0;
      while (cand >= lim && cand >= 0 && steps < maxChain) {
        steps++;
        // quick check: byte at bl must match to beat
        let l = 0;
        if (bl < maxLen && data[cand + bl] === data[i + bl]) {
          if ((cand & 3) === 0 && (i & 3) === 0) {
            let w = 0;
            const wlen = maxLen & ~3;
            while (w + 4 <= wlen && u32[(cand + w) >>> 2] === u32[(i + w) >>> 2]) w += 4;
            l = w;
          }
          while (l < maxLen && data[cand + l] === data[i + l]) l++;
        }
        if (l > bl) { bl = l; bd = i - cand; if (l >= maxLen) break; }
        cand = prev[cand];
      }
      bestLen[i] = bl; bestDist[i] = bd;
      prev[i] = head[h]; head[h] = i;
    }
  }
  return { bestLen, bestDist };
}

// DP shortest path over one block. costs[] are bit costs (lit/len via litCost,
// distance via distCost). Returns { chLen, chDist } (literal=0 length).
function dpParse(data, start, end, bestLen, bestDist, litCost, distCost) {
  const n = end - start;
  const costs = new Float64Array(n + 1).fill(Infinity);
  const prevLen = new Uint16Array(n + 1);
  const prevDist = new Uint16Array(n + 1);
  costs[0] = 0;
  for (let i = 0; i < n; i++) {
    const c0 = costs[i];
    if (c0 === Infinity) continue;
    const pos = start + i;
    // literal
    const lc = c0 + litCost[data[pos]];
    if (lc < costs[i + 1]) { costs[i + 1] = lc; prevLen[i + 1] = 0; }
    // match (only longest; try all length-code boundaries + full length)
    const L = Math.min(bestLen[pos], n - i);
    if (L >= 3) {
      const d = bestDist[pos];
      const [dsym, dextra] = distCode(d);
      const dc = distCost[dsym] + dextra;
      for (let s = 28; s >= 0; s--) {
        if (LEN_BASE[s] <= L) {
          const l = Math.min(L, s === 28 ? 258 : LEN_BASE[s + 1] - 1);
          const [lsym, lextra] = [257 + s, LEN_EXT[s]];
          const mc = c0 + litCost[lsym] + lextra + dc;
          if (mc < costs[i + l]) { costs[i + l] = mc; prevLen[i + l] = l; prevDist[i + l] = d; }
        }
      }
    }
  }
  const chLen = new Uint16Array(n);
  const chDist = new Uint16Array(n);
  let j = n;
  while (j > 0) {
    const l = prevLen[j];
    if (l === 0) { chLen[j - 1] = 0; j--; }
    else { chLen[j - l] = l; chDist[j - l] = prevDist[j]; j -= l; }
  }
  return { chLen, chDist, cost: costs[n] };
}

function countFreq(data, start, end, chLen, chDist) {
  const ll = new Float64Array(288);
  const dl = new Float64Array(30);
  const n = end - start;
  for (let i = 0; i < n;) {
    const l = chLen[i];
    if (l === 0) { ll[data[start + i]]++; i++; }
    else {
      const [lsym] = lenCode(l);
      ll[lsym]++;
      const [dsym] = distCode(chDist[i]);
      dl[dsym]++;
      i += l;
    }
  }
  ll[256]++; // end of block
  return { ll, dl };
}

// Package-merge length limiting (Larmore & Hirschberg), as described at
// guru.multimedia.cx (ffmpeg mjpegenc_huffman.c follows the same steps).
// lists[0] = symbols; lists[r] = symbols + packages(lists[r-1]) for 1<=r<L;
// lists[L] = packages(lists[L-1]) only. Select the m-1 smallest packages of
// lists[L]; length[symbol] = occurrences (WITH multiplicity — a package may
// contain the same symbol twice, e.g. CDD) in the selected packages.
// Verified: textbook [1,2,5,10,21]/max3 -> [3,3,3,3,1].
function packageMergeLengths(freq, maxBits) {
  const n = freq.length;
  const items = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) items.push({ sym: i, f: freq[i] });
  if (items.length === 0) return new Uint8Array(n);
  if (items.length === 1) {
    const lens = new Uint8Array(n);
    lens[items[0].sym] = 1;
    return lens;
  }
  items.sort((a, b) => a.f - b.f);
  const L = maxBits;
  const symEntries = items.map(it => ({ f: it.f, syms: [it.sym] }));
  let prev = symEntries; // lists[0]
  for (let level = 1; level <= L; level++) {
    // packages of prev: adjacent pairs (prev is sorted, so pair sums are sorted)
    const pkgs = [];
    for (let k = 0; k + 1 < prev.length; k += 2) {
      pkgs.push({ f: prev[k].f + prev[k + 1].f, syms: prev[k].syms.concat(prev[k + 1].syms) });
    }
    if (level === L) { prev = pkgs; break; } // final list = packages only
    // merge symbols + packages (both sorted)
    const merged = [];
    let pi = 0, si = 0;
    while (pi < pkgs.length || si < symEntries.length) {
      if (si >= symEntries.length || (pi < pkgs.length && pkgs[pi].f <= symEntries[si].f)) merged.push(pkgs[pi++]);
      else merged.push(symEntries[si++]);
    }
    prev = merged;
  }
  // prev is lists[L] (packages only, sorted). Select m-1 smallest.
  const chosen = prev.slice(0, items.length - 1);
  const counts = new Map();
  for (const p of chosen) for (const s of p.syms) counts.set(s, (counts.get(s) || 0) + 1);
  const lens = new Uint8Array(n);
  for (const [s, c] of counts) lens[s] = c;
  for (const it of items) if (lens[it.sym] === 0) lens[it.sym] = L;
  return lens;
}

function buildLengths(freq, maxBits) {
  // unlimited Huffman lengths first (for maxBits=15 they are already <=15
  // almost always); package-merge enforces the limit.
  const n = freq.length;
  const lens = packageMergeLengths(freq, maxBits);
  return lens;
}

// canonical Huffman codes from lengths
function huffCodes(lens) {
  const maxLen = Math.max(0, ...lens);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lens) if (l) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 2);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(lens.length);
  for (let s = 0; s < lens.length; s++) {
    const l = lens[s];
    if (l) codes[s] = nextCode[l]++;
  }
  return { codes, maxLen };
}

class BitWriter {
  constructor() { this.bytes = []; this.bitbuf = 0; this.bitcnt = 0; }
  writeBits(v, n) {
    this.bitbuf |= (v & ((1 << n) - 1)) << this.bitcnt;
    this.bitcnt += n;
    while (this.bitcnt >= 8) { this.bytes.push(this.bitbuf & 0xFF); this.bitbuf >>>= 8; this.bitcnt -= 8; }
  }
  // write code MSB-first (Huffman codes are emitted most-significant-bit first)
  writeCode(code, len) {
    for (let b = len - 1; b >= 0; b--) this.writeBits((code >> b) & 1, 1);
  }
  align() {
    if (this.bitcnt > 0) { this.bytes.push(this.bitbuf & 0xFF); this.bitbuf = 0; this.bitcnt = 0; }
  }
  finish() { this.align(); return Buffer.from(this.bytes); }
}

// cost arrays from code lengths. A symbol with no code in the table is NOT
// free: emitting it would force the table to include it, so it costs the
// longest code (15 bits).
function costArrays(litLens, distLens) {
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLens[s] || 15;
  const distCost = new Float64Array(30);
  for (let s = 0; s < 30; s++) distCost[s] = distLens[s] || 15;
  return { litCost, distCost };
}

// emit one block with dynamic Huffman tables
function emitBlock(bw, data, start, end, chLen, chDist, isLast) {
  const { ll, dl } = countFreq(data, start, end, chLen, chDist);
  const litLens = buildLengths(ll, 15);
  const distLens = buildLengths(dl, 15);
  // DEFLATE requires a complete distance code: a single distance symbol of
  // length 1 has Kraft sum 1/2 (incomplete) and inflate rejects it. Add a
  // dummy second distance code of length 1 so the code is complete.
  let distUsed = 0;
  for (let s = 0; s < 30; s++) if (distLens[s] > 0) distUsed++;
  if (distUsed < 2) {
    for (let s = 0; s < 30 && distUsed < 2; s++) {
      if (distLens[s] === 0) { distLens[s] = 1; distUsed++; }
    }
  }
  const { codes: litCodes } = huffCodes(litLens);
  const { codes: distCodes } = huffCodes(distLens);
  // HLIT/HDIST = (max used index) + 1. (Off-by-one here silently drops the
  // highest length symbol from the transmitted table and inflate rejects
  // the stream with "invalid literal/lengths set".)
  let maxLit = 256; // end-of-block always present
  for (let s = 257; s < 288; s++) if (litLens[s] > 0) maxLit = s;
  const HLIT = maxLit + 1;
  let maxDist = 0;
  for (let s = 0; s < 30; s++) if (distLens[s] > 0) maxDist = s;
  const HDIST = maxDist + 1;
  // code-length code: order 16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  const seq = [];
  for (let i = 0; i < HLIT; i++) seq.push(litLens[i]);
  for (let i = 0; i < HDIST; i++) seq.push(distLens[i]);
  // RLE the length sequence with 16/17/18
  const clItems = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const c = Math.min(r, 138); clItems.push([18, c - 11]); r -= c; }
      if (r >= 3) { clItems.push([17, r - 3]); r = 0; }
      while (r > 0) { clItems.push([0, 0]); r--; }
    } else {
      clItems.push([v, 0]);
      let r = run - 1;
      while (r >= 3) { const c = Math.min(r, 6); clItems.push([16, c - 3]); r -= c; }
      while (r > 0) { clItems.push([v, 0]); r--; }
    }
    i += run;
  }
  const clFreq = new Float64Array(19);
  for (const [s] of clItems) clFreq[s]++;
  const clLens = buildLengths(clFreq, 7);
  const { codes: clCodes } = huffCodes(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[order[hclen - 1]] === 0) hclen--;
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(2, 2); // dynamic
  bw.writeBits(HLIT - 257, 5);
  bw.writeBits(HDIST - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.writeBits(clLens[order[k]], 3);
  for (const [s, extra] of clItems) {
    bw.writeCode(clCodes[s], clLens[s]);
    if (s === 16) bw.writeBits(extra, 2);
    else if (s === 17) bw.writeBits(extra, 3);
    else if (s === 18) bw.writeBits(extra, 7);
  }
  // data
  const n = end - start;
  for (let p = 0; p < n;) {
    const l = chLen[p];
    if (l === 0) {
      const s = data[start + p];
      bw.writeCode(litCodes[s], litLens[s]);
      p++;
    } else {
      const [lsym, lextra] = lenCode(l);
      bw.writeCode(litCodes[lsym], litLens[lsym]);
      if (lextra) bw.writeBits(l - LEN_BASE[lsym - 257], lextra);
      const [dsym, dextra] = distCode(chDist[p]);
      bw.writeCode(distCodes[dsym], distLens[dsym]);
      if (dextra) bw.writeBits(chDist[p] - DIST_BASE[dsym], dextra);
      p += l;
    }
  }
  bw.writeCode(litCodes[256], litLens[256]);
  return { litLens, distLens };
}

function zopfliLite(data, maxChain = 128, blockSize = 262144, iterations = 2) {
  const t0 = Date.now();
  const { bestLen, bestDist } = findMatches(data, maxChain);
  const tMatch = Date.now() - t0;
  const bw = new BitWriter();
  let tDp = 0;
  let totalLit = 0, totalMat = 0, totalMatBytes = 0;
  for (let bs = 0; bs < data.length; bs += blockSize) {
    const be = Math.min(data.length, bs + blockSize);
    let { litCost, distCost } = { litCost: FIX_LITLEN, distCost: FIX_DIST };
    let parse = null;
    for (let it = 0; it < iterations; it++) {
      const td = Date.now();
      parse = dpParse(data, bs, be, bestLen, bestDist, litCost, distCost);
      tDp += Date.now() - td;
      if (it + 1 < iterations) {
        const { ll, dl } = countFreq(data, bs, be, parse.chLen, parse.chDist);
        const litLens = buildLengths(ll, 15);
        const distLens = buildLengths(dl, 15);
        ({ litCost, distCost } = costArrays(litLens, distLens));
      }
    }
    const isLast = be >= data.length;
    emitBlock(bw, data, bs, be, parse.chLen, parse.chDist, isLast);
    const n = be - bs;
    for (let p = 0; p < n;) {
      const l = parse.chLen[p];
      if (l === 0) { totalLit++; p++; }
      else { totalMat++; totalMatBytes += l; p += l; }
    }
  }
  const raw = bw.finish();
  return { raw, ms: Date.now() - t0, matchMs: tMatch, dpMs: tDp, lit: totalLit, mat: totalMat, matBytes: totalMatBytes };
}



// ---- entry point ----
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR || '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const ids = readdirSync(INPUT_DIR).sort();
for (const id of ids) {
  const bytes = new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const img = decodePng(bytes);
  if (!img.ok) throw new Error(id + ': cannot decode input PNG: ' + img.why);
  const best = screen(img.rgba, img.width, img.height, { brute: true });
  const z = zopfliLite(best.data, 128, 262144, 3);
  const zlib = new Uint8Array(2 + z.raw.length + 4);
  zlib[0] = 0x78; zlib[1] = 0x9c;
  zlib.set(z.raw, 2);
  new DataView(zlib.buffer).setUint32(2 + z.raw.length, adler32(best.data));
  const png = pngOfForm(img.width, img.height, best.form, zlib);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
