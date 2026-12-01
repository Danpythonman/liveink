/**
 * Pixel eraser by **cut geometry** (variant E1). DOM-free; used by <ink-canvas> at pen-up and
 * directly by the Node tests.
 *
 * The eraser gesture is a centre-line path P (logical units) swept by a disc of radius r. The
 * swept area E = P ⊕ disc(r). planErase() turns E into a set of document edits:
 *
 *   stroke   The stroke's smoothed centre-line (the same midpoint-quadratic curve the renderer
 *            draws) is flattened to a dense polyline. Every part of it closer than r + w/2 to P
 *            is removed, so no ink of the remaining pieces overlaps E (their round caps end on
 *            E's boundary). The remaining runs become NEW stroke objects (same colour, width, z
 *            and author; fresh ids); the original is removed. Untouched strokes are not changed.
 *   line     Same, on its two-point centre-line (pieces are exact straight strokes).
 *   rect     The closed outline (corners kept sharp) or the ellipse (a dense closed polygon) is cut
 *   ellipse  like a stroke; the pieces are strokes. A filled shape's interior becomes a separate
 *            `fill` object (shape colour → fill colour, same z) minus E. If only the interior was
 *            touched, the shape stays a shape: its `fill` is cleared and the fill object is added.
 *   fill     rings − E (Clipper2 Difference, even-odd), updated in place (same id); removed if
 *            nothing is left.
 *   text     Deleted whole when E touches its box (text cannot be cut).
 *
 * All edits are returned as one ErasePlan, applied with InkModel.commitEdits() = one undo step.
 */
import { Clipper, ClipperOffset, EndType, FillRule, JoinType, type Path64, type Paths64 } from '@countertype/clipper2-ts';
import { bounds, simplify, textBox } from './geometry.js';
import { FILL_SCALE, flattenStroke, ringsArea } from './fill.js';
import { randomId } from './model.js';
import type { FillObject, InkObject, Rect, ShapeObject, StrokeObject } from './types.js';

/** Max deviation (logical units) of the flattened polylines that replace cut curves. */
export const CUT_CURVE_TOL = 0.08;
/** Interior vertices of a piece turning by more than this (radians) are kept sharp (duplicated). */
export const CORNER_ANGLE = (25 * Math.PI) / 180;
/** RDP tolerance applied to the eraser path before cutting (logical units). */
export const PATH_SIMPLIFY = 0.15;
/** RDP tolerance applied to cut fill rings (logical units). */
export const FILL_CUT_SIMPLIFY = 0.1;

export const ERASE_PARAMS = {
  curveTol: CUT_CURVE_TOL,
  cornerAngleDeg: 25,
  pathSimplify: PATH_SIMPLIFY,
  fillSimplify: FILL_CUT_SIMPLIFY,
  strokeCut: 'centre-line parts within r + w/2 of the eraser path are removed',
  fillCut: 'rings − (path ⊕ disc r), Clipper2, even-odd',
  text: 'deleted whole when touched',
} as const;

export interface ErasePlan {
  remove: string[];
  add: InkObject[];
  update: Map<string, Partial<InkObject>>;
  stats: {
    ms: number;
    candidates: number;
    strokesCut: number;
    shapesCut: number;
    fillsCut: number;
    textsDeleted: number;
    piecesAdded: number;
    pathPoints: number;
  };
}

// ------------------------------------------------------------------ eraser path index

interface Seg {
  ax: number;
  ay: number;
  bx: number;
  by: number;
}

