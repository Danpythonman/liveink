/**
 * Erase marks (variant E2): mask-aware geometry, DOM-free.
 *
 * An `erase` object masks every fill/ink object with a lower paint order (index in
 * `model.list()`), inside the area swept by its centre-line at `width` (round caps/joins).
 * Objects may also carry bound masks (`erased`, written when an erased object is moved), which
 * mask only that object.
 *
 * `MaskIndex` answers "is this point of object o erased?" and builds the mask-aware hit tests
 * used by selection, the object eraser and the paint bucket. It is cached per `model.list()`
 * array (the list is replaced on every change), so it is rebuilt lazily after each change.
 */
import { bounds, distToSegment, flattenStroke, hitTest, inkPolylines, inShapeInterior, pointInFill, textBox, translateMasks } from './geometry.js';
import type { EraseObject, InkObject, Rect } from './types.js';

export interface MarkInfo {
  idx: number;
  o: EraseObject;
  /** Half width (radius of the eraser). */
  r: number;
  /** Flattened centre-line (logical units). */
  line: number[];
  /** Bounds of the swept area. */
  b: Rect;
}

interface OwnMask {
  r: number;
  line: number[];
  b: Rect;
}

const lineCache = new WeakMap<object, number[]>();

/** Flattened centre-line of an erase mark's points (cached per immutable array). */
export function markLine(points: readonly number[]): number[] {
  let l = lineCache.get(points);
  if (!l) {
    l = points.length <= 2 ? points.slice() : flattenStroke(points);
    lineCache.set(points, l);
  }
  return l;
}

function lineBounds(line: readonly number[], r: number): Rect {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i + 1 < line.length; i += 2) {
    const x = line[i]!, y = line[i + 1]!;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (!(x0 <= x1)) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: x0 - r, y: y0 - r, w: x1 - x0 + 2 * r, h: y1 - y0 + 2 * r };
}

const ownCache = new WeakMap<object, OwnMask[]>();

/** Parsed bound masks of an object (cached per immutable `erased` array). */
export function ownMasks(o: InkObject): OwnMask[] {
  if (o.type === 'erase' || !o.erased) return [];
  let m = ownCache.get(o.erased);
  if (!m) {
    m = o.erased.map((a) => {
      const r = a[0]! / 2;
      const line = markLine(a.slice(1));
      return { r, line, b: lineBounds(line, r) };
    });
    ownCache.set(o.erased, m);
  }
  return m;
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;
}

function inR(b: Rect, x: number, y: number): boolean {
  return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
}

/** Is (x,y) within r of the polyline? */
export function nearLine(line: readonly number[], r: number, x: number, y: number): boolean {
  if (line.length < 4) return Math.hypot(line[0]! - x, line[1]! - y) <= r;
  for (let i = 0; i + 3 < line.length; i += 2) if (distToSegment(x, y, line[i]!, line[i + 1]!, line[i + 2]!, line[i + 3]!) <= r) return true;
  return false;
}

/** Bounds of an erase mark's swept area. */
export function markBounds(o: EraseObject): Rect {
  return lineBounds(markLine(o.points), o.width / 2);
}

const indexCache = new WeakMap<readonly InkObject[], MaskIndex>();

export class MaskIndex {
  readonly marks: MarkInfo[] = [];
  private order = new Map<string, number>();
  private fullCache = new Map<string, boolean>();

  /** Cached index for a paint-ordered list (e.g. `model.list()`). */
  static for(list: readonly InkObject[]): MaskIndex {
    let mi = indexCache.get(list);
    if (!mi) {
      mi = new MaskIndex(list);
      indexCache.set(list, mi);
    }
    return mi;
  }

  constructor(readonly list: readonly InkObject[]) {
    list.forEach((o, i) => {
      this.order.set(o.id, i);
      if (o.type === 'erase') {
        const line = markLine(o.points);
        this.marks.push({ idx: i, o, r: o.width / 2, line, b: lineBounds(line, o.width / 2) });
      }
    });
  }

  get hasMasks(): boolean {
    return this.marks.length > 0 || this.list.some((o) => o.type !== 'erase' && !!o.erased);
  }

  indexOf(o: InkObject | string): number {
    return this.order.get(typeof o === 'string' ? o : o.id) ?? -1;
  }

  /** Marks painted after `o` (i.e. masking it) whose swept bounds intersect `r`. */
  marksOver(o: InkObject, r: Rect = bounds(o)): MarkInfo[] {
    const i = this.indexOf(o);
    const out: MarkInfo[] = [];
    for (const m of this.marks) if (m.idx > i && rectsIntersect(m.b, r)) out.push(m);
    return out;
  }

