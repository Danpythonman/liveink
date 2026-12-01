/**
 * Paint bucket, variant F2 — raster mask. DOM-free (pure TypeScript, runs in Node tests).
 *
 * Pipeline for a tap at logical (x, y):
 *   1. Rasterize all boundary ink (strokes, lines, rect/ellipse outlines at their real width)
 *      into a page-sized Uint8Array at `res` pixels per logical unit. A pixel is ink when its
 *      centre is within max(width/2·res, 0.6) px of the centre line (≥ 0.5 px guarantees a
 *      1-unit line still blocks a 4-connected fill). Each ink pixel stores how deep a fill may
 *      be dilated into it (1 or 2 px, ≈ the stroke's half-width, capped at 2), so the fill
 *      tucks under the ink without bleeding out of the far side of thin lines.
 *      Text and existing fills are NOT boundaries.
 *   2. Scanline flood fill (4-connected) over non-ink pixels from the tap pixel.
 *   3. Constrained dilation: grow the region up to 2 px into ink pixels only (8-connected).
 *   4. Crop to the bounding box, RLE + deflate (see mask.ts).
 */
import { bounds, ellipsePoints, fillLayer, hitTest, textBox } from './geometry.js';
export { fillLayer };
import { decodedMask, encodeMask, maskHit } from './mask.js';
import { strokePath } from './render.js';
import type { FillObject, InkObject, Rect, ShapeObject } from './types.js';

export const DEFAULT_FILL_RES = 1;
/** Maximum dilation under the ink, in mask pixels. */
export const MAX_DILATE_PX = 2;
/** Minimum ink radius in mask pixels (keeps hairlines watertight for a 4-connected fill). */
const MIN_RADIUS_PX = 0.6;

// ------------------------------------------------------------------ rasterization

export interface InkRaster {
  W: number;
  H: number;
  res: number;
  /** 0 = free; n > 0 = ink, a fill may dilate up to n px deep into it. */
  ink: Uint8Array;
}

/** Flatten a stroke's rendered centre line (same quadratic smoothing as the renderer) into a polyline. */
export function flattenStroke(points: readonly number[]): number[] {
  const out: number[] = [];
  let cx = 0, cy = 0;
  strokePath(
    {
      moveTo(x, y) {
        out.push(x, y);
        cx = x;
        cy = y;
      },
      lineTo(x, y) {
        out.push(x, y);
        cx = x;
        cy = y;
      },
      quadraticCurveTo(qx, qy, x, y) {
        const len = Math.hypot(qx - cx, qy - cy) + Math.hypot(x - qx, y - qy);
        const n = Math.max(1, Math.min(16, Math.ceil(len / 3)));
        for (let i = 1; i <= n; i++) {
          const t = i / n, u = 1 - t;
          out.push(u * u * cx + 2 * u * t * qx + t * t * x, u * u * cy + 2 * u * t * qy + t * t * y);
        }
        cx = x;
        cy = y;
      },
    },
    points,
  );
  return out;
}

/** Outline centre-line polylines (logical units) of a boundary object, or null if it is not a boundary. */
export function boundaryPolylines(o: InkObject): number[][] | null {
  switch (o.type) {
    case 'stroke':
      return [o.points.length === 2 ? [o.points[0]!, o.points[1]!, o.points[0]!, o.points[1]!] : flattenStroke(o.points)];
    case 'line':
      return [[o.x1, o.y1, o.x2, o.y2]];
    case 'rect': {
      const x0 = Math.min(o.x1, o.x2), x1 = Math.max(o.x1, o.x2), y0 = Math.min(o.y1, o.y2), y1 = Math.max(o.y1, o.y2);
      return [[x0, y0, x1, y0, x1, y1, x0, y1, x0, y0]];
    }
    case 'ellipse': {
      const rx = Math.abs(o.x2 - o.x1) / 2, ry = Math.abs(o.y2 - o.y1) / 2;
      const per = Math.PI * (rx + ry);
      return [ellipsePoints(o, Math.max(48, Math.min(720, Math.ceil(per / 3))))];
    }
    default:
      return null; // text, fill
  }
}

