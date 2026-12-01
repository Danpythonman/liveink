// <ink-canvas> — SVG-rendered drawing Web Component with optional op-log sync.
import { round, validateDocument } from '../core/doc.js';
import { bbox, hitTest, inLasso, unionBox, type Box, type TextMeasure } from '../core/geom.js';
import { PalmFilter, type Decision, type PalmConfig, type PointerInfo } from '../core/palm.js';
import { documentToSvg, objectToNode, pathD } from '../core/svg.js';
import { SyncEngine, type ConnectionStatus } from '../core/sync.js';
import type { InkTransport } from '../core/transport.js';
import type { InkDocument, InkObject, InputMode, Peer, ServerLiveMsg, ShapeObject, StrokeObject, TextObject, Tool, UserInfo } from '../core/types.js';
import { randomId } from '../core/util.js';

const SVGNS = 'http://www.w3.org/2000/svg';
const TOOLS: Tool[] = ['pen', 'eraser', 'line', 'rect', 'ellipse', 'text', 'select'];
const TOOL_LABELS: Record<Tool, string> = { pen: 'Pen', eraser: 'Eraser', line: 'Line', rect: 'Rect', ellipse: 'Ellipse', text: 'Text', select: 'Select' };
const SWATCHES = ['#1e1e1e', '#e03131', '#2f9e44', '#1971c2', '#f08c00'];
const WIDTHS = [1, 2, 4, 8, 16, 32];
const LIVE_INTERVAL_MS = 50;
const ERASER_RADIUS_PX = 10;
const DOUBLE_TAP_MS = 400;

export interface PointerDebugDetail {
  phase: 'down' | 'move' | 'up' | 'cancel' | 'hover' | 'stroke-cancel';
  pointerId: number;
  pointerType: string;
  pressure: number;
  width: number;
  height: number;
  buttons: number;
  isPrimary: boolean;
  accepted: boolean;
  reason: string;
  time: number;
}

interface Gesture {
  pointerId: number;
  pointerType: string;
  kind: 'draw' | 'shape' | 'erase' | 'move' | 'lasso' | 'text';
  inv: DOMMatrix;
  scale: number;
  x0: number;
  y0: number;
  x: number;
  y: number;
  obj?: StrokeObject | ShapeObject;
  el?: SVGElement;
  erased?: Set<string>;
  lasso?: number[];
  moved?: boolean;
  lastLive: number;
  sentLen: number;
}

interface Preview {
  clientId: string;
  obj: InkObject;
  el: SVGElement;
}