  /** Could any mask (newer mark or own mask) affect `o` within rect `r`? */
  affects(o: InkObject, r: Rect = bounds(o)): boolean {
    if (o.type === 'erase') return false;
    if (ownMasks(o).some((m) => rectsIntersect(m.b, r))) return true;
    const i = this.indexOf(o);
    for (const m of this.marks) if (m.idx > i && rectsIntersect(m.b, r)) return true;
    return false;
  }

  /** Is the point (x,y) of object `o` erased (by a newer mark or one of its own masks)? */
  pointErased(o: InkObject, x: number, y: number, i = this.indexOf(o)): boolean {
    for (const m of this.marks) if (m.idx > i && inR(m.b, x, y) && nearLine(m.line, m.r, x, y)) return true;
    if (o.type !== 'erase' && o.erased) for (const m of ownMasks(o)) if (inR(m.b, x, y) && nearLine(m.line, m.r, x, y)) return true;
    return false;
  }

  /**
   * Mask-aware hit test: `hitTest()` plus "some part of the object near the point is not erased".
   * Outlines are sampled along their centre-line within reach of the point; areas (fills,
   * text, shape interiors) are tested at the point itself.
   */
  visibleHit(o: InkObject, x: number, y: number, tol: number, mode: 'area' | 'outline' = 'outline'): boolean {
    if (o.type === 'erase') return false;
    if (!hitTest(o, x, y, tol, mode)) return false;
    const reach = tol + ('width' in o ? o.width / 2 : 0);
    const near: Rect = { x: x - reach, y: y - reach, w: 2 * reach, h: 2 * reach };
    if (!this.affects(o, near)) return true;
    const i = this.indexOf(o);
    if (o.type === 'fill' || o.type === 'text') return !this.pointErased(o, x, y, i);
    if ((o.type === 'rect' || o.type === 'ellipse') && mode === 'area' && !hitTest(o, x, y, tol, 'outline')) {
      // Interior of a shape: hittable if its own fill is visible there, or (unfilled) if any of
      // its outline is still visible.
      if (o.fill && inShapeInterior(o, x, y, -o.width / 2)) return !this.pointErased(o, x, y, i);
      return !this.fullyErased(o);
    }
    const { lines } = inkPolylines(o);
    let sampled = false;
    for (const l of lines) {
      if (l.length === 2) {
        sampled = true;
        if (!this.pointErased(o, l[0]!, l[1]!, i)) return true;
        continue;
      }
      for (let k = 0; k + 3 < l.length; k += 2) {
        const ax = l[k]!, ay = l[k + 1]!, bx = l[k + 2]!, by = l[k + 3]!;
        if (distToSegment(x, y, ax, ay, bx, by) > reach) continue;
        const len = Math.hypot(bx - ax, by - ay);
        const n = Math.max(1, Math.ceil(len / 0.75));
        for (let s = 0; s <= n; s++) {
          const px = ax + ((bx - ax) * s) / n, py = ay + ((by - ay) * s) / n;
          if (Math.hypot(px - x, py - y) > reach) continue;
          sampled = true;
          if (!this.pointErased(o, px, py, i)) return true;
        }
      }
    }
    return sampled ? false : !this.pointErased(o, x, y, i);
  }

  /** Mask-aware swept hit (object eraser drag), sampled like `hitTestSegment`. */
  visibleHitSegment(o: InkObject, ax: number, ay: number, bx: number, by: number, tol: number): boolean {
    const len = Math.hypot(bx - ax, by - ay);
    const steps = Math.max(1, Math.ceil(len / Math.max(1, tol * 0.75)));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      if (this.visibleHit(o, ax + (bx - ax) * t, ay + (by - ay) * t, tol, 'outline')) return true;
    }
    return false;
  }

  /** Is every sampled part of the object erased (so it is effectively invisible)? */
  fullyErased(o: InkObject): boolean {
    if (o.type === 'erase') return true;
    if (!this.affects(o)) return false;
    const hit = this.fullCache.get(o.id);
    if (hit !== undefined) return hit;
    const i = this.indexOf(o);
    const pts = visibleSamples(o);
    let all = true;
    for (let k = 0; k + 1 < pts.length; k += 2) {
      if (!this.pointErased(o, pts[k]!, pts[k + 1]!, i)) {
        all = false;
        break;
      }
    }
    this.fullCache.set(o.id, all);
    return all;
  }

  /**
   * The masks that currently apply to `o`, as bound-mask entries (`[width, x0, y0, …]`) in o's
   * coordinates: its own `erased` plus every newer mark overlapping it.
   */
  effectiveMasks(o: InkObject): number[][] {
    if (o.type === 'erase') return [];
    const out = o.erased ? o.erased.map((a) => a.slice()) : [];
    for (const m of this.marksOver(o)) out.push([m.o.width, ...m.o.points]);
    return out;
  }
}

