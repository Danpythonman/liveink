/**
 * Paint-bucket region finding by pure polygon geometry (variant F3). DOM-free; runs in a
 * Web Worker in the browser and directly in Node tests.
 *
 * Pipeline for a tap at (x, y):
 *   1. Every boundary object (stroke, line, rect, ellipse) is turned into its ink outline:
 *      the flattened centre-line offset by width/2 + GAP_EPS with round caps and joins
 *      (Clipper2 `ClipperOffset`). Outlines are cached per object.
 *   2. A square window around the tap (clamped to the page) is computed as
 *      `free = window − ink` (one Clipper2 Difference, NonZero, PolyTree output), using only
 *      the outlines whose bounding box meets the window.
 *   3. The free component containing the tap is located in the PolyTree. If it touches an
 *      artificial window edge (one that is not a page edge) the window grows ×2.5 and step 2
 *      is repeated; otherwise the component is exact. Most enclosed regions finish in the first
 *      small window, so their cost does not depend on the size of the drawing.
 *   4. Holes that are pure ink (no free area inside them) are dropped: they are entirely under
 *      ink anyway, and dropping them keeps background fills small. Holes that enclose other
 *      free areas (an enclosed loop, the inner disc of a ring) are kept.
 *   5. "Tuck": for each stroke width w among the bounding objects the region is grown by
 *      tuck(w) = 0.6·w + GAP_EPS and intersected with the outlines of that width, so the fill
 *      reaches past the centre-line of every bounding stroke but never past its far edge.
 *      This removes the anti-aliasing halo at any zoom / DPR.
 *   6. The union is simplified (RDP) and returned as rings in logical units (even-odd).
 */
import {
  Clipper,
  Clipper64,
  ClipperOffset,
  ClipType,
  EndType,
  FillRule,
  JoinType,
  PointInPolygonResult,
  type Path64,
  type Paths64,
  type Point64,
} from '@countertype/clipper2-ts';
import type { InkObject, Rect } from './types.js';

/** Clipper integer units per logical unit (coordinates are snapped to 1/8 unit). */
export const FILL_SCALE = 8;
/**
 * Outlines are inflated by this much beyond width/2 (logical units). It absorbs the approximation
 * error below (so the outline always contains the rendered ink) and seals gaps narrower than
 * about 2·GAP_EPS = 0.7 units, which are sub-pixel at normal zoom.
 */
export const GAP_EPS = 0.35;
/** Max deviation of flattened curves (quadratic stroke segments, ellipses) from the true curve. */
export const CURVE_TOL = 0.08;
/** RDP tolerance applied to a stroke's flattened centre-line before offsetting. */
export const CENTER_SIMPLIFY = 0.12;
/** Arc tolerance of round caps in the offsetter (logical units). */
export const ARC_TOL = 0.05;
/** Miter limit (× offset) for joins of open paths: miter joins need ~30 % fewer vertices than round. */
export const MITER_LIMIT = 2;
/** RDP tolerance applied to the stored region (logical units). */
export const SIMPLIFY_EPS = 0.15;
/** Half-size of the first search window (logical units); grows ×WINDOW_GROWTH. */
export const WINDOW_START = 160;
export const WINDOW_GROWTH = 2.5;
/**
 * Tile size (logical units) of the merged-ink cache: for each tile the union of the outlines
 * touching it is cached (clipped to the tile) and rebuilt only when an object in it changes.
 * Overlapping strokes (hatching, dense scribbles) then cost the boolean step once, not per fill.
 */
export const TILE = 200;

/** How far the fill extends from the free region into a bounding stroke of width w. */
export const tuck = (w: number) => 0.6 * w + GAP_EPS;
/**
 * SPEC §16: a new fill bounded by another fill (no ink between them) overlaps it by this much
 * (logical units), so no anti-aliasing seam shows between the two colours.
 */
export const WALL_OVERLAP = 0.75;

/** The fill under the tap (SPEC §16): it is not a wall, and the region is computed inside it. */
export interface FillTarget {
  id: string;
  z: number;
}

/** An existing fill object used as a wall (SPEC §16). */
interface FillWall {
  id: string;
  z: number;
  paths: Paths64;
  l: number;
  t: number;
  r: number;
  b: number;
}

/** Is fill wall `w` painted above the target (z, ties by id)? */
const above = (w: { id: string; z: number }, t: FillTarget) => w.z > t.z || (w.z === t.z && w.id > t.id);

