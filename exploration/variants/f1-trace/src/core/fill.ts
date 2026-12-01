/**
 * Paint-bucket fill, variant F1: raster → vector trace. Pure TypeScript, DOM-free (runs in Node).
 *
 * Pipeline (all on one grid of `scale` cells per logical unit, default 2):
 *   1. Rasterize boundary ink (strokes as their rendered Bézier centre-line, line/rect/ellipse
 *      outlines) as capsules of radius max(width/2, 0.75 cell) into an `ink` mask. Each ink cell
 *      also records its distance to the nearest ink centre-line (`dc`, 1/8-cell steps).
 *      The minimum radius makes even width-1 lines 8-connected, so a 4-connected flood can't slip
 *      through diagonal pixel gaps. Text is NOT a boundary (fills pass under text).
 *      The ink raster is cached until the ink changes (fills don't invalidate it).
 *   2. Scanline flood fill (4-connected) from the tap cell; page edges bound the region.
 *   3. Halo removal ("tuck under ink"): grow the region into adjacent ink cells, at most
 *      `growUnits` deep, and only while moving strictly towards an ink centre-line (dc
 *      decreasing). So the fill reaches under the ink but never past the centre-line of a thin
 *      stroke into the neighbouring region.
 *   4. Trace the grown mask's contours (outer + holes) by crack-following with edge-midpoint
 *      vertices — i.e. binary marching squares; saddles are split (4-connectivity).
 *   5. Simplify each ring with closed Douglas–Peucker (`epsilon` logical units).
 *   6. Store as `rings` painted with the even-odd rule.
 */
import { simplify } from './geometry.js';
import { strokePath } from './render.js';
import type { InkObject } from './types.js';

export interface FillOptions {
  /** Grid cells per logical unit (default 2). Clamped so the grid stays ≤ maxCells. */
  scale?: number;
  /** Cap on grid cells (default 6.5M, i.e. 2 cells/unit for a 1600 × 1000 page). */
  maxCells?: number;
  /** How far (logical units) the fill may extend under ink (default 2). */
  growUnits?: number;
  /** Douglas–Peucker tolerance in logical units (default 0.5). */
  epsilon?: number;
}

export const FILL_DEFAULTS = { scale: 2, maxCells: 6_500_000, growUnits: 2, epsilon: 0.5 } as const;
/** Minimum rasterized ink radius in cells (keeps hairlines watertight on the grid). */
export const MIN_INK_RADIUS_CELLS = 0.75;

export interface FillStats {
  scale: number;
  gridW: number;
  gridH: number;
  epsilon: number;
  growUnits: number;
  rasterCached: boolean;
  rasterMs: number;
  floodMs: number;
  growMs: number;
  traceMs: number;
  totalMs: number;
  regionCells: number;
  rawVertices: number;
  vertices: number;
  rings: number;
}

export interface FillRegion {
  rings: number[][];
  touchesEdge: boolean;
  stats: FillStats;
}