const STYLE = `
:host { display: block; position: relative; height: 100%; min-height: 150px; outline: none;
  -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; -webkit-tap-highlight-color: transparent; }
.wrap { display: flex; flex-direction: column; width: 100%; height: 100%; }
.toolbar { display: none; flex-wrap: wrap; gap: 4px; padding: 4px; background: #f1f3f5; border-bottom: 1px solid #ced4da;
  font: 14px system-ui, sans-serif; align-items: center; }
:host([toolbar]:not([readonly])) .toolbar { display: flex; }
.toolbar button, .toolbar select, .toolbar input { min-width: 44px; min-height: 44px; box-sizing: border-box; font: inherit;
  border: 1px solid #adb5bd; border-radius: 6px; background: #fff; color: #212529; padding: 0 8px; touch-action: manipulation; }
.toolbar button[aria-pressed="true"] { background: #1971c2; border-color: #1971c2; color: #fff; }
.toolbar button:disabled { opacity: .4; }
.toolbar .sw { width: 44px; padding: 0; }
.toolbar .sw[aria-pressed="true"] { outline: 3px solid #1971c2; outline-offset: -6px; }
.toolbar input[type=color] { padding: 2px; width: 52px; }
.toolbar .sep { width: 1px; align-self: stretch; background: #ced4da; margin: 0 2px; }
.stage { position: relative; flex: 1; min-height: 0; background: #dee2e6; overflow: hidden;
  touch-action: none; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
svg { position: absolute; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; }
.page { fill: #fff; stroke: #adb5bd; stroke-width: 1px; vector-effect: non-scaling-stroke; }
.sel { fill: none; stroke: #1971c2; stroke-width: 1.5px; stroke-dasharray: 6 4; vector-effect: non-scaling-stroke; pointer-events: none; }
.lasso { fill: rgba(25,113,194,.08); stroke: #1971c2; stroke-width: 1px; stroke-dasharray: 4 3; vector-effect: non-scaling-stroke; }
.preview { opacity: .75; }
text { white-space: pre; }
.editor { position: absolute; display: none; margin: 0; padding: 0 2px; border: 1px dashed #1971c2; background: rgba(255,255,255,.85);
  outline: none; line-height: 1.15; min-width: 4em; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  -webkit-user-select: text; user-select: text; touch-action: manipulation; }
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text !== undefined) e.textContent = text;
  return e;
}

function svgEl(tag: string, attrs: Record<string, string> = {}): SVGElement {
  const e = document.createElementNS(SVGNS, tag) as SVGElement;
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

function createObjectEl(o: InkObject): SVGElement {
  const node = objectToNode(o);
  const e = svgEl(node.tag);
  for (const [k, v] of Object.entries(node.attrs)) if (k !== 'xml:space') e.setAttribute(k, v);
  if (node.text !== undefined) e.textContent = node.text;
  return e;
}

function loadUser(): UserInfo {
  let id = '';
  try {
    id = localStorage.getItem('ink-canvas-user-id') ?? '';
    if (!id) localStorage.setItem('ink-canvas-user-id', (id = randomId(10)));
  } catch {
    id = randomId(10);
  }
  return { id, name: `Guest-${id.slice(0, 4)}`, color: `hsl(${parseInt(id.slice(0, 4), 36) % 360} 70% 45%)` };
}

export class InkCanvasElement extends HTMLElement {
  static observedAttributes = ['width', 'height', 'readonly', 'input-mode', 'toolbar'];

  private engine = new SyncEngine();
  private palm = new PalmFilter();
  private user: UserInfo = loadUser();
  private _tool: Tool = 'pen';
  private _color = '#1e1e1e';
  private _width = 4;

  private root: ShadowRoot;
  private stage!: HTMLDivElement;
  private svg!: SVGSVGElement;
  private pageRect!: SVGElement;
  private gObjects!: SVGGElement;
  private gPreview!: SVGGElement;
  private gLive!: SVGGElement;
  private gOverlay!: SVGGElement;
  private selRect!: SVGElement;
  private toolbarEl!: HTMLDivElement;
  private editor!: HTMLInputElement;

  private els = new Map<string, { obj: InkObject; el: SVGElement }>();
  private boxCache = new WeakMap<InkObject, Box>();
  private selection = new Set<string>();
  private previews = new Map<string, Preview>();
  private g: Gesture | null = null;
  private rafPending = false;
  private drawRaf = 0;
  private editing: { x: number; y: number; size: number; color: string; id?: string } | null = null;
  private lastTap = { id: '', time: 0 };

  constructor() {
    super();
    this.root = this.attachShadow({ mode: 'open' });
    this.build();
    const e = this.engine;
    e.onChange = (source) => {
      if (source === 'local') this.render();
      else this.scheduleRender();
      this.emit('ink-change', { source });
    };
    e.onHistory = () => {
      this.updateToolbar();
      this.emit('ink-history-change', { canUndo: e.canUndo(), canRedo: e.canRedo() });
    };
    e.onStatus = (status) => this.emit('ink-connection', { status });
    e.onPeers = (peers) => {
      const ids = new Set(peers.map((p) => p.clientId));
      for (const [k, p] of this.previews) if (!ids.has(p.clientId)) this.dropPreview(k);
      this.emit('ink-peers', { peers: peers.map((p) => ({ ...p, self: p.clientId === e.clientId })) });
    };
    e.onLive = (m) => this.onLive(m);
    e.onError = (m) => console.warn('[ink-canvas]', m);
  }

  // ------------------------------------------------------------------ lifecycle

  connectedCallback(): void {
    if (!this.hasAttribute('tabindex')) this.tabIndex = 0;
    window.addEventListener('pointerup', this.onWindowPointerEnd, true);
    window.addEventListener('pointercancel', this.onWindowPointerEnd, true);
    this.applySize();
    this.render();
  }

  disconnectedCallback(): void {
    window.removeEventListener('pointerup', this.onWindowPointerEnd, true);
    window.removeEventListener('pointercancel', this.onWindowPointerEnd, true);
    this.cancelGesture('element removed');
  }

  attributeChangedCallback(name: string): void {
    if (name === 'width' || name === 'height') this.applySize();
    else if (name === 'readonly') {
      this.palm.readonly = this.readonly;
      if (this.readonly) {
        this.cancelGesture('readonly');
        this.closeEditor(false);
        this.setSelection([]);
      }
    } else if (name === 'input-mode') this.palm.mode = this.inputMode;
  }

  // ------------------------------------------------------------------ public API

  get tool(): Tool {
    return this._tool;
  }
  set tool(t: Tool) {
    if (!TOOLS.includes(t) || t === this._tool) return;
    this.cancelGesture('tool changed');
    this._tool = t;
    if (t !== 'select') this.setSelection([]);
    this.toolChanged();
  }
  get color(): string {
    return this._color;
  }
  set color(c: string) {
    if (typeof c !== 'string' || !c || c === this._color) return;
    this._color = c.slice(0, 64);
    this.toolChanged();
  }
  get strokeWidth(): number {
    return this._width;
  }
  set strokeWidth(w: number) {
    const v = Math.max(0.5, Math.min(200, Number(w) || 1));
    if (v === this._width) return;
    this._width = v;
    this.toolChanged();
  }
  get readonly(): boolean {
    return this.hasAttribute('readonly');
  }
  set readonly(v: boolean) {
    this.toggleAttribute('readonly', !!v);
  }
  // Note: shadows HTMLElement.inputMode (virtual-keyboard hint), as required by the shared API.
  override get inputMode(): InputMode {
    const m = this.getAttribute('input-mode');
    return m === 'any' || m === 'pen-only' ? m : 'auto';
  }
  override set inputMode(m: InputMode) {
    this.setAttribute('input-mode', m);
  }
  get penDetected(): boolean {
    return this.palm.penDetected;
  }
  /** Heuristic palm-rejection thresholds (variant D). Assign a partial object to change. */
  get palmConfig(): PalmConfig {
    return { ...this.palm.config };
  }
  set palmConfig(c: Partial<PalmConfig>) {
    this.palm.config = { ...this.palm.config, ...c };
  }
  /** Forget that a pen was seen (fingers draw again in auto mode until the next pen event). */
  resetPenDetection(): void {
    this.palm.resetPenDetection();
  }
  get connectionStatus(): ConnectionStatus {
    return this.engine.status;
  }
  get peers(): Peer[] {
    return this.engine.peers.slice();
  }
  get pageWidth(): number {
    return Number(this.getAttribute('width')) > 0 ? Number(this.getAttribute('width')) : 1600;
  }
  get pageHeight(): number {
    return Number(this.getAttribute('height')) > 0 ? Number(this.getAttribute('height')) : 1000;
  }

  undo(): void {
    this.cancelGesture('undo');
    this.engine.undo();
  }
  redo(): void {
    this.cancelGesture('redo');
    this.engine.redo();
  }
  canUndo(): boolean {
    return this.engine.canUndo();
  }
  canRedo(): boolean {
    return this.engine.canRedo();
  }
  clear(): void {
    this.cancelGesture('clear');
    this.setSelection([]);
    this.engine.perform({ type: 'clear' });
  }
  deleteSelection(): void {
    if (!this.selection.size) return;
    const ids = [...this.selection];
    this.setSelection([]);
    this.engine.perform({ type: 'remove', ids });
  }

  toJSON(): InkDocument {
    return { format: 'ink-canvas', version: 1, width: this.pageWidth, height: this.pageHeight, objects: this.engine.doc.objects.slice() };
  }
  /** Replace the document (validated; throws on invalid input). Syncs and is undoable. */
  loadJSON(doc: InkDocument): void {
    const v = validateDocument(doc);
    this.cancelGesture('load');
    this.setSelection([]);
    this.engine.load(v.objects);
  }
  exportSVG(opts: { background?: string } = {}): string {
    return documentToSvg(this.engine.doc.objects, this.pageWidth, this.pageHeight, opts.background);
  }
  async exportPNG(opts: { scale?: number; background?: string } = {}): Promise<Blob> {
    const scale = opts.scale ?? 1;
    const bg = opts.background ?? '#ffffff';
    const svg = documentToSvg(this.engine.doc.objects, this.pageWidth, this.pageHeight, bg === 'transparent' ? undefined : bg);
    const img = new Image();
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('could not rasterize SVG'));
    });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(this.pageWidth * scale);
    canvas.height = Math.round(this.pageHeight * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas 2d unavailable');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png'));
  }

  connect(transport: InkTransport, opts: { room: string; user?: { id?: string; name?: string; color?: string } }): Promise<void> {
    const u = opts.user ?? {};
    this.user = { id: u.id || this.user.id, name: u.name || this.user.name, color: u.color || this.user.color };
    return this.engine.connect(transport, opts.room, this.user);
  }
  disconnect(): void {
    this.engine.disconnect();
    for (const k of [...this.previews.keys()]) this.dropPreview(k);
  }

  // ------------------------------------------------------------------ DOM setup

  private build(): void {
    const style = el('style', {}, STYLE);
    const wrap = el('div', { class: 'wrap' });
    this.toolbarEl = el('div', { class: 'toolbar', part: 'toolbar', role: 'toolbar' });
    this.buildToolbar();
    this.stage = el('div', { class: 'stage', part: 'stage' });
    this.svg = svgEl('svg', { preserveAspectRatio: 'xMidYMid meet' }) as SVGSVGElement;
    this.pageRect = svgEl('rect', { class: 'page', x: '0', y: '0' });
    this.gObjects = svgEl('g') as SVGGElement;
    this.gPreview = svgEl('g', { class: 'preview' }) as SVGGElement;
    this.gLive = svgEl('g') as SVGGElement;
    this.gOverlay = svgEl('g') as SVGGElement;
    this.selRect = svgEl('rect', { class: 'sel', visibility: 'hidden' });
    this.gOverlay.append(this.selRect);
    this.svg.append(this.pageRect, this.gObjects, this.gPreview, this.gLive, this.gOverlay);
    this.editor = el('input', { class: 'editor', type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
    this.stage.append(this.svg, this.editor);
    wrap.append(this.toolbarEl, this.stage);
    this.root.append(style, wrap);

    const s = this.svg;
    s.addEventListener('pointerdown', this.onPointerDown);
    s.addEventListener('pointermove', this.onPointerMove);
    s.addEventListener('pointerup', this.onPointerUp);
    s.addEventListener('pointercancel', this.onPointerCancel);
    s.addEventListener('lostpointercapture', this.onLostCapture);
    // iOS Safari: pointer events + touch-action:none are not enough to stop the
    // long-press magnifier/callout, Scribble, double-tap zoom and rubber-banding.
    // Non-passive touch listeners that preventDefault do (except over the text editor).
    const stopTouch = (ev: Event) => {
      if (ev.target !== this.editor && ev.cancelable) ev.preventDefault();
    };
    for (const t of ['touchstart', 'touchmove', 'touchend']) this.stage.addEventListener(t, stopTouch, { passive: false });
    for (const t of ['contextmenu', 'selectstart', 'dragstart', 'gesturestart', 'gesturechange'])
      this.stage.addEventListener(t, (ev) => ev.target !== this.editor && ev.preventDefault());
    this.addEventListener('keydown', this.onKeyDown);

    this.editor.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') {
        ev.preventDefault();
        this.closeEditor(true);
      } else if (ev.key === 'Escape') this.closeEditor(false);
    });
    this.editor.addEventListener('blur', () => this.closeEditor(true));
  }

  private buildToolbar(): void {
    const tb = this.toolbarEl;
    for (const t of TOOLS) tb.append(el('button', { type: 'button', 'data-tool': t, 'aria-pressed': 'false' }, TOOL_LABELS[t]));
    tb.append(el('span', { class: 'sep' }));
    for (const c of SWATCHES) {
      const b = el('button', { type: 'button', class: 'sw', 'data-color': c, title: c, 'aria-label': `color ${c}` });
      b.style.background = c;
      tb.append(b);
    }
    const color = el('input', { type: 'color', 'data-role': 'color', title: 'Custom color' });
    color.addEventListener('input', () => (this.color = color.value));
    const width = el('select', { 'data-role': 'width', title: 'Stroke width' });
    for (const w of WIDTHS) width.append(el('option', { value: String(w) }, `${w}px`));
    width.addEventListener('change', () => (this.strokeWidth = Number(width.value)));
    tb.append(color, width, el('span', { class: 'sep' }));
    for (const [act, label] of [['undo', 'Undo'], ['redo', 'Redo'], ['delete', 'Delete'], ['clear', 'Clear']])
      tb.append(el('button', { type: 'button', 'data-act': act }, label));
    tb.addEventListener('click', (ev) => {
      const b = (ev.target as HTMLElement).closest('button');
      if (!b) return;
      if (b.dataset.tool) this.tool = b.dataset.tool as Tool;
      else if (b.dataset.color) this.color = b.dataset.color;
      else if (b.dataset.act === 'undo') this.undo();
      else if (b.dataset.act === 'redo') this.redo();
      else if (b.dataset.act === 'delete') this.deleteSelection();
      else if (b.dataset.act === 'clear') this.clear();
    });
    this.updateToolbar();
  }

  private updateToolbar(): void {
    const tb = this.toolbarEl;
    tb.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === this._tool)));
    tb.querySelectorAll<HTMLButtonElement>('[data-color]').forEach((b) =>
      b.setAttribute('aria-pressed', String(b.dataset.color!.toLowerCase() === this._color.toLowerCase())),
    );
    const color = tb.querySelector<HTMLInputElement>('[data-role=color]')!;
    if (/^#[0-9a-f]{6}$/i.test(this._color)) color.value = this._color;
    const width = tb.querySelector<HTMLSelectElement>('[data-role=width]')!;
    if (!WIDTHS.includes(this._width) && !width.querySelector(`option[value="${this._width}"]`))
      width.append(el('option', { value: String(this._width) }, `${this._width}px`));
    width.value = String(this._width);
    const set = (act: string, enabled: boolean) => {
      const b = tb.querySelector<HTMLButtonElement>(`[data-act=${act}]`);
      if (b) b.disabled = !enabled;
    };
    set('undo', this.engine.canUndo());
    set('redo', this.engine.canRedo());
    set('delete', this.selection.size > 0);
  }

  private toolChanged(): void {
    this.updateToolbar();
    this.emit('ink-tool-change', { tool: this._tool, color: this._color, strokeWidth: this._width });
  }

  private applySize(): void {
    const w = this.pageWidth, h = this.pageHeight;
    this.svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    this.pageRect.setAttribute('width', String(w));
    this.pageRect.setAttribute('height', String(h));
  }

  private emit(type: string, detail: unknown): void {
    this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
  }

  // ------------------------------------------------------------------ rendering

  private scheduleRender(): void {
    if (this.rafPending) return;
    this.rafPending = true;
    requestAnimationFrame(() => {
      this.rafPending = false;
      this.render();
    });
  }

  private render(): void {
    const objects = this.engine.doc.objects;
    const ids = new Set<string>();
    for (const o of objects) ids.add(o.id);
    for (const [id, rec] of this.els) {
      if (!ids.has(id)) {
        rec.el.remove();
        this.els.delete(id);
      }
    }
    const kids = this.gObjects.childNodes;
    objects.forEach((o, i) => {
      let rec = this.els.get(o.id);
      if (!rec) {
        rec = { obj: o, el: createObjectEl(o) };
        this.els.set(o.id, rec);
      } else if (rec.obj !== o) {
        const n = createObjectEl(o);
        rec.el.replaceWith(n);
        rec.el = n;
        rec.obj = o;
      }
      if (kids[i] !== rec.el) this.gObjects.insertBefore(rec.el, kids[i] ?? null);
    });
    // keep transient state consistent with the new document
    if (this.g?.erased) for (const id of this.g.erased) this.els.get(id)?.el.setAttribute('visibility', 'hidden');
    if (this.editing?.id) this.els.get(this.editing.id)?.el.setAttribute('visibility', 'hidden');
    for (const [k, p] of this.previews) if (ids.has(p.obj.id)) this.dropPreview(k);
    const sel = [...this.selection].filter((id) => ids.has(id));
    if (sel.length !== this.selection.size) this.setSelection(sel);
    else this.updateSelectionBox();
  }

  private measure: TextMeasure = (o) => {
    const rec = this.els.get(o.id);
    if (!rec || o.type !== 'text') return null;
    try {
      const b = (rec.el as SVGGraphicsElement).getBBox(); // real font metrics from the SVG engine
      return b.width || b.height ? { x: b.x, y: b.y, w: b.width, h: b.height } : null;
    } catch {
      return null;
    }
  };

  private box(o: InkObject): Box {
    let b = this.boxCache.get(o);
    if (!b) {
      b = bbox(o, this.measure);
      this.boxCache.set(o, b);
    }
    return b;
  }

  private setSelection(ids: Iterable<string>): void {
    this.selection = new Set(ids);
    this.updateSelectionBox();
    this.updateToolbar();
  }

  private updateSelectionBox(dx = 0, dy = 0): void {
    const objs = [...this.selection].map((id) => this.engine.doc.get(id)).filter((o): o is InkObject => !!o);
    const u = unionBox(objs.map((o) => this.box(o)));
    if (!u) {
      this.selRect.setAttribute('visibility', 'hidden');
      return;
    }
    const pad = 6 / this.currentScale();
    this.selRect.setAttribute('x', String(u.x + dx - pad));
    this.selRect.setAttribute('y', String(u.y + dy - pad));
    this.selRect.setAttribute('width', String(u.w + pad * 2));
    this.selRect.setAttribute('height', String(u.h + pad * 2));
    this.selRect.setAttribute('visibility', 'visible');
  }

  private currentScale(): number {
    return this.svg.getScreenCTM()?.a || 1;
  }

  // ---- remote live previews
  private onLive(m: ServerLiveMsg): void {
    const key = `${m.clientId}:${m.id}`;
    if (!m.obj) return this.dropPreview(key);
    if (this.engine.doc.has(m.id)) return;
    const prev = this.previews.get(key);
    let obj = m.obj;
    if (obj.type === 'stroke' && m.offset) {
      if (!prev || prev.obj.type !== 'stroke' || prev.obj.points.length !== m.offset) return; // gap: wait for the final op
      obj = { ...obj, points: prev.obj.points.concat(obj.points) };
    }
    const e = createObjectEl(obj);
    if (prev) prev.el.replaceWith(e);
    else this.gPreview.append(e);
    this.previews.set(key, { clientId: m.clientId, obj, el: e });
  }

  private dropPreview(key: string): void {
    const p = this.previews.get(key);
    if (p) {
      p.el.remove();
      this.previews.delete(key);
    }
  }

  // ------------------------------------------------------------------ input

  private info(e: PointerEvent): PointerInfo {
    return {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      button: e.button,
      buttons: e.buttons,
      isPrimary: e.isPrimary,
      width: e.width,
      height: e.height,
      timeStamp: e.timeStamp,
    };
  }

  private debug(e: PointerEvent, phase: PointerDebugDetail['phase'], accepted: boolean, reason: string): void {
    const detail: PointerDebugDetail = {
      phase,
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      pressure: e.pressure,
      width: e.width,
      height: e.height,
      buttons: e.buttons,
      isPrimary: e.isPrimary,
      accepted,
      reason,
      time: Date.now(),
    };
    this.emit('ink-pointer', detail);
  }

  private penEvent(d: Decision): void {
    if (d.penDetectedNow) this.emit('ink-pen-detected', { penDetected: true });
  }

  private toLogical(g: { inv: DOMMatrix }, e: { clientX: number; clientY: number }): { x: number; y: number } {
    const m = g.inv;
    const x = m.a * e.clientX + m.c * e.clientY + m.e;
    const y = m.b * e.clientX + m.d * e.clientY + m.f;
    return { x: Math.max(0, Math.min(this.pageWidth, x)), y: Math.max(0, Math.min(this.pageHeight, y)) };
  }

  private onPointerDown = (e: PointerEvent) => {
    if (this.editing) this.closeEditor(true);
    const d = this.palm.down(this.info(e));
    this.penEvent(d);
    if (d.cancelActive && this.g) this.cancelGesture(d.cancelActive, e);
    if (!d.accept) {
      this.debug(e, 'down', false, d.reason);
      if (e.pointerType === 'touch') e.preventDefault();
      return;
    }
    if (this.g) {
      this.debug(e, 'down', false, 'another pointer is already drawing');
      return;
    }
    this.debug(e, 'down', true, d.reason);
    e.preventDefault();
    this.focus({ preventScroll: true });
    this.begin(e);
  };

  private onPointerMove = (e: PointerEvent) => {
    const g = this.g;
    if (!g || g.pointerId !== e.pointerId) {
      if (e.pointerType === 'pen') {
        const d = this.palm.hover(this.info(e));
        this.penEvent(d);
        this.debug(e, 'hover', false, `pen hover (buttons=${e.buttons})`);
      } else if (e.pointerType === 'touch') this.debug(e, 'move', false, 'not the drawing pointer');
      return;
    }
    const d = this.palm.move(this.info(e));
    if (d.cancelActive) {
      this.cancelGesture(d.cancelActive, e);
      return;
    }
    this.debug(e, 'move', true, d.reason);
    const evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    for (const ce of evs.length ? evs : [e]) this.extend(this.toLogical(g, ce));
  };

  private onPointerUp = (e: PointerEvent) => {
    this.palm.up(this.info(e));
    const mine = this.g?.pointerId === e.pointerId;
    this.debug(e, 'up', mine, mine ? 'gesture end' : 'not drawing');
    if (mine) {
      this.extend(this.toLogical(this.g!, e));
      this.finishGesture();
    }
  };

  private onPointerCancel = (e: PointerEvent) => {
    this.palm.up(this.info(e));
    const g = this.g;
    if (!g || g.pointerId !== e.pointerId) {
      this.debug(e, 'cancel', false, 'pointercancel (not drawing)');
      return;
    }
    // Chrome/Android cancels palm contacts itself; discard touch strokes, keep pen/mouse work.
    if (e.pointerType === 'touch') this.cancelGesture('pointercancel from browser (touch stroke discarded)', e);
    else {
      this.debug(e, 'cancel', true, 'pointercancel (stroke kept)');
      this.finishGesture();
    }
  };

  private onLostCapture = (e: PointerEvent) => {
    if (this.g?.pointerId === e.pointerId) this.finishGesture();
  };

  private onWindowPointerEnd = (e: PointerEvent) => this.palm.up(this.info(e));

  private onKeyDown = (e: KeyboardEvent) => {
    if (this.readonly) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.redo();
      else this.undo();
    } else if (mod && k === 'y') {
      e.preventDefault();
      this.redo();
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (this.selection.size) {
        e.preventDefault();
        this.deleteSelection();
      }
    } else if (e.key === 'Escape') this.setSelection([]);
  };

  // ------------------------------------------------------------------ gestures

  private begin(e: PointerEvent): void {
    const ctm = this.svg.getScreenCTM();
    if (!ctm) return;
    const inv = ctm.inverse();
    const base = { pointerId: e.pointerId, pointerType: e.pointerType, inv, scale: ctm.a || 1, lastLive: 0, sentLen: 0 };
    const p = this.toLogical(base, e);
    const g: Gesture = { ...base, kind: 'draw', x0: p.x, y0: p.y, x: p.x, y: p.y };
    try {
      this.svg.setPointerCapture(e.pointerId);
    } catch {
      /* pointer may already be gone */
    }
    const common = { id: randomId(), author: this.user.id, color: this._color, width: this._width };
    switch (this._tool) {
      case 'pen':
        g.obj = { ...common, type: 'stroke', points: [round(p.x), round(p.y)] };
        break;
      case 'line':
      case 'rect':
      case 'ellipse':
        g.kind = 'shape';
        g.obj = { ...common, type: this._tool, x1: round(p.x), y1: round(p.y), x2: round(p.x), y2: round(p.y) };
        break;
      case 'eraser':
        g.kind = 'erase';
        g.erased = new Set();
        break;
      case 'text':
        g.kind = 'text';
        break;
      case 'select': {
        const hit = this.hitAt(p.x, p.y, 8 / g.scale);
        if (hit) {
          const now = Date.now();
          if (hit.type === 'text' && this.lastTap.id === hit.id && now - this.lastTap.time < DOUBLE_TAP_MS) {
            this.lastTap = { id: '', time: 0 };
            this.setSelection([]);
            this.openEditor(hit.x, hit.y, hit);
            return;
          }
          this.lastTap = { id: hit.id, time: now };
          if (!this.selection.has(hit.id)) this.setSelection([hit.id]);
          g.kind = 'move';
        } else {
          g.kind = 'lasso';
          g.lasso = [p.x, p.y];
          g.el = svgEl('polyline', { class: 'lasso' });
          this.gOverlay.append(g.el);
          this.setSelection([]);
        }
        break;
      }
    }
    this.g = g;
    if (g.obj) {
      g.el = createObjectEl(g.obj);
      this.gLive.append(g.el);
    }
    if (g.kind === 'erase') this.eraseAlong(p.x, p.y, p.x, p.y);
  }

  private extend(p: { x: number; y: number }): void {
    const g = this.g;
    if (!g) return;
    const px = round(p.x), py = round(p.y);
    switch (g.kind) {
      case 'draw': {
        const pts = (g.obj as StrokeObject).points;
        const lx = pts[pts.length - 2], ly = pts[pts.length - 1];
        const min = 0.75 / g.scale; // ~0.75 screen px
        if ((px - lx) ** 2 + (py - ly) ** 2 < min * min) return;
        pts.push(px, py);
        this.scheduleLiveDraw();
        break;
      }
      case 'shape': {
        const o = g.obj as ShapeObject;
        o.x2 = px;
        o.y2 = py;
        this.scheduleLiveDraw();
        break;
      }
      case 'erase':
        this.eraseAlong(g.x, g.y, px, py);
        break;
      case 'move': {
        const dx = px - g.x0, dy = py - g.y0;
        if (!g.moved && Math.hypot(dx, dy) * g.scale < 3) break;
        g.moved = true;
        for (const id of this.selection) this.els.get(id)?.el.setAttribute('transform', `translate(${dx} ${dy})`);
        this.updateSelectionBox(dx, dy);
        break;
      }
      case 'lasso':
        g.lasso!.push(px, py);
        g.el!.setAttribute('points', g.lasso!.join(' '));
        break;
      case 'text':
        break;
    }
    g.x = px;
    g.y = py;
  }

  /** Coalesce DOM updates of the in-progress object to one per frame, and throttle live sync. */
  private scheduleLiveDraw(): void {
    if (this.drawRaf) return;
    this.drawRaf = requestAnimationFrame(() => {
      this.drawRaf = 0;
      const g = this.g;
      if (!g?.obj || !g.el) return;
      const o = g.obj;
      if (o.type === 'stroke') g.el.setAttribute('d', pathD(o.points));
      else {
        const n = createObjectEl(o);
        g.el.replaceWith(n);
        g.el = n;
      }
      const now = performance.now();
      if (now - g.lastLive >= LIVE_INTERVAL_MS) {
        g.lastLive = now;
        if (o.type === 'stroke') {
          if (o.points.length > g.sentLen) {
            this.engine.sendLive(o.id, { ...o, points: o.points.slice(g.sentLen) }, g.sentLen);
            g.sentLen = o.points.length;
          }
        } else this.engine.sendLive(o.id, { ...o });
      }
    });
  }

  private hitAt(x: number, y: number, r: number): InkObject | null {
    const objs = this.engine.doc.objects;
    for (let i = objs.length - 1; i >= 0; i--) {
      const o = objs[i];
      const b = this.box(o);
      if (x < b.x - r || x > b.x + b.w + r || y < b.y - r || y > b.y + b.h + r) continue;
      if (hitTest(o, x, y, r, this.measure)) return o;
    }
    return null;
  }

  private eraseAlong(x0: number, y0: number, x1: number, y1: number): void {
    const g = this.g!;
    const r = ERASER_RADIUS_PX / g.scale;
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / (r / 2)));
    const objs = this.engine.doc.objects;
    for (let s = 1; s <= steps; s++) {
      const x = x0 + ((x1 - x0) * s) / steps, y = y0 + ((y1 - y0) * s) / steps;
      for (const o of objs) {
        if (g.erased!.has(o.id)) continue;
        const b = this.box(o);
        if (x < b.x - r || x > b.x + b.w + r || y < b.y - r || y > b.y + b.h + r) continue;
        if (hitTest(o, x, y, r, this.measure)) {
          g.erased!.add(o.id);
          this.els.get(o.id)?.el.setAttribute('visibility', 'hidden');
        }
      }
    }
  }

  private finishGesture(): void {
    const g = this.g;
    if (!g) return;
    this.g = null;
    if (this.drawRaf) cancelAnimationFrame(this.drawRaf);
    this.drawRaf = 0;
    try {
      this.svg.releasePointerCapture(g.pointerId);
    } catch {
      /* ignore */
    }
    switch (g.kind) {
      case 'draw':
      case 'shape': {
        const o = g.obj!;
        const tiny = o.type !== 'stroke' && Math.hypot(o.x2 - o.x1, o.y2 - o.y1) * g.scale < 2;
        if (tiny) this.engine.sendLive(o.id, null);
        else this.engine.perform({ type: 'add', objects: [o] });
        g.el?.remove();
        break;
      }
      case 'erase':
        if (g.erased!.size) this.engine.perform({ type: 'remove', ids: [...g.erased!] });
        break;
      case 'move': {
        const dx = round(g.x - g.x0), dy = round(g.y - g.y0);
        for (const id of this.selection) this.els.get(id)?.el.removeAttribute('transform');
        if (g.moved && (dx || dy)) this.engine.perform({ type: 'move', ids: [...this.selection], dx, dy });
        this.updateSelectionBox();
        break;
      }
      case 'lasso': {
        g.el?.remove();
        const lasso = g.lasso!;
        this.setSelection(this.engine.doc.objects.filter((o) => inLasso(o, lasso, this.measure)).map((o) => o.id));
        break;
      }
      case 'text': {
        if (Math.hypot(g.x - g.x0, g.y - g.y0) * g.scale > 10) break;
        const hit = this.hitAt(g.x0, g.y0, 4 / g.scale);
        if (hit?.type === 'text') this.openEditor(hit.x, hit.y, hit);
        else this.openEditor(g.x0, g.y0 + this.textSize() * 0.35);
        break;
      }
    }
  }

  private cancelGesture(reason: string, e?: PointerEvent): void {
    const g = this.g;
    if (!g) return;
    this.g = null;
    if (this.drawRaf) cancelAnimationFrame(this.drawRaf);
    this.drawRaf = 0;
    try {
      this.svg.releasePointerCapture(g.pointerId);
    } catch {
      /* ignore */
    }
    if (g.obj) this.engine.sendLive(g.obj.id, null);
    g.el?.remove();
    if (g.erased) for (const id of g.erased) this.els.get(id)?.el.removeAttribute('visibility');
    if (g.kind === 'move') {
      for (const id of this.selection) this.els.get(id)?.el.removeAttribute('transform');
      this.updateSelectionBox();
    }
    if (e) this.debug(e, 'stroke-cancel', false, `stroke cancelled: ${reason}`);
    else
      this.emit('ink-pointer', {
        phase: 'stroke-cancel', pointerId: g.pointerId, pointerType: g.pointerType, pressure: 0, width: 0, height: 0,
        buttons: 0, isPrimary: true, accepted: false, reason: `stroke cancelled: ${reason}`, time: Date.now(),
      } satisfies PointerDebugDetail);
  }

  // ------------------------------------------------------------------ text editing

  private textSize(): number {
    return Math.round(16 + this._width * 4);
  }

  private openEditor(x: number, y: number, existing?: TextObject): void {
    const ctm = this.svg.getScreenCTM();
    if (!ctm) return;
    const size = existing?.size ?? this.textSize();
    const color = existing?.color ?? this._color;
    this.editing = { x, y, size, color, id: existing?.id };
    if (existing) this.els.get(existing.id)?.el.setAttribute('visibility', 'hidden');
    const stageRect = this.stage.getBoundingClientRect();
    const px = size * ctm.a;
    const ed = this.editor;
    ed.value = existing?.text ?? '';
    // iOS Safari zooms the page when focusing an input with font-size < 16px, so
    // render the editor at >= 16px and scale it down visually instead.
    const fontPx = Math.max(16, px);
    const k = px / fontPx;
    ed.style.fontSize = `${fontPx}px`;
    ed.style.transformOrigin = '0 0';
    ed.style.transform = k < 1 ? `scale(${k})` : '';
    ed.style.color = color;
    ed.style.left = `${ctm.a * x + ctm.e - stageRect.left - 3}px`;
    ed.style.top = `${ctm.d * y + ctm.f - stageRect.top - px * 0.95}px`;
    ed.style.width = `${Math.max(120 / k, (ed.value.length + 4) * fontPx * 0.6)}px`;
    ed.style.display = 'block';
    ed.focus({ preventScroll: true });
  }

  private closeEditor(commit: boolean): void {
    const ed = this.editing;
    if (!ed) return;
    this.editing = null;
    const text = this.editor.value;
    this.editor.style.display = 'none';
    this.editor.blur();
    if (ed.id) this.els.get(ed.id)?.el.removeAttribute('visibility');
    if (!commit) return;
    if (ed.id) {
      const cur = this.engine.doc.get(ed.id);
      if (!cur || cur.type !== 'text') return;
      if (!text.trim()) this.engine.perform({ type: 'remove', ids: [ed.id] });
      else if (text !== cur.text) this.engine.perform({ type: 'update', id: ed.id, props: { text } });
    } else if (text.trim()) {
      const obj: TextObject = { id: randomId(), author: this.user.id, color: ed.color, type: 'text', x: round(ed.x), y: round(ed.y), size: ed.size, text: text.slice(0, 5000) };
      this.engine.perform({ type: 'add', objects: [obj] });
    }
  }
}