function fillWall(o: InkObject): FillWall | null {
  if (o.type !== 'fill') return null;
  const paths = Clipper.union(o.rings.map(toPath).filter((p) => p.length >= 3), FillRule.EvenOdd);
  if (!paths.length) return null;
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (const p of paths)
    for (const pt of p) {
      if (pt.x < l) l = pt.x;
      if (pt.x > r) r = pt.x;
      if (pt.y < t) t = pt.y;
      if (pt.y > b) b = pt.y;
    }
  return { id: o.id, z: o.z, paths, l, t, r, b };
}

export const FILL_PARAMS = {
  scale: FILL_SCALE,
  gapEps: GAP_EPS,
  curveTol: CURVE_TOL,
  centerSimplify: CENTER_SIMPLIFY,
  joins: 'miter (limit 2) for strokes/lines, round for rects; round caps',
  arcTol: ARC_TOL,
  simplify: SIMPLIFY_EPS,
  windowStart: WINDOW_START,
  windowGrowth: WINDOW_GROWTH,
  tile: TILE,
  tuck: '0.6·w + gapEps',
  fillRule: 'evenodd',
} as const;

export interface FillResult {
  /** Tap is on ink (or outside the page): no region. */
  onInk: boolean;
  /** Fill rings in logical units, flat [x0,y0,x1,y1,…], even-odd fill rule. */
  rings: number[][];
  /** Area of the stored (tucked) fill, logical units². */
  area: number;
  /** Area of the free component before tucking and before dropping ink-only holes. */
  rawArea: number;
  /** Number of holes of the free component (any ink inside it), before dropping. */
  holes: number;
  /** Holes kept in the fill (they enclose other free areas). */
  keptHoles: number;
  /** The region reaches the page edge. */
  touchedEdge: boolean;
  /**
   * SPEC §16: when the tap was on an existing fill object (`target`), the area of that fill that
   * is still visible (its rings minus newer fills on top), logical units². Otherwise undefined.
   */
  targetArea?: number;
  vertices: number;
  stats: {
    ms: number;
    outlineMs: number;
    clipMs: number;
    tuckMs: number;
    windows: number;
    /** Final window half-size (logical units, Infinity = whole page). */
    window: number;
    objectsConsidered: number;
    outlinesBuilt: number;
    inputVertices: number;
    /** Tiles of the final window served from the merged-ink cache / needing raw outlines. */
    tilesCached: number;
    tilesRaw: number;
  };
}

interface Outline {
  paths: Paths64;
  /** Bounds in Clipper units. */
  l: number;
  t: number;
  r: number;
  b: number;
  width: number;
  vertices: number;
}

const S = FILL_SCALE;
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

// --------------------------------------------------------------- outlines

/** Flattened centre-line of a stroke: same midpoint-quadratic construction as render.strokePath. */
export function flattenStroke(p: readonly number[], tol: number = CURVE_TOL, maxK = 16): number[] {
  const n = p.length - (p.length % 2);
  if (n <= 4) return p.slice(0, n);
  const out: number[] = [p[0]!, p[1]!];
  let cx = p[0]!, cy = p[1]!;
  for (let i = 2; i < n - 2; i += 2) {
    const qx = p[i]!, qy = p[i + 1]!;
    const ex = (p[i]! + p[i + 2]!) / 2, ey = (p[i + 1]! + p[i + 3]!) / 2;
    const dev = Math.hypot(cx - 2 * qx + ex, cy - 2 * qy + ey) / 4;
    const k = dev <= tol ? 1 : Math.min(maxK, Math.ceil(Math.sqrt(dev / tol)));
    for (let j = 1; j <= k; j++) {
      const t = j / k, u = 1 - t;
      out.push(u * u * cx + 2 * u * t * qx + t * t * ex, u * u * cy + 2 * u * t * qy + t * t * ey);
    }
    cx = ex;
    cy = ey;
  }
  out.push(p[n - 2]!, p[n - 1]!);
  return out;
}

function toPath(flat: readonly number[]): Path64 {
  const path: Path64 = [];
  let px = NaN, py = NaN;
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const x = Math.round(flat[i]! * S), y = Math.round(flat[i + 1]! * S);
    if (x === px && y === py) continue;
    path.push({ x, y });
    px = x;
    py = y;
  }
  return path;
}

function ellipseFlat(cx: number, cy: number, rx: number, ry: number): number[] {
  const r = Math.max(rx, ry, 0.01);
  const step = r <= CURVE_TOL ? Math.PI / 4 : 2 * Math.acos(Math.max(-1, 1 - CURVE_TOL / r));
  const n = Math.max(16, Math.min(512, Math.ceil((Math.PI * 2) / step)));
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
  }
  return out;
}

function circlePath(cx: number, cy: number, r: number): Path64 {
  return toPath(ellipseFlat(cx, cy, r, r));
}

