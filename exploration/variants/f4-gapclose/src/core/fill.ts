/**
 * Paint-bucket engine for variant F4: raster → vector trace with gap closing. DOM-free, so it
 * runs in Node tests, on the main thread and in a Web Worker.
 *
 * Pipeline for one tap at (x, y) with gap radius g:
 *
 *  1. Boundary ink (strokes, lines, rect/ellipse outlines; not text, not fills) is rasterised in
 *     pure TypeScript at `res` px per logical unit (1.0 for the default 1600×1000 page). Each
 *     object becomes "capsules" (segments with round ends, radius = width/2) along exactly the
 *     curve the renderer draws (the midpoint-quadratic stroke smoothing is flattened). For every
 *     pixel near ink we keep the exact signed distance `phi` to the nearest ink edge (px, <0 inside
 *     ink) and that capsule's radius. A pixel is "ink" (a wall) when its centre is within
 *     max(r, 0.6 px) of a centre line, which is watertight for 4-connected flooding.
 *     The raster is cached and updated incrementally while only new ink is added.
 *  2. Raw flood: 4-connected scanline flood of the free pixels from the tap. This is the answer
 *     for gap "off", and an upper bound (plus window) for everything else.
 *  3. Gap closing (g > 0), inside a window around the raw region:
 *     a. Euclidean distance transform (Felzenszwalb) of the ink, page edges counting as ink.
 *     b. "Dilated ink" = pixels closer than g to ink. Every connected component of the remaining
 *        free space (the eroded region, distance ≥ g) gets its own label. Openings narrower than
 *        about 2g disappear here, so the inside of a nearly-closed loop is its own component.
 *     c. Grow back, constrained by the undilated ink: a multi-source BFS from all components
 *        through the band of free pixels within g of ink. Each band pixel joins the component that
 *        reaches it first (geodesic Voronoi split). The band hugging a wall, corners and narrow
 *        tails belong to the region they are in, so fills reach the real strokes with sharp
 *        corners; inside a gap the two competing fronts meet about at the gap line, sealing it
 *        without a bulge.
 *     d. The tap's label is the region. If the tap is in a passage narrower than 2g (no eroded
 *        component nearby: steepest ascent on the distance field ends below g) the radius is
 *        reduced adaptively to half the passage's half-width, so narrow regions still fill.
 *  4. No halo: the region is extended into the adjacent ink (monotone descent into the stroke,
 *     never past its centre line) and the contour is placed on the iso-line
 *     phi = −0.6·r, i.e. 60 % of the way from the ink edge to the centre line, using the exact
 *     distance field for sub-pixel accuracy. The fill edge therefore always sits under the ink.
 *  5. Marching squares (consistent orientation, saddle disambiguation by the cell centre),
 *     closed Ramer–Douglas–Peucker (ε = 0.2 units), coordinates quantised to 1/8 unit.
 *     Output: rings (outer + holes) for the even-odd rule.
 */
import { strokePath } from './render.js';
import type { InkObject } from './types.js';
import type { FillGapTolerance } from './types.js';

/** Gap radius g in logical units per tolerance level. Openings up to roughly 2g − 1 are sealed. */
export const FILL_GAP_UNITS: Readonly<Record<FillGapTolerance, number>> = { off: 0, small: 4, medium: 6, large: 12 };
export const DEFAULT_FILL_GAP: FillGapTolerance = 'medium';

/** Fraction of a boundary stroke's half-width that the fill extends under the ink. */
export const UNDER_INK = 0.6;
const SIMPLIFY_EPS = 0.2; // logical units
const FLATTEN_TOL = 0.08; // logical units
const MIN_INK_RADIUS_PX = 0.6;
const PIXEL_BUDGET = 1_600_000;

export function isBoundaryInk(o: InkObject): boolean {
  return o.type === 'stroke' || o.type === 'line' || o.type === 'rect' || o.type === 'ellipse';
}

/** Default raster resolution (px per logical unit) for a page: 1.0 for 1600×1000. */
export function fillResolution(width: number, height: number): number {
  const r = Math.sqrt(PIXEL_BUDGET / Math.max(1, width * height));
  return Math.min(2, Math.max(0.25, Math.round(r * 1000) / 1000));
}

// ---------------------------------------------------------------- geometry → capsules