/**
 * Stamp a capsule (segment a→b with radius r, all in pixel units) into the raster.
 * Uses exact per-row spans of the convex capsule, so the cost is ~ its area / row length.
 */
function stampCapsule(r: InkRaster, ax: number, ay: number, bx: number, by: number, rad: number, depth: number) {
  const { W, H, ink } = r;
  const y0 = Math.max(0, Math.ceil(Math.min(ay, by) - rad - 0.5));
  const y1 = Math.min(H - 1, Math.floor(Math.max(ay, by) + rad - 0.5));
  const dx = bx - ax, dy = by - ay;
  const len = Math.hypot(dx, dy);
  // Rectangle part corners (if the segment has length).
  let poly: number[] | null = null;
  if (len > 1e-6) {
    const nx = (-dy / len) * rad, ny = (dx / len) * rad;
    poly = [ax + nx, ay + ny, bx + nx, by + ny, bx - nx, by - ny, ax - nx, ay - ny];
  }
  const r2 = rad * rad;
  for (let py = y0; py <= y1; py++) {
    const yc = py + 0.5;
    let lo = Infinity, hi = -Infinity;
    let d = yc - ay;
    if (d * d <= r2) {
      const h = Math.sqrt(r2 - d * d);
      lo = Math.min(lo, ax - h);
      hi = Math.max(hi, ax + h);
    }
    d = yc - by;
    if (d * d <= r2) {
      const h = Math.sqrt(r2 - d * d);
      lo = Math.min(lo, bx - h);
      hi = Math.max(hi, bx + h);
    }
    if (poly) {
      for (let k = 0; k < 8; k += 2) {
        const px = poly[k]!, pyy = poly[k + 1]!, qx = poly[(k + 2) % 8]!, qy = poly[(k + 3) % 8]!;
        if ((yc - pyy) * (yc - qy) > 0) continue;
        if (pyy === qy) {
          lo = Math.min(lo, px, qx);
          hi = Math.max(hi, px, qx);
        } else {
          const x = px + ((yc - pyy) / (qy - pyy)) * (qx - px);
          lo = Math.min(lo, x);
          hi = Math.max(hi, x);
        }
      }
    }
    if (lo > hi) continue;
    const i0 = Math.max(0, Math.ceil(lo - 0.5)), i1 = Math.min(W - 1, Math.floor(hi - 0.5));
    const row = py * W;
    for (let i = i0; i <= i1; i++) if (ink[row + i]! < depth) ink[row + i] = depth;
  }
}

/** Rasterize the boundary ink of `objects` for a W×H (logical) page. */
export function rasterizeInk(objects: readonly InkObject[], pageW: number, pageH: number, res = DEFAULT_FILL_RES): InkRaster {
  const W = Math.max(1, Math.ceil(pageW * res)), H = Math.max(1, Math.ceil(pageH * res));
  const r: InkRaster = { W, H, res, ink: new Uint8Array(W * H) };
  for (const o of objects) {
    const lines = boundaryPolylines(o);
    if (!lines || !('width' in o)) continue;
    const b = bounds(o);
    if (b.x > pageW || b.y > pageH || b.x + b.w < 0 || b.y + b.h < 0) continue;
    const rad = Math.max((o.width / 2) * res, MIN_RADIUS_PX);
    const depth = Math.max(1, Math.min(MAX_DILATE_PX, Math.round(rad)));
    for (const p of lines) {
      for (let i = 0; i + 3 < p.length; i += 2) stampCapsule(r, p[i]! * res, p[i + 1]! * res, p[i + 2]! * res, p[i + 3]! * res, rad, depth);
    }
  }
  return r;
}

// ------------------------------------------------------------------ flood fill + dilation

export interface RegionResult {
  /** W×H bitmap, 1 = in the (dilated) region. */
  bits: Uint8Array;
  W: number;
  H: number;
  /** Pixel bbox of the dilated region (inclusive-exclusive). */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Pixels filled before dilation. */
  area: number;
  /** Region touches the page edge. */
  touchesEdge: boolean;
}