interface Raster {
  w: number;
  h: number;
  s: number;
  ink: Uint8Array;
  /** Distance of an ink cell to the nearest ink centre-line, in 1/8 cells (254 = far plateau). */
  dc: Uint8Array;
  objs: readonly InkObject[];
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Objects that act as fill boundaries. */
export function isBoundary(o: InkObject): boolean {
  return o.type === 'stroke' || o.type === 'line' || o.type === 'rect' || o.type === 'ellipse';
}

/** Flattened centre-line polylines of an ink object, plus the half-width. */
export function inkPolylines(o: InkObject): { lines: number[][]; r: number } {
  switch (o.type) {
    case 'stroke': {
      const p = o.points;
      if (p.length === 2) return { lines: [[p[0]!, p[1]!]], r: o.width / 2 };
      const out: number[] = [];
      let cx = 0, cy = 0;
      strokePath(
        {
          moveTo: (x, y) => {
            out.push(x, y);
            cx = x;
            cy = y;
          },
          lineTo: (x, y) => {
            out.push(x, y);
            cx = x;
            cy = y;
          },
          quadraticCurveTo: (qx, qy, x, y) => {
            const len = Math.hypot(qx - cx, qy - cy) + Math.hypot(x - qx, y - qy);
            const n = Math.max(1, Math.min(32, Math.ceil(len / 3)));
            for (let i = 1; i <= n; i++) {
              const t = i / n, u = 1 - t;
              out.push(u * u * cx + 2 * u * t * qx + t * t * x, u * u * cy + 2 * u * t * qy + t * t * y);
            }
            cx = x;
            cy = y;
          },
        },
        p,
      );
      return { lines: [out], r: o.width / 2 };
    }
    case 'line':
      return { lines: [[o.x1, o.y1, o.x2, o.y2]], r: o.width / 2 };
    case 'rect': {
      const x0 = Math.min(o.x1, o.x2), x1 = Math.max(o.x1, o.x2), y0 = Math.min(o.y1, o.y2), y1 = Math.max(o.y1, o.y2);
      return { lines: [[x0, y0, x1, y0, x1, y1, x0, y1, x0, y0]], r: o.width / 2 };
    }
    case 'ellipse': {
      const cx = (o.x1 + o.x2) / 2, cy = (o.y1 + o.y2) / 2;
      const rx = Math.abs(o.x2 - o.x1) / 2, ry = Math.abs(o.y2 - o.y1) / 2;
      const per = Math.PI * (rx + ry);
      const n = Math.max(24, Math.min(1440, Math.ceil(per / 3)));
      const pts: number[] = [];
      for (let i = 0; i <= n; i++) {
        const a = (i / n) * Math.PI * 2;
        pts.push(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
      }
      return { lines: [pts], r: o.width / 2 };
    }
    default:
      return { lines: [], r: 0 };
  }
}

/** Stamp a capsule (segment a→b, radius R, all in cell units) into the raster. */
function stampSegment(ras: Raster, ax: number, ay: number, bx: number, by: number, R: number) {
  const { w, h, ink, dc } = ras;
  const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - R - 0.5));
  const x1 = Math.min(w - 1, Math.ceil(Math.max(ax, bx) + R - 0.5));
  const y0 = Math.max(0, Math.floor(Math.min(ay, by) - R - 0.5));
  const y1 = Math.min(h - 1, Math.ceil(Math.max(ay, by) + R - 0.5));
  if (x0 > x1 || y0 > y1) return;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const inv = len2 > 0 ? 1 / len2 : 0;
  const R2 = R * R;
  for (let y = y0; y <= y1; y++) {
    const py = y + 0.5;
    const row = y * w;
    for (let x = x0; x <= x1; x++) {
      const px = x + 0.5;
      let t = ((px - ax) * dx + (py - ay) * dy) * inv;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = ax + t * dx - px, ey = ay + t * dy - py;
      const d2 = ex * ex + ey * ey;
      if (d2 > R2) continue;
      const i = row + x;
      ink[i] = 1;
      const q = Math.min(254, Math.round(Math.sqrt(d2) * 8));
      if (q < dc[i]!) dc[i] = q;
    }
  }
}

function rasterize(objs: readonly InkObject[], pageW: number, pageH: number, s: number): Raster {
  const w = Math.max(1, Math.ceil(pageW * s)), h = Math.max(1, Math.ceil(pageH * s));
  const ras: Raster = { w, h, s, ink: new Uint8Array(w * h), dc: new Uint8Array(w * h).fill(255), objs };
  for (const o of objs) {
    if (!isBoundary(o)) continue;
    const { lines, r } = inkPolylines(o);
    const R = Math.max(r * s, MIN_INK_RADIUS_CELLS);
    for (const l of lines) {
      if (l.length === 2) {
        stampSegment(ras, l[0]! * s, l[1]! * s, l[0]! * s, l[1]! * s, R);
        continue;
      }
      for (let i = 0; i + 3 < l.length; i += 2) stampSegment(ras, l[i]! * s, l[i + 1]! * s, l[i + 2]! * s, l[i + 3]! * s, R);
    }
  }
  return ras;
}

/** Same boundary geometry? (Ignores colour / shape `fill` changes, which give objects new identities.) */
export function sameInkGeometry(a: readonly InkObject[], b: readonly InkObject[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    if (x === y) continue;
    if (x.id !== y.id || x.type !== y.type) return false;
    if (x.type === 'stroke' && y.type === 'stroke') {
      if (x.width !== y.width || x.points.length !== y.points.length) return false;
      for (let k = 0; k < x.points.length; k++) if (x.points[k] !== y.points[k]) return false;
    } else if ((x.type === 'line' || x.type === 'rect' || x.type === 'ellipse') && x.type === y.type) {
      if (x.width !== y.width || x.x1 !== y.x1 || x.y1 !== y.y1 || x.x2 !== y.x2 || x.y2 !== y.y2) return false;
    } else return false;
  }
  return true;
}