function flattenStroke(p: readonly number[]): number[] {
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
        const dd = Math.hypot(cx - 2 * qx + x, cy - 2 * qy + y);
        const n = Math.min(64, Math.max(1, Math.ceil(Math.sqrt(dd / (4 * FLATTEN_TOL)))));
        for (let k = 1; k <= n; k++) {
          const t = k / n, mt = 1 - t;
          out.push(mt * mt * cx + 2 * mt * t * qx + t * t * x, mt * mt * cy + 2 * mt * t * qy + t * t * y);
        }
        cx = x;
        cy = y;
      },
    },
    p,
  );
  return out;
}

/**
 * Capsules [ax, ay, bx, by, r, ...] (logical units) that cover exactly the ink the renderer
 * paints for `o` (round caps/joins). Empty for text and fills.
 */
export function inkCapsules(o: InkObject, out: number[] = []): number[] {
  switch (o.type) {
    case 'stroke': {
      const r = o.width / 2, p = o.points;
      if (p.length === 2) {
        out.push(p[0]!, p[1]!, p[0]!, p[1]!, r);
        return out;
      }
      const f = flattenStroke(p);
      for (let i = 0; i + 3 < f.length; i += 2) out.push(f[i]!, f[i + 1]!, f[i + 2]!, f[i + 3]!, r);
      return out;
    }
    case 'line':
      out.push(o.x1, o.y1, o.x2, o.y2, o.width / 2);
      return out;
    case 'rect': {
      const r = o.width / 2;
      const x0 = Math.min(o.x1, o.x2), x1 = Math.max(o.x1, o.x2), y0 = Math.min(o.y1, o.y2), y1 = Math.max(o.y1, o.y2);
      out.push(x0, y0, x1, y0, r, x1, y0, x1, y1, r, x1, y1, x0, y1, r, x0, y1, x0, y0, r);
      return out;
    }
    case 'ellipse': {
      const r = o.width / 2;
      const cx = (o.x1 + o.x2) / 2, cy = (o.y1 + o.y2) / 2;
      const rx = Math.abs(o.x2 - o.x1) / 2, ry = Math.abs(o.y2 - o.y1) / 2;
      const R = Math.max(rx, ry, 0.01);
      const n = Math.min(720, Math.max(24, Math.ceil(Math.PI / Math.acos(Math.max(-1, 1 - FLATTEN_TOL / R)))));
      let px = cx + rx, py = cy;
      for (let i = 1; i <= n; i++) {
        const a = (i / n) * Math.PI * 2;
        const x = cx + rx * Math.cos(a), y = cy + ry * Math.sin(a);
        out.push(px, py, x, y, r);
        px = x;
        py = y;
      }
      return out;
    }
    default:
      return out;
  }
}

function sameGeometry(a: InkObject, b: InkObject): boolean {
  if (a === b) return true;
  if (a.type !== b.type) return false;
  if (a.type === 'stroke' && b.type === 'stroke') {
    if (a.width !== b.width || a.points.length !== b.points.length) return false;
    for (let i = 0; i < a.points.length; i++) if (a.points[i] !== b.points[i]) return false;
    return true;
  }
  if ((a.type === 'line' || a.type === 'rect' || a.type === 'ellipse') && (b.type === 'line' || b.type === 'rect' || b.type === 'ellipse')) {
    return a.width === b.width && a.x1 === b.x1 && a.y1 === b.y1 && a.x2 === b.x2 && a.y2 === b.y2;
  }
  return false;
}

// ---------------------------------------------------------------- results

export interface FillResult {
  status: 'ok' | 'outside' | 'on-ink';
  /** Rings for the even-odd rule (largest first), flat [x, y, ...] in logical units. */
  rings: number[][];
  /** The region touched the page edge (a "background" fill). */
  touchedEdge: boolean;
  /** Raster resolution in px per logical unit. */
  res: number;
  /** Requested gap radius and the radius actually used (logical units). */
  gap: number;
  gapUsed: number;
  /** The radius was reduced because the tap was inside a passage narrower than 2·gap. */
  adaptive: boolean;
  /** Filled raster pixels (before extending under the ink). */
  pixels: number;
  vertices: number;
  /** Compute time of this call in ms, and a breakdown. */
  ms: number;
  timings: Record<string, number>;
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

// ---------------------------------------------------------------- engine

export class FillEngine {
  readonly width: number;
  readonly height: number;
  readonly res: number;
  readonly gw: number;
  readonly gh: number;
  private ink: Uint8Array;
  private phi: Float32Array;
  private rad: Float32Array;
  private known = new Map<string, InkObject>();
  private maxR = 0;
  private stamp: Uint32Array;
  private gen = 0;
  /** Times a full rebuild of the raster happened (for tests / debug). */
  rebuilds = 0;
  lastRasterMs = 0;