/** Ink outline of one object (null for objects that are not fill boundaries: text, fills). */
export function buildOutline(o: InkObject): Outline | null {
  if (o.type === 'text' || o.type === 'fill') return null;
  const w = o.width;
  const delta = (w / 2 + GAP_EPS) * S;
  const co = new ClipperOffset(MITER_LIMIT, ARC_TOL * S);
  let paths: Paths64;
  if (o.type === 'inkshape') {
    // E3: the rings ARE the ink. Normalise orientation (union, even-odd) and grow by GAP_EPS
    // like every other outline.
    const rings = Clipper.union(o.rings.map(toPath).filter((p) => p.length >= 3), FillRule.EvenOdd);
    paths = rings.length ? Clipper.inflatePaths(rings, GAP_EPS * S, JoinType.Round, EndType.Polygon, 2, ARC_TOL * S) : [];
  } else if (o.type === 'stroke') {
    let path = toPath(flattenStroke(o.points));
    // A stroke that ends exactly where it started is a closed ring. Detect that before RDP: this
    // Clipper port's RDP drops the last point of such a path, which opened a gap in the loop (a
    // fill inside it flooded the page). It is offset as a closed ring below.
    const a = path[0], z = path[path.length - 1];
    const closed = path.length > 3 && a!.x === z!.x && a!.y === z!.y;
    if (closed) path = path.slice(0, -1);
    if (path.length > 2) path = Clipper.ramerDouglasPeucker(path, CENTER_SIMPLIFY * S);
    if (path.length < 2) {
      paths = [circlePath(o.points[0]!, o.points[1]!, w / 2 + GAP_EPS)];
    } else {
      co.addPath(path, JoinType.Miter, closed ? EndType.Joined : EndType.Round);
      paths = [];
      co.execute(delta, paths);
    }
  } else if (o.type === 'line') {
    const path = toPath([o.x1, o.y1, o.x2, o.y2]);
    if (path.length < 2) paths = [circlePath(o.x1, o.y1, w / 2 + GAP_EPS)];
    else {
      co.addPath(path, JoinType.Round, EndType.Round);
      paths = [];
      co.execute(delta, paths);
    }
  } else {
    const x0 = Math.min(o.x1, o.x2), x1 = Math.max(o.x1, o.x2), y0 = Math.min(o.y1, o.y2), y1 = Math.max(o.y1, o.y2);
    const flat = o.type === 'rect' ? [x0, y0, x1, y0, x1, y1, x0, y1] : ellipseFlat((x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2);
    co.addPath(toPath(flat), o.type === 'rect' ? JoinType.Round : JoinType.Miter, EndType.Joined);
    paths = [];
    co.execute(delta, paths);
  }
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity, vertices = 0;
  for (const p of paths) {
    vertices += p.length;
    for (const pt of p) {
      if (pt.x < l) l = pt.x;
      if (pt.x > r) r = pt.x;
      if (pt.y < t) t = pt.y;
      if (pt.y > b) b = pt.y;
    }
  }
  if (!paths.length) return null;
  return { paths, l, t, r, b, width: w, vertices };
}

// --------------------------------------------------------------- helpers

interface Ring {
  p: Path64;
  /** |area| */
  a: number;
  l: number;
  t: number;
  r: number;
  b: number;
}

function ringOf(p: Path64, a: number): Ring {
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (const v of p) {
    if (v.x < l) l = v.x;
    if (v.x > r) r = v.x;
    if (v.y < t) t = v.y;
    if (v.y > b) b = v.y;
  }
  return { p, a: Math.abs(a), l, t, r, b };
}

const boxIn = (i: Ring, o: Ring) => i.l >= o.l && i.r <= o.r && i.t >= o.t && i.b <= o.b;

/** Is ring `i` inside ring `o`? (Rings of one Clipper result never cross; they may touch.) */
function ringIn(i: Ring, o: Ring): boolean {
  if (i.a >= o.a || !boxIn(i, o)) return false;
  for (const v of i.p) {
    const r = Clipper.pointInPolygon(v, o.p);
    if (r !== PointInPolygonResult.IsOn) return r === PointInPolygonResult.IsInside;
  }
  return true;
}

/** Uniform grid over ring bounding boxes (cell = one cache tile). */
class RingGrid {
  private cells = new Map<number, Ring[]>();
  constructor(rings: Ring[]) {
    for (const r of rings)
      this.each(r, (k) => {
        let c = this.cells.get(k);
        if (!c) this.cells.set(k, (c = []));
        c.push(r);
      });
  }
  private each(r: { l: number; t: number; r: number; b: number }, fn: (k: number) => void) {
    const x0 = Math.max(0, Math.floor(r.l / TS)), x1 = Math.max(0, Math.floor(r.r / TS)), y0 = Math.max(0, Math.floor(r.t / TS)), y1 = Math.max(0, Math.floor(r.b / TS));
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) fn(tileKey(x, y));
  }
  /** Rings whose box meets `q`'s box (deduplicated). */
  query(q: { l: number; t: number; r: number; b: number }): Ring[] {
    const out = new Set<Ring>();
    this.each(q, (k) => {
      for (const r of this.cells.get(k) ?? []) if (r.l <= q.r && q.l <= r.r && r.t <= q.b && q.t <= r.b) out.add(r);
    });
    return [...out];
  }
}

