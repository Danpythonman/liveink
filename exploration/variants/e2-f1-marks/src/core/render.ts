/**
 * Rendering of InkObjects to Canvas 2D and SVG (same smoothing in both).
 *
 * Paint model (variant E2, erase marks): two layers, each painted in ascending z:
 *   fill layer: fill objects + rect/ellipse interiors        (beneath)
 *   ink layer:  strokes, shape outlines, text                (above)
 * An `erase` object is applied to BOTH layers at its z with `destination-out`, so it removes
 * only what was painted before it; content painted later is unaffected. Objects with bound
 * masks (`erased`) are painted through a scratch canvas with their masks cut out. The page
 * background is painted beneath both layers (never masked).
 */
import { BASELINE, FONT_FAMILY, LINE_HEIGHT, bounds, strokePath, textLines } from './geometry.js';

export { strokePath };
import { DEFAULT_BACKGROUND, type FillObject, type InkDocument, type InkObject, type ShapeObject } from './types.js';

type Ctx = CanvasRenderingContext2D;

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
    case 'erase':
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
  for (const o of list) if (hasFillPass(o) && !skip?.has(o.id)) drawFillPassMasked(ctx, o, opts);
  for (const o of list) if (o.type !== 'fill' && o.type !== 'erase' && !skip?.has(o.id)) drawObjectMasked(ctx, o, opts);
}

// ---------------------------------------------------------------- erase marks (canvas)

const maskPathCache = new WeakMap<object, Path2D>();

/** Path2D of an erase centre-line (cached per immutable points array). */
function erasePath(points: readonly number[], from = 0): Path2D {
  if (from === 0) {
    let p = maskPathCache.get(points);
    if (!p) {
      p = new Path2D();
      strokePath(p, points);
      maskPathCache.set(points, p);
    }
    return p;
  }
  const p = new Path2D();
  strokePath(p, points.slice(from));
  return p;
}

/**
 * Cut the swept area of an eraser path out of whatever `ctx` holds (destination-out).
 * `from` (a flat index) paints only the tail `points[from…]`, for incremental live erasing; the
 * tail should start one point before the first new point so consecutive pieces join.
 */