/** 4-connected scanline flood fill over free pixels from (sx, sy). Returns null if the seed is ink. */
export function floodFill(r: InkRaster, sx: number, sy: number): RegionResult | null {
  const { W, H, ink } = r;
  if (sx < 0 || sy < 0 || sx >= W || sy >= H || ink[sy * W + sx]) return null;
  const bits = new Uint8Array(W * H);
  let x0 = sx, x1 = sx, y0 = sy, y1 = sy, area = 0;
  const stack: number[] = [sx, sy];
  while (stack.length) {
    const y = stack.pop()!, x = stack.pop()!;
    const row = y * W;
    if (bits[row + x] || ink[row + x]) continue;
    let l = x, rr = x;
    while (l > 0 && !ink[row + l - 1] && !bits[row + l - 1]) l--;
    while (rr < W - 1 && !ink[row + rr + 1] && !bits[row + rr + 1]) rr++;
    bits.fill(1, row + l, row + rr + 1);
    area += rr - l + 1;
    if (l < x0) x0 = l;
    if (rr > x1) x1 = rr;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
    for (const ny of [y - 1, y + 1]) {
      if (ny < 0 || ny >= H) continue;
      const nrow = ny * W;
      let i = l;
      while (i <= rr) {
        // push one seed per free run of the neighbour row
        while (i <= rr && (ink[nrow + i] || bits[nrow + i])) i++;
        if (i > rr) break;
        stack.push(i, ny);
        while (i <= rr && !ink[nrow + i] && !bits[nrow + i]) i++;
      }
    }
  }
  const touchesEdge = x0 === 0 || y0 === 0 || x1 === W - 1 || y1 === H - 1;
  return { bits, W, H, x0, y0, x1: x1 + 1, y1: y1 + 1, area, touchesEdge };
}

/**
 * Grow the region into ink pixels only, 8-connected, at most `ink[p]` steps deep
 * (≤ MAX_DILATE_PX). Free pixels are never added (they belong to other regions).
 */
export function dilateUnderInk(reg: RegionResult, r: InkRaster, maxSteps = MAX_DILATE_PX): void {
  const { W, H, ink } = r;
  const bits = reg.bits;
  let frontier: number[] = [];
  // Initial frontier: ink pixels 8-adjacent to the region.
  const X0 = Math.max(0, reg.x0 - 1), X1 = Math.min(W, reg.x1 + 1), Y0 = Math.max(0, reg.y0 - 1), Y1 = Math.min(H, reg.y1 + 1);
  const mark = 2;
  const tryAdd = (p: number, step: number, out: number[]) => {
    if (bits[p] || ink[p]! < step) return;
    bits[p] = mark;
    out.push(p);
  };
  // Scan ink pixels (few) rather than region pixels (many): an ink pixel joins the first
  // dilation step when one of its 8 neighbours is in the region.
  for (let y = Y0; y < Y1; y++) {
    const row = y * W;
    for (let x = X0; x < X1; x++) {
      const p = row + x;
      if (!ink[p] || bits[p]) continue;
      const l = x > 0, rr = x < W - 1, u = y > 0, d = y < H - 1;
      if (
        (l && bits[p - 1] === 1) || (rr && bits[p + 1] === 1) || (u && bits[p - W] === 1) || (d && bits[p + W] === 1) ||
        (l && u && bits[p - W - 1] === 1) || (rr && u && bits[p - W + 1] === 1) || (l && d && bits[p + W - 1] === 1) || (rr && d && bits[p + W + 1] === 1)
      ) {
        bits[p] = mark;
        frontier.push(p);
      }
    }
  }
  for (let step = 2; step <= maxSteps && frontier.length; step++) {
    const next: number[] = [];
    for (const p of frontier) {
      const x = p % W, y = (p - x) / W;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if ((dx || dy) && xx >= 0 && xx < W) tryAdd(yy * W + xx, step, next);
        }
      }
    }
    frontier = next;
  }
  // Normalise to 0/1 and update the bbox.
  let nx0 = W, ny0 = H, nx1 = -1, ny1 = -1;
  const ex = Math.min(W, X1 + maxSteps), ey = Math.min(H, Y1 + maxSteps);
  for (let y = Math.max(0, Y0 - maxSteps); y < ey; y++) {
    const row = y * W;
    for (let x = Math.max(0, X0 - maxSteps); x < ex; x++) {
      if (bits[row + x]) {
        bits[row + x] = 1;
        if (x < nx0) nx0 = x;
        if (x > nx1) nx1 = x;
        if (y < ny0) ny0 = y;
        if (y > ny1) ny1 = y;
      }
    }
  }
  reg.x0 = nx0;
  reg.y0 = ny0;
  reg.x1 = nx1 + 1;
  reg.y1 = ny1 + 1;
}

