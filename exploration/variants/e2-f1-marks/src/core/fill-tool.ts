/**
 * Paint-bucket tool logic on top of InkModel (DOM-free, used by the component and the tests).
 *
 * Tap at (x, y) with colour c:
 *   1. topmost (highest z) fill object or filled rect/ellipse interior under the point → recolor it,
 *      unless newer ink overlaps it: then steps 2–4 run, and a traced region ≥ 90 % of the old
 *      fill's area recolors it, a smaller one (newer ink subdivided it) becomes a new fill on top
 *   2. the point is on visible ink → nothing (outcome 'on-ink')
 *   3. innermost unfilled rect/ellipse whose interior contains the point and no other ink →
 *      set that shape's `fill` (moves with the shape)
 *   4. otherwise trace a new fill object (FillEngine) and add it.
 * Every change is exactly one undo step (one model.add / model.update).
 *
 * Erase marks (E2): all point tests are mask-aware (MaskIndex): an erased part of a fill is not
 * "on the fill", an erased part of a stroke is not "on ink", and a rect/ellipse touched by a
 * newer erase mark never takes the shape-fill shortcut (its outline may have a gap), so it is
 * traced like any region instead.
 */
import { bounds, inShapeInterior, pointInFill } from './geometry.js';
import { MaskIndex } from './erase.js';
import type { InkModel } from './model.js';
import { FillEngine, inkPolylines, isBoundary, type FillRegion, type FillStats } from './fill.js';
import type { FillObject, InkObject, Rect, ShapeObject } from './types.js';

export type FillOutcome = 'new' | 'recolor-fill' | 'shape' | 'recolor-shape' | 'same-color' | 'on-ink' | 'outside' | 'none';