interface Component {
  outer: Ring;
  /** Direct holes of the component; `enclosing` = the hole contains other free areas. */
  holes: Array<{ ring: Ring; enclosing: boolean }>;
}

/**
 * Locate the free component containing `pt` in the flat output of `window − ink`.
 * (Clipper2's PolyTree does the same, but its hole assignment is quadratic in this port: with
 * ~3000 holes it cost +0.5 s, so the nesting is reconstructed here with a grid.)
 */
function findComponent(paths: Paths64, pt: Point64): Component | null {
  let maxA = 0, sign = 1;
  const signed: number[] = paths.map((p) => {
    const a = Clipper.area(p);
    if (Math.abs(a) > maxA) {
      maxA = Math.abs(a);
      sign = Math.sign(a);
    }
    return a;
  });
  // The largest ring is always an outer ring: its orientation tells outers from holes.
  const outers: Ring[] = [], holes: Ring[] = [];
  paths.forEach((p, i) => {
    if (!signed[i]) return;
    (Math.sign(signed[i]!) === sign ? outers : holes).push(ringOf(p, signed[i]!));
  });
  const ptIn = (r: Ring, strict: boolean) => {
    if (pt.x < r.l || pt.x > r.r || pt.y < r.t || pt.y > r.b) return false;
    const res = Clipper.pointInPolygon(pt, r.p);
    return strict ? res === PointInPolygonResult.IsInside : res !== PointInPolygonResult.IsOutside;
  };
  let O: Ring | null = null;
  for (const o of outers) if ((!O || o.a < O.a) && ptIn(o, false)) O = o;
  if (!O) return null;
  for (const h of holes) if (h.a < O.a && ptIn(h, true)) return null; // inside ink nested in O
  const outer = O;
  const inner = outers.filter((o) => o !== outer && ringIn(o, outer));
  const grid = new RingGrid(inner);
  const comp: Component = { outer, holes: [] };
  for (const h of holes) {
    if (!ringIn(h, outer)) continue;
    const near = grid.query(h);
    if (near.some((i) => ringIn(h, i))) continue; // its parent is an island inside O
    comp.holes.push({ ring: h, enclosing: near.some((i) => ringIn(i, h)) });
  }
  return comp;
}

/** Signed-area sum of flat rings (even-odd regions from Clipper have consistent orientation). */
export function ringsArea(rings: readonly (readonly number[])[]): number {
  let a = 0;
  for (const r of rings) {
    let s = 0;
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) s += (r[j]! + r[i]!) * (r[j + 1]! - r[i + 1]!);
    a += s / 2;
  }
  return Math.abs(a);
}

// --------------------------------------------------------------- engine

/**
 * Keeps the boundary objects of a document plus a per-object outline cache.
 * Feed it with upsert()/remove() as the document changes, then call compute().
 */
/** Cheap bounds of an object's outline in Clipper units (before building the outline). */
function roughBounds(o: InkObject): [number, number, number, number] | null {
  if (o.type === 'text' || o.type === 'fill') return null;
  if (o.type === 'inkshape') {
    const rb = ringsBounds(o.rings);
    const m = GAP_EPS + 1;
    return [(rb.x - m) * S, (rb.y - m) * S, (rb.x + rb.w + m) * S, (rb.y + rb.h + m) * S];
  }
  const m = o.width / 2 + GAP_EPS + 1;
  let l: number, t: number, r: number, b: number;
  if (o.type === 'stroke') {
    l = t = Infinity;
    r = b = -Infinity;
    const p = o.points;
    for (let i = 0; i + 1 < p.length; i += 2) {
      const x = p[i]!, y = p[i + 1]!;
      if (x < l) l = x;
      if (x > r) r = x;
      if (y < t) t = y;
      if (y > b) b = y;
    }
  } else {
    l = Math.min(o.x1, o.x2);
    r = Math.max(o.x1, o.x2);
    t = Math.min(o.y1, o.y2);
    b = Math.max(o.y1, o.y2);
  }
  return [(l - m) * S, (t - m) * S, (r + m) * S, (b + m) * S];
}

