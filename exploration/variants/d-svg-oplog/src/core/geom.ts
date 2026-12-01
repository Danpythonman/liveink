// Geometry for hit-testing (eraser, tap-select) and lasso selection. All in logical units.
import type { InkObject } from './types.js';

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Optional measurer for text (the component uses SVG getBBox()). */
export type TextMeasure = (o: InkObject) => Box | null;

export function approxTextBox(o: { x: number; y: number; size: number; text: string }): Box {
  const w = Math.max(o.size * 0.3, o.text.length * o.size * 0.55);
  return { x: o.x, y: o.y - o.size * 0.85, w, h: o.size * 1.1 };
}

const ELLIPSE_SEGMENTS = 48;

/** Outline of an object as a polyline (flat points). Text returns its box outline. */
export function outline(o: InkObject, measure?: TextMeasure): number[] {
  switch (o.type) {
    case 'stroke':
      return o.points;
    case 'line':
      return [o.x1, o.y1, o.x2, o.y2];
    case 'rect': {
      const { x1, y1, x2, y2 } = o;
      return [x1, y1, x2, y1, x2, y2, x1, y2, x1, y1];
    }
    case 'ellipse': {
      const cx = (o.x1 + o.x2) / 2, cy = (o.y1 + o.y2) / 2;
      const rx = Math.abs(o.x2 - o.x1) / 2, ry = Math.abs(o.y2 - o.y1) / 2;
      const pts: number[] = [];
      for (let i = 0; i <= ELLIPSE_SEGMENTS; i++) {
        const a = (i / ELLIPSE_SEGMENTS) * Math.PI * 2;
        pts.push(cx + rx * Math.cos(a), cy + ry * Math.sin(a));
      }
      return pts;
    }
    case 'text': {
      const b = measure?.(o) ?? approxTextBox(o);
      return [b.x, b.y, b.x + b.w, b.y, b.x + b.w, b.y + b.h, b.x, b.y + b.h, b.x, b.y];
    }
  }
}

export function bbox(o: InkObject, measure?: TextMeasure): Box {
  const pts = outline(o, measure);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < pts.length; i += 2) {
    minX = Math.min(minX, pts[i]);
    maxX = Math.max(maxX, pts[i]);
    minY = Math.min(minY, pts[i + 1]);
    maxY = Math.max(maxY, pts[i + 1]);
  }
  const pad = o.type === 'text' ? 0 : o.width / 2;
  return { x: minX - pad, y: minY - pad, w: maxX - minX + 2 * pad, h: maxY - minY + 2 * pad };
}

function distToSegmentSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const len = dx * dx + dy * dy;
  let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
  t = Math.max(0, Math.min(1, t));
  const x = ax + t * dx - px, y = ay + t * dy - py;
  return x * x + y * y;
}

/** Does a circle at (x,y) with radius r touch the object? */
export function hitTest(o: InkObject, x: number, y: number, r: number, measure?: TextMeasure): boolean {
  const b = bbox(o, measure);
  if (x < b.x - r || x > b.x + b.w + r || y < b.y - r || y > b.y + b.h + r) return false;
  if (o.type === 'text') return true; // inside the (padded) text box
  const pts = outline(o);
  const lim = (o.width / 2 + r) ** 2;
  if (pts.length === 2) return (pts[0] - x) ** 2 + (pts[1] - y) ** 2 <= lim;
  for (let i = 2; i < pts.length; i += 2) {
    if (distToSegmentSq(x, y, pts[i - 2], pts[i - 1], pts[i], pts[i + 1]) <= lim) return true;
  }
  return false;
}

export function pointInPolygon(x: number, y: number, poly: number[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
    const xi = poly[i], yi = poly[i + 1], xj = poly[j], yj = poly[j + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Lasso rule: an object is selected when at least half of its outline points lie inside the lasso. */
export function inLasso(o: InkObject, lasso: number[], measure?: TextMeasure): boolean {
  if (lasso.length < 6) return false;
  const pts = outline(o, measure);
  let inside = 0;
  for (let i = 0; i < pts.length; i += 2) if (pointInPolygon(pts[i], pts[i + 1], lasso)) inside++;
  return inside * 2 >= pts.length / 2;
}

export function unionBox(boxes: Box[]): Box | null {
  if (!boxes.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const b of boxes) {
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}