/** Uniform grid over the eraser path's segments, for distance queries. */
class SegGrid {
  readonly segs: Seg[] = [];
  private cells = new Map<number, number[]>();
  readonly box: Rect;
  constructor(path: readonly number[], private cell: number) {
    const n = path.length >> 1;
    if (n === 1) this.segs.push({ ax: path[0]!, ay: path[1]!, bx: path[0]!, by: path[1]! });
    for (let i = 0; i + 1 < n; i++) this.segs.push({ ax: path[i * 2]!, ay: path[i * 2 + 1]!, bx: path[i * 2 + 2]!, by: path[i * 2 + 3]! });
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    this.segs.forEach((s, i) => {
      const l = Math.min(s.ax, s.bx), r = Math.max(s.ax, s.bx), t = Math.min(s.ay, s.by), b = Math.max(s.ay, s.by);
      x0 = Math.min(x0, l);
      y0 = Math.min(y0, t);
      x1 = Math.max(x1, r);
      y1 = Math.max(y1, b);
      this.each(l, t, r, b, (k) => {
        let c = this.cells.get(k);
        if (!c) this.cells.set(k, (c = []));
        c.push(i);
      });
    });
    this.box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  private each(l: number, t: number, r: number, b: number, fn: (k: number) => void) {
    const c = this.cell;
    const cx0 = Math.floor(l / c), cx1 = Math.floor(r / c), cy0 = Math.floor(t / c), cy1 = Math.floor(b / c);
    for (let x = cx0; x <= cx1; x++) for (let y = cy0; y <= cy1; y++) fn((x + 4096) * 8192 + (y + 4096));
  }
  /** Segments whose cells meet the box (deduplicated via a stamp array). */
  query(l: number, t: number, r: number, b: number, out: number[], stamp: Int32Array, tag: number): number[] {
    out.length = 0;
    this.each(l, t, r, b, (k) => {
      const c = this.cells.get(k);
      if (!c) return;
      for (const i of c) {
        if (stamp[i] === tag) continue;
        stamp[i] = tag;
        out.push(i);
      }
    });
    return out;
  }
}

/** Distance from point to segment. */
function distSeg(px: number, py: number, s: Seg): number {
  const dx = s.bx - s.ax, dy = s.by - s.ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - s.ax) * dx + (py - s.ay) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = s.ax + t * dx - px, ey = s.ay + t * dy - py;
  return Math.sqrt(ex * ex + ey * ey);
}

/** Interval of t ∈ ℝ where A + t·D lies inside the disc (c, R); null if none. */
function discInterval(ax: number, ay: number, dx: number, dy: number, cx: number, cy: number, R: number): [number, number] | null {
  const fx = ax - cx, fy = ay - cy;
  const a = dx * dx + dy * dy;
  const c = fx * fx + fy * fy - R * R;
  if (a < 1e-12) return c < 0 ? [-Infinity, Infinity] : null;
  const b = 2 * (fx * dx + fy * dy);
  const disc = b * b - 4 * a * c;
  if (disc <= 0) return null;
  const sq = Math.sqrt(disc);
  return [(-b - sq) / (2 * a), (-b + sq) / (2 * a)];
}

/**
 * Parameter interval (clamped to [0,1]) of the segment A→B that lies strictly within distance R
 * of eraser segment s (a capsule: convex, so the intersection is one interval). Null if none.
 */
function capsuleInterval(ax: number, ay: number, bx: number, by: number, s: Seg, R: number): [number, number] | null {
  const dx = bx - ax, dy = by - ay;
  let lo = Infinity, hi = -Infinity;
  const add = (iv: [number, number] | null) => {
    if (!iv) return;
    if (iv[0] < lo) lo = iv[0];
    if (iv[1] > hi) hi = iv[1];
  };
  add(discInterval(ax, ay, dx, dy, s.ax, s.ay, R));
  add(discInterval(ax, ay, dx, dy, s.bx, s.by, R));
  // Rectangle part: in the frame of s, 0 ≤ u ≤ L and |v| < R.
  const ux = s.bx - s.ax, uy = s.by - s.ay;
  const L = Math.hypot(ux, uy);
  if (L > 1e-9) {
    const ex = ux / L, ey = uy / L;
    const u0 = (ax - s.ax) * ex + (ay - s.ay) * ey, du = dx * ex + dy * ey;
    const v0 = -(ax - s.ax) * ey + (ay - s.ay) * ex, dv = -dx * ey + dy * ex;
    let t0 = -Infinity, t1 = Infinity;
    const slab = (p0: number, dp: number, min: number, max: number) => {
      if (Math.abs(dp) < 1e-12) {
        if (p0 < min || p0 > max) t0 = Infinity;
        return;
      }
      let a = (min - p0) / dp, b = (max - p0) / dp;
      if (a > b) [a, b] = [b, a];
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
    };
    slab(u0, du, 0, L);
    slab(v0, dv, -R, R);
    if (t0 < t1) add([t0, t1]);
  }
  if (!(lo < hi)) return null;
  lo = Math.max(0, lo);
  hi = Math.min(1, hi);
  return lo < hi ? [lo, hi] : null;
}