const TS = TILE * S;
const tileKey = (tx: number, ty: number) => tx * 65536 + ty;

export class FillEngine {
  private objs = new Map<string, InkObject>();
  private boxes = new Map<string, [number, number, number, number]>();
  private outlines = new Map<string, Outline | null>();
  /** tile → ids of objects whose bounds touch it */
  private tileObjs = new Map<number, Set<string>>();
  private objTiles = new Map<string, number[]>();
  /** tile → merged outlines (present = up to date) */
  private tileUnion = new Map<number, { paths: Paths64; vertices: number }>();
  /** SPEC §16: fill objects, used as walls (not tiled: which fills are walls depends on the tap). */
  private fills = new Map<string, InkObject>();
  private fillWalls = new Map<string, FillWall | null>();
  /** Use the merged-ink tile cache (benchmarks switch it off to compare). */
  useTiles = true;

  get size() {
    return this.objs.size;
  }

  clear() {
    this.fills.clear();
    this.fillWalls.clear();
    this.objs.clear();
    this.boxes.clear();
    this.outlines.clear();
    this.tileObjs.clear();
    this.objTiles.clear();
    this.tileUnion.clear();
  }

  private untile(id: string) {
    const ts = this.objTiles.get(id);
    if (!ts) return;
    for (const k of ts) {
      this.tileUnion.delete(k);
      const set = this.tileObjs.get(k);
      if (set) {
        set.delete(id);
        if (!set.size) this.tileObjs.delete(k);
      }
    }
    this.objTiles.delete(id);
  }