// ------------------------------------------------------------------ compute a fill

export interface FillStats {
  outcome: FillOutcome;
  ms: number;
  rasterMs: number;
  floodMs: number;
  dilateMs: number;
  encodeMs: number;
  res: number;
  /** Mask size in pixels. */
  mw: number;
  mh: number;
  /** Set pixels in the stored mask. */
  pixels: number;
  /** Bytes of the RLE stream before / after deflate (the stored size). */
  rleBytes: number;
  bytes: number;
  touchesEdge: boolean;
}

export type FillOutcome = 'filled' | 'background' | 'recolor-fill' | 'shape-fill' | 'recolor-shape' | 'on-ink' | 'outside' | 'same-color';

export interface ComputedFill {
  fill: Omit<FillObject, 'id' | 'author' | 'z' | 'color'>;
  stats: Omit<FillStats, 'outcome' | 'ms'>;
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Compute the mask of the region containing logical (x, y). Null if the tap is on ink / outside. */
export function computeFillRegion(objects: readonly InkObject[], pageW: number, pageH: number, x: number, y: number, res = DEFAULT_FILL_RES): ComputedFill | null {
  const t0 = now();
  const r = rasterizeInk(objects, pageW, pageH, res);
  const t1 = now();
  let sx = Math.floor(x * res), sy = Math.floor(y * res);
  if (sx < 0 || sy < 0 || sx >= r.W || sy >= r.H) return null;
  if (r.ink[sy * r.W + sx]) {
    // Tap landed on an anti-aliased fringe pixel: use the nearest free pixel within 2 px.
    let best = -1, bd = Infinity;
    for (let dy = -2; dy <= 2; dy++)
      for (let dx = -2; dx <= 2; dx++) {
        const xx = sx + dx, yy = sy + dy;
        if (xx < 0 || yy < 0 || xx >= r.W || yy >= r.H || r.ink[yy * r.W + xx]) continue;
        const d = dx * dx + dy * dy;
        if (d < bd) {
          bd = d;
          best = yy * r.W + xx;
        }
      }
    if (best < 0) return null;
    sx = best % r.W;
    sy = (best - sx) / r.W;
  }
  const reg = floodFill(r, sx, sy);
  if (!reg) return null;
  const t2 = now();
  dilateUnderInk(reg, r);
  const t3 = now();
  const mw = reg.x1 - reg.x0, mh = reg.y1 - reg.y0;
  const { mask, rleBytes } = encodeMask(reg.bits, r.W, reg.x0, reg.y0, mw, mh);
  let pixels = 0;
  for (let j = reg.y0; j < reg.y1; j++) for (let i = reg.x0, row = j * r.W; i < reg.x1; i++) pixels += reg.bits[row + i]!;
  const t4 = now();
  return {
    fill: { type: 'fill', x: reg.x0 / res, y: reg.y0 / res, res, mw, mh, mask },
    stats: { rasterMs: t1 - t0, floodMs: t2 - t1, dilateMs: t3 - t2, encodeMs: t4 - t3, res, mw, mh, pixels, rleBytes, bytes: mask.length, touchesEdge: reg.touchesEdge },
  };
}

// ------------------------------------------------------------------ tap decision

type Shape = ShapeObject & { type: 'rect' | 'ellipse' };

/** Is (x, y) strictly inside the shape's interior (inside the inner edge of the outline)? `grow` expands it. */
export function inShapeInterior(s: Shape, x: number, y: number, grow = 0): boolean {
  const h = s.width / 2 - grow;
  const x0 = Math.min(s.x1, s.x2) + h, x1 = Math.max(s.x1, s.x2) - h, y0 = Math.min(s.y1, s.y2) + h, y1 = Math.max(s.y1, s.y2) - h;
  if (x1 <= x0 || y1 <= y0) return false;
  if (s.type === 'rect') return x > x0 && x < x1 && y > y0 && y < y1;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = (x1 - x0) / 2, ry = (y1 - y0) / 2;
  return ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 < 1;
}

/** Dense sample points of an object's ink (logical), with the radius of ink around each. */
function inkSamples(o: InkObject): { pts: number[]; rad: number } | null {
  if (o.type === 'text') {
    const b = textBox(o);
    const pts: number[] = [];
    for (let i = 0; i <= 4; i++) for (let j = 0; j <= 2; j++) pts.push(b.x + (b.w * i) / 4, b.y + (b.h * j) / 2);
    return { pts, rad: 0 };
  }
  const lines = boundaryPolylines(o);
  if (!lines || !('width' in o)) return null;
  const pts: number[] = [];
  for (const p of lines) {
    for (let i = 0; i + 3 < p.length; i += 2) {
      const ax = p[i]!, ay = p[i + 1]!, bx = p[i + 2]!, by = p[i + 3]!;
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 2));
      for (let k = 0; k < n; k++) pts.push(ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n);
    }
    pts.push(p[p.length - 2]!, p[p.length - 1]!);
  }
  return { pts, rad: o.width / 2 };
}

