// Canvas drawing, SVG export, bounding boxes and hit testing.
import type { BBox, InkObject, StrokeObj } from '../shared/model.ts';

const FONT = 'sans-serif';
const LINE_HEIGHT = 1.25;
export const BASELINE = 0.8; // text y is the top of the box; baseline sits at y + size*BASELINE

const pathCache = new WeakMap<InkObject, Path2D>();
const boxCache = new WeakMap<InkObject, BBox>();
let measureCtx: CanvasRenderingContext2D | null = null;

/** Smoothed stroke path: quadratic curves through midpoints of consecutive input points. */
function tracePath(p: number[], moveTo: (x: number, y: number) => void, quad: (cx: number, cy: number, x: number, y: number) => void, lineTo: (x: number, y: number) => void) {
  const n = p.length / 2;
  moveTo(p[0], p[1]);
  if (n === 1) { lineTo(p[0] + 0.01, p[1]); return; }
  for (let i = 1; i < n - 1; i++) {
    const x = p[i * 2], y = p[i * 2 + 1];
    quad(x, y, (x + p[i * 2 + 2]) / 2, (y + p[i * 2 + 3]) / 2);
  }
  lineTo(p[(n - 1) * 2], p[(n - 1) * 2 + 1]);
}

function strokePath(o: StrokeObj, cache: boolean): Path2D {
  let path = cache ? pathCache.get(o) : undefined;
  if (!path) {
    const pp = new Path2D();
    tracePath(o.points, pp.moveTo.bind(pp), pp.quadraticCurveTo.bind(pp), pp.lineTo.bind(pp));
    path = pp;
    if (cache) pathCache.set(o, path);
  }
  return path;
}

function textLines(t: string): string[] { return t.split('\n'); }