// ------------------------------------------------------------------ polyline cutting

const scratch: number[] = [];
let stamp = new Int32Array(1024);
let stampTag = 0;

/**
 * Cut a polyline (flat points) where it comes within R of the eraser path.
 * Returns null when nothing is removed, else the kept runs (each flat, ≥ 1 point).
 * Closed polylines (first point = implicit successor of the last) are opened at a cut.
 */
export function cutPolyline(pts: readonly number[], closed: boolean, grid: SegGrid, R: number): number[][] | null {
  const n = pts.length >> 1;
  if (n === 0) return null;
  if (stamp.length < grid.segs.length) stamp = new Int32Array(grid.segs.length * 2);
  if (n === 1) {
    const x = pts[0]!, y = pts[1]!;
    const near = grid.query(x - R, y - R, x + R, y + R, scratch, stamp, ++stampTag);
    for (const i of near) if (distSeg(x, y, grid.segs[i]!) < R) return [];
    return null;
  }
  const segCount = closed ? n : n - 1;
  // removed[i] = merged removed t-intervals of segment i (sorted), or undefined
  const removed: Array<Array<[number, number]> | undefined> = new Array(segCount);
  let any = false;
  for (let i = 0; i < segCount; i++) {
    const j = (i + 1) % n;
    const ax = pts[i * 2]!, ay = pts[i * 2 + 1]!, bx = pts[j * 2]!, by = pts[j * 2 + 1]!;
    const near = grid.query(Math.min(ax, bx) - R, Math.min(ay, by) - R, Math.max(ax, bx) + R, Math.max(ay, by) + R, scratch, stamp, ++stampTag);
    if (!near.length) continue;
    let ivs: Array<[number, number]> | undefined;
    for (const k of near) {
      const iv = capsuleInterval(ax, ay, bx, by, grid.segs[k]!, R);
      if (iv) (ivs ??= []).push(iv);
    }
    if (!ivs) continue;
    ivs.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const iv of ivs) {
      const last = merged[merged.length - 1];
      if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
      else merged.push([iv[0], iv[1]]);
    }
    removed[i] = merged;
    any = true;
  }
  if (!any) return null;

  // Walk the segments, emitting kept runs.
  const runs: number[][] = [];
  let cur: number[] | null = [pts[0]!, pts[1]!];
  const startsKept = !(removed[0] && removed[0][0]![0] <= 0);
  if (!startsKept) cur = null;
  for (let i = 0; i < segCount; i++) {
    const j = (i + 1) % n;
    const ax = pts[i * 2]!, ay = pts[i * 2 + 1]!, bx = pts[j * 2]!, by = pts[j * 2 + 1]!;
    const at = (t: number): [number, number] => [ax + (bx - ax) * t, ay + (by - ay) * t];
    const ivs = removed[i];
    // A removal that ended exactly at the previous segment's end: a new run starts here.
    if (!cur && !(ivs && ivs[0]![0] <= 0)) cur = [ax, ay];
    if (ivs) {
      for (const [t0, t1] of ivs) {
        if (cur) {
          if (t0 > 0) cur.push(...at(t0));
          runs.push(cur);
          cur = null;
        }
        if (t1 < 1) cur = [...at(t1)];
      }
    }
    if (cur) cur.push(bx, by);
  }
  if (cur) runs.push(cur);
  // Closed: the run that reaches the end continues into the run that starts at point 0.
  if (closed && startsKept && runs.length > 1) {
    const last = runs.pop()!;
    const first = runs.shift()!;
    runs.unshift([...last, ...first.slice(2)]);
  } else if (closed && startsKept && runs.length === 1) {
    // Should not happen (something was removed), keep as is.
  }
  return runs;
}