  private tile(id: string, b: [number, number, number, number]) {
    const keys: number[] = [];
    const tx0 = Math.max(0, Math.floor(b[0] / TS)), ty0 = Math.max(0, Math.floor(b[1] / TS));
    const tx1 = Math.max(0, Math.floor(b[2] / TS)), ty1 = Math.max(0, Math.floor(b[3] / TS));
    if ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 4096) return; // absurdly large object: raw only
    for (let tx = tx0; tx <= tx1; tx++)
      for (let ty = ty0; ty <= ty1; ty++) {
        const k = tileKey(tx, ty);
        keys.push(k);
        let set = this.tileObjs.get(k);
        if (!set) this.tileObjs.set(k, (set = new Set()));
        set.add(id);
        this.tileUnion.delete(k);
      }
    this.objTiles.set(id, keys);
  }

  private buildTile(k: number): void {
    const set = this.tileObjs.get(k);
    if (!set) return;
    const tx = Math.floor(k / 65536), ty = k % 65536;
    const paths: Paths64 = [];
    for (const id of set) {
      const ol = this.outline(id, { n: 0 });
      if (ol) for (const p of ol.paths) paths.push(p);
    }
    // (Clipper.rectClip is not used: in this port it can return overlapping pieces.)
    const x0 = tx * TS, y0 = ty * TS, x1 = x0 + TS, y1 = y0 + TS;
    const merged = Clipper.intersect(paths, [[{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }]], FillRule.NonZero);
    let vertices = 0;
    for (const p of merged) vertices += p.length;
    this.tileUnion.set(k, { paths: merged, vertices });
  }

  setAll(list: readonly InkObject[]) {
    this.clear();
    for (const o of list) this.upsert(o);
  }

  upsert(o: InkObject) {
    if (o.type === 'fill') {
      if (this.fills.get(o.id) === o) return;
      this.remove(o.id);
      this.fills.set(o.id, o);
      return;
    }
    if (o.type === 'text') {
      this.remove(o.id);
      return;
    }
    const prev = this.objs.get(o.id);
    if (prev === o) return;
    const box = roughBounds(o);
    if (!box || !box.every(Number.isFinite)) {
      this.remove(o.id);
      return;
    }
    this.untile(o.id);
    this.objs.set(o.id, o);
    this.boxes.set(o.id, box);
    this.outlines.delete(o.id);
    this.tile(o.id, box);
  }

  remove(id: string) {
    this.fills.delete(id);
    this.fillWalls.delete(id);
    this.untile(id);
    this.objs.delete(id);
    this.boxes.delete(id);
    this.outlines.delete(id);
  }

  /**
   * Idle pre-warming: build missing outlines, then missing merged tiles, for up to `budgetMs`.
   * Returns true when everything is built.
   */
  warm(budgetMs = 8): boolean {
    const t0 = now();
    for (const [id, o] of this.objs) {
      if (this.outlines.has(id)) continue;
      this.outlines.set(id, buildOutline(o));
      if (now() - t0 > budgetMs) return false;
    }
    if (!this.useTiles) return true;
    for (const k of this.tileObjs.keys()) {
      if (this.tileUnion.has(k)) continue;
      this.buildTile(k);
      if (now() - t0 > budgetMs) return false;
    }
    return true;
  }

  private wall(id: string): FillWall | null {
    let w = this.fillWalls.get(id);
    if (w === undefined) {
      w = fillWall(this.fills.get(id)!);
      this.fillWalls.set(id, w);
    }
    return w;
  }

  private outline(id: string, built: { n: number }): Outline | null {
    let ol = this.outlines.get(id);
    if (ol === undefined) {
      ol = buildOutline(this.objs.get(id)!);
      this.outlines.set(id, ol);
      built.n++;
    }
    return ol;
  }

  /**
   * Region at (x, y). Walls are the ink plus every fill object (SPEC §16), except: when `target`
   * (the topmost fill-layer object under the tap) is given, the target itself and the fills
   * below it are not walls, and if the target is a fill object the region is confined to it.
   */
  compute(x: number, y: number, pageW: number, pageH: number, target: FillTarget | null = null): FillResult {
    const t0 = now();
    const empty = (onInk: boolean): FillResult => ({
      onInk,
      rings: [],
      area: 0,
      rawArea: 0,
      holes: 0,
      keptHoles: 0,
      touchedEdge: false,
      vertices: 0,
      stats: { ms: now() - t0, outlineMs: 0, clipMs: 0, tuckMs: 0, windows: 0, window: 0, objectsConsidered: 0, outlinesBuilt: 0, inputVertices: 0, tilesCached: 0, tilesRaw: 0 },
    });
    if (!(x >= 0 && y >= 0 && x <= pageW && y <= pageH)) return empty(true);
    const PW = Math.round(pageW * S), PH = Math.round(pageH * S);
    const pt = { x: Math.round(x * S), y: Math.round(y * S) };
    const built = { n: 0 };
    let outlineMs = 0, clipMs = 0, windows = 0, half = WINDOW_START, considered = 0, inputVertices = 0, tilesCached = 0, tilesRaw = 0;
    let comp: Component | null = null;
    let used: Outline[] = [];
    let winHalf = half;
    const tf = target && this.fills.has(target.id) ? this.wall(target.id) : null;
    const walls: FillWall[] = [];
    for (const id of this.fills.keys()) {
      if (target && id === target.id) continue;
      const w = this.wall(id);
      if (!w) continue;
      if (target && !above(w, target)) continue;
      walls.push(w);
    }
    let wallsUsed: FillWall[] = [];
    for (;;) {
      windows++;
      const hs = half * S;
      const L = Math.max(0, pt.x - hs), T = Math.max(0, pt.y - hs), R = Math.min(PW, pt.x + hs), B = Math.min(PH, pt.y + hs);
      const full = L === 0 && T === 0 && R === PW && B === PH;
      const ta = now();
      used = [];
      inputVertices = 0;
      tilesCached = tilesRaw = 0;
      const clip: Paths64 = [];
      // Tiles of the window with an up-to-date merged-ink cache contribute their merged paths;
      // objects in the other tiles contribute their raw outlines (NonZero handles the overlap).
      const raw = new Set<string>();
      if (this.useTiles) {
        const tx0 = Math.floor(L / TS), ty0 = Math.floor(T / TS), tx1 = Math.floor((R - 1) / TS), ty1 = Math.floor((B - 1) / TS);
        for (let tx = tx0; tx <= tx1; tx++)
          for (let ty = ty0; ty <= ty1; ty++) {
            const k = tileKey(tx, ty);
            const set = this.tileObjs.get(k);
            if (!set) continue;
            const u = this.tileUnion.get(k);
            if (u) {
              tilesCached++;
              for (const p of u.paths) clip.push(p);
              inputVertices += u.vertices;
            } else {
              tilesRaw++;
              for (const id of set) raw.add(id);
            }
          }
      }
      for (const [id, bx] of this.boxes) {
        if (bx[2] < L || bx[0] > R || bx[3] < T || bx[1] > B) continue;
        const ol = this.outline(id, built);
        if (!ol || ol.r < L || ol.l > R || ol.b < T || ol.t > B) continue;
        used.push(ol);
        if (this.useTiles && !raw.has(id) && this.objTiles.has(id)) continue;
        for (const p of ol.paths) clip.push(p);
        inputVertices += ol.vertices;
      }
      wallsUsed = [];
      for (const w of walls) {
        if (w.r < L || w.l > R || w.b < T || w.t > B) continue;
        wallsUsed.push(w);
        for (const p of w.paths) clip.push(p);
      }
      considered = used.length + wallsUsed.length;
      const tb = now();
      outlineMs += tb - ta;
      const c = new Clipper64();
      const win: Paths64 = [[{ x: L, y: T }, { x: R, y: T }, { x: R, y: B }, { x: L, y: B }]];
      c.addSubject(tf ? Clipper.intersect(win, tf.paths, FillRule.NonZero) : win);
      c.addClip(clip);
      const free: Paths64 = [];
      c.execute(ClipType.Difference, FillRule.NonZero, free);
      comp = findComponent(free, pt);
      clipMs += now() - tb;
      winHalf = full ? Infinity : half;
      if (!comp) break; // on ink
      if (full) break;
      // Does the component touch a window edge that is not a page edge?
      let open = false;
      for (const v of comp.outer.p) {
        if ((v.x === L && L > 0) || (v.x === R && R < PW) || (v.y === T && T > 0) || (v.y === B && B < PH)) {
          open = true;
          break;
        }
      }
      if (!open) break;
      half *= WINDOW_GROWTH;
      // If the next window would cover most of the page anyway, go straight to the whole page.
      const nw = Math.min(PW, pt.x + half * S) - Math.max(0, pt.x - half * S), nh = Math.min(PH, pt.y + half * S) - Math.max(0, pt.y - half * S);
      if (nw * nh > 0.5 * PW * PH) half = Math.max(pageW, pageH);
    }
    if (!comp) {
      const r = empty(true);
      r.stats = { ...r.stats, outlineMs, clipMs, windows, window: winHalf, objectsConsidered: considered, outlinesBuilt: built.n, inputVertices, tilesCached, tilesRaw };
      return r;
    }

    const outer = comp.outer.p;
    let touchedEdge = false;
    for (const v of outer)
      if (v.x === 0 || v.y === 0 || v.x === PW || v.y === PH) {
        touchedEdge = true;
        break;
      }
    const region: Paths64 = [outer];
    let rawArea = comp.outer.a;
    // SPEC §16: a hole made by another fill is kept (this fill is newer and would paint over it).
    const byWall = (h: Ring) => wallsUsed.some((w) => !(w.r < h.l || w.l > h.r || w.b < h.t || w.t > h.b));
    for (const h of comp.holes) {
      rawArea -= h.ring.a;
      if (h.enclosing || byWall(h.ring)) region.push(h.ring.p);
    }
    const holes = comp.holes.length;

    // ---- tuck under the bounding ink, per stroke width. Only ink near the boundary of the
    // region matters (dropped ink-only holes are covered already): chunk the boundary rings and
    // keep the outlines whose box meets a chunk's box.
    const tt = now();
    let maxD = 0;
    for (const ol of used) maxD = Math.max(maxD, tuck(ol.width) * S);
    // Boxes of the boundary edges (long edges, e.g. along the page, split into ≤ half-tile pieces).
    const chunks: Ring[] = [];
    const step = TS / 2;
    for (const ring of region)
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
        const n = Math.max(1, Math.ceil(Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y)) / step));
        for (let k = 0; k < n; k++) {
          const x0 = a.x + ((b.x - a.x) * k) / n, y0 = a.y + ((b.y - a.y) * k) / n, x1 = a.x + ((b.x - a.x) * (k + 1)) / n, y1 = a.y + ((b.y - a.y) * (k + 1)) / n;
          chunks.push({ p: [], a: 0, l: Math.min(x0, x1) - maxD, t: Math.min(y0, y1) - maxD, r: Math.max(x0, x1) + maxD, b: Math.max(y0, y1) + maxD });
        }
      }
    const chunkGrid = new RingGrid(chunks);
    const groups = new Map<number, Paths64>();
    for (const ol of used) {
      if (!chunkGrid.query(ol).length) continue;
      let g = groups.get(ol.width);
      if (!g) groups.set(ol.width, (g = []));
      for (const p of ol.paths) g.push(p);
    }
    // The tuck pieces start exactly at the region boundary; vertex rounding where outlines
    // intersect can leave hairline slits between them. Overlapping the region 2 Clipper units
    // (0.25 logical) into the ink closes those seams.
    const extra = groups.size > 0 || wallsUsed.length > 0;
    const pieces: Paths64 = extra ? Clipper.inflatePaths(region, 2, JoinType.Miter, EndType.Polygon, 2) : [...region];
    if (wallsUsed.length) {
      // SPEC §16: overlap neighbouring fills slightly (this fill paints above them).
      const wp: Paths64 = [];
      for (const w of wallsUsed) for (const p of w.paths) wp.push(p);
      const grown = Clipper.inflatePaths(region, WALL_OVERLAP * S, JoinType.Round, EndType.Polygon, 2, ARC_TOL * S);
      for (const p of Clipper.intersect(grown, wp, FillRule.NonZero)) pieces.push(p);
    }
    for (const [w, paths] of groups) {
      const grown = Clipper.inflatePaths(region, tuck(w) * S, JoinType.Round, EndType.Polygon, 2, ARC_TOL * S);
      const part = Clipper.intersect(grown, paths, FillRule.NonZero);
      for (const p of part) pieces.push(p);
    }
    let fill = extra ? Clipper.union(pieces, FillRule.NonZero) : region;
    // Keep the fill on the page.
    fill = Clipper.intersect(fill, [[{ x: 0, y: 0 }, { x: PW, y: 0 }, { x: PW, y: PH }, { x: 0, y: PH }]], FillRule.NonZero);
    fill = Clipper.ramerDouglasPeuckerPaths(fill, SIMPLIFY_EPS * S);
    const tuckMs = now() - tt;

    const rings: number[][] = [];
    let vertices = 0;
    for (const p of fill) {
      // Drop degenerate slivers (< 1 unit²): artefacts, and always under ink.
      if (p.length < 3 || Math.abs(Clipper.area(p)) < S * S) continue;
      const r: number[] = new Array(p.length * 2);
      for (let i = 0; i < p.length; i++) {
        r[i * 2] = Math.round((p[i]!.x / S) * 100) / 100;
        r[i * 2 + 1] = Math.round((p[i]!.y / S) * 100) / 100;
      }
      rings.push(r);
      vertices += p.length;
    }
    let targetArea: number | undefined;
    if (tf) {
      // Visible part of the target fill: its rings minus the fills painted above it.
      const up: Paths64 = [];
      for (const w of walls) if (!(w.r < tf.l || w.l > tf.r || w.b < tf.t || w.t > tf.b)) for (const p of w.paths) up.push(p);
      const vis = up.length ? Clipper.difference(tf.paths, up, FillRule.NonZero) : tf.paths;
      let a = 0;
      for (const p of vis) a += Clipper.area(p);
      targetArea = Math.abs(a) / (S * S);
    }
    return {
      onInk: false,
      targetArea,
      rings,
      area: ringsArea(rings),
      rawArea: rawArea / (S * S),
      holes,
      keptHoles: region.length - 1,
      touchedEdge,
      vertices,
      stats: { ms: now() - t0, outlineMs, clipMs, tuckMs, windows, window: winHalf, objectsConsidered: considered, outlinesBuilt: built.n, inputVertices, tilesCached, tilesRaw },
    };
  }
}