  // window scratch buffers (grown on demand)
  private bufU8a = new Uint8Array(0);
  private bufI32 = new Int32Array(0);
  private bufI32b = new Int32Array(0);
  private bufF32 = new Float32Array(0);
  private bufF32b = new Float32Array(0);

  constructor(width: number, height: number, opts: { res?: number } = {}) {
    this.width = width;
    this.height = height;
    this.res = opts.res ?? fillResolution(width, height);
    this.gw = Math.max(1, Math.ceil(width * this.res));
    this.gh = Math.max(1, Math.ceil(height * this.res));
    const n = this.gw * this.gh;
    this.ink = new Uint8Array(n);
    this.phi = new Float32Array(n).fill(Infinity);
    this.rad = new Float32Array(n);
    this.stamp = new Uint32Array(n);
  }

  /** Bring the cached raster in line with the document (incremental when ink was only added). */
  setObjects(list: readonly InkObject[]): void {
    const t0 = now();
    const ink = list.filter(isBoundaryInk);
    let rebuild = false;
    const ids = new Set<string>();
    for (const o of ink) {
      ids.add(o.id);
      const k = this.known.get(o.id);
      if (k && !sameGeometry(k, o)) rebuild = true;
    }
    if (!rebuild) for (const id of this.known.keys()) if (!ids.has(id)) rebuild = true;
    if (rebuild) {
      this.ink.fill(0);
      this.phi.fill(Infinity);
      this.rad.fill(0);
      this.known.clear();
      this.maxR = 0;
      this.rebuilds++;
    }
    const caps: number[] = [];
    for (const o of ink) {
      if (this.known.has(o.id)) {
        this.known.set(o.id, o);
        continue;
      }
      this.known.set(o.id, o);
      caps.length = 0;
      inkCapsules(o, caps);
      for (let i = 0; i < caps.length; i += 5) this.rasterCapsule(caps[i]!, caps[i + 1]!, caps[i + 2]!, caps[i + 3]!, caps[i + 4]!);
    }
    if (rebuild || caps.length) this.lastRasterMs = now() - t0;
  }

  private rasterCapsule(ax: number, ay: number, bx: number, by: number, r: number) {
    const s = this.res;
    ax *= s;
    ay *= s;
    bx *= s;
    by *= s;
    const rp = r * s;
    if (rp > this.maxR) this.maxR = rp;
    const inkR = Math.max(rp, MIN_INK_RADIUS_PX);
    const reach = inkR + 2;
    const len = Math.hypot(bx - ax, by - ay);
    const pieces = Math.max(1, Math.ceil(len / 16));
    const { gw, gh, phi, rad, ink } = this;
    for (let k = 0; k < pieces; k++) {
      const t0 = k / pieces, t1 = (k + 1) / pieces;
      const px0 = ax + (bx - ax) * t0, py0 = ay + (by - ay) * t0, px1 = ax + (bx - ax) * t1, py1 = ay + (by - ay) * t1;
      const minx = Math.max(0, Math.floor(Math.min(px0, px1) - reach)), maxx = Math.min(gw - 1, Math.ceil(Math.max(px0, px1) + reach));
      const miny = Math.max(0, Math.floor(Math.min(py0, py1) - reach)), maxy = Math.min(gh - 1, Math.ceil(Math.max(py0, py1) + reach));
      const dx = px1 - px0, dy = py1 - py0, l2 = dx * dx + dy * dy;
      for (let y = miny; y <= maxy; y++) {
        const cy = y + 0.5;
        let idx = y * gw + minx;
        for (let x = minx; x <= maxx; x++, idx++) {
          const cx = x + 0.5;
          let t = l2 > 0 ? ((cx - px0) * dx + (cy - py0) * dy) / l2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const ex = px0 + t * dx - cx, ey = py0 + t * dy - cy;
          const dist = Math.sqrt(ex * ex + ey * ey);
          if (dist > reach) continue;
          const sd = dist - rp;
          if (sd < phi[idx]!) {
            phi[idx] = sd;
            rad[idx] = rp;
          }
          if (dist <= inkR) ink[idx] = 1;
        }
      }
    }
  }