/** Remove consecutive duplicates and duplicate sharp corners so the midpoint-quadratic renderer keeps them sharp. */
export function finishPiece(run: readonly number[]): number[] {
  const p: number[] = [];
  for (let i = 0; i + 1 < run.length; i += 2) {
    const x = run[i]!, y = run[i + 1]!;
    const n = p.length;
    if (n && Math.abs(p[n - 2]! - x) < 1e-6 && Math.abs(p[n - 1]! - y) < 1e-6) continue;
    p.push(x, y);
  }
  const m = p.length >> 1;
  if (m < 3) return p;
  const out: number[] = [p[0]!, p[1]!];
  for (let i = 1; i < m - 1; i++) {
    const x = p[i * 2]!, y = p[i * 2 + 1]!;
    const a1 = Math.atan2(y - p[i * 2 - 1]!, x - p[i * 2 - 2]!);
    const a2 = Math.atan2(p[i * 2 + 3]! - y, p[i * 2 + 2]! - x);
    let d = Math.abs(a2 - a1);
    if (d > Math.PI) d = 2 * Math.PI - d;
    out.push(x, y);
    if (d > CORNER_ANGLE) out.push(x, y);
  }
  out.push(p[m * 2 - 2]!, p[m * 2 - 1]!);
  return out;
}

/** Length of a flat polyline. */
function polyLen(p: readonly number[]): number {
  let L = 0;
  for (let i = 2; i + 1 < p.length; i += 2) L += Math.hypot(p[i]! - p[i - 2]!, p[i + 1]! - p[i - 1]!);
  return L;
}

/** Dense centre-line of a stroke (the rendered midpoint-quadratic curve, flattened at CUT_CURVE_TOL). */
export function strokeCentreLine(points: readonly number[]): number[] {
  return flattenStroke(points, CUT_CURVE_TOL, 32);
}

/** Dense closed polygon of an ellipse (no repeated first point). */
export function ellipsePolygon(o: { x1: number; y1: number; x2: number; y2: number }, tol = CUT_CURVE_TOL): number[] {
  const cx = (o.x1 + o.x2) / 2, cy = (o.y1 + o.y2) / 2, rx = Math.abs(o.x2 - o.x1) / 2, ry = Math.abs(o.y2 - o.y1) / 2;
  const r = Math.max(rx, ry, 0.01);
  const step = r <= tol ? Math.PI / 4 : 2 * Math.acos(Math.max(-1, 1 - tol / r));
  const n = Math.max(16, Math.min(2048, Math.ceil((Math.PI * 2) / step)));
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
  }
  return out;
}

/** Closed polygon of a rect in canvas `rect()` order (top-left, clockwise). */
export function rectPolygon(o: { x1: number; y1: number; x2: number; y2: number }): number[] {
  const x0 = Math.min(o.x1, o.x2), x1 = Math.max(o.x1, o.x2), y0 = Math.min(o.y1, o.y2), y1 = Math.max(o.y1, o.y2);
  return [x0, y0, x1, y0, x1, y1, x0, y1];
}

// ------------------------------------------------------------------ swept polygon (fills)

const S = FILL_SCALE;

function toPath64(flat: readonly number[]): Path64 {
  const out: Path64 = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const x = Math.round(flat[i]! * S), y = Math.round(flat[i + 1]! * S);
    const l = out[out.length - 1];
    if (l && l.x === x && l.y === y) continue;
    out.push({ x, y });
  }
  return out;
}

/** The swept area as Clipper paths (integer units of 1/FILL_SCALE). */
export function sweptPolygon(path: readonly number[], r: number): Paths64 {
  const p = toPath64(path);
  const co = new ClipperOffset(2, 0.05 * S);
  if (p.length < 2) {
    const x = (p[0]?.x ?? 0) / S, y = (p[0]?.y ?? 0) / S;
    return [toPath64(ellipsePolygon({ x1: x - r, y1: y - r, x2: x + r, y2: y + r }, 0.05))];
  }
  co.addPath(p, JoinType.Round, EndType.Round);
  const out: Paths64 = [];
  co.execute(r * S, out);
  return out;
}

