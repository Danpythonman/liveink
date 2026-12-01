/**
 * Fill masks (variant F2): 1-bit bitmap ⇄ RLE ⇄ deflate-raw, base64, PNG encoding, decode cache.
 * DOM-free (runs in Node tests).
 *
 * Encoding of a mw×mh bitmap:
 *   for each row: alternating run lengths 0-run, 1-run, 0-run, … that sum to mw
 *   (the first run is the 0-run and may be 0), each as an unsigned LEB128 varint.
 *   The whole byte stream is then compressed with raw DEFLATE (RFC 1951).
 */
import { Inflate, deflateSync, zlibSync } from 'fflate';
import type { FillObject } from './types.js';

export const MAX_MASK_PIXELS = 64_000_000;
export const MAX_MASK_BYTES = 8 * 1024 * 1024;

/** Run-length encode `bits` (0/≠0 per pixel) of the w×h sub-rectangle at (x0, y0) of a W-wide bitmap. */
export function rleEncode(bits: Uint8Array, W: number, x0: number, y0: number, w: number, h: number): Uint8Array {
  let out = new Uint8Array(Math.max(64, h * 8));
  let n = 0;
  const put = (v: number) => {
    if (n + 5 > out.length) {
      const b = new Uint8Array(out.length * 2);
      b.set(out);
      out = b;
    }
    while (v > 0x7f) {
      out[n++] = (v & 0x7f) | 0x80;
      v >>>= 7;
    }
    out[n++] = v;
  };
  for (let j = 0; j < h; j++) {
    const row = (y0 + j) * W + x0;
    let cur = 0, run = 0;
    for (let i = 0; i < w; i++) {
      const b = bits[row + i] ? 1 : 0;
      if (b === cur) run++;
      else {
        put(run);
        cur = b;
        run = 1;
      }
    }
    put(run);
  }
  return out.subarray(0, n);
}

/** Decode RLE into a 0/1 bitmap of w×h. Throws on malformed data. */
export function rleDecode(rle: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  let p = 0;
  for (let j = 0; j < h; j++) {
    let i = 0, cur = 0;
    const row = j * w;
    while (i < w) {
      let v = 0, shift = 0, b: number;
      do {
        if (p >= rle.length) throw new Error('mask: truncated');
        b = rle[p++]!;
        v += (b & 0x7f) * 2 ** shift;
        shift += 7;
      } while (b & 0x80 && shift < 35);
      if (i + v > w) throw new Error('mask: row overflow');
      if (cur) out.fill(1, row + i, row + i + v);
      i += v;
      cur ^= 1;
    }
  }
  return out;
}

export function deflate(data: Uint8Array): Uint8Array {
  return deflateSync(data, { level: 9 });
}

/** Raw inflate with an output size cap (guards against decompression bombs from peers). */
export function inflate(data: Uint8Array, maxOut: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const inf = new Inflate((chunk) => {
    total += chunk.length;
    if (total > maxOut) throw new Error('mask: inflated data too large');
    chunks.push(chunk);
  });
  inf.push(data, true);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/** Compress a bitmap region into the stored mask format. */
export function encodeMask(bits: Uint8Array, W: number, x0: number, y0: number, w: number, h: number): { mask: Uint8Array; rleBytes: number } {
  const rle = rleEncode(bits, W, x0, y0, w, h);
  return { mask: deflate(rle), rleBytes: rle.length };
}

export function decodeMaskBytes(mask: Uint8Array, w: number, h: number): Uint8Array {
  if (!(w > 0 && h > 0) || w * h > MAX_MASK_PIXELS) throw new Error('mask: bad size');
  // Worst case RLE: every pixel its own run (1 byte each for small runs) + 1 per row.
  const rle = inflate(mask, w * h + h * 6 + 16);
  return rleDecode(rle, w, h);
}

// ------------------------------------------------------------------ base64

export function toBase64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000) as unknown as number[]);
  return btoa(s);
}

export function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function maskBytes(o: Pick<FillObject, 'mask'>): Uint8Array {
  return typeof o.mask === 'string' ? fromBase64(o.mask) : o.mask;
}

// ------------------------------------------------------------------ decode cache

export interface DecodedMask {
  w: number;
  h: number;
  bits: Uint8Array;
  /** Number of set pixels. */
  count: number;
}

const decodeCache = new WeakMap<Uint8Array, DecodedMask>();
const strCache = new Map<string, DecodedMask>();

/** Decoded bitmap of a fill (cached per mask byte array). Returns null if the mask is corrupt. */
export function decodedMask(o: FillObject): DecodedMask | null {
  try {
    if (typeof o.mask === 'string') {
      const k = o.mw + 'x' + o.mh + ':' + o.mask;
      let d = strCache.get(k);
      if (!d) {
        d = mk(decodeMaskBytes(fromBase64(o.mask), o.mw, o.mh), o.mw, o.mh);
        if (strCache.size > 64) strCache.clear();
        strCache.set(k, d);
      }
      return d;
    }
    let d = decodeCache.get(o.mask);
    if (!d || d.w !== o.mw || d.h !== o.mh) {
      d = mk(decodeMaskBytes(o.mask, o.mw, o.mh), o.mw, o.mh);
      decodeCache.set(o.mask, d);
    }
    return d;
  } catch {
    return null;
  }
}

function mk(bits: Uint8Array, w: number, h: number): DecodedMask {
  let count = 0;
  for (let i = 0; i < bits.length; i++) count += bits[i]!;
  return { w, h, bits, count };
}

/** Is logical point (x, y) inside the fill's mask? */
export function maskHit(o: FillObject, x: number, y: number): boolean {
  const i = Math.floor((x - o.x) * o.res), j = Math.floor((y - o.y) * o.res);
  if (i < 0 || j < 0 || i >= o.mw || j >= o.mh) return false;
  const d = decodedMask(o);
  return !!d && d.bits[j * d.w + i] === 1;
}

// ------------------------------------------------------------------ PNG (for SVG export)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(b: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 8-bit grayscale PNG of a 0/1 bitmap: 255 where set, 0 elsewhere (used as an SVG luminance mask). */
export function bitmapToPNG(bits: Uint8Array, w: number, h: number): Uint8Array {
  const raw = new Uint8Array((w + 1) * h);
  for (let j = 0; j < h; j++) {
    const o = j * (w + 1);
    raw[o] = 0; // filter: none
    for (let i = 0; i < w; i++) raw[o + 1 + i] = bits[j * w + i] ? 255 : 0;
  }
  const idat = zlibSync(raw, { level: 9 });
  const chunks: Array<[string, Uint8Array]> = [
    ['IHDR', new Uint8Array([w >>> 24, (w >>> 16) & 255, (w >>> 8) & 255, w & 255, h >>> 24, (h >>> 16) & 255, (h >>> 8) & 255, h & 255, 8, 0, 0, 0, 0])],
    ['IDAT', idat],
    ['IEND', new Uint8Array(0)],
  ];
  let len = 8;
  for (const [, d] of chunks) len += 12 + d.length;
  const out = new Uint8Array(len);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let p = 8;
  for (const [type, d] of chunks) {
    const n = d.length;
    out.set([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255], p);
    for (let i = 0; i < 4; i++) out[p + 4 + i] = type.charCodeAt(i);
    out.set(d, p + 8);
    const c = crc32(out, p + 4, p + 8 + n);
    out.set([c >>> 24, (c >>> 16) & 255, (c >>> 8) & 255, c & 255], p + 8 + n);
    p += 12 + n;
  }
  return out;
}
