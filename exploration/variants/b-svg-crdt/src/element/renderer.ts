/**
 * SvgRenderer — keeps an SVG DOM in sync with the InkModel.
 *
 * One SVG element per object (keyed by its Y.Map, so duplicate ids can't confuse it).
 * Changes are collected from model events and applied once per animation frame;
 * only changed objects are touched, and structural changes do an O(n) order pass.
 */
import type * as Y from 'yjs';
import { LINE_HEIGHT, strokePath, unionRect, inflate } from '../core/geometry.ts';
import type { InkModel, ModelChange, ObjView } from '../core/model.ts';
import type { Peer, Rect, TextObject } from '../core/types.ts';
import { BASELINE_EM, FONT_STACK } from './export.ts';

export const SVGNS = 'http://www.w3.org/2000/svg';
const svgEl = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}) => {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
};
const n = (v: number) => String(Math.round(v * 100) / 100);

export class SvgRenderer {
  readonly svg: SVGSVGElement;
  readonly paper: SVGRectElement;
  readonly objectsG: SVGGElement;
  readonly liveG: SVGGElement;
  readonly selectionG: SVGGElement;
  readonly cursorsG: SVGGElement;
  private measureEl: SVGTextElement;
  private model!: InkModel;
  private unsub: (() => void) | null = null;
  private els = new Map<Y.Map<unknown>, SVGElement>();
  private dirty = new Set<Y.Map<unknown>>();
  private structural = true;
  private hiddenIds = new Set<string>();
  private pending = new Map<string, SVGPathElement>();
  private cursorEls = new Map<number, SVGGElement>();
  /** CSS px per logical unit (used to keep overlays a constant on-screen size). */
  scale = 1;
  onDirty: () => void = () => {};

  constructor(width: number, height: number) {
    this.svg = svgEl('svg', { class: 'surface', viewBox: `0 0 ${width} ${height}`, 'aria-label': 'Drawing canvas', role: 'img' }) as SVGSVGElement;
    this.paper = svgEl('rect', { x: 0, y: 0, width, height, fill: 'transparent' });
    this.objectsG = svgEl('g', { class: 'objects' });
    this.liveG = svgEl('g', { class: 'live' });
    this.selectionG = svgEl('g', { class: 'selection' });
    this.cursorsG = svgEl('g', { class: 'cursors' });
    this.measureEl = svgEl('text', { 'font-family': FONT_STACK, visibility: 'hidden', 'aria-hidden': 'true' });
    this.svg.append(this.paper, this.objectsG, this.liveG, this.selectionG, this.cursorsG, this.measureEl);
  }

  setSize(width: number, height: number) {
    this.svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    this.paper.setAttribute('width', String(width));
    this.paper.setAttribute('height', String(height));
  }

  setModel(model: InkModel) {
    this.unsub?.();
    this.model = model;
    model.measureText = (t) => this.measureText(t);
    this.objectsG.replaceChildren();
    this.els.clear();
    this.dirty.clear();
    this.structural = true;
    this.unsub = model.onChange((c) => this.onChange(c));
    this.onDirty();
  }

  private onChange(c: ModelChange) {
    if (c.structural) this.structural = true;
    for (const m of c.changed) this.dirty.add(m);
    this.onDirty();
  }

  /** Apply pending changes to the DOM. Returns true if anything changed. */
  flush(): boolean {
    if (!this.structural && this.dirty.size === 0) return false;
    if (this.structural) {
      const live = new Set<Y.Map<unknown>>();
      let cursor: ChildNode | null = this.objectsG.firstChild;
      for (const m of this.model.objects) {
        live.add(m);
        let el = this.els.get(m);
        if (!el) {
          const v = this.model.view(m);
          if (!v) continue;
          el = this.create(v);
          this.els.set(m, el);
        } else if (this.dirty.has(m)) {
          const v = this.model.view(m);
          if (v) this.update(el, v);
        }
        if (el === cursor) cursor = cursor.nextSibling;
        else this.objectsG.insertBefore(el, cursor);
      }
      for (const [m, el] of this.els) {
        if (!live.has(m)) {
          el.remove();
          this.els.delete(m);
        }
      }
      this.structural = false;
    } else {
      for (const m of this.dirty) {
        const el = this.els.get(m);
        const v = this.model.view(m);
        if (el && v) this.update(el, v);
      }
    }
    this.dirty.clear();
    return true;
  }

