/** Pure geometry helpers: bounds, hit-testing, lasso, translation, simplification. */
import type { FillObject, InkObject, Rect, ShapeObject } from './types.js';

export const FONT_FAMILY = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
export const LINE_HEIGHT = 1.25;
/** Baseline offset of each text line relative to its line box top (shared by canvas + SVG). */
export const BASELINE = 0.82;

type Measure = (text: string, fontSize: number) => number;
let measure: Measure = (t, fs) => t.length * fs * 0.55;
const widthCache = new Map<string, number>();

/** Install a real text measurer (the component uses a canvas 2D context). */
export function setTextMeasurer(fn: Measure) {
  measure = fn;
  widthCache.clear();
}

export function textLines(text: string): string[] {
  return text.split(/\r?\n/);
}

export function textWidth(line: string, fontSize: number): number {
  const k = fontSize + '|' + line;
  let w = widthCache.get(k);
  if (w === undefined) {
    w = measure(line, fontSize);
    if (widthCache.size > 5000) widthCache.clear();
    widthCache.set(k, w);
  }
  return w;
}

export function textBox(o: { x: number; y: number; text: string; fontSize: number }): Rect {
  const lines = textLines(o.text);
  let w = 0;
  for (const l of lines) w = Math.max(w, textWidth(l, o.fontSize));
  return { x: o.x, y: o.y, w: Math.max(w, o.fontSize * 0.3), h: lines.length * o.fontSize * LINE_HEIGHT };
}

const fillBoundsCache = new WeakMap<FillObject, Rect>();

/** Bounding box of a fill's rings (cached per immutable object). */
export function fillBounds(o: FillObject): Rect {
  let b = fillBoundsCache.get(o);
  if (b) return b;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const r of o.rings) {
    for (let i = 0; i + 1 < r.length; i += 2) {
      const x = r[i]!, y = r[i + 1]!;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  b = x0 <= x1 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : { x: 0, y: 0, w: 0, h: 0 };
  fillBoundsCache.set(o, b);
  return b;
}

/** Even-odd point-in-region test over all rings of a fill. */
export function pointInFill(o: FillObject, x: number, y: number): boolean {
  if (!inRect(fillBounds(o), x, y)) return false;
  let inside = false;
  for (const r of o.rings) if (pointInPolygon(r, x, y)) inside = !inside;
  return inside;
}

/** Is (x,y) inside a rect/ellipse's interior, up to `inset` from its outline's centre-line? */
export function inShapeInterior(o: ShapeObject, x: number, y: number, inset = 0): boolean {
  const x0 = Math.min(o.x1, o.x2), x1 = Math.max(o.x1, o.x2), y0 = Math.min(o.y1, o.y2), y1 = Math.max(o.y1, o.y2);
  if (o.type === 'rect') return x > x0 + inset && x < x1 - inset && y > y0 + inset && y < y1 - inset;
  if (o.type === 'ellipse') {
    const rx = (x1 - x0) / 2 - inset, ry = (y1 - y0) / 2 - inset;
    if (rx <= 0 || ry <= 0) return false;
    return ((x - (x0 + x1) / 2) / rx) ** 2 + ((y - (y0 + y1) / 2) / ry) ** 2 < 1;
  }
  return false;
}

export function bounds(o: InkObject): Rect {
  switch (o.type) {
    case 'fill':
      return fillBounds(o);
    case 'stroke':
    case 'erase': {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      const p = o.points;
      for (let i = 0; i < p.length; i += 2) {
        const x = p[i]!, y = p[i + 1]!;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      const h = o.width / 2;
      return { x: x0 - h, y: y0 - h, w: x1 - x0 + o.width, h: y1 - y0 + o.width };
    }
    case 'text':
      return textBox(o);
    default: {
      const h = o.width / 2;
      const x = Math.min(o.x1, o.x2), y = Math.min(o.y1, o.y2);
      return { x: x - h, y: y - h, w: Math.abs(o.x2 - o.x1) + o.width, h: Math.abs(o.y2 - o.y1) + o.width };
    }
  }
}

export function unionRect(a: Rect | null, b: Rect): Rect {
  if (!a) return { ...b };
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

export function inRect(r: Rect, x: number, y: number, pad = 0): boolean {
  return x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad;
}

export function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const cx = ax + t * dx - px, cy = ay + t * dy - py;
  return Math.sqrt(cx * cx + cy * cy);
}

export function ellipsePoints(o: { x1: number; y1: number; x2: number; y2: number }, n = 48): number[] {
  const cx = (o.x1 + o.x2) / 2, cy = (o.y1 + o.y2) / 2;
  const rx = Math.abs(o.x2 - o.x1) / 2, ry = Math.abs(o.y2 - o.y1) / 2;
  const pts: number[] = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
  }
  return pts;
}

function distToPolyline(p: readonly number[], x: number, y: number): number {
  if (p.length < 4) return Math.hypot(p[0]! - x, p[1]! - y);
  let d = Infinity;
  for (let i = 0; i + 3 < p.length; i += 2) {
    const s = distToSegment(x, y, p[i]!, p[i + 1]!, p[i + 2]!, p[i + 3]!);
    if (s < d) d = s;
  }
  return d;
}

/**
 * Is (x,y) on object `o` within tolerance `tol`?
 * 'area' mode (selection) also counts the inside of rects/ellipses; 'outline' (eraser) does not.
 */
export function hitTest(o: InkObject, x: number, y: number, tol: number, mode: 'area' | 'outline' = 'outline'): boolean {
  const b = bounds(o);
  if (!inRect(b, x, y, tol)) return false;
  const reach = tol + ('width' in o ? o.width / 2 : 0);
  switch (o.type) {
    case 'erase':
      return false; // erase marks are invisible and never hit
    case 'fill':
      // Fills have no outline; they are hit only by area (select). The eraser handles fills separately.
      return mode === 'area' && pointInFill(o, x, y);
    case 'stroke':
      return distToPolyline(o.points, x, y) <= reach;
    case 'line':
      return distToSegment(x, y, o.x1, o.y1, o.x2, o.y2) <= reach;
    case 'rect': {
      if (mode === 'area') return true; // inside bounds
      const x0 = Math.min(o.x1, o.x2), x1 = Math.max(o.x1, o.x2), y0 = Math.min(o.y1, o.y2), y1 = Math.max(o.y1, o.y2);
      return distToPolyline([x0, y0, x1, y0, x1, y1, x0, y1, x0, y0], x, y) <= reach;
    }
    case 'ellipse': {
      if (mode === 'area') {
        const cx = (o.x1 + o.x2) / 2, cy = (o.y1 + o.y2) / 2;
        const rx = Math.abs(o.x2 - o.x1) / 2 + reach, ry = Math.abs(o.y2 - o.y1) / 2 + reach;
        return ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1;
      }
      return distToPolyline(ellipsePoints(o), x, y) <= reach;
    }
    case 'text':
      return inRect(b, x, y, tol);
  }
}

/** Hit along a swept segment (eraser drag) by sampling. */
export function hitTestSegment(o: InkObject, ax: number, ay: number, bx: number, by: number, tol: number): boolean {
  const len = Math.hypot(bx - ax, by - ay);
  const steps = Math.max(1, Math.ceil(len / Math.max(1, tol * 0.75)));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    if (hitTest(o, ax + (bx - ax) * t, ay + (by - ay) * t, tol, 'outline')) return true;
  }
  return false;
}