  private nextGen(): number {
    this.gen = (this.gen + 1) >>> 0;
    if (this.gen === 0) {
      this.stamp.fill(0);
      this.gen = 1;
    }
    return this.gen;
  }

  private stackI32 = new Int32Array(0);
  private stackBuf(n: number): Int32Array {
    if (this.stackI32.length < n) this.stackI32 = new Int32Array(n);
    return this.stackI32;
  }

  private scratch(n: number) {
    if (this.bufU8a.length < n) {
      this.bufU8a = new Uint8Array(n);
      this.bufI32 = new Int32Array(n);
      this.bufI32b = new Int32Array(n);
      this.bufF32 = new Float32Array(n);
      this.bufF32b = new Float32Array(n);
    }
  }

  /** Compute the fill region for a tap at logical (x, y) with gap radius `gapUnits`. */
  fill(x: number, y: number, gapUnits: number): FillResult {
    const T0 = now();
    const timings: Record<string, number> = {};
    let tMark = T0;
    const lap = (k: string) => {
      const t = now();
      timings[k] = +(t - tMark).toFixed(2);
      tMark = t;
    };
    const { gw, gh, ink, phi, rad, res } = this;
    const gap = Math.max(0, gapUnits);
    const empty = (status: FillResult['status']): FillResult => ({ status, rings: [], touchedEdge: false, res, gap, gapUsed: 0, adaptive: false, pixels: 0, vertices: 0, ms: +(now() - T0).toFixed(2), timings });

    let sx = Math.floor(x * res), sy = Math.floor(y * res);
    if (!(x >= 0 && y >= 0 && x <= this.width && y <= this.height)) return empty('outside');
    sx = Math.min(gw - 1, Math.max(0, sx));
    sy = Math.min(gh - 1, Math.max(0, sy));
    let seed = sy * gw + sx;
    if (ink[seed]) {
      if (phi[seed]! < 0) return empty('on-ink');
      // Inside the conservative raster margin of a hairline but not on the ink: nudge.
      let best = -1, bd = Infinity;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) {
          const nx = sx + dx, ny = sy + dy;
          if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
          const i = ny * gw + nx;
          if (ink[i]) continue;
          const d = (nx + 0.5 - x * res) ** 2 + (ny + 0.5 - y * res) ** 2;
          if (d < bd) {
            bd = d;
            best = i;
          }
        }
      if (best < 0) return empty('on-ink');
      seed = best;
      sx = seed % gw;
      sy = (seed / gw) | 0;
    }

    // ---- 1. raw scanline flood (4-connected) over free pixels
    const gen = this.nextGen();
    const stamp = this.stamp;
    let bx0 = sx, bx1 = sx, by0 = sy, by1 = sy, rawCount = 0;
    {
      const stack: number[] = [sx, sy];
      while (stack.length) {
        const yy = stack.pop()!, xx0 = stack.pop()!;
        const i = yy * gw + xx0;
        if (stamp[i] === gen || ink[i]) continue;
        let l = xx0, r = xx0;
        while (l > 0 && !ink[i - (xx0 - l) - 1] && stamp[i - (xx0 - l) - 1] !== gen) l--;
        while (r < gw - 1 && !ink[i + (r - xx0) + 1] && stamp[i + (r - xx0) + 1] !== gen) r++;
        const row = yy * gw;
        for (let xx = l; xx <= r; xx++) stamp[row + xx] = gen;
        rawCount += r - l + 1;
        if (l < bx0) bx0 = l;
        if (r > bx1) bx1 = r;
        if (yy < by0) by0 = yy;
        if (yy > by1) by1 = yy;
        for (const ny of [yy - 1, yy + 1]) {
          if (ny < 0 || ny >= gh) continue;
          const nrow = ny * gw;
          let xx = l;
          while (xx <= r) {
            // push one seed per free run in the neighbouring row
            while (xx <= r && (ink[nrow + xx] || stamp[nrow + xx] === gen)) xx++;
            if (xx > r) break;
            stack.push(xx, ny);
            while (xx <= r && !ink[nrow + xx] && stamp[nrow + xx] !== gen) xx++;
          }
        }
      }
    }
    lap('flood');

