/** Rendering of InkObjects to Canvas 2D and SVG (same smoothing in both). */
import { BASELINE, FONT_FAMILY, LINE_HEIGHT, textLines } from './geometry.js';
import type { FillObject, InkDocument, InkObject, ShapeObject } from './types.js';

type Ctx = CanvasRenderingContext2D;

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

export function fontFor(size: number): string {
  return `${size}px ${FONT_FAMILY}`;
}

const pathCache = new WeakMap<InkObject, Path2D>();

function shapePath(o: InkObject): Path2D | null {
  if (typeof Path2D === 'undefined') return null;
  let p = pathCache.get(o);
  if (p) return p;
  p = new Path2D();
  switch (o.type) {
    case 'stroke':
      strokePath(p, o.points);
      break;
    case 'line':
      p.moveTo(o.x1, o.y1);
      p.lineTo(o.x2, o.y2);
      break;
    case 'rect':
      p.rect(Math.min(o.x1, o.x2), Math.min(o.y1, o.y2), Math.abs(o.x2 - o.x1), Math.abs(o.y2 - o.y1));
      break;
    case 'ellipse':
      p.ellipse((o.x1 + o.x2) / 2, (o.y1 + o.y2) / 2, Math.abs(o.x2 - o.x1) / 2, Math.abs(o.y2 - o.y1) / 2, 0, 0, Math.PI * 2);
      break;
    case 'fill':
      for (const r of o.rings) {
        p.moveTo(r[0]!, r[1]!);
        for (let i = 2; i + 1 < r.length; i += 2) p.lineTo(r[i]!, r[i + 1]!);
        p.closePath();
      }
      break;
    case 'text':
      return null;
  }
  pathCache.set(o, p);
  return p;
}

/** Fill-rule used for fill objects (canvas and SVG). */
export const FILL_RULE: CanvasFillRule = 'evenodd';

/** Is this object painted in the fill pass (beneath all ink)? */
export function hasFillPass(o: InkObject): boolean {
  return o.type === 'fill' || ((o.type === 'rect' || o.type === 'ellipse') && !!o.fill);
}

/** Paint the "fill pass" part of an object: a fill region, or a rect/ellipse's interior fill. */
export function drawFillPass(ctx: Ctx, o: InkObject, opts: { alpha?: number } = {}) {
  if (o.type === 'fill') {
    const p = shapePath(o);
    if (!p) return;
    ctx.globalAlpha = opts.alpha ?? 1;
    ctx.fillStyle = o.color;
    ctx.fill(p, FILL_RULE);
    ctx.globalAlpha = 1;
  } else if ((o.type === 'rect' || o.type === 'ellipse') && o.fill) {
    const p = shapePath(o);
    if (!p) return;
    ctx.globalAlpha = opts.alpha ?? 1;
    ctx.fillStyle = o.fill;
    ctx.fill(p); // interior up to the outline's centre-line: the outline covers the edge (no halo)
    ctx.globalAlpha = 1;
  }
}

/**
 * Paint objects (already in paint order) in two passes: fills (fill objects + shape fills)
 * first, then all ink. So fills are always beneath ink; among fills newer z is on top.
 */
export function drawObjects(ctx: Ctx, list: readonly InkObject[], skip?: ReadonlySet<string>, opts: { alpha?: number } = {}) {
  for (const o of list) if (hasFillPass(o) && !skip?.has(o.id)) drawFillPass(ctx, o, opts);
  for (const o of list) if (o.type !== 'fill' && !skip?.has(o.id)) drawObject(ctx, o, opts);
}

/** Draw one object. Caller sets the logical→device transform. */
export function drawObject(ctx: Ctx, o: InkObject, opts: { alpha?: number } = {}) {
  if (o.type === 'fill') {
    drawFillPass(ctx, o, opts);
    return;
  }
  ctx.globalAlpha = opts.alpha ?? 1;
  if (o.type === 'text') {
    ctx.fillStyle = o.color;
    ctx.font = fontFor(o.fontSize);
    ctx.textBaseline = 'alphabetic';
    const lh = o.fontSize * LINE_HEIGHT;
    textLines(o.text).forEach((line, i) => ctx.fillText(line, o.x, o.y + i * lh + o.fontSize * BASELINE));
    ctx.globalAlpha = 1;
    return;
  }
  ctx.strokeStyle = o.color;
  ctx.lineWidth = o.width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (o.type === 'stroke' && o.points.length === 2) {
    ctx.fillStyle = o.color;
    ctx.beginPath();
    ctx.arc(o.points[0]!, o.points[1]!, o.width / 2, 0, Math.PI * 2);
    ctx.fill();
  } else {
    const p = shapePath(o);
    if (p) ctx.stroke(p);
  }
  ctx.globalAlpha = 1;
}