export function pointInPolygon(poly: readonly number[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
    const xi = poly[i]!, yi = poly[i + 1]!, xj = poly[j]!, yj = poly[j + 1]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function samplePoints(o: InkObject): number[] {
  switch (o.type) {
    case 'fill': {
      const b = fillBounds(o);
      return [b.x, b.y, b.x + b.w, b.y, b.x + b.w, b.y + b.h, b.x, b.y + b.h];
    }
    case 'stroke':
    case 'erase': {
      const n = o.points.length / 2;
      const step = Math.max(1, Math.floor(n / 32));
      const out: number[] = [];
      for (let i = 0; i < n; i += step) out.push(o.points[i * 2]!, o.points[i * 2 + 1]!);
      return out;
    }
    case 'line':
      return [o.x1, o.y1, (o.x1 + o.x2) / 2, (o.y1 + o.y2) / 2, o.x2, o.y2];
    case 'rect':
      return [o.x1, o.y1, o.x2, o.y1, o.x2, o.y2, o.x1, o.y2, (o.x1 + o.x2) / 2, (o.y1 + o.y2) / 2];
    case 'ellipse':
      return ellipsePoints(o, 8);
    case 'text': {
      const b = textBox(o);
      return [b.x, b.y, b.x + b.w, b.y, b.x + b.w, b.y + b.h, b.x, b.y + b.h, b.x + b.w / 2, b.y + b.h / 2];
    }
  }
}

/** Object is lasso-selected when at least half of its sample points are inside the polygon. */
export function inLasso(o: InkObject, poly: readonly number[]): boolean {
  if (poly.length < 6 || o.type === 'erase') return false;
  if (o.type === 'fill') {
    // Fills: only when their bounds are fully inside the lasso (corners + a sample of the outer ring).
    for (const [x, y] of rectCorners(fillBounds(o))) if (!pointInPolygon(poly, x, y)) return false;
    const r = o.rings[0]!;
    const step = Math.max(2, Math.floor(r.length / 64) * 2);
    for (let i = 0; i + 1 < r.length; i += step) if (!pointInPolygon(poly, r[i]!, r[i + 1]!)) return false;
    return true;
  }
  const s = samplePoints(o);
  let inside = 0;
  for (let i = 0; i < s.length; i += 2) if (pointInPolygon(poly, s[i]!, s[i + 1]!)) inside++;
  return inside * 2 >= s.length / 2;
}

function rectCorners(b: Rect): Array<[number, number]> {
  return [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]];
}

/** Translate flat [x0,y0,x1,y1,…] coordinates. */
export function translatePoints(p: readonly number[], dx: number, dy: number, offset = 0): number[] {
  const out = p.slice();
  for (let i = offset; i + 1 < out.length; i += 2) {
    out[i] = out[i]! + dx;
    out[i + 1] = out[i + 1]! + dy;
  }
  return out;
}

/** Translate bound erase masks (`[width, x0, y0, …]` entries). */
export function translateMasks(m: readonly (readonly number[])[], dx: number, dy: number): number[][] {
  return m.map((a) => translatePoints(a, dx, dy, 1));
}

/** Field patch that moves an object by (dx, dy). Bound erase masks (`erased`) move along. */
export function translatePatch(o: InkObject, dx: number, dy: number): Partial<InkObject> {
  const p = translateGeometry(o, dx, dy);
  if (o.type !== 'erase' && o.erased) (p as { erased?: number[][] }).erased = translateMasks(o.erased, dx, dy);
  return p;
}

function translateGeometry(o: InkObject, dx: number, dy: number): Partial<InkObject> {
  switch (o.type) {
    case 'fill':
      return { rings: o.rings.map((r) => r.map((v, i) => v + (i % 2 ? dy : dx))) } as Partial<InkObject>;
    case 'stroke':
    case 'erase':
      return { points: translatePoints(o.points, dx, dy) } as Partial<InkObject>;
    case 'text':
      return { x: o.x + dx, y: o.y + dy } as Partial<InkObject>;
    default:
      return { x1: o.x1 + dx, y1: o.y1 + dy, x2: o.x2 + dx, y2: o.y2 + dy } as Partial<InkObject>;
  }
}

export function translated<T extends InkObject>(o: T, dx: number, dy: number): T {
  return { ...o, ...translatePatch(o, dx, dy) } as T;
}

/** Ramer–Douglas–Peucker on a flat point list. */
export function simplify(points: number[], epsilon: number): number[] {
  const n = points.length / 2;
  if (n <= 2) return points.slice();
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack: Array<[number, number]> = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let maxD = 0, idx = -1;
    const ax = points[a * 2]!, ay = points[a * 2 + 1]!, bx = points[b * 2]!, by = points[b * 2 + 1]!;
    for (let i = a + 1; i < b; i++) {
      const d = distToSegment(points[i * 2]!, points[i * 2 + 1]!, ax, ay, bx, by);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (idx >= 0 && maxD > epsilon) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(points[i * 2]!, points[i * 2 + 1]!);
  return out;
}

/** Constrain a shape drag (Shift): square/circle, or 45° steps for lines. */
export function constrainShape(kind: 'line' | 'rect' | 'ellipse', x1: number, y1: number, x2: number, y2: number): [number, number] {
  const dx = x2 - x1, dy = y2 - y1;
  if (kind === 'line') {
    const a = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    const len = Math.hypot(dx, dy);
    return [x1 + Math.cos(a) * len, y1 + Math.sin(a) * len];
  }
  const s = Math.max(Math.abs(dx), Math.abs(dy));
  return [x1 + Math.sign(dx || 1) * s, y1 + Math.sign(dy || 1) * s];
}

/** Builds the smoothed centre-line of a stroke (midpoint quadratic Béziers). */
export function strokePath(path: { moveTo(x: number, y: number): void; lineTo(x: number, y: number): void; quadraticCurveTo(cx: number, cy: number, x: number, y: number): void }, p: ArrayLike<number>, n = p.length) {
  if (n < 2) return;
  path.moveTo(p[0]!, p[1]!);
  if (n === 2) {
    path.lineTo(p[0]! + 0.01, p[1]!);
    return;
  }
  if (n === 4) {
    path.lineTo(p[2]!, p[3]!);
    return;
  }
  for (let i = 2; i < n - 2; i += 2) {
    const mx = (p[i]! + p[i + 2]!) / 2, my = (p[i + 1]! + p[i + 3]!) / 2;
    path.quadraticCurveTo(p[i]!, p[i + 1]!, mx, my);
  }
  path.lineTo(p[n - 2]!, p[n - 1]!);
}

/** The rendered (midpoint-Bézier) centre-line of a stroke-like point list, flattened to a polyline. */
export function flattenStroke(p: readonly number[]): number[] {
  if (p.length <= 2) return p.slice();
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
  // strokePath nudges a single point by 0.01 to make it drawable; that is harmless here.
  return out;
}

/** Flattened centre-line polylines of an ink object, plus the half-width. */
export function inkPolylines(o: InkObject): { lines: number[][]; r: number } {
  switch (o.type) {
    case 'stroke': {
      const p = o.points;
      if (p.length === 2) return { lines: [[p[0]!, p[1]!]], r: o.width / 2 };
      return { lines: [flattenStroke(p)], r: o.width / 2 };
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

