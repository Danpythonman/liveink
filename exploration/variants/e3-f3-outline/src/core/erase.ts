/**
 * Pixel eraser by **exact outline cuts** (variant E3, built on E1's cut geometry). DOM-free; used
 * by <ink-canvas> at pen-up and directly by the Node tests.
 *
 * The eraser gesture is a centre-line path P (logical units) swept by a disc of radius r. The
 * swept area E = P ⊕ disc(r) is exactly what the live preview masks (a round-capped,
 * round-joined polyline of width 2r). planErase() turns E into a set of document edits:
 *
 *   stroke   If its ink meets E, the stroke is replaced by its exact ink outline minus E: the
 *   line     rendered centre-line (the renderer's midpoint-quadratic curve, flattened to
 *   rect     OUTLINE_CURVE_TOL; rect/ellipse/line as drawn) offset by width/2 with round caps and
 *   ellipse  joins (raw offset contours, see sausage()), then Difference E. Each connected piece of the
 *            result becomes one `inkshape` object (same colour, z, author; width kept for info).
 *            So the committed ink is exactly the preview: cut ends follow E's circle, and a nick
 *            into the edge of a thick stroke stays a partial bite. Untouched objects are not
 *            modified. A filled rect/ellipse's interior keeps E1's behaviour (a `fill` object
 *            minus E; if only the interior was touched the shape stays and its fill moves to it).
 *   inkshape rings − E; the largest piece is updated in place (same id), further pieces are new.
 *   fill     rings − E (Clipper2 Difference, even-odd), updated in place; removed if empty (E1).
 *   text     Deleted whole when E touches its box (E1).
 *
 * All edits are returned as one ErasePlan, applied with InkModel.commitEdits() = one undo step.
 * E is built per object from only the eraser segments near it, so the cost of a long gesture
 * does not multiply with the number of objects it crosses.
 */
import { Clipper, Clipper64, ClipType, FillRule, PolyTree64, type Path64, type Paths64, type PolyPath64 } from '@countertype/clipper2-ts';
import { bounds, simplify, textBox } from './geometry.js';
import { flattenStroke, pointInRings, ringsArea } from './fill.js';
import { randomId } from './model.js';
import type { InkObject, InkShapeObject, Rect, ShapeObject, StrokeObject, FillObject } from './types.js';

/** Clipper integer units per logical unit for all eraser geometry (1/32 unit grid). */
export const ERASE_SCALE = 32;
/** Max deviation of the flattened centre-line used for the touch test (logical units). */
export const CUT_CURVE_TOL = 0.08;
/** Max deviation of the flattened centre-line / ellipse that is offset into the outline. */
export const OUTLINE_CURVE_TOL = 0.03;
/** Arc tolerance of round caps/joins (outline and swept area), logical units. */
export const ARC_TOL = 0.02;
/** RDP tolerance applied to the rings of cut ink (logical units). */
export const OUTLINE_SIMPLIFY = 0.1;
/** RDP tolerance applied to the eraser path before cutting (logical units). */
export const PATH_SIMPLIFY = 0.05;
/** RDP tolerance applied to cut fill rings (logical units). */
export const FILL_CUT_SIMPLIFY = 0.1;
/** A cut of an inkshape that removes less than this (logical units²) is ignored. */
export const MIN_CUT_AREA = 0.02;
/** Ink the eraser reaches less deeply than this (logical units) is not cut (a graze). */
export const MIN_CUT_DEPTH = 0.02;

