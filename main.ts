// png-squeeze-01: a lossless PNG squeezer of my own writing.
//
// Strategy, per image (1280x720 RGBA, 8-bit):
//   1. Decode the input PNG to raw RGBA.
//   2. Analyse it: is every pixel opaque? is every pixel grey (R=G=B)? does it
//      hold at most 256 distinct colours? is there one transparent value a tRNS
//      key can stand for?
//   3. Try the lossless forms that hold it exactly and pick the smallest file:
//      - palette (colour type 3) when <= 256 colours, in three palette orders
//        (by count, by luminance, by a greedy nearest-neighbour walk over the
//        colours most often next to each other in the picture),
//      - grey (type 0) or grey+alpha (type 4) when every pixel is grey,
//      - RGB (type 2) with a tRNS key, or RGBA (type 6), otherwise.
//   4. For each form, build every filter choice's stream in one pass over
//      the rows (each row's five filters computed once), pick every row's
//      filter by the rule that fits the picture best: minimum-sum,
//      fewest-distinct-pairs, or brute force (each of the five filters
//      deflated after the dictionary written before it, the smallest kept;
//      palette streams use an 8 KiB dictionary, the rest 16 KiB).
//   5. Screen the candidates cheaply at zlib level 6, re-deflate the best
//      at level 9, and, unless the winner is an unfiltered stream, refine
//      it with an optimal-parse deflate of my own — and keep the smallest.
//      The optimal parse extends matches four bytes at a time, takes its
//      same-column candidates from the rows above, and keeps its dynamic
//      program in 32-bit integers, so a whole set fits the wall budget.
//
// Only the chunks IHDR, PLTE, tRNS, IDAT, IEND are written, bit depth 8, never
// interlaced. No external program is run; everything here is computed in this
// file. Deterministic: no clock, no randomness, no environment read beyond the
// input/output directories the harness names.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG container: CRC-32, chunk assembly, the decoder.
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