    // ---- 2. window around the raw region
    const gpx = gap * res;
    const pad = Math.ceil(gpx + Math.min(this.maxR, 64) + 3);
    const wx0 = Math.max(0, bx0 - pad), wy0 = Math.max(0, by0 - pad);
    const wx1 = Math.min(gw - 1, bx1 + pad), wy1 = Math.min(gh - 1, by1 + pad);
    const ww = wx1 - wx0 + 1, wh = wy1 - wy0 + 1;
    const atL = wx0 === 0, atT = wy0 === 0, atR = wx1 === gw - 1, atB = wy1 === gh - 1;
    const SW = ww + 4, SH = wh + 4; // marching-squares sample grid (2 px pad)
    this.scratch(Math.max(SW * SH, (ww + 2) * (wh + 2)));
    const gIdx = (lx: number, ly: number) => (wy0 + ly) * gw + wx0 + lx;
    const isRaw = (gi: number) => stamp[gi] === gen;

    // ---- 3. gap closing → label per window pixel (region = label of the seed)
    const label = this.bufI32; // window-local, stride ww
    label.fill(0, 0, ww * wh);
    const slx = sx - wx0, sly = sy - wy0;
    let gUsed = 0, adaptive = false, regionLabel = 1;
    if (gpx > 0) {
      // a. EDT on a 1-px padded window; padding is ink where the window touches the page edge.
      const PW = ww + 2, PH = wh + 2;
      const D = this.bufF32b;
      const INF = 1e20;
      for (let px = 0; px < PW; px++) {
        D[px] = atT ? 0 : INF;
        D[(PH - 1) * PW + px] = atB ? 0 : INF;
      }
      for (let ly = 0; ly < wh; ly++) {
        const drow = (ly + 1) * PW, grow = (wy0 + ly) * gw + wx0;
        D[drow] = atL ? 0 : INF;
        D[drow + PW - 1] = atR ? 0 : INF;
        for (let lx = 0; lx < ww; lx++) D[drow + lx + 1] = ink[grow + lx] ? 0 : INF;
      }
      edt2d(D, PW, PH);
      const d2 = (lx: number, ly: number) => D[(ly + 1) * PW + lx + 1]!;
      lap('edt');

      // b. Steepest ascent from the seed: passage half-width at the tap.
      let mx = slx, my = sly;
      for (;;) {
        let bxx = mx, byy = my, bv = d2(mx, my);
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const nx = mx + dx, ny = my + dy;
            if ((dx | dy) === 0 || nx < 0 || ny < 0 || nx >= ww || ny >= wh || !isRaw(gIdx(nx, ny))) continue;
            const v = d2(nx, ny);
            if (v > bv) {
              bv = v;
              bxx = nx;
              byy = ny;
            }
          }
        if (bxx === mx && byy === my) break;
        mx = bxx;
        my = byy;
      }
      const dm = Math.sqrt(d2(mx, my));
      let g = gpx;
      if (dm < gpx) {
        adaptive = true;
        g = dm * 0.5;
        if (g < 1) g = 0;
      }
      gUsed = g / res;
      if (g > 0) {
        const g2 = g * g;
        // class per window pixel: 0 = not in the raw region, 1 = band (closer than g to ink), 2 = eroded core
        const cls = this.bufU8a;
        for (let ly = 0; ly < wh; ly++) {
          const grow = (wy0 + ly) * gw + wx0, drow = (ly + 1) * PW + 1, lrow = ly * ww;
          for (let lx = 0; lx < ww; lx++) cls[lrow + lx] = stamp[grow + lx] !== gen ? 0 : D[drow + lx]! < g2 ? 1 : 2;
        }
        // c. label eroded components; collect their pixels that touch the band
        const queue = this.bufI32b;
        let qt = 0;
        let comp = 0;
        const stack = this.stackBuf(ww * wh);
        const n = ww * wh;
        for (let li0 = 0; li0 < n; li0++) {
          if (cls[li0] !== 2 || label[li0]) continue;
          comp++;
          label[li0] = comp;
          let sp = 0;
          stack[sp++] = li0;
          while (sp) {
            const p = stack[--sp]!;
            const px = p % ww;
            let touchesBand = false;
            // left, right, up, down
            if (px > 0) {
              const c = cls[p - 1];
              if (c === 2) {
                if (!label[p - 1]) (label[p - 1] = comp), (stack[sp++] = p - 1);
              } else if (c === 1) touchesBand = true;
            }
            if (px < ww - 1) {
              const c = cls[p + 1];
              if (c === 2) {
                if (!label[p + 1]) (label[p + 1] = comp), (stack[sp++] = p + 1);
              } else if (c === 1) touchesBand = true;
            }
            if (p >= ww) {
              const q = p - ww, c = cls[q];
              if (c === 2) {
                if (!label[q]) (label[q] = comp), (stack[sp++] = q);
              } else if (c === 1) touchesBand = true;
            }
            if (p + ww < n) {
              const q = p + ww, c = cls[q];
              if (c === 2) {
                if (!label[q]) (label[q] = comp), (stack[sp++] = q);
              } else if (c === 1) touchesBand = true;
            }
            if (touchesBand) queue[qt++] = p;
          }
        }
        lap('label');
        // d. grow back through the band: multi-source BFS, first arrival wins
        let qh = 0;
        while (qh < qt) {
          const p = queue[qh++]!;
          const L = label[p]!;
          const px = p % ww;
          if (px > 0 && cls[p - 1] === 1 && !label[p - 1]) (label[p - 1] = L), (queue[qt++] = p - 1);
          if (px < ww - 1 && cls[p + 1] === 1 && !label[p + 1]) (label[p + 1] = L), (queue[qt++] = p + 1);
          if (p >= ww && cls[p - ww] === 1 && !label[p - ww]) (label[p - ww] = L), (queue[qt++] = p - ww);
          if (p + ww < n && cls[p + ww] === 1 && !label[p + ww]) (label[p + ww] = L), (queue[qt++] = p + ww);
        }
        regionLabel = label[sly * ww + slx]!;
        lap('growback');
      }
      if (!regionLabel) regionLabel = 1; // cannot happen (the raw region is connected), stay safe
      if (g === 0) {
        for (let ly = 0; ly < wh; ly++) for (let lx = 0; lx < ww; lx++) if (isRaw(gIdx(lx, ly))) label[ly * ww + lx] = 1;
        regionLabel = 1;
      }
    } else {
      for (let ly = 0; ly < wh; ly++) {
        const row = (wy0 + ly) * gw + wx0;
        for (let lx = 0; lx < ww; lx++) if (stamp[row + lx] === gen) label[ly * ww + lx] = 1;
      }
    }