/** Signed area of a flat ring (shoelace). */
export function ringArea(r: readonly number[]): number {
  let a = 0;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) a += (r[j]! - r[i]!) * (r[j + 1]! + r[i + 1]!);
  return a / 2;
}

/** Douglas–Peucker for a closed ring (split at the vertex farthest from vertex 0). */
export function simplifyRing(r: number[], eps: number): number[] {
  const n = r.length / 2;
  if (n <= 4 || eps <= 0) return r.slice();
  let far = 0, fd = -1;
  for (let i = 1; i < n; i++) {
    const d = (r[i * 2]! - r[0]!) ** 2 + (r[i * 2 + 1]! - r[1]!) ** 2;
    if (d > fd) {
      fd = d;
      far = i;
    }
  }
  const a = simplify(r.slice(0, far * 2 + 2), eps);
  const b = simplify([...r.slice(far * 2), r[0]!, r[1]!], eps);
  const out = a.concat(b.slice(2, b.length - 2));
  return out.length >= 6 ? out : r.slice();
}

/**
 * Stateful fill engine: caches the ink raster between fills (fills never change the ink, so
 * consecutive fills on the same drawing skip rasterization).
 */
export class FillEngine {
  opts: Required<FillOptions>;
  private cache: (Raster & { pageW: number; pageH: number }) | null = null;
  private regionBuf: Uint8Array | null = null;
  private out1: Uint8Array | null = null;
  private out2: Uint8Array | null = null;

  constructor(opts: FillOptions = {}) {
    this.opts = { ...FILL_DEFAULTS, ...opts };
  }

  /** Effective grid scale for a page (cells per logical unit). */
  scaleFor(pageW: number, pageH: number): number {
    const { scale, maxCells } = this.opts;
    return Math.min(scale, Math.sqrt(maxCells / Math.max(1, pageW * pageH)));
  }

  private raster(objs: readonly InkObject[], pageW: number, pageH: number): { ras: Raster; cached: boolean } {
    const ink = objs.filter(isBoundary);
    const s = this.scaleFor(pageW, pageH);
    const c = this.cache;
    if (c && c.pageW === pageW && c.pageH === pageH && c.s === s && sameInkGeometry(c.objs, ink)) {
      return { ras: c, cached: true };
    }
    const ras = rasterize(ink, pageW, pageH, s);
    this.cache = { ...ras, pageW, pageH };
    return { ras, cached: false };
  }

  invalidate() {
    this.cache = null;
  }