/** Assemble a PNG from [type, data] chunks. */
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

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Decode a bit-depth-8, non-interlaced PNG of colour type 0, 2, 3, 4 or 6 to
 * RGBA. Throws when the file is not one of those.
 */
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`${type} chunk fails its CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('IHDR twice');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
        interlace: data[12],
      };
      if (header.depth !== 8) throw new Error(`bit depth ${header.depth}`);
      if (!Object.hasOwn(CHANNELS, header.colourType)) throw new Error(`colour type ${header.colourType}`);
      if (header.interlace !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      if (palette !== null) throw new Error('PLTE twice');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) throw new Error('tRNS twice');
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('IEND not empty');
      ended = true;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
  }
  if (!ended || !header || idat.length === 0) throw new Error('missing IEND, IHDR or IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error(`IDAT inflates to ${raw.length}, not ${expected}`);

  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] =
          raw[src + i] +
          (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredict(a, b, c);
      }
    }
  }

  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] =
        ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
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
      if (e >= entries) throw new Error(`palette index ${e} of ${entries}`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Analysis: what the picture holds, and the lossless forms that hold it.
// ---------------------------------------------------------------------------

/**
 * Whether every pixel is opaque, whether every pixel is grey, and the colour
 * list when the picture holds at most 256 distinct RGBA colours.
 */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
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
      } else {
        counts.set(c, k + 1);
      }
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

/**
 * The one fully transparent value (grey sample, or RGB triple) the picture may
 * key by tRNS instead of carrying an alpha channel: every pixel is opaque or
 * that exact value at alpha 0, and no opaque pixel carries that value.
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

const luminance = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];

/**
 * Order a palette's colours so neighbouring indices hold colours that sit next
 * to each other in the picture: a greedy walk that starts at the most frequent
 * colour and always steps to the unused colour most often horizontally adjacent
 * to the colour just placed. Transparent colours (alpha under 255) go first,
 * by alpha, so the tRNS chunk stays short. Needs the picture's width to count
 * adjacencies.
 */
function greedyOrder(colours, rgba, width) {
  const m = colours.length;
  const byWord = new Map(colours.map((c, i) => [c.word, i]));
  const adj = new Uint32Array(m * m);
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length >>> 2);
  const height = rgba.length / 4 / width;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x + 1 < width; x++) {
      const a = byWord.get(u32[row + x]);
      const b = byWord.get(u32[row + x + 1]);
      if (a !== undefined && b !== undefined && a !== b) {
        adj[a * m + b]++;
        adj[b * m + a]++;
      }
    }
  }
  const transparent = colours.filter((c) => c.rgba[3] !== 255);
  const opaque = colours.filter((c) => c.rgba[3] === 255);
  const orderGroup = (group) => {
    if (group.length === 0) return [];
    const placed = [];
    const used = new Set();
    let first = group[0];
    for (const c of group) if (c.count > first.count) first = c;
    placed.push(first);
    used.add(first.word);
    while (placed.length < group.length) {
      const last = byWord.get(placed[placed.length - 1].word);
      let best = null;
      let bestScore = -1;
      for (const c of group) {
        if (used.has(c.word)) continue;
        const idx = byWord.get(c.word);
        let score = adj[last * m + idx] * 1024 + c.count;
        if (score > bestScore) {
          bestScore = score;
          best = c;
        }
      }
      placed.push(best);
      used.add(best.word);
    }
    return placed;
  };
  transparent.sort((x, y) => x.rgba[3] - y.rgba[3] || y.count - x.count);
  return [...orderGroup(transparent), ...orderGroup(opaque)];
}

/** The palette form of a picture: PLTE, tRNS and the index samples. */
function paletteForm(rgba, colours, order, width) {
  const entries =
    order === 'greedy'
      ? greedyOrder(colours, rgba, width)
      : [...colours].sort((x, y) => {
          const ta = x.rgba[3] === 255 ? 1 : 0;
          const tb = y.rgba[3] === 255 ? 1 : 0;
          if (ta !== tb) return ta - tb;
          if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
          if (order === 'luminance') return luminance(x) - luminance(y) || x.word - y.word;
          return y.count - x.count || x.word - y.word;
        });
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
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** The picture's samples in colour type 0, 2, 4 or 6. */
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

/** Every lossless form of a picture, each with the filter choices to try. */
function formsOf(rgba, width) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'greedy']) {
      const f = paletteForm(rgba, colours, order, width);
      f.filters = [0, 'brute'];
      forms.push(f);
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
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    // Every fixed filter is tried: on these screenshots an unfiltered row
    // (0) often beats every per-row choice on large flat or transparent
    // areas, and Paeth (4) on rich ones, while the per-row rules win on
    // mixed content. (Fixed 1, 2 and 3 never won on the practice set, so
    // they are left out to save the wall.) The screen below weighs them
    // all by real file size.
    filters: [0, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------------------
// Filters: the five PNG row filters and the per-row choice rules.
// ---------------------------------------------------------------------------

/** Filter row `cur` (bpp samples a pixel, `prev` the row above or null) by `type` into `out`. */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) {
      out.set(cur);
    } else {
      for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

/** A filtered row's bytes read as signed (-128..127), absolute, summed. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** How many distinct pairs of neighbouring bytes a filtered row holds. */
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

const BRUTE_CONTEXT = 16384;
const PALETTE_BRUTE_CONTEXT = 8192;
const BRUTE_LEVEL = 4;

/**
 * Every filtered stream a form's choices need, in one pass over the rows:
 * each row's five filters are computed once, then the per-row rule of each
 * choice picks which filtered row goes into that choice's stream: a fixed
 * filter, the least signed sum ('minsum'), the fewest distinct byte pairs
 * ('pairs'), or the smallest deflate after the dictionary already written
 * ('brute'). The lower filter type wins a tie, as before.
 */
function filteredAll(samples, width, height, bpp, choices, dictSize = BRUTE_CONTEXT) {
  const stride = width * bpp;
  const needAll = choices.some((c) => c === 'minsum' || c === 'pairs' || c === 'brute');
  const todo = needAll ? [0, 1, 2, 3, 4] : choices.filter((c) => typeof c === 'number');
  const streams = new Map();
  for (const c of choices) streams.set(c, new Uint8Array(height * (stride + 1)));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (const t of todo) filterRow(t, cur, prev, bpp, trial[t]);
    for (const choice of choices) {
      const out = streams.get(choice);
      let type;
      if (typeof choice === 'number') {
        type = choice;
      } else if (choice === 'minsum') {
        type = 0;
        let best = Infinity;
        for (let t = 0; t < 5; t++) {
          const cost = signedSum(trial[t]);
          if (cost < best) {
            best = cost;
            type = t;
          }
        }
      } else if (choice === 'pairs') {
        type = 0;
        let best = Infinity;
        for (let t = 0; t < 5; t++) {
          const cost = pairsOf(trial[t], seen, ++stamp);
          if (cost < best) {
            best = cost;
            type = t;
          }
        }
      } else {
        const before = out.subarray(Math.max(0, at - dictSize), at);
        type = 0;
        let best = Infinity;
        for (let t = 0; t < 5; t++) {
          const row = new Uint8Array(stride + 1);
          row[0] = t;
          row.set(trial[t], 1);
          const cost = deflateSync(
            row,
            before.length === 0
              ? { level: BRUTE_LEVEL, memLevel: 9 }
              : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
          ).length;
          if (cost < best) {
            best = cost;
            type = t;
          }
        }
      }
      out[at] = type;
      out.set(trial[type], at + 1);
    }
  }
  return streams;
}

// ---------------------------------------------------------------------------
// Optimal-parse DEFLATE, written by me for this entry (zopfli's manner: an
// optimal parse over the literal/match choices, costed by the real Huffman
// code lengths, then re-parsed). It beats zlib level 9 by a few percent on
// filtered data, where matches are varied; on run-dominated data (an
// unfiltered row stream) zlib's lazy matching is already near-optimal, so the
// pipeline below only spends this deflate where a filter was actually used.
// A single dynamic-Huffman block; the stream is wrapped as zlib (header
// 0x78 0xda, Adler-32 trailer). Deterministic: no clock, no randomness.
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_CODE = new Uint8Array(259);
const LEN_EXT = new Uint8Array(259);
for (let c = 0; c < 29; c++) {
  const top = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
  for (let l = LEN_BASE[c]; l <= top; l++) {
    LEN_CODE[l] = c;
    LEN_EXT[l] = LEN_EXTRA[c];
  }
}
const LEN_TOP = new Uint16Array(29);
for (let c = 0; c < 29; c++) LEN_TOP[c] = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
const DIST_CODE = new Uint16Array(32769);
const DIST_EXT = new Uint8Array(32769);
for (let c = 0; c < 30; c++) {
  const top = c === 29 ? 32768 : DIST_BASE[c + 1] - 1;
  for (let d = DIST_BASE[c]; d <= top; d++) {
    DIST_CODE[d] = c;
    DIST_EXT[d] = DIST_EXTRA[c];
  }
}

/** Bits out, least-significant-bit first, as DEFLATE writes them. */
class BitWriter {
  constructor() {
    this.out = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(bits, len) {
    this.acc |= (bits << this.nbits) >>> 0;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.out.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) {
      this.out.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  bytes() {
    return Uint8Array.from(this.out);
  }
}

/**
 * Huffman code lengths for `freqs`, at most `maxBits` long: a plain Huffman
 * tree, then any length over the limit is clamped to it and the Kraft sum is
 * repaired to exactly 1 (lengthen the cheapest symbols while it is over 1,
 * shorten the longest while it is under), so the code is complete and valid.
 */
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let s = 0; s < n; s++) if (freqs[s] > 0) syms.push(s);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  const heap = syms.map((s) => ({ freq: freqs[s], sym: s, left: null, right: null }));
  const swap = (i, j) => {
    const t = heap[i];
    heap[i] = heap[j];
    heap[j] = t;
  };
  const down = (i) => {
    for (;;) {
      let m = i;
      const l = 2 * i + 1;
      const r = 2 * i + 2;
      if (l < heap.length && heap[l].freq < heap[m].freq) m = l;
      if (r < heap.length && heap[r].freq < heap[m].freq) m = r;
      if (m === i) return;
      swap(i, m);
      i = m;
    }
  };
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) down(i);
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      down(0);
    }
    return top;
  };
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].freq <= heap[i].freq) break;
      swap(i, p);
      i = p;
    }
  };
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    push({ freq: a.freq + b.freq, sym: -1, left: a, right: b });
  }
  const walk = (node, depth) => {
    if (node.sym >= 0) {
      lengths[node.sym] = depth;
      return;
    }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(heap[0], 0);
  let kraft = 0;
  for (const s of syms) {
    if (lengths[s] > maxBits) lengths[s] = maxBits;
    kraft += Math.pow(2, -lengths[s]);
  }
  while (kraft > 1 + 1e-12) {
    let best = -1;
    let bestScore = Infinity;
    for (const s of syms) {
      if (lengths[s] >= maxBits) continue;
      const score = freqs[s] * Math.pow(2, lengths[s]);
      if (score < bestScore) {
        bestScore = score;
        best = s;
      }
    }
    if (best < 0) break;
    kraft -= Math.pow(2, -(lengths[best] + 1));
    lengths[best]++;
  }
  while (kraft < 1 - 1e-12) {
    let best = -1;
    let bestLen = 1;
    for (const s of syms) {
      if (lengths[s] > bestLen) {
        bestLen = lengths[s];
        best = s;
      }
    }
    if (best < 0) break;
    const add = Math.pow(2, -bestLen);
    if (kraft + add > 1 + 1e-12) break;
    kraft += add;
    lengths[best]--;
  }
  return lengths;
}

/** Canonical Huffman codes from lengths, bit-reversed for LSB-first writing. */
function buildCodes(lengths) {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Uint16Array(maxLen + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Uint16Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (!l) continue;
    let c = nextCode[l]++;
    let rev = 0;
    for (let i = 0; i < l; i++) {
      rev = (rev << 1) | (c & 1);
      c >>>= 1;
    }
    codes[s] = rev;
  }
  return codes;
}

const OPT_HASH_BITS = 15;
const OPT_HASH_SIZE = 1 << OPT_HASH_BITS;
const OPT_MAX_CHAIN = 128;

function optHash3(d, i) {
  return (
    (Math.imul(((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]) >>> 0, 2654435761) >>> (32 - OPT_HASH_BITS)) &
    (OPT_HASH_SIZE - 1)
  );
}

/**
 * The optimal parse of `data` under the code lengths `litLen`/`distLen`:
 * dp[i] is the fewest bits for the first i bytes; clen[i]/cdist[i] hold the
 * token ending at i (length 1 is a literal). Matches come from a hash chain
 * (at most OPT_MAX_CHAIN candidates, pruned by the current best length) and
 * from the same column one and two rows above (distance `rowStride`, the
 * filtered row's length), which a shallow chain often misses on smooth
 * gradients; for each position both the longest match and the longest match
 * at distance at most 512 are considered, and for each length code only its
 * largest length is tried, since every length a code covers costs the same
 * bits.
 */
function optimalParse(data, litLen, distLen, rowStride, chainCap = OPT_MAX_CHAIN, useRowStride = true) {
  const n = data.length;
  const dp = new Int32Array(n + 1);
  dp.fill(0x3fffffff);
  dp[0] = 0;
  const clen = new Uint16Array(n + 1);
  const cdist = new Uint16Array(n + 1);
  const head = new Int32Array(OPT_HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const lenCost = new Uint8Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litLen[257 + LEN_CODE[l]] + LEN_EXT[l];
  const distCost = new Uint8Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = distLen[DIST_CODE[d]] + DIST_EXT[d];
  // Word view over a zero-padded copy, for 4-bytes-at-a-time match extension.
  const padded = new Uint8Array((n + 3) & ~3);
  padded.set(data);
  const d32 = new Uint32Array(padded.buffer);
  const u32at = (p) => {
    const w = p >> 2;
    const sh = (p & 3) << 3;
    return sh === 0 ? d32[w] : ((d32[w] >>> sh) | (d32[w + 1] << (32 - sh))) >>> 0;
  };

  for (let i = 0; i < n; i++) {
    const base = dp[i];
    const lc = base + litLen[data[i]];
    if (lc < dp[i + 1]) {
      dp[i + 1] = lc;
      clen[i + 1] = 1;
      cdist[i + 1] = 0;
    }
    if (i + 3 > n) continue;
    const h = optHash3(data, i);
    prev[i] = head[h];
    head[h] = i;
    const maxPossible = Math.min(258, n - i);
    const limit = Math.max(0, i - 32768);
    let bestLen = 2;
    let bestDist = 0;
    let shortLen = 2;
    let shortDist = 0;
    let cand = prev[i];
    let chain = 0;
    let chainLimit = chainCap;
    while (cand >= limit && chain < chainLimit) {
      chain++;
      if (bestLen >= 3 && bestLen < maxPossible && data[cand + bestLen] !== data[i + bestLen]) {
        cand = prev[cand];
        continue;
      }
      let l = 0;
      while (l + 4 <= maxPossible && u32at(cand + l) === u32at(i + l)) l += 4;
      while (l < maxPossible && data[cand + l] === data[i + l]) l++;
      const dist = i - cand;
      if (l > bestLen) {
        bestLen = l;
        bestDist = dist;
        if (l >= maxPossible) break;
        if (l >= 32) chainLimit = 8;
      }
      if (dist <= 512 && l > shortLen) {
        shortLen = l;
        shortDist = dist;
      }
      cand = prev[cand];
    }
    // The same column one and two rows above: a shallow chain often misses
    // these on smooth gradients, where the row above is the best match.
    // Skipped only when the chain already found a maximal match, which the
    // row above cannot beat.
    if (useRowStride && rowStride > 0 && bestLen < maxPossible) {
      for (const d of [rowStride, rowStride * 2]) {
        if (
          i - d >= 0 &&
          data[i - d] === data[i] &&
          data[i - d + 1] === data[i + 1] &&
          data[i - d + 2] === data[i + 2] &&
          (bestLen < 3 || data[i - d + bestLen] === data[i + bestLen])
        ) {
          let l = 3;
          while (l + 4 <= maxPossible && u32at(i - d + l) === u32at(i + l)) l += 4;
          while (l < maxPossible && data[i - d + l] === data[i + l]) l++;
          if (l > bestLen) {
            bestLen = l;
            bestDist = d;
          }
          if (d <= 512 && l > shortLen) {
            shortLen = l;
            shortDist = d;
          }
        }
      }
    }
    for (let m = 0; m < 2; m++) {
      const ml = m === 0 ? bestLen : shortLen;
      const md = m === 0 ? bestDist : shortDist;
      if (ml < 3 || md === 0) continue;
      if (m === 1 && md === bestDist) continue;
      const dc = distCost[md];
      for (let c = 0; c < 29; c++) {
        if (LEN_BASE[c] > ml) break;
        const end = ml < LEN_TOP[c] ? ml : LEN_TOP[c];
        const nc = base + lenCost[end] + dc;
        if (nc < dp[i + end]) {
          dp[i + end] = nc;
          clen[i + end] = end;
          cdist[i + end] = md;
        }
      }
    }
  }
  return { clen, cdist };
}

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

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * `data` as one dynamic-Huffman deflate block inside a zlib stream. The
 * parse runs `iterations` times (the later ones with the code lengths the
 * earlier parse's tokens imply), a work budget fixed by the caller, so the
 * run stays deterministic and inside the wall. `rowStride` is the filtered
 * row's length, for the same-column match candidates.
 */
function optimalDeflate(data, rowStride, iterations = 2) {
  let litLen = new Uint8Array(286);
  for (let s = 0; s < 286; s++) litLen[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  let distLen = new Uint8Array(30).fill(5);
  let clen;
  let cdist;
  for (let it = 0; it < iterations; it++) {
    // The first parse only seeds the code lengths for the second, so it runs
    // with a short chain when a second full parse follows; a one-parse
    // stream keeps the full chain.
    ({ clen, cdist } = optimalParse(data, litLen, distLen, rowStride, it === 0 && iterations > 1 ? 32 : OPT_MAX_CHAIN, it > 0 || iterations === 1));
    const litFreq = new Uint32Array(286);
    const distFreq = new Uint32Array(30);
    let i = data.length;
    while (i > 0) {
      const l = clen[i];
      if (l === 1) litFreq[data[i - 1]]++;
      else {
        litFreq[257 + LEN_CODE[l]]++;
        distFreq[DIST_CODE[cdist[i]]]++;
      }
      i -= l;
    }
    litFreq[256]++;
    litLen = huffmanLengths(litFreq, 15);
    distLen = huffmanLengths(distFreq, 15);
  }
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let i = data.length;
  while (i > 0) {
    const l = clen[i];
    if (l === 1) litFreq[data[i - 1]]++;
    else {
      litFreq[257 + LEN_CODE[l]]++;
      distFreq[DIST_CODE[cdist[i]]]++;
    }
    i -= l;
  }
  litFreq[256]++;
  const finalLitLen = huffmanLengths(litFreq, 15);
  const finalDistLen = huffmanLengths(distFreq, 15);

  let hlit = 286;
  while (hlit > 257 && finalLitLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && finalDistLen[hdist - 1] === 0) hdist--;
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(finalLitLen.subarray(0, hlit), 0);
  allLens.set(finalDistLen.subarray(0, hdist), hlit);

  const clSeq = [];
  let p = 0;
  while (p < allLens.length) {
    const v = allLens[p];
    let run = 1;
    while (p + run < allLens.length && allLens[p + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        clSeq.push([18, take - 11]);
        left -= take;
      }
      if (left >= 3) {
        clSeq.push([17, left - 3]);
        left = 0;
      }
      while (left-- > 0) clSeq.push([0, 0]);
    } else {
      clSeq.push([v, 0]);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        clSeq.push([16, take - 3]);
        left -= take;
      }
      while (left-- > 0) clSeq.push([v, 0]);
    }
    p += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of clSeq) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  let used = 0;
  for (let s = 0; s < 19; s++) if (clLen[s] > 0) used++;
  if (used === 1) {
    for (let s = 0; s < 19; s++) {
      if (clLen[s] === 0) {
        clLen[s] = 1;
        break;
      }
    }
  }
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const clCodes = buildCodes(clLen);
  const litCodes = buildCodes(finalLitLen);
  const distCodes = buildCodes(finalDistLen);

  const w = new BitWriter();
  w.write(1, 1);
  w.write(2, 2);
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (const [s, extra] of clSeq) {
    w.write(clCodes[s], clLen[s]);
    if (s === 16) w.write(extra, 2);
    else if (s === 17) w.write(extra, 3);
    else if (s === 18) w.write(extra, 7);
  }
  const tokens = [];
  i = data.length;
  while (i > 0) {
    const l = clen[i];
    tokens.push(l === 1 ? [0, data[i - 1], 0] : [1, l, cdist[i]]);
    i -= l;
  }
  tokens.reverse();
  for (const [isMatch, a, b] of tokens) {
    if (!isMatch) {
      w.write(litCodes[a], finalLitLen[a]);
    } else {
      const lc = LEN_CODE[a];
      w.write(litCodes[257 + lc], finalLitLen[257 + lc]);
      if (LEN_EXT[a]) w.write(a - LEN_BASE[lc], LEN_EXT[a]);
      const dc = DIST_CODE[b];
      w.write(distCodes[dc], finalDistLen[dc]);
      if (DIST_EXT[b]) w.write(b - DIST_BASE[dc], DIST_EXT[b]);
    }
  }
  w.write(litCodes[256], finalLitLen[256]);
  w.align();
  const raw = w.bytes();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(raw.length + 2, adler32(data));
  return out;
}

// ---------------------------------------------------------------------------
// Final deflate and the per-image pipeline.
// ---------------------------------------------------------------------------

/** The bytes a form's PLTE and tRNS chunks take in its file. */
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/**
 * The smallest PNG of an RGBA picture this program can write: every form and
 * filter choice is weighed by its real file size (IDAT plus its PLTE/tRNS
 * chunks), screened cheaply at zlib level 6 and re-weighed at level 9 for
 * the best one; then the winner is refined with my optimal-parse deflate:
 * twice when a filter was used, once on an unfiltered RGB stream (where the
 * row-above candidates are what make it competitive; an unfiltered RGBA
 * stream gains nothing from it) — and the smallest is kept.
 * Palette winners are left to zlib: their index stream is run-dominated and
 * the optimal parse does not beat it there.
 */
function squeezePng(rgba, width, height) {
  // Screen every (form, filter) candidate cheaply at zlib level 6, then
  // re-deflate the best one at level 9: level 6 ranks these streams the same
  // way level 9 does, at roughly a quarter of the cost. Any other candidate
  // whose level-6 size already beats the best level-9 size is checked at
  // level 9 too, so a mis-ranked winner cannot slip through.
  const cands = [];
  for (const form of formsOf(rgba, width)) {
    const chunks = chunkBytes(form);
    const streams = filteredAll(form.samples, width, height, form.bpp, form.filters, form.colourType === 3 ? PALETTE_BRUTE_CONTEXT : BRUTE_CONTEXT);
    for (const choice of form.filters) {
      const data = streams.get(choice);
      const l6 = deflateSync(data, { level: 6, memLevel: 9 });
      cands.push({ form, data, choice, chunks, l6bytes: l6.length + chunks, zlib: null, bytes: Infinity });
    }
  }
  cands.sort((a, b) => a.l6bytes - b.l6bytes);
  const refine9 = (c) => {
    const z = deflateSync(c.data, { level: 9, memLevel: 9 });
    c.zlib = z;
    c.bytes = z.length + c.chunks;
  };
  refine9(cands[0]);
  let best = cands[0];
  for (let k = 1; k < cands.length; k++) {
    if (cands[k].l6bytes < best.bytes) {
      refine9(cands[k]);
      if (cands[k].bytes < best.bytes) best = cands[k];
    }
  }
  if (best.choice !== 0 || best.form.bpp === 3) {
    // An unfiltered RGB stream still gains from the row-above candidates;
    // an unfiltered RGBA one does not (its transparent runs are already
    // matched perfectly by zlib), so that case is left to zlib.
    const optimal = optimalDeflate(best.data, width * best.form.bpp + 1, best.choice === 0 ? 1 : 2);
    if (optimal.length + chunkBytes(best.form) < best.bytes) {
      best = { ...best, zlib: optimal, bytes: optimal.length + chunkBytes(best.form) };
    }
  }
  return pngOfForm(width, height, best.form, best.zlib);
}

// ---------------------------------------------------------------------------
// Entry point: answer every instance of the set in one run.
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeezePng(image.rgba, image.width, image.height));
}