    // ---- 4. scalar field for tracing: + inside the region, extended into the adjacent ink
    // state: 1 = region, 2 = ink under the fill
    const state = this.bufU8a;
    state.fill(0, 0, ww * wh);
    const V = this.bufF32; // sample grid SW×SH, sample (i,j) ↔ window pixel (i-2, j-2)
    V.fill(-1, 0, SW * SH);
    let pixels = 0;
    let touchedEdge = false;
    const q2 = this.bufI32b; // reuse: queue for the ink extension
    let qt2 = 0;
    for (let ly = 0; ly < wh; ly++) {
      for (let lx = 0; lx < ww; lx++) {
        const li = ly * ww + lx;
        if (label[li] !== regionLabel) continue;
        state[li] = 1;
        pixels++;
        const gi = gIdx(lx, ly);
        const ph = phi[gi]!;
        const v = ph === Infinity ? 2 : Math.min(2, Math.max(0.05, ph + UNDER_INK * rad[gi]!));
        V[(ly + 2) * SW + lx + 2] = v;
        if ((atL && lx === 0) || (atR && lx === ww - 1) || (atT && ly === 0) || (atB && ly === wh - 1)) touchedEdge = true;
        if (ph < 3) q2[qt2++] = li;
      }
    }
    // Monotone descent into ink (phi never increases), at most r + 2 steps, stop once below the iso-line.
    const steps = this.bufI32; // label no longer needed: reuse as step counter
    {
      let qh = 0;
      while (qh < qt2) {
        const p = q2[qh++]!;
        const px = p % ww, py = (p - px) / ww;
        const pphi = phi[gIdx(px, py)]!;
        const fromRegion = state[p] === 1;
        const ps = fromRegion ? 0 : steps[p]!;
        for (let k = 0; k < 4; k++) {
          const nx = k === 0 ? px - 1 : k === 1 ? px + 1 : px;
          const ny = k === 2 ? py - 1 : k === 3 ? py + 1 : py;
          if (nx < 0 || ny < 0 || nx >= ww || ny >= wh) continue;
          const ni = ny * ww + nx;
          if (state[ni]) continue;
          const gi = gIdx(nx, ny);
          if (!ink[gi]) continue;
          const nphi = phi[gi]!;
          if (!fromRegion && nphi > pphi) continue;
          const r = rad[gi]!;
          if (ps + 1 > Math.ceil(r) + 2) continue;
          state[ni] = 2;
          steps[ni] = ps + 1;
          let v = nphi + UNDER_INK * r;
          if (v === 0) v = -1e-4;
          V[(ny + 2) * SW + nx + 2] = Math.min(2, v);
          if (v > 0) q2[qt2++] = ni;
        }
      }
    }
    // Page-edge padding: the region continues one pixel past the page so the contour lies outside it.
    for (let ly = -1; ly <= wh; ly++) {
      for (let lx = -1; lx <= ww; lx++) {
        if (lx >= 0 && ly >= 0 && lx < ww && ly < wh) continue;
        if ((lx < 0 && !atL) || (lx >= ww && !atR) || (ly < 0 && !atT) || (ly >= wh && !atB)) continue;
        const cx = Math.min(ww - 1, Math.max(0, lx)), cy = Math.min(wh - 1, Math.max(0, ly));
        const inner = V[(cy + 2) * SW + cx + 2]!;
        if (inner > 0) V[(ly + 2) * SW + lx + 2] = inner;
      }
    }
    lap('field');