/** Draw one object. `cache` = object is immutable (committed), so its Path2D may be cached. */
export function drawObject(ctx: CanvasRenderingContext2D, o: InkObject, cache = true): void {
  ctx.strokeStyle = o.color;
  ctx.fillStyle = o.color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  switch (o.type) {
    case 'stroke':
      ctx.lineWidth = o.width;
      ctx.stroke(strokePath(o, cache));
      break;
    case 'line':
      ctx.lineWidth = o.width;
      ctx.beginPath(); ctx.moveTo(o.x1, o.y1); ctx.lineTo(o.x2, o.y2); ctx.stroke();
      break;
    case 'rect':
      ctx.lineWidth = o.width;
      ctx.strokeRect(Math.min(o.x1, o.x2), Math.min(o.y1, o.y2), Math.abs(o.x2 - o.x1), Math.abs(o.y2 - o.y1));
      break;
    case 'ellipse':
      ctx.lineWidth = o.width;
      ctx.beginPath();
      ctx.ellipse((o.x1 + o.x2) / 2, (o.y1 + o.y2) / 2, Math.abs(o.x2 - o.x1) / 2, Math.abs(o.y2 - o.y1) / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    case 'text': {
      ctx.font = `${o.size}px ${FONT}`;
      ctx.textBaseline = 'alphabetic';
      textLines(o.text).forEach((line, i) => ctx.fillText(line, o.x, o.y + o.size * (BASELINE + i * LINE_HEIGHT)));
      break;
    }
  }
}

export function bbox(o: InkObject): BBox {
  let b = boxCache.get(o);
  if (b) return b;
  switch (o.type) {
    case 'stroke': {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < o.points.length; i += 2) {
        const x = o.points[i], y = o.points[i + 1];
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
      const h = o.width / 2;
      b = { x: x0 - h, y: y0 - h, w: x1 - x0 + o.width, h: y1 - y0 + o.width };
      break;
    }
    case 'text': {
      const lines = textLines(o.text);
      let w = 0;
      if (typeof document !== 'undefined') {
        measureCtx ??= document.createElement('canvas').getContext('2d');
        if (measureCtx) { measureCtx.font = `${o.size}px ${FONT}`; for (const l of lines) w = Math.max(w, measureCtx.measureText(l).width); }
      } else w = Math.max(...lines.map((l) => l.length)) * o.size * 0.55;
      b = { x: o.x, y: o.y, w, h: o.size * LINE_HEIGHT * lines.length };
      break;
    }
    default: {
      const h = o.width / 2;
      b = { x: Math.min(o.x1, o.x2) - h, y: Math.min(o.y1, o.y2) - h, w: Math.abs(o.x2 - o.x1) + o.width, h: Math.abs(o.y2 - o.y1) + o.width };
    }
  }
  boxCache.set(o, b);
  return b;
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Does a circle of radius r at (x,y) touch the object's ink? */
export function hitTest(o: InkObject, x: number, y: number, r: number): boolean {
  const b = bbox(o);
  if (x < b.x - r || x > b.x + b.w + r || y < b.y - r || y > b.y + b.h + r) return false;
  switch (o.type) {
    case 'text': return true;
    case 'stroke': {
      const p = o.points, lim = r + o.width / 2;
      if (p.length === 2) return Math.hypot(x - p[0], y - p[1]) <= lim;
      for (let i = 0; i + 3 < p.length; i += 2) if (segDist(x, y, p[i], p[i + 1], p[i + 2], p[i + 3]) <= lim) return true;
      return false;
    }
    case 'line': return segDist(x, y, o.x1, o.y1, o.x2, o.y2) <= r + o.width / 2;
    case 'rect': {
      const lim = r + o.width / 2;
      const { x1, y1, x2, y2 } = o;
      return segDist(x, y, x1, y1, x2, y1) <= lim || segDist(x, y, x2, y1, x2, y2) <= lim ||
        segDist(x, y, x2, y2, x1, y2) <= lim || segDist(x, y, x1, y2, x1, y1) <= lim;
    }
    case 'ellipse': {
      const cx = (o.x1 + o.x2) / 2, cy = (o.y1 + o.y2) / 2, rx = Math.abs(o.x2 - o.x1) / 2, ry = Math.abs(o.y2 - o.y1) / 2;
      const lim = r + o.width / 2;
      const N = 48;
      for (let i = 0; i < N; i++) {
        const a0 = (i / N) * Math.PI * 2, a1 = ((i + 1) / N) * Math.PI * 2;
        if (segDist(x, y, cx + rx * Math.cos(a0), cy + ry * Math.sin(a0), cx + rx * Math.cos(a1), cy + ry * Math.sin(a1)) <= lim) return true;
      }
      return false;
    }
  }
}

export function pointInPolygon(x: number, y: number, poly: number[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
    const xi = poly[i], yi = poly[i + 1], xj = poly[j], yj = poly[j + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// ---------------------------------------------------------------- SVG

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const n = (v: number) => String(Math.round(v * 100) / 100);

export function toSVG(objects: InkObject[], width: number, height: number, background?: string): string {
  const out: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`];
  if (background) out.push(`<rect width="100%" height="100%" fill="${esc(background)}"/>`);
  for (const o of objects) {
    const sw = `fill="none" stroke="${esc(o.color)}" stroke-linecap="round" stroke-linejoin="round"`;
    switch (o.type) {
      case 'stroke': {
        let d = '';
        tracePath(o.points, (x, y) => (d += `M${n(x)} ${n(y)}`), (cx, cy, x, y) => (d += `Q${n(cx)} ${n(cy)} ${n(x)} ${n(y)}`), (x, y) => (d += `L${n(x)} ${n(y)}`));
        out.push(`<path d="${d}" ${sw} stroke-width="${n(o.width)}"/>`);
        break;
      }
      case 'line': out.push(`<line x1="${n(o.x1)}" y1="${n(o.y1)}" x2="${n(o.x2)}" y2="${n(o.y2)}" ${sw} stroke-width="${n(o.width)}"/>`); break;
      case 'rect': out.push(`<rect x="${n(Math.min(o.x1, o.x2))}" y="${n(Math.min(o.y1, o.y2))}" width="${n(Math.abs(o.x2 - o.x1))}" height="${n(Math.abs(o.y2 - o.y1))}" ${sw} stroke-width="${n(o.width)}"/>`); break;
      case 'ellipse': out.push(`<ellipse cx="${n((o.x1 + o.x2) / 2)}" cy="${n((o.y1 + o.y2) / 2)}" rx="${n(Math.abs(o.x2 - o.x1) / 2)}" ry="${n(Math.abs(o.y2 - o.y1) / 2)}" ${sw} stroke-width="${n(o.width)}"/>`); break;
      case 'text':
        textLines(o.text).forEach((line, i) =>
          out.push(`<text x="${n(o.x)}" y="${n(o.y + o.size * (BASELINE + i * LINE_HEIGHT))}" font-family="${FONT}" font-size="${n(o.size)}" fill="${esc(o.color)}" xml:space="preserve">${esc(line)}</text>`));
        break;
    }
  }
  out.push('</svg>');
  return out.join('\n');
}
