/**
 * Render a drawing history as an animated GIF in the browser (SPEC §21): replay it offscreen,
 * one frame per tick, and encode with gifenc. Identical consecutive frames are merged into one
 * longer frame, so idle time costs almost nothing.
 */
import { GIFEncoder, applyPalette, quantize, type Palette } from 'gifenc';
import { HistoryReplay } from '../core/history.js';
import { drawObjects } from '../core/render.js';
import { DEFAULT_BACKGROUND } from '../core/types.js';

export interface GifOptions {
  /** Frames per second while something is changing (default 12, max 50). */
  fps?: number;
  /** Playback speed multiplier (default 1 = real time). */
  speed?: number;
  /** Longest idle gap in the GIF, ms (default 1000). */
  maxPause?: number;
  /** How long the finished drawing stays on screen at the end, ms (default 2000). */
  endHold?: number;
  /** Output scale relative to the page size. Default: fit `maxSize`. */
  scale?: number;
  /** Longest side of the GIF in pixels when `scale` is not given (default 800). */
  maxSize?: number;
  /** Background colour instead of the page's own. */
  background?: string;
  /** Called with progress from 0 to 1. */
  onProgress?: (fraction: number) => void;
  /** Abort the export (rejects with an AbortError). */
  signal?: AbortSignal;
}

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

const MAX_PIXELS = 4_000_000;

export async function historyToGIF(entries: readonly unknown[], pageW: number, pageH: number, opts: GifOptions = {}): Promise<Blob> {
  const fps = Math.min(Math.max(opts.fps ?? 12, 1), 50);
  const frameCs = Math.max(2, Math.round(100 / fps)); // GIF delays are in 1/100 s
  const endHold = Math.max(0, opts.endHold ?? 2000);
  let scale = opts.scale && opts.scale > 0 ? opts.scale : Math.min(1, (opts.maxSize ?? 800) / Math.max(pageW, pageH));
  if (pageW * pageH * scale * scale > MAX_PIXELS) scale = Math.sqrt(MAX_PIXELS / (pageW * pageH));
  const w = Math.max(1, Math.round(pageW * scale));
  const h = Math.max(1, Math.round(pageH * scale));

  const canvas: HTMLCanvasElement | OffscreenCanvas =
    typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as Ctx2D | null;
  if (!ctx) throw new Error('exportGIF: 2D canvas unavailable');

  const replay = new HistoryReplay(entries, { speed: opts.speed, maxPause: opts.maxPause });
  const render = (ms: number): { key: string; pixels: Uint8ClampedArray } => {
    const f = replay.frameAt(ms);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = opts.background ?? f.background ?? DEFAULT_BACKGROUND;
    ctx.fillRect(0, 0, w, h);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    drawObjects(ctx as CanvasRenderingContext2D, f.objects);
    return { key: f.key, pixels: ctx.getImageData(0, 0, w, h).data };
  };
  const checkAbort = () => {
    if (opts.signal?.aborted) throw new DOMException('GIF export aborted', 'AbortError');
  };

  // One palette for the whole GIF: a few moments spread over the replay, plus every colour the
  // history uses blended over every background it uses, so short-lived colours aren't lost.
  const samples = [0.2, 0.4, 0.6, 0.8, 1].map((f) => render(replay.duration * f).pixels);
  samples.push(colourSwatch(replay, opts.background));
  const step = Math.max(1, Math.floor((5 * w * h) / 400_000));
  let size = 0;
  for (const px of samples) size += Math.ceil(px.length / 4 / step) * 4;
  const pool = new Uint8ClampedArray(size);
  let o = 0;
  for (const px of samples) {
    for (let i = 0; i < px.length / 4; i += step) {
      pool[o++] = px[i * 4]!;
      pool[o++] = px[i * 4 + 1]!;
      pool[o++] = px[i * 4 + 2]!;
      pool[o++] = 255;
    }
  }
  const palette: Palette = quantize(pool.subarray(0, o), 256);

  const gif = GIFEncoder();
  let first = true;
  let pending: { index: Uint8Array; cs: number } | null = null;
  let lastKey = '';
  const emit = () => {
    if (!pending) return;
    // Split delays over the 16-bit limit (655 s).
    let cs = pending.cs;
    while (cs > 0) {
      const d = Math.min(cs, 65_000);
      gif.writeFrame(pending.index, w, h, first ? { palette, delay: d * 10 } : { delay: d * 10 });
      first = false;
      cs -= d;
    }
    pending = null;
  };

  const total = replay.duration;
  let sliceStart = performance.now();
  for (let k = 0; ; k++) {
    const ms = Math.min(k * frameCs * 10, total);
    const last = ms >= total;
    const key = replay.frameAt(ms).key;
    if (pending && key === lastKey) pending.cs += frameCs;
    else {
      emit();
      const { pixels } = render(ms);
      pending = { index: applyPalette(pixels, palette), cs: frameCs };
      lastKey = key;
    }
    if (last) {
      pending!.cs += Math.round(endHold / 10);
      break;
    }
    if (performance.now() - sliceStart > 25) {
      opts.onProgress?.(total ? ms / total : 1);
      await new Promise((r) => setTimeout(r, 0));
      checkAbort();
      sliceStart = performance.now();
    }
  }
  emit();
  gif.finish();
  opts.onProgress?.(1);
  return new Blob([gif.bytes() as Uint8Array<ArrayBuffer>], { type: 'image/gif' });
}

/** Pixels of every history colour over every background, at a few opacities (antialiasing). */
function colourSwatch(replay: HistoryReplay, bgOverride?: string): Uint8ClampedArray {
  const colours = new Set<string>();
  const bgs = new Set<string>([bgOverride ?? DEFAULT_BACKGROUND]);
  for (const e of replay.entries) {
    if (!bgOverride && typeof e.bg === 'string') bgs.add(e.bg);
    for (const o of e.add ?? []) {
      colours.add(o.color);
      if ('fill' in o && o.fill) colours.add(o.fill);
    }
    for (const p of Object.values(e.upd ?? {})) {
      if (typeof p.color === 'string') colours.add(p.color);
      const f = (p as { fill?: unknown }).fill;
      if (typeof f === 'string' && f) colours.add(f);
    }
  }
  const list = [...colours].slice(0, 200);
  const alphas = [1, 0.75, 0.5, 0.25];
  const cell = 6; // pixels per swatch, so each colour carries some weight in the quantizer
  const cw = list.length * alphas.length * cell || 1, ch = bgs.size * cell;
  const c: HTMLCanvasElement | OffscreenCanvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(cw, ch) : Object.assign(document.createElement('canvas'), { width: cw, height: ch });
  const g = c.getContext('2d', { willReadFrequently: true }) as Ctx2D;
  let y = 0;
  for (const bg of bgs) {
    g.globalAlpha = 1;
    g.fillStyle = bg;
    g.fillRect(0, y, cw, cell);
    let x = 0;
    for (const col of list) {
      for (const a of alphas) {
        g.globalAlpha = a;
        g.fillStyle = col;
        g.fillRect(x, y, cell, cell);
        x += cell;
      }
    }
    y += cell;
  }
  return g.getImageData(0, 0, cw, ch).data;
}