  private create(v: ObjView): SVGElement {
    let el: SVGElement;
    switch (v.obj.type) {
      case 'stroke': el = svgEl('path'); break;
      case 'line': el = svgEl('line'); break;
      case 'rect': el = svgEl('rect'); break;
      case 'ellipse': el = svgEl('ellipse'); break;
      case 'text': el = svgEl('text'); break;
    }
    if (v.obj.type !== 'text') {
      el.setAttribute('fill', 'none');
      el.setAttribute('stroke-linecap', 'round');
      el.setAttribute('stroke-linejoin', 'round');
    }
    this.update(el, v);
    return el;
  }

  private update(el: SVGElement, v: ObjView) {
    const o = v.obj;
    el.dataset.id = o.id;
    const set = (k: string, val: string) => {
      if (el.getAttribute(k) !== val) el.setAttribute(k, val);
    };
    if (v.dx || v.dy) set('transform', `translate(${n(v.dx)} ${n(v.dy)})`);
    else el.removeAttribute('transform');
    if (o.type !== 'text') {
      set('stroke', o.color);
      set('stroke-width', n(o.width));
    }
    switch (o.type) {
      case 'stroke':
        set('d', strokePath(o.points));
        break;
      case 'line':
        set('x1', n(o.x1)); set('y1', n(o.y1)); set('x2', n(o.x2)); set('y2', n(o.y2));
        break;
      case 'rect':
        set('x', n(o.x)); set('y', n(o.y)); set('width', n(o.w)); set('height', n(o.h));
        break;
      case 'ellipse':
        set('cx', n(o.x + o.w / 2)); set('cy', n(o.y + o.h / 2)); set('rx', n(o.w / 2)); set('ry', n(o.h / 2));
        break;
      case 'text':
        set('fill', o.color);
        set('font-size', n(o.fontSize));
        set('font-family', FONT_STACK);
        this.fillText(el as SVGTextElement, o);
        el.style.visibility = this.hiddenIds.has(o.id) ? 'hidden' : '';
        break;
    }
  }

  private fillText(el: SVGTextElement, o: TextObject) {
    const lines = o.text.split('\n');
    el.replaceChildren(
      ...lines.map((l, i) => {
        const ts = svgEl('tspan', { x: n(o.x), y: n(o.y + o.fontSize * (BASELINE_EM + i * LINE_HEIGHT)) });
        ts.textContent = l || ' ';
        return ts;
      }),
    );
  }

  /** Precise text box via SVG getBBox (falls back to an estimate when not rendered). */
  measureText(t: TextObject): Rect {
    const lines = t.text.split('\n');
    const h = lines.length * t.fontSize * LINE_HEIGHT;
    let w = 0;
    try {
      this.measureEl.setAttribute('font-size', String(t.fontSize));
      for (const l of lines) {
        this.measureEl.textContent = l || ' ';
        w = Math.max(w, this.measureEl.getComputedTextLength());
      }
    } catch {
      w = 0;
    }
    if (!w) w = lines.reduce((m, l) => Math.max(m, l.length), 0) * t.fontSize * 0.56;
    return { x: t.x, y: t.y, w: Math.max(w, t.fontSize * 0.3), h };
  }

  /** Hide/show an object (used while its text is being edited). */
  setHidden(id: string, hidden: boolean) {
    if (hidden) this.hiddenIds.add(id);
    else this.hiddenIds.delete(id);
    const m = this.model.getMap(id);
    const el = m && this.els.get(m);
    if (el) el.style.visibility = hidden ? 'hidden' : '';
  }