function ringsToPaths(rings: readonly (readonly number[])[]): Paths64 {
  return rings.map(toPath64).filter((p) => p.length >= 3);
}

function pathsToRings(paths: Paths64): number[][] {
  const out: number[][] = [];
  for (const p of Clipper.ramerDouglasPeuckerPaths(paths, FILL_CUT_SIMPLIFY * S)) {
    if (p.length < 3 || Math.abs(Clipper.area(p)) < S * S * 0.25) continue;
    const r: number[] = new Array(p.length * 2);
    for (let i = 0; i < p.length; i++) {
      r[i * 2] = Math.round((p[i]!.x / S) * 100) / 100;
      r[i * 2 + 1] = Math.round((p[i]!.y / S) * 100) / 100;
    }
    out.push(r);
  }
  return out;
}

/** rings − swept (even-odd). Returns null when the fill is not touched. */
export function cutRings(rings: readonly (readonly number[])[], swept: Paths64): number[][] | null {
  const subj = ringsToPaths(rings);
  const inter = Clipper.intersect(subj, swept, FillRule.EvenOdd);
  let ia = 0;
  for (const p of inter) ia += Math.abs(Clipper.area(p));
  if (ia < S * S * 0.05) return null; // touched by less than 0.05 unit²
  return pathsToRings(Clipper.difference(subj, swept, FillRule.EvenOdd));
}

// ------------------------------------------------------------------ plan

const meets = (a: Rect, b: Rect) => a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;
const grow = (r: Rect, d: number): Rect => ({ x: r.x - d, y: r.y - d, w: r.w + 2 * d, h: r.h + 2 * d });

/**
 * Compute the edits for a pixel-erase along `path` (flat logical points) with radius `r`.
 * Pure: does not touch the model. `newId` is injectable for deterministic tests.
 */