    // ---- 5. marching squares → rings
    const loops = marchingSquares(V, SW, SH);
    lap('trace');
    const ox = wx0 - 2 + 0.5, oy = wy0 - 2 + 0.5;
    const eps = SIMPLIFY_EPS * res;
    const rings: Array<{ pts: number[]; area: number }> = [];
    let vertices = 0;
    for (const loop of loops) {
      const simp = simplifyClosed(loop, eps);
      if (simp.length < 6) continue;
      const pts = new Array<number>(simp.length);
      for (let i = 0; i < simp.length; i += 2) {
        pts[i] = q8Clamp((simp[i]! + ox) / res, this.width);
        pts[i + 1] = q8Clamp((simp[i + 1]! + oy) / res, this.height);
      }
      const area = Math.abs(polyArea(pts));
      if (area < 0.5) continue;
      rings.push({ pts, area });
      vertices += pts.length / 2;
    }
    rings.sort((a, b) => b.area - a.area);
    lap('simplify');
    return {
      status: 'ok',
      rings: rings.map((r) => r.pts),
      touchedEdge,
      res,
      gap,
      gapUsed: +gUsed.toFixed(3),
      adaptive,
      pixels,
      vertices,
      ms: +(now() - T0).toFixed(2),
      timings,
    };
  }
}

const q8Clamp = (v: number, max: number) => Math.round(Math.min(max + 1, Math.max(-1, v)) * 8) / 8;

function polyArea(p: readonly number[]): number {
  let a = 0;
  for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) a += (p[j]! - p[i]!) * (p[j + 1]! + p[i + 1]!);
  return a / 2;
}

// ---------------------------------------------------------------- distance transform

/** In-place 2-D squared Euclidean distance transform (Felzenszwalb & Huttenlocher). */
function edt2d(D: Float32Array, W: number, H: number) {
  const n = Math.max(W, H);
  const f = new Float64Array(n), d = new Float64Array(n), z = new Float64Array(n + 1);
  const v = new Int32Array(n);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) f[y] = D[y * W + x]!;
    edt1d(f, H, d, v, z);
    for (let y = 0; y < H; y++) D[y * W + x] = d[y]!;
  }
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) f[x] = D[row + x]!;
    edt1d(f, W, d, v, z);
    for (let x = 0; x < W; x++) D[row + x] = d[x]!;
  }
}