/** Point-in-region test for stored fill rings (even-odd). */
export function pointInRings(rings: readonly (readonly number[])[], x: number, y: number): boolean {
  let inside = false;
  for (const poly of rings) {
    for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
      const xi = poly[i]!, yi = poly[i + 1]!, xj = poly[j]!, yj = poly[j + 1]!;
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

export function ringsBounds(rings: readonly (readonly number[])[]): Rect {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const r of rings)
    for (let i = 0; i + 1 < r.length; i += 2) {
      const x = r[i]!, y = r[i + 1]!;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  if (x0 === Infinity) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Interior area of a rect/ellipse shape inside its outline (same GAP_EPS as the fill engine). */
export function shapeInnerArea(o: { type: string; width: number; x1: number; y1: number; x2: number; y2: number }): number {
  const inset = o.width / 2 + GAP_EPS;
  const w = Math.abs(o.x2 - o.x1) - 2 * inset, h = Math.abs(o.y2 - o.y1) - 2 * inset;
  if (w <= 0 || h <= 0) return 0;
  return o.type === 'ellipse' ? (Math.PI * w * h) / 4 : w * h;
}

/** Is (x,y) inside the interior of a rect/ellipse (inside the inner edge of its outline)? */
export function inShapeInterior(o: { type: string; width: number; x1: number; y1: number; x2: number; y2: number }, x: number, y: number): boolean {
  const inset = o.width / 2;
  const x0 = Math.min(o.x1, o.x2) + inset, x1 = Math.max(o.x1, o.x2) - inset, y0 = Math.min(o.y1, o.y2) + inset, y1 = Math.max(o.y1, o.y2) - inset;
  if (x1 <= x0 || y1 <= y0) return false;
  if (o.type === 'rect') return x > x0 && x < x1 && y > y0 && y < y1;
  if (o.type !== 'ellipse') return false;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = (x1 - x0) / 2, ry = (y1 - y0) / 2;
  return ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 < 1;
}