export interface FillResult {
  outcome: FillOutcome;
  /** Id of the created / recolored object. */
  id: string | null;
  touchesEdge: boolean;
  /** Wall time of the whole tool action (ms). */
  ms: number;
  /** Stored size of the created/changed object: JSON bytes, ring and vertex counts. */
  bytes: number;
  vertices: number;
  rings: number;
  stats: FillStats | null;
  /** Short human message for notable outcomes (popup), else ''. */
  message: string;
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function intersects(a: Rect, b: Rect): boolean {
  return a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;
}

/** Does `o`'s ink reach into shape `s`'s interior? (Sampled along its centre-line.) */
function intrudes(o: InkObject, s: ShapeObject): boolean {
  if (!isBoundary(o)) return false;
  if (!intersects(bounds(o), bounds(s))) return false;
  const { lines, r } = inkPolylines(o);
  const inset = -r; // any part of o's painted width inside the interior counts
  for (const l of lines) {
    for (let i = 0; i + 1 < l.length; i += 2) {
      const ax = l[i]!, ay = l[i + 1]!;
      if (inShapeInterior(s, ax, ay, inset + s.width / 2)) return true;
      if (i + 3 < l.length) {
        const bx = l[i + 2]!, by = l[i + 3]!;
        const n = Math.ceil(Math.hypot(bx - ax, by - ay) / 2);
        for (let k = 1; k < n; k++) if (inShapeInterior(s, ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n, inset + s.width / 2)) return true;
      }
    }
  }
  return false;
}

function sizeOf(o: InkObject | undefined): { bytes: number; vertices: number; rings: number } {
  if (!o) return { bytes: 0, vertices: 0, rings: 0 };
  const bytes = new TextEncoder().encode(JSON.stringify(o)).length;
  if (o.type === 'fill') return { bytes, vertices: o.rings.reduce((a, r) => a + r.length / 2, 0), rings: o.rings.length };
  return { bytes, vertices: 0, rings: 0 };
}

export interface FillRequest {
  x: number;
  y: number;
  color: string;
  pageW: number;
  pageH: number;
  /** Hit tolerance for "tap on ink" (logical units, default 0). */
  inkTol?: number;
}

function mkResult(t0: number, outcome: FillOutcome, extra: Partial<FillResult> = {}): FillResult {
  return { outcome, id: null, touchesEdge: false, ms: now() - t0, bytes: 0, vertices: 0, rings: 0, stats: null, message: '', ...extra };
}

/**
 * Steps 1–3 (cheap, synchronous): recolor / on-ink / shape fill. Returns the final result, or
 * `null` when a new region has to be traced (step 4).
 */
export function planFill(model: InkModel, opts: FillRequest, t0 = now()): FillResult | null {
  const { x, y, color, pageW, pageH } = opts;
  const tol = opts.inkTol ?? 0;
  if (x < 0 || y < 0 || x > pageW || y > pageH) return mkResult(t0, 'outside');
  const list = model.list();
  const mi = MaskIndex.for(list);
  const onInk = (q: InkObject) => isBoundary(q) && mi.visibleHit(q, x, y, tol, 'outline');

  // 1. Topmost fill / filled shape under the point → recolor, unless newer ink overlaps it
  //    (it may have been subdivided, e.g. a shape drawn on a filled background). In that case
  //    fall through: the region is traced and commitFill() decides recolor vs. new fill.
  const target = topFillAt(list, x, y);
  if (target) {
    if (!list.some(onInk) && !newerInkOverlaps(list, target)) return recolor(model, target, color, t0);
  }

  // 2. On ink → nothing.
  for (let i = list.length - 1; i >= 0; i--) {
    const o = list[i]!;
    if (onInk(o)) return mkResult(t0, 'on-ink', { id: o.id, message: 'Tap inside an area, not on a line' });
  }

  // 3. Innermost unfilled rect/ellipse containing the point with no other ink inside.
  let best: ShapeObject | null = null;
  let bestArea = Infinity;
  for (const o of list) {
    if ((o.type === 'rect' || o.type === 'ellipse') && !o.fill && inShapeInterior(o, x, y, o.width / 2) && !mi.affects(o)) {
      const a = Math.abs((o.x2 - o.x1) * (o.y2 - o.y1));
      if (a < bestArea) {
        bestArea = a;
        best = o;
      }
    }
  }
  if (best) {
    const b = best;
    if (!list.some((o) => o.id !== b.id && intrudes(o, b))) {
      model.update({ [b.id]: { fill: color } as Partial<ShapeObject> });
      return mkResult(t0, 'shape', { id: b.id, ...sizeOf(model.get(b.id)) });
    }
  }
  return null;
}

/** Topmost fill object or filled rect/ellipse interior under (x, y). */
function topFillAt(list: readonly InkObject[], x: number, y: number): InkObject | null {
  const mi = MaskIndex.for(list);
  for (let i = list.length - 1; i >= 0; i--) {
    const o = list[i]!;
    const hit = o.type === 'fill' ? pointInFill(o, x, y) : (o.type === 'rect' || o.type === 'ellipse') && !!o.fill && inShapeInterior(o, x, y, -o.width / 2);
    if (hit && !mi.pointErased(o, x, y, i)) return o;
  }
  return null;
}

/** Is there boundary ink, newer than `target` (later in paint order), overlapping its bounds? */
function newerInkOverlaps(list: readonly InkObject[], target: InkObject): boolean {
  const i = list.indexOf(target);
  const tb = bounds(target);
  for (let j = i + 1; j < list.length; j++) {
    const o = list[j]!;
    if (isBoundary(o) && intersects(bounds(o), tb)) return true;
  }
  return false;
}

function recolor(model: InkModel, o: InkObject, color: string, t0: number): FillResult {
  const cur = o.type === 'fill' ? o.color : (o as ShapeObject).fill!;
  if (cur.toLowerCase() === color.toLowerCase()) return mkResult(t0, 'same-color', { id: o.id, ...sizeOf(o) });
  if (o.type === 'fill') {
    model.update({ [o.id]: { color } });
    return mkResult(t0, 'recolor-fill', { id: o.id, ...sizeOf(model.get(o.id)), message: 'Recolored fill' });
  }
  model.update({ [o.id]: { fill: color } as Partial<ShapeObject> });
  return mkResult(t0, 'recolor-shape', { id: o.id, ...sizeOf(model.get(o.id)), message: 'Recolored shape' });
}

function ringArea(r: readonly number[]): number {
  let a = 0;
  for (let i = 0, n = r.length; i < n; i += 2) {
    const j = (i + 2) % n;
    a += r[i]! * r[j + 1]! - r[j]! * r[i + 1]!;
  }
  return Math.abs(a) / 2;
}

function inRing(r: readonly number[], x: number, y: number): boolean {
  let c = false;
  for (let i = 0, n = r.length, j = n - 2; i < n; j = i, i += 2) {
    const xi = r[i]!, yi = r[i + 1]!, xj = r[j]!, yj = r[j + 1]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** Area of an even-odd ring set: rings nested at odd depth are holes. */
export function ringsArea(rings: readonly number[][]): number {
  let total = 0;
  for (const r of rings) {
    if (r.length < 6) continue;
    let depth = 0;
    for (const q of rings) if (q !== r && q.length >= 6 && inRing(q, r[0]!, r[1]!)) depth++;
    total += depth % 2 === 0 ? ringArea(r) : -ringArea(r);
  }
  return Math.max(0, total);
}

/** Approximate interior area of a fill-layer object. */
function fillArea(o: InkObject): number {
  if (o.type === 'fill') return ringsArea(o.rings);
  const s = o as ShapeObject;
  const w = Math.max(0, Math.abs(s.x2 - s.x1) - s.width), h = Math.max(0, Math.abs(s.y2 - s.y1) - s.width);
  return s.type === 'ellipse' ? (Math.PI * w * h) / 4 : w * h;
}

/**
 * Step 4b: store a traced region (one undo step). If `at` is given and an existing fill sits
 * under the tap, the region is compared with it: if newer ink did not shrink it below 90 % of
 * the old area, the old fill is recolored instead of stacking a duplicate.
 */
export function commitFill(model: InkModel, region: FillRegion | null, color: string, t0: number, at?: { x: number; y: number }): FillResult {
  if (at && region && region.rings.length) {
    const target = topFillAt(model.list(), at.x, at.y);
    if (target && ringsArea(region.rings) >= 0.9 * fillArea(target)) return recolor(model, target, color, t0);
  }
  if (!region || !region.rings.length) return mkResult(t0, 'none', { stats: region?.stats ?? null, message: 'Nothing to fill here' });
  const o = model.add({ type: 'fill', color, rings: region.rings }) as FillObject;
  return mkResult(t0, 'new', {
    id: o.id,
    touchesEdge: region.touchesEdge,
    stats: region.stats,
    ...sizeOf(model.get(o.id)),
    message: region.touchesEdge ? 'Filled background' : '',
  });
}

/** Synchronous paint-bucket tap (tests, and the component's fallback when no Worker). */
export function performFill(model: InkModel, engine: FillEngine, opts: FillRequest): FillResult {
  const t0 = now();
  const planned = planFill(model, opts, t0);
  if (planned) return planned;
  return commitFill(model, engine.compute(model.list(), opts.pageW, opts.pageH, opts.x, opts.y), opts.color, t0, opts);
}
