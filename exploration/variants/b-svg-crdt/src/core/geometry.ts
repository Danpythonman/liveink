/** Pure geometry helpers: bounds, hit-testing, lasso, path building. DOM-free. */
import type { InkObject, Rect, TextObject } from './types.ts';

export const LINE_HEIGHT = 1.25;

export function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax, vy = by - ay;
  const len2 = vx * vx + vy * vy;
  let t = len2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const dx = px - (ax + t * vx), dy = py - (ay + t * vy);
  return Math.sqrt(dx * dx + dy * dy);
}

export function pointInPolygon(x: number, y: number, poly: number[]): boolean {
  let inside = false;
  const n = poly.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = poly[2 * i], yi = poly[2 * i + 1], xj = poly[2 * j], yj = poly[2 * j + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function unionRect(a: Rect | null, b: Rect | null): Rect | null {
  if (!a) return b;
  if (!b) return a;
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}
export const inflate = (r: Rect, d: number): Rect => ({ x: r.x - d, y: r.y - d, w: r.w + 2 * d, h: r.h + 2 * d });
export const rectContains = (r: Rect, x: number, y: number) => x >= r.x && y >= r.y && x <= r.x + r.w && y <= r.y + r.h;

/** Rough text metrics used when no DOM measurement is available (Node, export). */
export function estimateTextBox(t: TextObject): Rect {
  const lines = t.text.split('\n');
  const longest = lines.reduce((m, l) => Math.max(m, l.length), 0);
  return { x: t.x, y: t.y, w: Math.max(t.fontSize * 0.3, longest * t.fontSize * 0.56), h: lines.length * t.fontSize * LINE_HEIGHT };
}

export type TextMeasurer = (t: TextObject) => Rect;

/** Geometric bounds (including half the stroke width). */
export function objectBounds(o: InkObject, measure: TextMeasurer = estimateTextBox): Rect {
  const hw = o.width / 2;
  switch (o.type) {
    case 'stroke': {
      const p = o.points;
      if (p.length < 2) return { x: 0, y: 0, w: 0, h: 0 };
      let minX = p[0], maxX = p[0], minY = p[1], maxY = p[1];
      for (let i = 2; i < p.length; i += 2) {
        const x = p[i], y = p[i + 1];
        if (x < minX) minX = x; else if (x > maxX) maxX = x;
        if (y < minY) minY = y; else if (y > maxY) maxY = y;
      }
      return { x: minX - hw, y: minY - hw, w: maxX - minX + o.width, h: maxY - minY + o.width };
    }
    case 'line':
      return {
        x: Math.min(o.x1, o.x2) - hw, y: Math.min(o.y1, o.y2) - hw,
        w: Math.abs(o.x2 - o.x1) + o.width, h: Math.abs(o.y2 - o.y1) + o.width,
      };
    case 'rect':
    case 'ellipse':
      return { x: o.x - hw, y: o.y - hw, w: o.w + o.width, h: o.h + o.width };
    case 'text':
      return measure(o);
  }
}

function ellipsePolyline(o: { x: number; y: number; w: number; h: number }, n = 48): number[] {
  const cx = o.x + o.w / 2, cy = o.y + o.h / 2, rx = o.w / 2, ry = o.h / 2;
  const out: number[] = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
  }
  return out;
}

function distToPolyline(x: number, y: number, p: number[]): number {
  if (p.length < 2) return Infinity;
  if (p.length < 4) return Math.hypot(x - p[0], y - p[1]);
  let best = Infinity;
  for (let i = 0; i + 3 < p.length; i += 2) {
    const d = distToSegment(x, y, p[i], p[i + 1], p[i + 2], p[i + 3]);
    if (d < best) best = d;
  }
  return best;
}

/** Distance from a point to the visible outline of an object (0 if inside a text box). */
export function distanceToObject(o: InkObject, x: number, y: number, measure: TextMeasurer = estimateTextBox): number {
  switch (o.type) {
    case 'stroke':
      return distToPolyline(x, y, o.points) - o.width / 2;
    case 'line':
      return distToSegment(x, y, o.x1, o.y1, o.x2, o.y2) - o.width / 2;
    case 'rect': {
      const { x: rx, y: ry, w, h } = o;
      const poly = [rx, ry, rx + w, ry, rx + w, ry + h, rx, ry + h, rx, ry];
      return distToPolyline(x, y, poly) - o.width / 2;
    }
    case 'ellipse':
      return distToPolyline(x, y, ellipsePolyline(o)) - o.width / 2;
    case 'text': {
      const b = measure(o);
      const dx = Math.max(b.x - x, 0, x - (b.x + b.w));
      const dy = Math.max(b.y - y, 0, y - (b.y + b.h));
      return Math.hypot(dx, dy);
    }
  }
}

export function hitObject(o: InkObject, x: number, y: number, tol: number, measure?: TextMeasurer): boolean {
  return distanceToObject(o, x, y, measure) <= tol;
}

/** Representative points used for lasso selection. */
export function samplePoints(o: InkObject, measure: TextMeasurer = estimateTextBox): number[] {
  switch (o.type) {
    case 'stroke': {
      if (o.points.length <= 64) return o.points;
      const out: number[] = [];
      const n = o.points.length / 2;
      const step = n / 32;
      for (let i = 0; i < n; i += step) {
        const k = Math.floor(i) * 2;
        out.push(o.points[k], o.points[k + 1]);
      }
      return out;
    }
    case 'line':
      return [o.x1, o.y1, (o.x1 + o.x2) / 2, (o.y1 + o.y2) / 2, o.x2, o.y2];
    case 'rect':
      return [o.x, o.y, o.x + o.w, o.y, o.x + o.w, o.y + o.h, o.x, o.y + o.h, o.x + o.w / 2, o.y, o.x + o.w / 2, o.y + o.h, o.x, o.y + o.h / 2, o.x + o.w, o.y + o.h / 2];
    case 'ellipse':
      return ellipsePolyline(o, 12);
    case 'text': {
      const b = measure(o);
      return [b.x, b.y, b.x + b.w, b.y, b.x, b.y + b.h, b.x + b.w, b.y + b.h, b.x + b.w / 2, b.y + b.h / 2];
    }
  }
}

/** True if at least half of the object's sample points are inside the lasso polygon. */
export function lassoContains(poly: number[], o: InkObject, measure?: TextMeasurer): boolean {
  const pts = samplePoints(o, measure);
  const n = pts.length / 2;
  if (n === 0) return false;
  let inside = 0;
  for (let i = 0; i < pts.length; i += 2) if (pointInPolygon(pts[i], pts[i + 1], poly)) inside++;
  return inside >= Math.ceil(n / 2);
}

const r1 = (v: number) => Math.round(v * 100) / 100;

/**
 * Smooth SVG path through stroke points (quadratic Béziers through midpoints).
 * Constant width is achieved with `stroke-width` + round caps/joins.
 */
export function strokePath(p: number[]): string {
  const n = p.length / 2;
  if (n === 0) return '';
  if (n === 1) return `M${r1(p[0])} ${r1(p[1])}l0.01 0`;
  if (n === 2) return `M${r1(p[0])} ${r1(p[1])}L${r1(p[2])} ${r1(p[3])}`;
  let d = `M${r1(p[0])} ${r1(p[1])}`;
  // first segment straight to the first midpoint
  d += `L${r1((p[0] + p[2]) / 2)} ${r1((p[1] + p[3]) / 2)}`;
  for (let i = 1; i < n - 1; i++) {
    const x = p[2 * i], y = p[2 * i + 1];
    const mx = (x + p[2 * i + 2]) / 2, my = (y + p[2 * i + 3]) / 2;
    d += `Q${r1(x)} ${r1(y)} ${r1(mx)} ${r1(my)}`;
  }
  d += `L${r1(p[2 * n - 2])} ${r1(p[2 * n - 1])}`;
  return d;
}

export function translateObject<T extends InkObject>(o: T, dx: number, dy: number): T {
  if (!dx && !dy) return o;
  switch (o.type) {
    case 'stroke': {
      const pts = o.points.slice();
      for (let i = 0; i < pts.length; i += 2) {
        pts[i] = Math.round((pts[i] + dx) * 10) / 10;
        pts[i + 1] = Math.round((pts[i + 1] + dy) * 10) / 10;
      }
      return { ...o, points: pts };
    }
    case 'line':
      return { ...o, x1: o.x1 + dx, y1: o.y1 + dy, x2: o.x2 + dx, y2: o.y2 + dy };
    default:
      return { ...o, x: (o as { x: number }).x + dx, y: (o as { y: number }).y + dy };
  }
}