  /**
   * Compute the fill region containing (x, y). `objects` is the whole document (non-boundary
   * objects are ignored). Returns null if the point is outside the page or on ink.
   */
  compute(objects: readonly InkObject[], pageW: number, pageH: number, x: number, y: number): FillRegion | null {
    const t0 = now();
    const { ras, cached } = this.raster(objects, pageW, pageH);
    const t1 = now();
    const { w, h, s, ink, dc } = ras;
    let sx = Math.floor(x * s), sy = Math.floor(y * s);
    if (sx < 0 || sy < 0 || sx >= w || sy >= h) return null;
    if (ink[sy * w + sx]) {
      // Tap landed on the (conservatively thickened) raster ink: nudge to the nearest free cell.
      let best = -1, bd = Infinity;
      const rad = Math.max(2, Math.ceil(1.5 * s));
      for (let yy = Math.max(0, sy - rad); yy <= Math.min(h - 1, sy + rad); yy++)
        for (let xx = Math.max(0, sx - rad); xx <= Math.min(w - 1, sx + rad); xx++) {
          const d = (xx - sx) ** 2 + (yy - sy) ** 2;
          if (!ink[yy * w + xx] && d < bd) {
            bd = d;
            best = yy * w + xx;
          }
        }
      if (best < 0) return null;
      sy = Math.floor(best / w);
      sx = best - sy * w;
    }

    // ---- 2. scanline flood fill (4-connected)
    // Region buffer is reused between fills (allocating + zeroing 6.4 MB per tap costs ~5–10 ms);
    // only the touched bounding box is cleared again at the end.
    if (!this.regionBuf || this.regionBuf.length !== w * h) this.regionBuf = new Uint8Array(w * h);
    const region = this.regionBuf;
    let minX = sx, maxX = sx, minY = sy, maxY = sy, cells = 0;
    const stack: number[] = [sy * w + sx];
    // Region cells next to ink, collected during the flood (seeds for the grow step).
    let frontier: number[] = [];
    while (stack.length) {
      const idx = stack.pop()!;
      if (region[idx] || ink[idx]) continue;
      const yy = (idx / w) | 0;
      const row = yy * w;
      let l = idx - row, r = l;
      while (l > 0 && !region[row + l - 1] && !ink[row + l - 1]) l--;
      while (r < w - 1 && !region[row + r + 1] && !ink[row + r + 1]) r++;
      region.fill(1, row + l, row + r + 1);
      cells += r - l + 1;
      if (l > 0 && ink[row + l - 1]) frontier.push(row + l);
      if (r < w - 1 && ink[row + r + 1]) frontier.push(row + r);
      if (l < minX) minX = l;
      if (r > maxX) maxX = r;
      if (yy < minY) minY = yy;
      if (yy > maxY) maxY = yy;
      for (let ny = yy - 1; ny <= yy + 1; ny += 2) {
        if (ny < 0 || ny >= h) continue;
        const nrow = ny * w;
        let inRun = false;
        for (let xx = l; xx <= r; xx++) {
          const j = nrow + xx;
          if (ink[j]) frontier.push(row + xx);
          const free = !region[j] && !ink[j];
          if (free && !inRun) stack.push(j);
          inRun = free;
        }
      }
    }
    const touchesEdge = minX === 0 || minY === 0 || maxX === w - 1 || maxY === h - 1;
    const t2 = now();

    // ---- 3. grow under the ink (towards centre-lines only, ≤ growUnits)
    const steps = Math.max(1, Math.round(this.opts.growUnits * s));
    for (let k = 0; k < steps && frontier.length; k++) {
      const next: number[] = [];
      for (const a of frontier) {
        const da = region[a] === 1 ? 255 : dc[a]!;
        const ay = (a / w) | 0, ax = a - ay * w;
        const tryCell = (b: number) => {
          if (region[b] || !ink[b]) return;
          const db = dc[b]!;
          if (db < da || db === 254) {
            region[b] = 2;
            next.push(b);
          }
        };
        if (ax > 0) tryCell(a - 1);
        if (ax < w - 1) tryCell(a + 1);
        if (ay > 0) tryCell(a - w);
        if (ay < h - 1) tryCell(a + w);
      }
      for (const b of next) {
        const by = (b / w) | 0, bx = b - by * w;
        if (bx < minX) minX = bx;
        if (bx > maxX) maxX = bx;
        if (by < minY) minY = by;
        if (by > maxY) maxY = by;
      }
      frontier = next;
    }
    const t3 = now();

    // ---- 4. contour tracing (crack following, edge-midpoint vertices = binary marching squares)
    // Corners are indexed on the whole grid ((w+1) × (h+1)); the buffers are reused and come back
    // clean because tracing consumes every edge (the start list is used to clear any leftovers).
    const cw = w + 1;
    const nCorners = cw * (h + 1);
    if (!this.out1 || this.out1.length !== nCorners) {
      this.out1 = new Uint8Array(nCorners);
      this.out2 = new Uint8Array(nCorners);
    }
    // Up to two outgoing boundary edges per corner (two only at saddles). Value = dir+1, 0 = none.
    const out1 = this.out1, out2 = this.out2!;
    const starts: number[] = [];
    const addEdge = (c: number, dir: number) => {
      if (!out1[c]) {
        out1[c] = dir + 1;
        starts.push(c);
      } else out2[c] = dir + 1;
    };
    for (let gy = minY; gy <= maxY; gy++) {
      const row = gy * w;
      const hasUp = gy > 0, hasDown = gy < h - 1;
      for (let gx = minX; gx <= maxX; gx++) {
        const i = row + gx;
        if (!region[i]) continue;
        const c = gy * cw + gx; // top-left corner of this cell
        // Clockwise on screen (y down) ⇒ the filled cell is on the right of each directed edge.
        if (!hasUp || !region[i - w]) addEdge(c, 0); // top, heading +x
        if (gx === w - 1 || !region[i + 1]) addEdge(c + 1, 1); // right, heading +y
        if (!hasDown || !region[i + w]) addEdge(c + cw + 1, 2); // bottom, heading -x
        if (gx === 0 || !region[i - 1]) addEdge(c + cw, 3); // left, heading -y
      }
    }
    const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
    const take = (c: number, dir: number): boolean => {
      if (out1[c] === dir + 1) {
        out1[c] = 0;
        return true;
      }
      if (out2[c] === dir + 1) {
        out2[c] = 0;
        return true;
      }
      return false;
    };
    const rings: number[][] = [];
    let rawVertices = 0;
    const eps = this.opts.epsilon;
    const maxSteps = 4 * starts.length + 8;
    for (const c0 of starts) {
      while (out1[c0] || out2[c0]) {
        let dir = (out1[c0] || out2[c0]) - 1;
        take(c0, dir);
        let c = c0;
        const ring: number[] = [];
        for (let guard = 0; guard < maxSteps; guard++) {
          const cx = c % cw, cy = (c / cw) | 0;
          // Edge midpoint; on the page border snap to the exact page edge (no sliver along the border).
          const gx = cx + DX[dir]! * 0.5, gy = cy + DY[dir]! * 0.5;
          ring.push(gx <= 0.5 ? 0 : gx >= w - 0.5 ? pageW : gx / s, gy <= 0.5 ? 0 : gy >= h - 0.5 ? pageH : gy / s);
          c += DX[dir]! + DY[dir]! * cw;
          // Prefer turning right (wraps the same filled cell at saddles ⇒ 4-connectivity), then straight, then left.
          const r = (dir + 1) & 3, l = (dir + 3) & 3;
          if (take(c, r)) dir = r;
          else if (take(c, dir)) {
            /* straight */
          } else if (take(c, l)) dir = l;
          else break; // closed
        }
        rawVertices += ring.length / 2;
        // Drop collinear midpoints first (cheap), then Douglas–Peucker.
        if (ringArea(ring) < 0 && inkOnlyHole(ring, ras, region)) continue; // pinhole under ink: just cover it
        const simp = simplifyRing(dropCollinear(ring), eps);
        if (simp.length >= 6 && Math.abs(ringArea(simp)) > 0.05 / (s * s)) rings.push(simp);
      }
    }
    for (const c of starts) out1[c] = out2[c] = 0;
    for (let yy = minY; yy <= maxY; yy++) region.fill(0, yy * w + minX, yy * w + maxX + 1);
    // Outer contour first (largest |area|), holes after: purely cosmetic, even-odd doesn't care.
    rings.sort((a, b) => Math.abs(ringArea(b)) - Math.abs(ringArea(a)));
    const t4 = now();
    let vertices = 0;
    for (const r of rings) vertices += r.length / 2;
    return {
      rings,
      touchesEdge,
      stats: {
        scale: s,
        gridW: w,
        gridH: h,
        epsilon: eps,
        growUnits: this.opts.growUnits,
        rasterCached: cached,
        rasterMs: t1 - t0,
        floodMs: t2 - t1,
        growMs: t3 - t2,
        traceMs: t4 - t3,
        totalMs: t4 - t0,
        regionCells: cells,
        rawVertices,
        vertices,
        rings: rings.length,
      },
    };
  }
}