/** Points on the visible geometry of an object, used by fullyErased(). */
function visibleSamples(o: InkObject): number[] {
  const out: number[] = [];
  const grid = (b: Rect, n: number, keep: (x: number, y: number) => boolean) => {
    for (let gy = 0; gy < n; gy++)
      for (let gx = 0; gx < n; gx++) {
        const x = b.x + ((gx + 0.5) / n) * b.w, y = b.y + ((gy + 0.5) / n) * b.h;
        if (keep(x, y)) out.push(x, y);
      }
  };
  switch (o.type) {
    case 'fill': {
      grid(bounds(o), 24, (x, y) => pointInFill(o, x, y));
      if (!out.length) for (const r of o.rings) out.push(...r);
      return out;
    }
    case 'text':
      grid(textBox(o), 8, () => true);
      return out;
    case 'erase':
      return out;
    default: {
      const { lines } = inkPolylines(o);
      for (const l of lines) {
        if (l.length === 2) out.push(l[0]!, l[1]!);
        for (let k = 0; k + 3 < l.length; k += 2) {
          const ax = l[k]!, ay = l[k + 1]!, bx = l[k + 2]!, by = l[k + 3]!;
          const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 2));
          for (let s = 0; s < n; s++) out.push(ax + ((bx - ax) * s) / n, ay + ((by - ay) * s) / n);
        }
        if (l.length >= 2) out.push(l[l.length - 2]!, l[l.length - 1]!);
      }
      if ((o.type === 'rect' || o.type === 'ellipse') && o.fill) grid(bounds(o), 12, (x, y) => inShapeInterior(o, x, y));
      return out;
    }
  }
}

/**
 * Erase marks made redundant once `gone` objects are removed or moved away: marks that no
 * longer overlap any older visible object. Only marks overlapping a gone object are considered
 * (others are left alone).
 */
export function orphanMarks(list: readonly InkObject[], gone: ReadonlySet<string>): string[] {
  const mi = MaskIndex.for(list);
  if (!mi.marks.length || !gone.size) return [];
  const goneB: Rect[] = [];
  for (const o of list) if (gone.has(o.id) && o.type !== 'erase') goneB.push(bounds(o));
  const out: string[] = [];
  for (const m of mi.marks) {
    if (gone.has(m.o.id) || !goneB.some((b) => rectsIntersect(b, m.b))) continue;
    let used = false;
    for (let i = 0; i < m.idx && !used; i++) {
      const o = list[i]!;
      if (o.type !== 'erase' && !gone.has(o.id) && rectsIntersect(bounds(o), m.b)) used = true;
    }
    if (!used) out.push(m.o.id);
  }
  return out;
}

/**
 * Plan a move of `ids` by (dx, dy) with **marks bound to the objects they erased**:
 *   * every moved object takes the marks that currently mask it along, as its own `erased`
 *     masks (translated with it), so it looks the same at the new place;
 *   * if a newer global mark overlaps its new position it is lifted to the top of the paint
 *     order (new z), so marks it was never under don't cut into it;
 *   * global marks left without any older content underneath are removed (`removeIds`).
 * The caller applies `patches` and `removeIds` in one transaction (one undo step).
 */
export function planMove(list: readonly InkObject[], ids: readonly string[], dx: number, dy: number, nextZ: number): { patches: Map<string, Record<string, unknown>>; removeIds: string[] } {
  const mi = MaskIndex.for(list);
  const set = new Set(ids);
  const moved = list.filter((o) => set.has(o.id) && o.type !== 'erase');
  const patches = new Map<string, Record<string, unknown>>();
  let z = nextZ;
  for (const o of moved) {
    const masks = mi.effectiveMasks(o);
    const nb = bounds(o);
    const newB = { x: nb.x + dx, y: nb.y + dy, w: nb.w, h: nb.h };
    const p: Record<string, unknown> = {};
    if (masks.length) p.erased = translateMasks(masks, dx, dy);
    const lift = mi.marksOver(o, newB).length > 0;
    if (lift) p.z = z++;
    patches.set(o.id, p);
  }
  return { patches, removeIds: mi.marks.length ? orphanMarks(list, new Set(moved.map((o) => o.id))) : [] };
}