export function applyErase(ctx: Ctx, points: readonly number[], width: number, from = 0) {
  if (points.length - from < 2 || typeof Path2D === 'undefined') return;
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.globalAlpha = 1;
  ctx.strokeStyle = '#000';
  ctx.fillStyle = '#000';
  if (points.length - from === 2) {
    ctx.beginPath();
    ctx.arc(points[from]!, points[from + 1]!, width / 2, 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke(erasePath(points, from));
  }
  ctx.restore();
}

/** Apply bound masks (`[width, x0, y0, …]` entries) with destination-out. */
function applyMasks(ctx: Ctx, masks: readonly (readonly number[])[]) {
  for (const m of masks) {
    let pts = maskPointsCache.get(m);
    if (!pts) {
      pts = m.slice(1);
      maskPointsCache.set(m, pts);
    }
    applyErase(ctx, pts, m[0]!);
  }
}
const maskPointsCache = new WeakMap<object, number[]>();

type Scratch = { c: HTMLCanvasElement | OffscreenCanvas; ctx: Ctx };
let scratch: Scratch | null = null;

function getScratch(w: number, h: number): Scratch | null {
  if (!scratch) {
    let c: HTMLCanvasElement | OffscreenCanvas | null = null;
    if (typeof OffscreenCanvas !== 'undefined') c = new OffscreenCanvas(w, h);
    else if (typeof document !== 'undefined') c = document.createElement('canvas');
    const ctx = c?.getContext('2d') as Ctx | null | undefined;
    if (!c || !ctx) return null;
    scratch = { c, ctx };
  }
  const { c } = scratch;
  if (c.width < w || c.height < h) {
    c.width = Math.max(c.width, w);
    c.height = Math.max(c.height, h);
  }
  return scratch;
}

/**
 * Paint `o` (via `paint`) with its bound masks cut out: render into a scratch canvas covering
 * the object's device-space bounds, apply the masks, then composite onto `ctx`.
 */
function paintMasked(ctx: Ctx, o: InkObject, masks: readonly (readonly number[])[], paint: (c: Ctx) => void) {
  const t = ctx.getTransform();
  const b = bounds(o);
  const pad = 2;
  const cw = ctx.canvas.width, ch = ctx.canvas.height;
  const x0 = Math.max(0, Math.floor((b.x - pad) * t.a + t.e)), y0 = Math.max(0, Math.floor((b.y - pad) * t.d + t.f));
  const x1 = Math.min(cw, Math.ceil((b.x + b.w + pad) * t.a + t.e)), y1 = Math.min(ch, Math.ceil((b.y + b.h + pad) * t.d + t.f));
  if (x1 <= x0 || y1 <= y0) return;
  const w = x1 - x0, h = y1 - y0;
  const s = getScratch(w, h);
  if (!s) {
    paint(ctx);
    return;
  }
  const sc = s.ctx;
  sc.setTransform(1, 0, 0, 1, 0, 0);
  sc.clearRect(0, 0, w, h);
  sc.setTransform(t.a, t.b, t.c, t.d, t.e - x0, t.f - y0);
  paint(sc);
  applyMasks(sc, masks);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.drawImage(s.c, 0, 0, w, h, x0, y0, w, h);
  ctx.restore();
}

/** drawFillPass honouring the object's bound masks (`erased`), or `masks` if given. */
export function drawFillPassMasked(ctx: Ctx, o: InkObject, opts: { alpha?: number } = {}, masks?: readonly (readonly number[])[]) {
  const m = masks ?? (o.type !== 'erase' ? o.erased : undefined);
  if (m && m.length) paintMasked(ctx, o, m, (c) => drawFillPass(c, o, opts));
  else drawFillPass(ctx, o, opts);
}

/** drawObject honouring the object's bound masks (`erased`), or `masks` if given. */
export function drawObjectMasked(ctx: Ctx, o: InkObject, opts: { alpha?: number } = {}, masks?: readonly (readonly number[])[]) {
  if (o.type === 'erase') return;
  const m = masks ?? o.erased;
  if (m && m.length) paintMasked(ctx, o, m, (c) => drawObject(c, o, opts));
  else drawObject(ctx, o, opts);
}

export interface LayerContexts {
  /** Fill layer (fills, shape interiors). */
  fill: Ctx;
  /** Ink layer (strokes, outlines, text), composited above the fill layer. */
  ink: Ctx;
}

/** Layer contents state for incremental painting: has anything been painted yet? */
export interface LayerState {
  fill: boolean;
  ink: boolean;
}

/**
 * Paint objects (paint order) onto the two layers, applying erase marks in order. Pass the
 * same `state` across incremental calls (append path) so marks skip still-empty layers.
 */
export function paintLayers(t: LayerContexts, list: readonly InkObject[], state: LayerState = { fill: false, ink: false }, skip?: ReadonlySet<string>): LayerState {
  for (const o of list) {
    if (skip?.has(o.id)) continue;
    if (o.type === 'erase') {
      if (state.fill) applyErase(t.fill, o.points, o.width);
      if (state.ink) applyErase(t.ink, o.points, o.width);
      continue;
    }
    if (hasFillPass(o)) {
      drawFillPassMasked(t.fill, o);
      state.fill = true;
    }
    if (o.type !== 'fill') {
      drawObjectMasked(t.ink, o);
      state.ink = true;
    }
  }
  return state;
}

/** Draw one object. Caller sets the logical→device transform. */
export function drawObject(ctx: Ctx, o: InkObject, opts: { alpha?: number } = {}) {
  if (o.type === 'erase') return;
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
    case 'erase':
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

/** SVG mask content (black = erased) for an eraser path. */
function eraseSVG(points: readonly number[], width: number): string {
  if (points.length === 2) return `<circle cx="${n2(points[0]!)}" cy="${n2(points[1]!)}" r="${n2(width / 2)}" fill="#000"/>`;
  return `<path d="${svgPathData(points)}" fill="none" stroke="#000" stroke-width="${n2(width)}" stroke-linecap="round" stroke-linejoin="round"/>`;
}

/**
 * SVG document. Erasing is reproduced with `<mask>`s: per layer, everything painted before a
 * run of erase marks is wrapped in `<g mask>` whose mask is white with the marks' paths in
 * black; content painted later sits outside that group. Bound masks (`erased`) wrap just their
 * object. The background `<rect>` is outside all masks. `background`: override (e.g.
 * 'transparent'); default = the document's background.
 */
export function documentToSVG(doc: InkDocument, background?: string): string {
  const W = doc.width, H = doc.height;
  const bgc = background ?? doc.background ?? DEFAULT_BACKGROUND;
  const bg = bgc && bgc !== 'transparent' ? `<rect width="100%" height="100%" fill="${esc(bgc)}"/>` : '';
  const objs = [...doc.objects].sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const defs: string[] = [];
  let n = 0;
  const maskDef = (body: string): string => {
    const id = `ink-m${n++}`;
    defs.push(`<mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}"><rect width="${W}" height="${H}" fill="#fff"/>${body}</mask>`);
    return id;
  };
  const own = new Map<string, string>();
  const ownMask = (o: InkObject): string | null => {
    if (o.type === 'erase' || !o.erased?.length) return null;
    let id = own.get(o.id);
    if (!id) {
      id = maskDef(o.erased.map((m) => eraseSVG(m.slice(1), m[0]!)).join(''));
      own.set(o.id, id);
    }
    return id;
  };
  const layer = (render: (o: InkObject) => string): string => {
    let acc = '';
    let pending: string[] = [];
    const flush = () => {
      if (!pending.length) return;
      acc = `<g mask="url(#${maskDef(pending.join(''))})">${acc}</g>`;
      pending = [];
    };
    for (const o of objs) {
      if (o.type === 'erase') {
        if (acc) pending.push(eraseSVG(o.points, o.width));
        continue;
      }
      const el = render(o);
      if (!el) continue;
      flush();
      const m = ownMask(o);
      acc += m ? `<g mask="url(#${m})">${el}</g>` : el;
    }
    flush();
    return acc;
  };
  const fills = layer(fillPassToSVG);
  const ink = layer(objectToSVG);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
    (defs.length ? `<defs>${defs.join('')}</defs>` : '') +
    bg +
    `<g class="fills">${fills}</g>` +
    `<g class="ink">${ink}</g>` +
    `</svg>`
  );
}