/**
 * A hole ring (counter-clockwise) whose bounding box contains no free cell outside the region
 * encloses only ink (growth from both sides didn't quite meet at the centre-line). Such holes
 * are invisible under the ink, so they are dropped (covered) to keep the stored path small.
 */
function inkOnlyHole(ring: number[], ras: Raster, region: Uint8Array): boolean {
  const { w, h, s, ink } = ras;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    const x = ring[i]! * s, y = ring[i + 1]! * s;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const cx0 = Math.max(0, Math.floor(x0)), cx1 = Math.min(w - 1, Math.ceil(x1));
  const cy0 = Math.max(0, Math.floor(y0)), cy1 = Math.min(h - 1, Math.ceil(y1));
  if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > 40_000) return false;
  for (let y = cy0; y <= cy1; y++) {
    const row = y * w;
    for (let x = cx0; x <= cx1; x++) if (!region[row + x] && !ink[row + x]) return false;
  }
  return true;
}

function dropCollinear(r: number[]): number[] {
  const n = r.length / 2;
  if (n < 4) return r;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const p = (i + n - 1) % n, q = (i + 1) % n;
    const ax = r[p * 2]!, ay = r[p * 2 + 1]!, bx = r[i * 2]!, by = r[i * 2 + 1]!, cx = r[q * 2]!, cy = r[q * 2 + 1]!;
    if (Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) > 1e-9) out.push(bx, by);
  }
  return out.length >= 6 ? out : r;
}