function overlaps(a: Rect, b: Rect) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** True if no other ink object (stroke, shape, text) reaches into the shape's interior. */
export function shapeInteriorEmpty(s: Shape, objects: readonly InkObject[]): boolean {
  const sb = bounds(s);
  for (const o of objects) {
    if (o.id === s.id || o.type === 'fill') continue;
    if (!overlaps(sb, bounds(o))) continue;
    const smp = inkSamples(o);
    if (!smp) continue;
    for (let i = 0; i < smp.pts.length; i += 2) if (inShapeInterior(s, smp.pts[i]!, smp.pts[i + 1]!, smp.rad)) return false;
  }
  return true;
}

/** Topmost fill under the point: a fill object (mask pixel) or a filled shape's interior. */
export function topFillAt(objects: readonly InkObject[], x: number, y: number): InkObject | null {
  const layer = fillLayer(objects);
  for (let i = layer.length - 1; i >= 0; i--) {
    const o = layer[i]!;
    if (o.type === 'fill') {
      if (maskHit(o, x, y)) return o;
    } else if (inShapeInterior(o as Shape, x, y, (o as Shape).width / 2)) return o;
  }
  return null;
}

/** Topmost non-fill ink object whose visible ink covers the point (text excluded). */
export function inkAt(objects: readonly InkObject[], x: number, y: number, tol = 0): InkObject | null {
  for (let i = objects.length - 1; i >= 0; i--) {
    const o = objects[i]!;
    if (o.type === 'fill' || o.type === 'text') continue;
    if (hitTest(o, x, y, tol, 'outline')) return o;
  }
  return null;
}

export type FillPlan =
  | { kind: 'recolor-fill'; id: string }
  | { kind: 'recolor-shape'; id: string }
  | { kind: 'shape-fill'; id: string }
  | { kind: 'new'; computed: ComputedFill }
  | { kind: 'on-ink' }
  | { kind: 'outside' };

/** Decide what a paint-bucket tap at (x, y) does (pure; `objects` in paint order). */
export function planFill(objects: readonly InkObject[], pageW: number, pageH: number, x: number, y: number, res = DEFAULT_FILL_RES): FillPlan {
  if (!(x >= 0 && y >= 0 && x < pageW && y < pageH)) return { kind: 'outside' };
  if (inkAt(objects, x, y)) return { kind: 'on-ink' };
  // Topmost fill under the tap → recolor it, unless newer ink overlaps it: then it may have been
  // subdivided (e.g. a shape drawn on a filled background), so fall through and compare areas.
  const f = topFillAt(objects, x, y);
  const recolor: FillPlan | null = f ? (f.type === 'fill' ? { kind: 'recolor-fill', id: f.id } : { kind: 'recolor-shape', id: f.id }) : null;
  if (f && !newerInkOverlaps(objects, f)) return recolor!;
  // Smallest unfilled rect/ellipse whose interior contains the point and no other ink.
  let best: Shape | null = null, bestArea = Infinity;
  for (const o of objects) {
    if ((o.type !== 'rect' && o.type !== 'ellipse') || o.fill) continue;
    if (!inShapeInterior(o as Shape, x, y)) continue;
    const a = Math.abs((o.x2 - o.x1) * (o.y2 - o.y1));
    if (a < bestArea) {
      bestArea = a;
      best = o as Shape;
    }
  }
  if (best && shapeInteriorEmpty(best, objects)) return { kind: 'shape-fill', id: best.id };
  const computed = computeFillRegion(objects, pageW, pageH, x, y, res);
  if (!computed) return { kind: 'on-ink' };
  // Region still ≥ 90 % of the old fill → nothing subdivided it: recolor instead of stacking.
  if (f && computed.stats.pixels / (res * res) >= 0.9 * fillArea(f)) return recolor!;
  return { kind: 'new', computed };
}