/** Draw a live (uncommitted) polyline, optionally extended by predicted points. */
export function drawLiveStroke(ctx: Ctx, pts: ArrayLike<number>, n: number, color: string, width: number, predicted?: ArrayLike<number>) {
  if (n < 2) return;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (n === 2 && !(predicted && predicted.length)) {
    ctx.beginPath();
    ctx.arc(pts[0]!, pts[1]!, width / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  strokePath(ctx, pts, n);
  if (predicted && predicted.length) {
    for (let i = 0; i + 1 < predicted.length; i += 2) ctx.lineTo(predicted[i]!, predicted[i + 1]!);
  }
  ctx.stroke();
}

export function drawShapePreview(ctx: Ctx, kind: 'line' | 'rect' | 'ellipse', x1: number, y1: number, x2: number, y2: number, color: string, width: number, alpha = 1) {
  drawObject(ctx, { id: '', author: '', z: 0, type: kind, color, width, x1, y1, x2, y2 }, { alpha });
}

// ---------------------------------------------------------------- SVG export

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const n2 = (v: number) => String(Math.round(v * 100) / 100);

export function svgPathData(p: readonly number[]): string {
  let d = '';
  strokePath(
    {
      moveTo: (x, y) => (d += `M${n2(x)} ${n2(y)}`),
      lineTo: (x, y) => (d += `L${n2(x)} ${n2(y)}`),
      quadraticCurveTo: (cx, cy, x, y) => (d += `Q${n2(cx)} ${n2(cy)} ${n2(x)} ${n2(y)}`),
    },
    p,
  );
  return d;
}

export function fillPathData(rings: readonly (readonly number[])[]): string {
  let d = '';
  for (const r of rings) {
    d += `M${n2(r[0]!)} ${n2(r[1]!)}`;
    for (let i = 2; i + 1 < r.length; i += 2) d += `L${n2(r[i]!)} ${n2(r[i + 1]!)}`;
    d += 'Z';
  }
  return d;
}

/** SVG for the fill pass of an object ('' if it has none). */
export function fillPassToSVG(o: InkObject): string {
  if (o.type === 'fill') return `<path d="${fillPathData((o as FillObject).rings)}" fill="${esc(o.color)}" fill-rule="evenodd" stroke="none"/>`;
  if ((o.type === 'rect' || o.type === 'ellipse') && o.fill) {
    const s = o as ShapeObject;
    const f = esc(s.fill!);
    if (s.type === 'rect') return `<rect x="${n2(Math.min(s.x1, s.x2))}" y="${n2(Math.min(s.y1, s.y2))}" width="${n2(Math.abs(s.x2 - s.x1))}" height="${n2(Math.abs(s.y2 - s.y1))}" fill="${f}" stroke="none"/>`;
    return `<ellipse cx="${n2((s.x1 + s.x2) / 2)}" cy="${n2((s.y1 + s.y2) / 2)}" rx="${n2(Math.abs(s.x2 - s.x1) / 2)}" ry="${n2(Math.abs(s.y2 - s.y1) / 2)}" fill="${f}" stroke="none"/>`;
  }
  return '';
}

/** SVG for the ink part of an object ('' for fill objects). */
export function objectToSVG(o: InkObject): string {
  const c = esc(o.color);
  switch (o.type) {
    case 'fill':
      return '';
    case 'stroke':
      if (o.points.length === 2) return `<circle cx="${n2(o.points[0]!)}" cy="${n2(o.points[1]!)}" r="${n2(o.width / 2)}" fill="${c}"/>`;
      return `<path d="${svgPathData(o.points)}" fill="none" stroke="${c}" stroke-width="${n2(o.width)}" stroke-linecap="round" stroke-linejoin="round"/>`;
    case 'line':
      return `<line x1="${n2(o.x1)}" y1="${n2(o.y1)}" x2="${n2(o.x2)}" y2="${n2(o.y2)}" stroke="${c}" stroke-width="${n2(o.width)}" stroke-linecap="round"/>`;
    case 'rect':
      return `<rect x="${n2(Math.min(o.x1, o.x2))}" y="${n2(Math.min(o.y1, o.y2))}" width="${n2(Math.abs(o.x2 - o.x1))}" height="${n2(Math.abs(o.y2 - o.y1))}" fill="none" stroke="${c}" stroke-width="${n2(o.width)}" stroke-linejoin="round"/>`;
    case 'ellipse':
      return `<ellipse cx="${n2((o.x1 + o.x2) / 2)}" cy="${n2((o.y1 + o.y2) / 2)}" rx="${n2(Math.abs(o.x2 - o.x1) / 2)}" ry="${n2(Math.abs(o.y2 - o.y1) / 2)}" fill="none" stroke="${c}" stroke-width="${n2(o.width)}"/>`;
    case 'text': {
      const lh = o.fontSize * LINE_HEIGHT;
      const spans = textLines(o.text)
        .map((l, i) => `<tspan x="${n2(o.x)}" y="${n2(o.y + i * lh + o.fontSize * BASELINE)}">${esc(l) || ' '}</tspan>`)
        .join('');
      return `<text font-family="${esc(FONT_FAMILY)}" font-size="${n2(o.fontSize)}" fill="${c}" xml:space="preserve">${spans}</text>`;
    }
  }
}

export function documentToSVG(doc: InkDocument, background?: string): string {
  const bg = background && background !== 'transparent' ? `<rect width="100%" height="100%" fill="${esc(background)}"/>` : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${doc.width}" height="${doc.height}" viewBox="0 0 ${doc.width} ${doc.height}">` +
    bg +
    `<g class="fills">${doc.objects.map(fillPassToSVG).join('')}</g>` +
    doc.objects.map(objectToSVG).join('') +
    `</svg>`
  );
}
