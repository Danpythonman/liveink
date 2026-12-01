/** SVG/PNG export built from the vector model (not from the live DOM, so overlays never leak in). */
import { LINE_HEIGHT, strokePath } from '../core/geometry.ts';
import { sanitizeColor } from '../core/model.ts';
import type { InkDocument, InkObject } from '../core/types.ts';

export const FONT_STACK = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
/** First baseline offset of a text box, in em (matches a textarea with line-height 1.25). */
export const BASELINE_EM = 0.96;

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const n = (v: number) => String(Math.round(v * 100) / 100);

function objectToSVG(o: InkObject): string {
  const c = esc(sanitizeColor(o.color));
  const common = `fill="none" stroke="${c}" stroke-width="${n(o.width)}" stroke-linecap="round" stroke-linejoin="round"`;
  switch (o.type) {
    case 'stroke':
      return `<path d="${strokePath(o.points)}" ${common}/>`;
    case 'line':
      return `<line x1="${n(o.x1)}" y1="${n(o.y1)}" x2="${n(o.x2)}" y2="${n(o.y2)}" ${common}/>`;
    case 'rect':
      return `<rect x="${n(o.x)}" y="${n(o.y)}" width="${n(o.w)}" height="${n(o.h)}" ${common}/>`;
    case 'ellipse':
      return `<ellipse cx="${n(o.x + o.w / 2)}" cy="${n(o.y + o.h / 2)}" rx="${n(o.w / 2)}" ry="${n(o.h / 2)}" ${common}/>`;
    case 'text': {
      const lines = o.text.split('\n');
      const spans = lines
        .map((l, i) => `<tspan x="${n(o.x)}" y="${n(o.y + o.fontSize * (BASELINE_EM + i * LINE_HEIGHT))}">${esc(l) || ' '}</tspan>`)
        .join('');
      return `<text fill="${c}" font-size="${n(o.fontSize)}" font-family="${esc(FONT_STACK)}" xml:space="preserve">${spans}</text>`;
    }
  }
}

export function documentToSVG(doc: InkDocument, background: string | null = '#ffffff'): string {
  const bg = background && background !== 'transparent' ? `<rect width="100%" height="100%" fill="${esc(sanitizeColor(background, '#ffffff'))}"/>` : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${doc.width}" height="${doc.height}" viewBox="0 0 ${doc.width} ${doc.height}">` +
    bg +
    doc.objects.map(objectToSVG).join('') +
    `</svg>`
  );
}

export async function svgToPNG(svg: string, width: number, height: number, scale: number, background?: string): Promise<Blob> {
  // iOS Safari caps canvas area at ~16.7M pixels; clamp so export never silently produces a blank image.
  const maxArea = 16_000_000;
  let s = Math.max(0.1, scale);
  if (width * height * s * s > maxArea) s = Math.sqrt(maxArea / (width * height));
  const cw = Math.round(width * s), ch = Math.round(height * s);
  const img = new Image();
  img.width = cw;
  img.height = ch;
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('could not rasterize SVG'));
    img.src = url;
  });
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  if (background && background !== 'transparent') {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, cw, ch);
  }
  ctx.drawImage(img, 0, 0, cw, ch);
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png'),
  );
}