export function planErase(list: readonly InkObject[], path: readonly number[], r: number, newId: () => string = () => randomId()): ErasePlan {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const plan: ErasePlan = { remove: [], add: [], update: new Map(), stats: { ms: 0, candidates: 0, strokesCut: 0, shapesCut: 0, fillsCut: 0, textsDeleted: 0, piecesAdded: 0, pathPoints: 0 } };
  const finish = () => {
    plan.stats.ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    return plan;
  };
  const n0 = path.length >> 1;
  if (!n0 || !(r > 0)) return finish();
  const pth = n0 > 2 ? simplify(path.slice(0, n0 * 2), PATH_SIMPLIFY) : path.slice(0, n0 * 2);
  plan.stats.pathPoints = pth.length >> 1;
  let maxW = 0;
  for (const o of list) if ('width' in o && o.width > maxW) maxW = o.width;
  const grid = new SegGrid(pth, Math.max(16, 2 * r + maxW));
  const reach = grow(grid.box, r + maxW / 2 + 1);
  let swept: Paths64 | null = null;
  const getSwept = () => (swept ??= sweptPolygon(pth, r));
  const pieces = (runs: number[][], src: { color: string; width: number; z: number; author: string }) => {
    for (const run of runs) {
      const pts = finishPiece(run);
      if (pts.length < 2) continue;
      // A run that degenerated to (almost) a point stays as a dot only if it is not a sliver.
      const p = pts.length >= 4 && polyLen(pts) < 1e-3 ? pts.slice(0, 2) : pts;
      plan.add.push({ id: newId(), type: 'stroke', author: src.author, color: src.color, z: src.z, width: src.width, points: p } as StrokeObject);
      plan.stats.piecesAdded++;
    }
  };

  for (const o of list) {
    const b = bounds(o);
    if (!meets(b, reach)) continue;
    plan.stats.candidates++;
    switch (o.type) {
      case 'stroke': {
        const R = r + o.width / 2;
        // Quick reject on the control polygon: the rendered curve stays within half a control
        // segment of it, so a polygon farther than R + maxSeg/2 from the path is untouched.
        if (o.points.length > 4) {
          let maxSeg = 0;
          for (let i = 2; i + 1 < o.points.length; i += 2) maxSeg = Math.max(maxSeg, Math.hypot(o.points[i]! - o.points[i - 2]!, o.points[i + 1]! - o.points[i - 1]!));
          if (!cutPolyline(o.points, false, grid, R + maxSeg / 2 + 0.01)) break;
        }
        const line = o.points.length <= 2 ? o.points.slice(0, 2) : strokeCentreLine(o.points);
        const runs = cutPolyline(line, false, grid, R);
        if (!runs) break;
        plan.remove.push(o.id);
        pieces(runs, o);
        plan.stats.strokesCut++;
        break;
      }
      case 'line':
      case 'rect':
      case 'ellipse': {
        const sh = o as ShapeObject;
        const R = r + sh.width / 2;
        const closed = sh.type !== 'line';
        const outline = sh.type === 'line' ? [sh.x1, sh.y1, sh.x2, sh.y2] : sh.type === 'rect' ? rectPolygon(sh) : ellipsePolygon(sh);
        const runs = cutPolyline(outline, closed, grid, R);
        let interior: number[][] | null = null;
        const filled = sh.type !== 'line' && !!sh.fill;
        if (filled) interior = cutRings([outline], getSwept());
        if (!runs && !interior) break;
        plan.stats.shapesCut++;
        if (runs) {
          plan.remove.push(sh.id);
          pieces(runs, sh);
        } else {
          plan.update.set(sh.id, { fill: '' } as Partial<InkObject>);
        }
        if (filled) {
          const rings = interior ?? [outline.map((v) => Math.round(v * 100) / 100)];
          if (rings.length) {
            plan.add.push({ id: newId(), type: 'fill', author: sh.author, color: sh.fill!, z: sh.z, rings } as FillObject);
            plan.stats.piecesAdded++;
          }
        }
        break;
      }
      case 'fill': {
        const rings = cutRings(o.rings, getSwept());
        if (!rings) break;
        plan.stats.fillsCut++;
        if (!rings.length || ringsArea(rings) < 0.5) plan.remove.push(o.id);
        else plan.update.set(o.id, { rings } as Partial<InkObject>);
        break;
      }
      case 'text': {
        const tb = textBox(o);
        // Distance from the eraser path to the text box < r → delete the text whole.
        let hit = false;
        for (const s of grid.segs) {
          if (segRectDist(s, tb) < r) {
            hit = true;
            break;
          }
        }
        if (hit) {
          plan.remove.push(o.id);
          plan.stats.textsDeleted++;
        }
        break;
      }
    }
  }
  return finish();
}

/** Distance between a segment and an axis-aligned rect (0 if they meet). */
function segRectDist(s: Seg, b: Rect): number {
  const inR = (x: number, y: number) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
  if (inR(s.ax, s.ay) || inR(s.bx, s.by)) return 0;
  const edges: Seg[] = [
    { ax: b.x, ay: b.y, bx: b.x + b.w, by: b.y },
    { ax: b.x + b.w, ay: b.y, bx: b.x + b.w, by: b.y + b.h },
    { ax: b.x + b.w, ay: b.y + b.h, bx: b.x, by: b.y + b.h },
    { ax: b.x, ay: b.y + b.h, bx: b.x, by: b.y },
  ];
  // Segment crosses an edge → 0 (capsule test with R → 0 handles crossing exactly).
  let d = Infinity;
  for (const e of edges) {
    if (capsuleInterval(s.ax, s.ay, s.bx, s.by, e, 1e-9)) return 0;
    d = Math.min(d, distSeg(s.ax, s.ay, e), distSeg(s.bx, s.by, e), distSeg(e.ax, e.ay, s), distSeg(e.bx, e.by, s));
  }
  return d;
}

/** Is the eraser path within r of any point of the polyline? (cheap pre-check for hosts) */
export function pathTouches(path: readonly number[], r: number, pts: readonly number[]): boolean {
  const g = new SegGrid(path, Math.max(16, 2 * r));
  return cutPolyline(pts, false, g, r) !== null;
}

export { SegGrid };
