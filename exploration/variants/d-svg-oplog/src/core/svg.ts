// Object -> SVG element description. Shared by the live DOM renderer and SVG export,
// so what you see is exactly what you export.
import type { InkObject } from './types.js';

export const FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

export interface SvgNode {
  tag: 'path' | 'line' | 'rect' | 'ellipse' | 'text';
  attrs: Record<string, string>;
  text?: string;
}

const n = (v: number) => String(Math.round(v * 100) / 100);

/** Smooth path through points using quadratic curves between segment midpoints. */
export function pathD(p: readonly number[]): string {
  if (p.length < 2) return '';
  if (p.length === 2) return `M${n(p[0])} ${n(p[1])}l0.01 0`; // a dot (zero-length paths don't render in Safari)
  if (p.length === 4) return `M${n(p[0])} ${n(p[1])}L${n(p[2])} ${n(p[3])}`;
  let d = `M${n(p[0])} ${n(p[1])}`;
  for (let i = 2; i < p.length - 2; i += 2) {
    const mx = (p[i] + p[i + 2]) / 2, my = (p[i + 1] + p[i + 3]) / 2;
    d += `Q${n(p[i])} ${n(p[i + 1])} ${n(mx)} ${n(my)}`;
  }
  d += `L${n(p[p.length - 2])} ${n(p[p.length - 1])}`;
  return d;
}

export function objectToNode(o: InkObject): SvgNode {
  const stroke = { stroke: o.color, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
  switch (o.type) {
    case 'stroke':
      return { tag: 'path', attrs: { ...stroke, 'stroke-width': n(o.width), d: pathD(o.points) } };
    case 'line':
      return { tag: 'line', attrs: { ...stroke, 'stroke-width': n(o.width), x1: n(o.x1), y1: n(o.y1), x2: n(o.x2), y2: n(o.y2) } };
    case 'rect':
      return {
        tag: 'rect',
        attrs: {
          ...stroke,
          'stroke-width': n(o.width),
          x: n(Math.min(o.x1, o.x2)),
          y: n(Math.min(o.y1, o.y2)),
          width: n(Math.abs(o.x2 - o.x1)),
          height: n(Math.abs(o.y2 - o.y1)),
        },
      };
    case 'ellipse':
      return {
        tag: 'ellipse',
        attrs: {
          ...stroke,
          'stroke-width': n(o.width),
          cx: n((o.x1 + o.x2) / 2),
          cy: n((o.y1 + o.y2) / 2),
          rx: n(Math.abs(o.x2 - o.x1) / 2),
          ry: n(Math.abs(o.y2 - o.y1) / 2),
        },
      };
    case 'text':
      return {
        tag: 'text',
        attrs: { x: n(o.x), y: n(o.y), fill: o.color, 'font-size': n(o.size), 'font-family': FONT_FAMILY, 'xml:space': 'preserve' },
        text: o.text,
      };
  }
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function documentToSvg(objects: readonly InkObject[], width: number, height: number, background?: string): string {
  let out = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`;
  if (background) out += `<rect x="0" y="0" width="${width}" height="${height}" fill="${esc(background)}"/>`;
  for (const o of objects) {
    const node = objectToNode(o);
    const attrs = Object.entries(node.attrs)
      .map(([k, v]) => ` ${k}="${esc(v)}"`)
      .join('');
    out += node.text !== undefined ? `<${node.tag}${attrs}>${esc(node.text)}</${node.tag}>` : `<${node.tag}${attrs}/>`;
  }
  return out + '</svg>';
}
