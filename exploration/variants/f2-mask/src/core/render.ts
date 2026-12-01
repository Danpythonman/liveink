/** Rendering of InkObjects to Canvas 2D and SVG (same smoothing in both). */
import { BASELINE, FONT_FAMILY, LINE_HEIGHT, fillLayer, textLines } from './geometry.js';
import { bitmapToPNG, decodedMask, toBase64 } from './mask.js';
import type { FillObject, InkDocument, InkObject } from './types.js';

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
    case 'text':
    case 'fill':
      return null;
  }
  pathCache.set(o, p);
  return p;
}

// ---------------------------------------------------------------- fills (canvas)

type Bitmap = HTMLCanvasElement | OffscreenCanvas;
interface TintEntry {
  alpha: Bitmap;
  tinted: Bitmap | null;
  color: string;
}
const tintCache = new WeakMap<object, TintEntry>();

function makeCanvas(w: number, h: number): Bitmap | null {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }
  return null;
}

/** The fill's mask as a colour-tinted bitmap (cached per mask bytes; re-tinted on recolor). */
function fillBitmap(o: FillObject): Bitmap | null {
  const key = o.mask as object;
  let e = tintCache.get(key);
  if (!e) {
    const d = decodedMask(o);
    if (!d) return null;
    const a = makeCanvas(d.w, d.h);
    const actx = a?.getContext('2d') as CanvasRenderingContext2D | null;
    if (!a || !actx) return null;
    const img = actx.createImageData(d.w, d.h);
    const px = img.data;
    for (let i = 0, n = d.bits.length; i < n; i++) if (d.bits[i]) px[i * 4 + 3] = 255;
    actx.putImageData(img, 0, 0);
    e = { alpha: a, tinted: null, color: '' };
    tintCache.set(key, e);
  }
  if (!e.tinted || e.color !== o.color) {
    const t = e.tinted ?? makeCanvas(e.alpha.width, e.alpha.height);
    const tctx = t?.getContext('2d') as CanvasRenderingContext2D | null;
    if (!t || !tctx) return null;
    tctx.globalCompositeOperation = 'copy';
    tctx.drawImage(e.alpha as CanvasImageSource, 0, 0);
    tctx.globalCompositeOperation = 'source-in';
    tctx.fillStyle = o.color;
    tctx.fillRect(0, 0, t.width, t.height);
    tctx.globalCompositeOperation = 'source-over';
    e.tinted = t;
    e.color = o.color;
  }
  return e.tinted;
}

/** Draw the fill-layer part of an object: a fill mask, or a filled shape's interior. */
export function drawFillPart(ctx: Ctx, o: InkObject, opts: { alpha?: number } = {}) {
  ctx.globalAlpha = opts.alpha ?? 1;
  if (o.type === 'fill') {
    const bmp = fillBitmap(o);
    if (bmp) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'low'; // bilinear; the soft edge lies under the ink anyway
      ctx.drawImage(bmp as CanvasImageSource, o.x, o.y, o.mw / o.res, o.mh / o.res);
    }
  } else if ((o.type === 'rect' || o.type === 'ellipse') && o.fill) {
    const p = shapePath(o);
    if (p) {
      ctx.fillStyle = o.fill;
      ctx.fill(p);
    }
  }
  ctx.globalAlpha = 1;
}

/** Paint a whole document: fill layer (fills + filled shape interiors) beneath all ink. */
export function drawDocument(ctx: Ctx, list: readonly InkObject[], hidden?: ReadonlySet<string>) {
  const vis = hidden && hidden.size ? list.filter((o) => !hidden.has(o.id)) : list;
  for (const o of fillLayer(vis)) drawFillPart(ctx, o);
  for (const o of vis) if (o.type !== 'fill') drawObject(ctx, o);
}

/** Draw one object's ink (fill objects draw nothing here; see drawFillPart). Caller sets the logical→device transform. */
export function drawObject(ctx: Ctx, o: InkObject, opts: { alpha?: number } = {}) {
  if (o.type === 'fill') return;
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

const svgId = (id: string) => 'f-' + id.replace(/[^A-Za-z0-9_-]/g, '_');

/** SVG for the fill-layer part of an object (fill mask as a luminance-masked rect; shape interiors). */
export function fillPartToSVG(o: InkObject): string {
  if (o.type === 'fill') {
    const d = decodedMask(o);
    if (!d) return '';
    const png = toBase64(bitmapToPNG(d.bits, d.w, d.h));
    const x = n2(o.x), y = n2(o.y), w = n2(o.mw / o.res), h = n2(o.mh / o.res), id = svgId(o.id);
    return (
      `<mask id="${id}" maskUnits="userSpaceOnUse" x="${x}" y="${y}" width="${w}" height="${h}">` +
      `<image x="${x}" y="${y}" width="${w}" height="${h}" preserveAspectRatio="none" xlink:href="data:image/png;base64,${png}"/></mask>` +
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${esc(o.color)}" mask="url(#${id})"/>`
    );
  }
  if (o.type === 'rect' && o.fill)
    return `<rect x="${n2(Math.min(o.x1, o.x2))}" y="${n2(Math.min(o.y1, o.y2))}" width="${n2(Math.abs(o.x2 - o.x1))}" height="${n2(Math.abs(o.y2 - o.y1))}" fill="${esc(o.fill)}"/>`;
  if (o.type === 'ellipse' && o.fill)
    return `<ellipse cx="${n2((o.x1 + o.x2) / 2)}" cy="${n2((o.y1 + o.y2) / 2)}" rx="${n2(Math.abs(o.x2 - o.x1) / 2)}" ry="${n2(Math.abs(o.y2 - o.y1) / 2)}" fill="${esc(o.fill)}"/>`;
  return '';
}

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
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${doc.width}" height="${doc.height}" viewBox="0 0 ${doc.width} ${doc.height}">` +
    bg +
    fillLayer(doc.objects).map(fillPartToSVG).join('') +
    doc.objects.map(objectToSVG).join('') +
    `</svg>`
  );
}