/** Is there boundary ink, newer than `target` (later in paint order), overlapping its bounds? */
function newerInkOverlaps(objects: readonly InkObject[], target: InkObject): boolean {
  const tb = bounds(target);
  for (let j = objects.indexOf(target) + 1; j < objects.length; j++) {
    const o = objects[j]!;
    if (o.type === 'fill' || o.type === 'text') continue;
    if (overlaps(tb, bounds(o))) return true;
  }
  return false;
}

/** Approximate interior area (logical units²) of a fill object or filled shape. */
function fillArea(o: InkObject): number {
  if (o.type === 'fill') {
    const d = decodedMask(o);
    return d ? d.count / (o.res * o.res) : 0;
  }
  const s = o as Shape;
  const w = Math.max(0, Math.abs(s.x2 - s.x1) - s.width), h = Math.max(0, Math.abs(s.y2 - s.y1) - s.width);
  return s.type === 'ellipse' ? (Math.PI * w * h) / 4 : w * h;
}

/** Minimal model surface used by applyFill (InkModel implements it). */
export interface FillModel {
  list(): readonly InkObject[];
  get(id: string): InkObject | undefined;
  add(o: never): InkObject;
  update(p: Record<string, Partial<InkObject>>): void;
}

/**
 * Perform a paint-bucket tap on a model: recolor / fill a shape / create a fill object.
 * Each successful call is exactly one undo step. Returns stats for the debug panel.
 */
export function applyFill(
  model: FillModel,
  pageW: number,
  pageH: number,
  x: number,
  y: number,
  color: string,
  res = DEFAULT_FILL_RES,
): { stats: FillStats; id: string | null } {
  const t0 = now();
  const plan = planFill(model.list(), pageW, pageH, x, y, res);
  const base: FillStats = { outcome: 'on-ink', ms: 0, rasterMs: 0, floodMs: 0, dilateMs: 0, encodeMs: 0, res, mw: 0, mh: 0, pixels: 0, rleBytes: 0, bytes: 0, touchesEdge: false };
  let id: string | null = null;
  switch (plan.kind) {
    case 'recolor-fill':
    case 'recolor-shape': {
      id = plan.id;
      const o = model.get(plan.id)!;
      const cur = o.type === 'fill' ? o.color : (o as ShapeObject).fill;
      if (cur === color) base.outcome = 'same-color';
      else {
        model.update({ [plan.id]: (o.type === 'fill' ? { color } : { fill: color }) as Partial<InkObject> });
        base.outcome = plan.kind;
      }
      if (o.type === 'fill') Object.assign(base, { res: o.res, mw: o.mw, mh: o.mh, bytes: typeof o.mask === 'string' ? Math.floor((o.mask.length * 3) / 4) : o.mask.length });
      break;
    }
    case 'shape-fill':
      id = plan.id;
      model.update({ [plan.id]: { fill: color } as Partial<InkObject> });
      base.outcome = 'shape-fill';
      break;
    case 'new': {
      const o = model.add({ ...plan.computed.fill, color } as never);
      id = o.id;
      Object.assign(base, plan.computed.stats);
      base.outcome = plan.computed.stats.touchesEdge ? 'background' : 'filled';
      break;
    }
    default:
      base.outcome = plan.kind;
  }
  base.ms = now() - t0;
  return { stats: base, id };
}
