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

export function bounds(o: InkObject): Rect {
  switch (o.type) {
    case 'stroke': {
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
    case 'fill':
      return fillBounds(o);
    default: {
      const h = o.width / 2;
      const x = Math.min(o.x1, o.x2), y = Math.min(o.y1, o.y2);
      return { x: x - h, y: y - h, w: Math.abs(o.x2 - o.x1) + o.width, h: Math.abs(o.y2 - o.y1) + o.width };
    }
  }
}

const fillBoundsCache = new WeakMap<FillObject, Rect>();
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

/** Is (x,y) inside the fill (even-odd over all rings)? */
export function hitFill(o: FillObject, x: number, y: number): boolean {
  if (!inRect(fillBounds(o), x, y)) return false;
  let inside = false;
  for (const r of o.rings) if (pointInPolygon(r, x, y)) inside = !inside;
  return inside;
}

/** Is (x,y) strictly inside the interior of a rect/ellipse (between the outline centre lines)? */
export function inShapeInterior(o: ShapeObject, x: number, y: number): boolean {
  if (o.type === 'rect') {
    return x > Math.min(o.x1, o.x2) && x < Math.max(o.x1, o.x2) && y > Math.min(o.y1, o.y2) && y < Math.max(o.y1, o.y2);
  }
  if (o.type === 'ellipse') {
    const rx = Math.abs(o.x2 - o.x1) / 2, ry = Math.abs(o.y2 - o.y1) / 2;
    if (rx <= 0 || ry <= 0) return false;
    return ((x - (o.x1 + o.x2) / 2) / rx) ** 2 + ((y - (o.y1 + o.y2) / 2) / ry) ** 2 < 1;
  }
  return false;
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
  if (o.type === 'fill') return false; // fills are not ink: see hitFill()
  const b = bounds(o);
  if (!inRect(b, x, y, tol)) return false;
  const reach = tol + ('width' in o ? o.width / 2 : 0);
  switch (o.type) {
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

/** Does a swept eraser segment touch the fill? */
export function hitFillSegment(o: FillObject, ax: number, ay: number, bx: number, by: number, tol: number): boolean {
  const b = fillBounds(o);
  if (Math.max(ax, bx) < b.x - tol || Math.min(ax, bx) > b.x + b.w + tol || Math.max(ay, by) < b.y - tol || Math.min(ay, by) > b.y + b.h + tol) return false;
  const len = Math.hypot(bx - ax, by - ay);
  const steps = Math.max(1, Math.ceil(len / Math.max(1, tol * 0.75)));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    if (hitFill(o, ax + (bx - ax) * t, ay + (by - ay) * t)) return true;
  }
  return false;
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
    case 'stroke': {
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
    case 'fill': {
      // Outer ring only (holes lie inside it); at most ~64 samples.
      const r = o.rings[0] ?? [];
      const n = r.length / 2;
      const step = Math.max(1, Math.floor(n / 64));
      const out: number[] = [];
      for (let i = 0; i < n; i += step) out.push(r[i * 2]!, r[i * 2 + 1]!);
      return out;
    }
  }
}

/** Object is lasso-selected when at least half of its sample points are inside the polygon. */
export function inLasso(o: InkObject, poly: readonly number[]): boolean {
  if (poly.length < 6) return false;
  const s = samplePoints(o);
  if (o.type === 'fill') {
    // Fills are only lasso-selected when they are entirely inside the lasso.
    for (let i = 0; i < s.length; i += 2) if (!pointInPolygon(poly, s[i]!, s[i + 1]!)) return false;
    return s.length > 0;
  }
  let inside = 0;
  for (let i = 0; i < s.length; i += 2) if (pointInPolygon(poly, s[i]!, s[i + 1]!)) inside++;
  return inside * 2 >= s.length / 2;
}

/** Field patch that moves an object by (dx, dy). */
export function translatePatch(o: InkObject, dx: number, dy: number): Partial<InkObject> {
  switch (o.type) {
    case 'stroke': {
      const p = new Array<number>(o.points.length);
      for (let i = 0; i < p.length; i += 2) {
        p[i] = o.points[i]! + dx;
        p[i + 1] = o.points[i + 1]! + dy;
      }
      return { points: p } as Partial<InkObject>;
    }
    case 'text':
      return { x: o.x + dx, y: o.y + dy } as Partial<InkObject>;
    case 'fill':
      return { rings: o.rings.map((r) => r.map((v, i) => v + (i % 2 ? dy : dx))) } as Partial<InkObject>;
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