export const ERASE_PARAMS = {
  scale: ERASE_SCALE,
  curveTol: OUTLINE_CURVE_TOL,
  arcTol: ARC_TOL,
  outlineSimplify: OUTLINE_SIMPLIFY,
  pathSimplify: PATH_SIMPLIFY,
  fillSimplify: FILL_CUT_SIMPLIFY,
  strokeCut: 'touched ink → exact outline (centre-line ⊕ disc w/2, round caps/joins) − (path ⊕ disc r) → one inkshape per piece',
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
    inkshapesCut: number;
    fillsCut: number;
    textsDeleted: number;
    piecesAdded: number;
    /** Vertices of all inkshape rings written (added or updated). */
    outlineVertices: number;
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
export function cutPolyline(pts: readonly number[], closed: boolean, grid: SegGrid, R: number, hitSegs?: Set<number>): number[][] | null {
  const n = pts.length >> 1;
  if (n === 0) return null;
  if (stamp.length < grid.segs.length) stamp = new Int32Array(grid.segs.length * 2);
  if (n === 1) {
    const x = pts[0]!, y = pts[1]!;
    const near = grid.query(x - R, y - R, x + R, y + R, scratch, stamp, ++stampTag);
    let hit = false;
    for (const i of near)
      if (distSeg(x, y, grid.segs[i]!) < R) {
        hit = true;
        if (!hitSegs) break;
        hitSegs.add(i);
      }
    return hit ? [] : null;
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
      if (iv) {
        (ivs ??= []).push(iv);
        hitSegs?.add(k);
      }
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


/** Squared distance between segment a→b and eraser segment s. */
function segSegDist2(ax: number, ay: number, bx: number, by: number, s: Seg): number {
  const cx = s.ax, cy = s.ay, dx = s.bx, dy = s.by;
  const ux = bx - ax, uy = by - ay, vx = dx - cx, vy = dy - cy;
  const d1 = ux * (cy - ay) - uy * (cx - ax), d2 = ux * (dy - ay) - uy * (dx - ax);
  const d3 = vx * (ay - cy) - vy * (ax - cx), d4 = vx * (by - cy) - vy * (bx - cx);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0; // they cross
  return Math.min(pd2(ax, ay, cx, cy, dx, dy), pd2(bx, by, cx, cy, dx, dy), pd2(cx, cy, ax, ay, bx, by), pd2(dx, dy, ax, ay, bx, by));
}

/** Squared distance from p to segment q→r. */
function pd2(px: number, py: number, qx: number, qy: number, rx: number, ry: number): number {
  const ux = rx - qx, uy = ry - qy;
  const l2 = ux * ux + uy * uy;
  let t = l2 > 0 ? ((px - qx) * ux + (py - qy) * uy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = qx + t * ux - px, ey = qy + t * uy - py;
  return ex * ex + ey * ey;
}

/**
 * Collect into `out` every eraser segment closer than R to the polyline (flat points; `closed`
 * adds the closing edge). Returns true if it found any new one. Segments already in `out` are
 * not re-tested.
 */
export function nearSegs(pts: readonly number[], closed: boolean, grid: SegGrid, R: number, out: Set<number>, firstOnly = false): boolean {
  const n = pts.length >> 1;
  if (!n) return false;
  if (stamp.length < grid.segs.length) stamp = new Int32Array(grid.segs.length * 2);
  const R2 = R * R;
  const size0 = out.size;
  const segCount = n === 1 ? 1 : closed ? n : n - 1;
  for (let i = 0; i < segCount; i++) {
    const j = n === 1 ? 0 : (i + 1) % n;
    const ax = pts[i * 2]!, ay = pts[i * 2 + 1]!, bx = pts[j * 2]!, by = pts[j * 2 + 1]!;
    const l = Math.min(ax, bx) - R, t = Math.min(ay, by) - R, r = Math.max(ax, bx) + R, b = Math.max(ay, by) + R;
    const near = grid.query(l, t, r, b, scratch, stamp, ++stampTag);
    for (const k of near) {
      const sg = grid.segs[k]!;
      // Bounding-box reject before the exact distance.
      if ((sg.ax < l && sg.bx < l) || (sg.ax > r && sg.bx > r) || (sg.ay < t && sg.by < t) || (sg.ay > b && sg.by > b)) continue;
      if (out.has(k) || segSegDist2(ax, ay, bx, by, sg) >= R2) continue;
      out.add(k);
      if (firstOnly) return true;
    }
  }
  return out.size > size0;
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


// ------------------------------------------------------------------ Clipper conversion

const S = ERASE_SCALE;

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

function circle64(x: number, y: number, r: number): Path64 {
  return toPath64(ellipsePolygon({ x1: x - r, y1: y - r, x2: x + r, y2: y + r }, ARC_TOL));
}

/**
 * The raw round-capped, round-joined offset contour ("sausage") of an open polyline (flat,
 * logical) at distance h, built the way ClipperOffset builds it before its internal union: the
 * left side forward, a round cap, the right side backward, a round cap; on the outer side of a
 * turn an arc around the vertex, on the inner side a detour through the vertex itself. The
 * contour self-overlaps, but its winding number is ≥ 1 exactly on the swept area (polyline ⊕
 * disc h) and 0 outside, so it can go straight into a boolean operation with FillRule.Positive.
 * That skips ClipperOffset's union, which was most of the cost of a cut. Oriented positive.
 */
function sausage(flat: readonly number[], h: number, out: Paths64): void {
  // Deduplicate on the Clipper grid.
  const xs: number[] = [], ys: number[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const x = flat[i]!, y = flat[i + 1]!;
    const n = xs.length;
    if (n && Math.abs(xs[n - 1]! - x) * S < 0.5 && Math.abs(ys[n - 1]! - y) * S < 0.5) continue;
    xs.push(x);
    ys.push(y);
  }
  const n = xs.length;
  if (n === 0) return;
  if (n === 1) {
    out.push(circle64(xs[0]!, ys[0]!, h));
    return;
  }
  const step = h <= ARC_TOL ? Math.PI / 2 : 2 * Math.acos(Math.max(-1, 1 - ARC_TOL / h));
  const m = n - 1;
  const ux = new Float64Array(m), uy = new Float64Array(m), ln = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const dx = xs[i + 1]! - xs[i]!, dy = ys[i + 1]! - ys[i]!;
    const l = Math.hypot(dx, dy) || 1e-12;
    ux[i] = dx / l;
    uy[i] = dy / l;
    ln[i] = l;
  }
  const path: Path64 = [];
  let lx = NaN, ly = NaN;
  const hs = h * S;
  // Emit (cx,cy)·S + (vx,vy)·h·S, skipping repeats.
  const emit = (cx: number, cy: number, vx: number, vy: number) => {
    const X = Math.round(cx * S + vx * hs), Y = Math.round(cy * S + vy * hs);
    if (X === lx && Y === ly) return;
    path.push({ x: X, y: Y });
    lx = X;
    ly = Y;
  };
  /** Arc around (cx,cy) from unit vector (vx,vy) turning by da (signed); excludes the start. */
  const arc = (cx: number, cy: number, vx: number, vy: number, da: number) => {
    const k = Math.max(1, Math.ceil(Math.abs(da) / step));
    const c = Math.cos(da / k), sn = Math.sin(da / k);
    for (let j = 0; j < k; j++) {
      const nx = vx * c - vy * sn;
      vy = vx * sn + vy * c;
      vx = nx;
      emit(cx, cy, vx, vy);
    }
  };
  // Two sides: forward then backward, each with the offset on the left of the walking direction
  // (normal = direction rotated by −90°).
  for (let pass = 0; pass < 2; pass++) {
    const fw = pass === 0, sg = fw ? 1 : -1;
    let si = fw ? 0 : m - 1;
    let n1x = sg * uy[si]!, n1y = -sg * ux[si]!;
    let v = fw ? 0 : n - 1;
    emit(xs[v]!, ys[v]!, n1x, n1y);
    let used = 0; // length of the current segment's offset edge consumed by its start join
    let lPrev = ln[si]!;
    for (let i = 1; i < n - 1; i++) {
      v = fw ? i : n - 1 - i;
      si = fw ? i : m - 1 - i;
      const n2x = sg * uy[si]!, n2y = -sg * ux[si]!;
      const lNext = ln[si]!;
      const cx = xs[v]!, cy = ys[v]!;
      const cr = n1x * n2y - n1y * n2x, dt = n1x * n2x + n1y * n2y;
      const da = Math.atan2(cr, dt);
      if (da > 0) {
        // Outer side of the turn: round join.
        emit(cx, cy, n1x, n1y);
        arc(cx, cy, n1x, n1y, da);
        used = 0;
      } else {
        // Inner side. If the two offset edges meet within both of them, their intersection (the
        // inner miter point) is exact and adds no self-intersection; otherwise go through the
        // vertex (the region it folds over is covered with winding ≥ 1, see above).
        const t = h * Math.tan(-da / 2);
        if (used + t <= lPrev && t <= lNext) {
          const f = 1 / (1 + dt);
          emit(cx, cy, (n1x + n2x) * f, (n1y + n2y) * f);
          used = t;
        } else {
          emit(cx, cy, n1x, n1y);
          emit(cx, cy, 0, 0);
          emit(cx, cy, n2x, n2y);
          used = 0;
        }
      }
      n1x = n2x;
      n1y = n2y;
      lPrev = lNext;
    }
    v = fw ? n - 1 : 0;
    emit(xs[v]!, ys[v]!, n1x, n1y);
    arc(xs[v]!, ys[v]!, n1x, n1y, Math.PI); // round cap (through the walking direction)
  }
  if (path.length > 1 && path[0]!.x === lx && path[0]!.y === ly) path.pop();
  if (Clipper.area(path) < 0) path.reverse();
  out.push(path);
}

/** Raw offsets (see sausage()) of open polylines, for use with FillRule.Positive. */
function rawOffset(lines: readonly (readonly number[])[], r: number): Paths64 {
  const out: Paths64 = [];
  for (const l of lines) sausage(l, r, out);
  return out;
}

/** Offset open polylines (flat, logical) by `r` with round caps and joins: clean (unioned) paths. */
function offsetOpen(lines: readonly (readonly number[])[], r: number): Paths64 {
  return Clipper.union(rawOffset(lines, r), FillRule.Positive);
}

/** Centre-line of a stroke / line / rect / ellipse as the renderer draws it (flat, logical). */
export function inkCentreLine(o: StrokeObject | ShapeObject): { line: number[]; closed: boolean } {
  if (o.type === 'stroke') {
    const p = o.points;
    return { line: p.length <= 4 ? p.slice(0, 4) : flattenStroke(p, OUTLINE_CURVE_TOL, 64), closed: false };
  }
  if (o.type === 'line') return { line: [o.x1, o.y1, o.x2, o.y2], closed: false };
  return { line: o.type === 'rect' ? rectPolygon(o) : ellipsePolygon(o, OUTLINE_CURVE_TOL), closed: true };
}

/**
 * The exact ink of a stroke / line / rect / ellipse as the renderer draws it: centre-line ⊕ disc
 * of radius width/2 (canvas `lineCap = lineJoin = 'round'`; a one-point stroke is a disc), as RAW
 * offset contours (1/ERASE_SCALE units) for FillRule.Positive — see sausage(). A closed outline
 * (rect/ellipse) is the open sausage of the ring with its first point repeated: the caps at the
 * closing vertex are covered by the disc a round join would add, and the inner corners come out
 * sharp, exactly like ctx.rect()/ellipse() stroked with lineJoin 'round'.
 */
export function inkOutline(o: StrokeObject | ShapeObject): Paths64 {
  const { line, closed } = inkCentreLine(o);
  return rawOffset([closed ? [...line, line[0]!, line[1]!] : line], o.width / 2);
}

/** The swept area of a whole eraser path as Clipper paths (1/ERASE_SCALE units). */
export function sweptPolygon(path: readonly number[], r: number): Paths64 {
  return offsetOpen([path], r);
}

/**
 * The swept area of a subset of the eraser's segments (grouped into contiguous runs and offset).
 * Given every segment whose capsule meets an object's ink, this equals the whole swept area on
 * that ink, at a fraction of the cost.
 */
function localSwept(grid: SegGrid, segs: Iterable<number>, r: number): Paths64 {
  const idx = [...segs].sort((a, b) => a - b);
  const lines: number[][] = [];
  let cur: number[] | null = null, last = -2;
  for (const i of idx) {
    const s = grid.segs[i]!;
    if (!cur || i !== last + 1) lines.push((cur = [s.ax, s.ay]));
    cur.push(s.bx, s.by);
    last = i;
  }
  return rawOffset(lines, r);
}

/** One piece of cut ink: outer ring(s) + holes, flat logical coordinates (2 decimals). */
type Piece = { rings: number[][]; area: number; vertices: number };

function ringOut(p: Path64): number[] {
  const r: number[] = new Array(p.length * 2);
  for (let i = 0; i < p.length; i++) {
    r[i * 2] = Math.round((p[i]!.x / S) * 100) / 100;
    r[i * 2 + 1] = Math.round((p[i]!.y / S) * 100) / 100;
  }
  return r;
}

/**
 * subject − swept with FillRule.Positive (both may be raw, self-overlapping offsets; clean paths
 * must have positive outers), split into connected pieces (PolyTree: each outer ring with its
 * direct holes; islands inside holes are pieces of their own). With `cleanSubject`, returns null
 * if less than MIN_CUT_AREA was removed (the subject's area is then its signed area).
 */
export function cutIntoPieces(subject: Paths64, swept: Paths64, cleanSubject = false): Piece[] | null {
  if (!subject.length) return null;
  const c = new Clipper64();
  c.addSubject(subject);
  c.addClip(swept);
  const tree = new PolyTree64();
  c.execute(ClipType.Difference, FillRule.Positive, tree);
  let before = Infinity;
  if (cleanSubject) {
    before = 0;
    for (const p of subject) before += Clipper.area(p);
  }
  const pieces: Piece[] = [];
  let after = 0;
  const eps = OUTLINE_SIMPLIFY * S;
  const minA = 0.05 * S * S;
  const walk = (node: PolyPath64) => {
    for (let i = 0; i < node.count; i++) {
      const outer = node.child(i);
      const op = outer.polygon!;
      const a = Math.abs(Clipper.area(op));
      after += a;
      const holes: PolyPath64[] = [];
      for (let j = 0; j < outer.count; j++) holes.push(outer.child(j));
      for (const hn of holes) after -= Math.abs(Clipper.area(hn.polygon!));
      if (a >= minA) {
        const rings: number[][] = [];
        let vertices = 0, area = a;
        for (const p of [op, ...holes.map((hn) => hn.polygon!)]) {
          const q = p.length > 4 ? Clipper.ramerDouglasPeucker(p, eps) : p;
          if (q.length < 3 || (p !== op && Math.abs(Clipper.area(q)) < minA)) continue;
          if (p !== op) area -= Math.abs(Clipper.area(p));
          rings.push(ringOut(q));
          vertices += q.length;
        }
        if (rings.length && rings[0]!.length >= 6) pieces.push({ rings, area: area / (S * S), vertices });
      }
      for (const hn of holes) walk(hn); // islands inside holes
    }
  };
  walk(tree);
  if (cleanSubject && before - after < MIN_CUT_AREA * S * S) return null;
  return pieces;
}

function ringsToPaths(rings: readonly (readonly number[])[]): Paths64 {
  return rings.map(toPath64).filter((p) => p.length >= 3);
}

function pathsToRings(paths: Paths64): number[][] {
  const out: number[][] = [];
  for (const p of Clipper.ramerDouglasPeuckerPaths(paths, FILL_CUT_SIMPLIFY * S)) {
    if (p.length < 3 || Math.abs(Clipper.area(p)) < S * S * 0.25) continue;
    out.push(ringOut(p));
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
  const plan: ErasePlan = {
    remove: [],
    add: [],
    update: new Map(),
    stats: { ms: 0, candidates: 0, strokesCut: 0, shapesCut: 0, inkshapesCut: 0, fillsCut: 0, textsDeleted: 0, piecesAdded: 0, outlineVertices: 0, pathPoints: 0 },
  };
  const finish = () => {
    plan.stats.ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    return plan;
  };
  const n0 = path.length >> 1;
  if (!n0 || !(r > 0)) return finish();
  const pth = n0 > 2 ? simplify(path.slice(0, n0 * 2), PATH_SIMPLIFY) : path.slice(0, n0 * 2);
  plan.stats.pathPoints = pth.length >> 1;
  let maxW = 0;
  for (const o of list) if ('width' in o && o.type !== 'inkshape' && o.width > maxW) maxW = o.width;
  const grid = new SegGrid(pth, Math.max(16, 2 * r + maxW));
  let reach = grow(grid.box, r + maxW / 2 + 1);
  let swept: Paths64 | null = null;
  const getSwept = () => (swept ??= sweptPolygon(pth, r));
  const emit = (pieces: Piece[], src: { color: string; width: number; z: number; author: string }) => {
    for (const pc of pieces) {
      plan.add.push({ id: newId(), type: 'inkshape', author: src.author, color: src.color, z: src.z, width: src.width, rings: pc.rings } as InkShapeObject);
      plan.stats.piecesAdded++;
      plan.stats.outlineVertices += pc.vertices;
    }
  };
  /** Replace a touched ink object by the pieces of (its outline − E). False if not really touched. */
  const hit = new Set<number>();
  const exact = new Set<number>();
  /**
   * Replace a touched ink object by the pieces of (its outline − E). `hit` holds (a superset of)
   * the eraser segments near it. The ink counts as touched only if its rendered centre-line comes
   * closer than r + w/2 − MIN_CUT_DEPTH to the path (a mere graze changes nothing).
   */
  const cutInk = (o: StrokeObject | ShapeObject): boolean => {
    const { line, closed } = inkCentreLine(o);
    exact.clear();
    if (!nearSegs(line, closed, grid, r + o.width / 2 - MIN_CUT_DEPTH, exact, true)) return false;
    const ol = rawOffset([closed ? [...line, line[0]!, line[1]!] : line], o.width / 2);
    const pieces = cutIntoPieces(ol, localSwept(grid, hit, r));
    if (!pieces) return false;
    plan.remove.push(o.id);
    emit(pieces, o);
    return true;
  };

  for (const o of list) {
    const b = bounds(o);
    if (!meets(b, reach)) continue;
    plan.stats.candidates++;
    switch (o.type) {
      case 'stroke': {
        // Eraser segments within r + w/2 of the rendered curve. The curve stays within half a
        // control segment of the control polygon, so testing the polygon with that margin finds
        // a superset (extra segments only add swept area that misses the ink); whether the ink is
        // really touched is decided by the area the cut removes.
        let maxSeg = 0;
        for (let i = 2; i + 1 < o.points.length; i += 2) maxSeg = Math.max(maxSeg, Math.hypot(o.points[i]! - o.points[i - 2]!, o.points[i + 1]! - o.points[i - 1]!));
        hit.clear();
        if (!nearSegs(o.points, false, grid, r + o.width / 2 + 0.1 + (o.points.length > 4 ? maxSeg / 2 : 0), hit)) break;
        if (cutInk(o)) plan.stats.strokesCut++;
        break;
      }
      case 'line':
      case 'rect':
      case 'ellipse': {
        const sh = o as ShapeObject;
        const R = r + sh.width / 2 + 0.1;
        const closed = sh.type !== 'line';
        const centre = sh.type === 'line' ? [sh.x1, sh.y1, sh.x2, sh.y2] : sh.type === 'rect' ? rectPolygon(sh) : ellipsePolygon(sh);
        hit.clear();
        const touched = nearSegs(centre, closed, grid, R, hit) && cutInk(sh);
        const filled = sh.type !== 'line' && !!sh.fill;
        const interior = filled ? cutRings([centre], getSwept()) : null;
        if (!touched && !interior) break;
        plan.stats.shapesCut++;
        if (!touched) plan.update.set(sh.id, { fill: '' } as Partial<InkObject>);
        if (filled) {
          // E1 behaviour: the interior (centre-line geometry, as rendered) becomes a fill object.
          const rings = interior ?? [centre.map((v) => Math.round(v * 100) / 100)];
          if (rings.length) {
            plan.add.push({ id: newId(), type: 'fill', author: sh.author, color: sh.fill!, z: sh.z, rings } as FillObject);
            plan.stats.piecesAdded++;
          }
        }
        break;
      }
      case 'inkshape': {
        // Touched when an eraser segment comes within r of a ring edge, or the path lies inside.
        hit.clear();
        let touched = false;
        for (const ring of o.rings) if (nearSegs(ring, true, grid, r + 0.05, hit)) touched = true;
        // Eraser segments inside the shape (not near its edges) also remove ink.
        if (stamp.length < grid.segs.length) stamp = new Int32Array(grid.segs.length * 2);
        for (const k of grid.query(b.x, b.y, b.x + b.w, b.y + b.h, scratch, stamp, ++stampTag)) {
          const sg = grid.segs[k]!;
          if (!hit.has(k) && pointInRings(o.rings, sg.ax, sg.ay)) {
            hit.add(k);
            touched = true;
          }
        }
        if (!touched) break;
        const pieces = cutIntoPieces(Clipper.union(ringsToPaths(o.rings), FillRule.EvenOdd), localSwept(grid, hit, r), true);
        if (!pieces) break;
        plan.stats.inkshapesCut++;
        if (!pieces.length) {
          plan.remove.push(o.id);
          break;
        }
        // The largest piece keeps the id (a concurrent recolour/move merges), the rest are new.
        let big = 0;
        pieces.forEach((p, i) => p.area > pieces[big]!.area && (big = i));
        const [keep] = pieces.splice(big, 1);
        plan.update.set(o.id, { rings: keep!.rings } as Partial<InkObject>);
        plan.stats.outlineVertices += keep!.vertices;
        emit(pieces, o);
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