  // ------------------------------------------------------------ live layer
  /** Locally-rendered provisional stroke (not yet in the shared doc). */
  setPending(id: string, points: number[], color: string, width: number) {
    let p = this.pending.get(id);
    if (!p) {
      p = svgEl('path', { class: 'pending', fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
      this.pending.set(id, p);
      this.liveG.append(p);
    }
    p.setAttribute('stroke', color);
    p.setAttribute('stroke-width', String(width));
    p.setAttribute('d', strokePath(points));
  }
  removePending(id: string) {
    this.pending.get(id)?.remove();
    this.pending.delete(id);
  }

  private lassoEl: SVGPolygonElement | null = null;
  setLasso(points: number[] | null) {
    if (!points) {
      this.lassoEl?.remove();
      this.lassoEl = null;
      return;
    }
    if (!this.lassoEl) {
      this.lassoEl = svgEl('polygon', { class: 'lasso' }) as SVGPolygonElement;
      this.liveG.append(this.lassoEl);
    }
    this.lassoEl.setAttribute('points', points.map(n).join(' '));
  }

  private eraserEl: SVGCircleElement | null = null;
  setEraser(p: { x: number; y: number; r: number; active: boolean } | null) {
    if (!p) {
      this.eraserEl?.remove();
      this.eraserEl = null;
      return;
    }
    if (!this.eraserEl) {
      this.eraserEl = svgEl('circle', { class: 'eraser-cursor' }) as SVGCircleElement;
      this.liveG.append(this.eraserEl);
    }
    this.eraserEl.setAttribute('cx', n(p.x));
    this.eraserEl.setAttribute('cy', n(p.y));
    this.eraserEl.setAttribute('r', n(p.r));
    this.eraserEl.classList.toggle('active', p.active);
  }

  /** Draws the selection overlay. */
  setSelection(ids: Set<string>) {
    const g = this.selectionG;
    g.replaceChildren();
    if (ids.size === 0) return;
    let all: Rect | null = null;
    const pad = 6 / this.scale;
    for (const id of ids) {
      const b = this.model.boundsOf(id);
      if (!b) continue;
      all = unionRect(all, b);
      if (ids.size > 1) {
        const r = inflate(b, 2 / this.scale);
        g.append(svgEl('rect', { class: 'selection-item', x: n(r.x), y: n(r.y), width: n(r.w), height: n(r.h), rx: n(3 / this.scale) }));
      }
    }
    if (!all) return;
    const r = inflate(all, pad);
    g.append(svgEl('rect', { class: 'selection-box', x: n(r.x), y: n(r.y), width: n(r.w), height: n(r.h), rx: n(4 / this.scale) }));
  }

  // --------------------------------------------------------------- cursors
  setCursors(peers: Peer[]) {
    const k = 1 / this.scale;
    const seen = new Set<number>();
    for (const p of peers) {
      if (!p.cursor) continue;
      seen.add(p.clientId);
      let g = this.cursorEls.get(p.clientId);
      if (!g) {
        g = svgEl('g', { class: 'cursor' });
        const arrow = svgEl('path', { d: 'M0 0 L0 15 L4.2 11.2 L7 17.5 L9.6 16.3 L6.9 10.2 L12.3 10.2 Z', stroke: '#fff', 'stroke-width': 1.3, 'stroke-linejoin': 'round' });
        const label = svgEl('g', { transform: 'translate(12 18)' });
        const bg = svgEl('rect', { rx: 5, height: 18, y: 0 });
        const text = svgEl('text', { class: 'cursor-label', x: 7, y: 12.5 });
        label.append(bg, text);
        g.append(arrow, label);
        this.cursorsG.append(g);
        this.cursorEls.set(p.clientId, g);
      }
      const [arrow, label] = g.children as unknown as [SVGPathElement, SVGGElement];
      const [bg, text] = label.children as unknown as [SVGRectElement, SVGTextElement];
      arrow.setAttribute('fill', p.color);
      bg.setAttribute('fill', p.color);
      const name = p.name.slice(0, 24);
      if (text.textContent !== name) {
        text.textContent = name;
        bg.setAttribute('width', String(Math.max(20, name.length * 6.6 + 14)));
      }
      g.setAttribute('transform', `translate(${n(p.cursor.x)} ${n(p.cursor.y)}) scale(${k.toFixed(4)})`);
      // Use CSS transform too so the transition smooths movement in browsers that animate it.
      g.style.transform = `translate(${n(p.cursor.x)}px, ${n(p.cursor.y)}px) scale(${k.toFixed(4)})`;
    }
    for (const [id, g] of this.cursorEls) {
      if (!seen.has(id)) {
        g.remove();
        this.cursorEls.delete(id);
      }
    }
  }
}