function edt1d(f: Float64Array, n: number, d: Float64Array, v: Int32Array, z: Float64Array) {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    const fq = f[q]! + q * q;
    let s = (fq - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (s <= z[k]!) {
      k--;
      s = (fq - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const dq = q - v[k]!;
    d[q] = dq * dq + f[v[k]!]!;
  }
}

// ---------------------------------------------------------------- marching squares

/**
 * Iso-contour V = 0 of a sample grid (inside: V > 0). Returns closed loops in sample
 * coordinates. The outermost samples must be ≤ 0 so every loop closes. Orientation is
 * consistent (each segment runs from an inside→outside edge to the next outside→inside edge
 * clockwise), saddles are resolved by the average of the four corners.
 */
export function marchingSquares(V: Float32Array, W: number, H: number): number[][] {
  const next = new Map<number, number>();
  const hId = (i: number, j: number) => (j * W + i) * 2;
  const vId = (i: number, j: number) => (j * W + i) * 2 + 1;
  const edges = [0, 0, 0, 0];
  const exits: number[] = [], entries: number[] = [];
  for (let j = 0; j < H - 1; j++) {
    const r0 = j * W, r1 = r0 + W;
    for (let i = 0; i < W - 1; i++) {
      const v0 = V[r0 + i]!, v1 = V[r0 + i + 1]!, v2 = V[r1 + i + 1]!, v3 = V[r1 + i]!;
      const b0 = v0 > 0, b1 = v1 > 0, b2 = v2 > 0, b3 = v3 > 0;
      if (b0 === b1 && b1 === b2 && b2 === b3) continue;
      edges[0] = hId(i, j); // top: c0 → c1
      edges[1] = vId(i + 1, j); // right: c1 → c2
      edges[2] = hId(i, j + 1); // bottom: c2 → c3
      edges[3] = vId(i, j); // left: c3 → c0
      const ins = [b0, b1, b2, b3];
      exits.length = 0;
      entries.length = 0;
      for (let k = 0; k < 4; k++) {
        const a = ins[k], b = ins[(k + 1) & 3];
        if (a && !b) exits.push(k);
        else if (!a && b) entries.push(k);
      }
      if (exits.length === 1) {
        next.set(edges[exits[0]!]!, edges[entries[0]!]!);
      } else {
        const centerIn = v0 + v1 + v2 + v3 > 0;
        for (const e of exits) {
          // next entry clockwise (centre inside) or previous entry clockwise (centre outside)
          let pick = -1;
          for (let s = 1; s < 4; s++) {
            const k = centerIn ? (e + s) & 3 : (e - s + 4) & 3;
            if (entries.includes(k)) {
              pick = k;
              break;
            }
          }
          next.set(edges[e]!, edges[pick]!);
        }
      }
    }
  }
  const point = (id: number, out: number[]) => {
    const base = id >> 1;
    const i = base % W, j = (base - i) / W;
    if (id & 1) {
      const a = V[j * W + i]!, b = V[(j + 1) * W + i]!;
      out.push(i, j + a / (a - b));
    } else {
      const a = V[j * W + i]!, b = V[j * W + i + 1]!;
      out.push(i + a / (a - b), j);
    }
  };
  const loops: number[][] = [];
  for (const start of next.keys()) {
    if (!next.has(start)) continue;
    const pts: number[] = [];
    let e = start;
    for (;;) {
      const n = next.get(e);
      if (n === undefined) break;
      next.delete(e);
      point(e, pts);
      e = n;
      if (e === start) break;
    }
    if (pts.length >= 6) loops.push(pts);
  }
  return loops;
}

// ---------------------------------------------------------------- simplification

function rdp(p: readonly number[], a: number, b: number, eps: number, keep: Uint8Array) {
  const stack: Array<[number, number]> = [[a, b]];
  while (stack.length) {
    const [s, e] = stack.pop()!;
    const ax = p[s * 2]!, ay = p[s * 2 + 1]!, bx = p[e * 2]!, by = p[e * 2 + 1]!;
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    let maxD = -1, idx = -1;
    for (let i = s + 1; i < e; i++) {
      const px = p[i * 2]!, py = p[i * 2 + 1]!;
      let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const d = (ax + t * dx - px) ** 2 + (ay + t * dy - py) ** 2;
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (idx >= 0 && maxD > eps * eps) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
}

/** Ramer–Douglas–Peucker for a closed ring (flat points, no repeated closing point). */
export function simplifyClosed(p: readonly number[], eps: number): number[] {
  const n = p.length / 2;
  if (n <= 4) return p.slice();
  // split at point 0 and the point farthest from it
  let far = 0, fd = -1;
  for (let i = 1; i < n; i++) {
    const d = (p[i * 2]! - p[0]!) ** 2 + (p[i * 2 + 1]! - p[1]!) ** 2;
    if (d > fd) {
      fd = d;
      far = i;
    }
  }
  const ext = p.concat([p[0]!, p[1]!]); // point n = point 0
  const keep = new Uint8Array(n + 1);
  keep[0] = keep[far] = keep[n] = 1;
  rdp(ext, 0, far, eps, keep);
  rdp(ext, far, n, eps, keep);
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(p[i * 2]!, p[i * 2 + 1]!);
  return out;
}
