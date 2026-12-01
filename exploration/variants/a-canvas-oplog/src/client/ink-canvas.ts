// <ink-canvas> Web Component: Canvas 2D rendering, op-log sync, sticky pen mode.
import { newId, round, sanitizeDocument, translateObject, type InkDocument, type InkObject, type InputMode, type ShapeObj, type StrokeObj, type TextObj, type Tool } from '../shared/model.ts';
import type { PeerInfo, UserInfo } from '../shared/protocol.ts';
import { InputPolicy, type Decision } from './input.ts';
import { bbox, drawObject, hitTest, pointInPolygon, toSVG } from './render.ts';
import { InkStore, type ConnectionStatus } from './store.ts';
import type { InkTransport } from './transport.ts';

const TOOLS: Tool[] = ['pen', 'eraser', 'line', 'rect', 'ellipse', 'text', 'select'];
const TOOL_LABEL: Record<Tool, string> = { pen: 'Pen', eraser: 'Eraser', line: 'Line', rect: 'Rect', ellipse: 'Ellipse', text: 'Text', select: 'Select' };
const SWATCHES = ['#111111', '#e53935', '#1e88e5', '#43a047', '#fb8c00', '#8e24aa'];
const WIDTHS = [2, 4, 8, 16, 32];
const LIVE_INTERVAL = 50;

type Gesture =
  | { kind: 'stroke'; obj: StrokeObj; sent: number; started: boolean }
  | { kind: 'shape'; obj: ShapeObj }
  | { kind: 'erase'; x: number; y: number }
  | { kind: 'lasso'; pts: number[] }
  | { kind: 'move'; x0: number; y0: number; dx: number; dy: number; tapId: string | null; wasSelected: boolean }
  | { kind: 'tap'; x: number; y: number };

export interface PointerDebugInfo {
  event: string; pointerType: string; pointerId: number; pressure: number; width: number; height: number;
  buttons: number; isPrimary: boolean; accepted: boolean; reason: string;
}

const STYLE = `
:host { display: flex; flex-direction: column; height: 480px; position: relative; box-sizing: border-box;
  user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; -webkit-tap-highlight-color: transparent;
  outline: none; background: #e9e9ec; font: 14px system-ui, sans-serif; }
.toolbar { display: flex; flex-wrap: wrap; gap: 4px; padding: 4px; background: #f7f7f8; border-bottom: 1px solid #ccc; align-items: center; }
.toolbar[hidden] { display: none; }
.toolbar button, .toolbar select { min-width: 44px; min-height: 44px; font: inherit; border: 1px solid #bbb; border-radius: 6px; background: #fff; padding: 0 8px; touch-action: manipulation; }
.toolbar button[aria-pressed="true"] { background: #1e88e5; color: #fff; border-color: #1565c0; }
.toolbar button:disabled { opacity: .4; }
.toolbar .sw { width: 44px; padding: 0; }
.toolbar .sw span { display: inline-block; width: 24px; height: 24px; border-radius: 50%; vertical-align: middle; border: 1px solid rgba(0,0,0,.2); }
.toolbar input[type=color] { width: 44px; height: 44px; padding: 2px; border: 1px solid #bbb; border-radius: 6px; background: #fff; }
.sep { width: 1px; align-self: stretch; background: #ccc; margin: 0 2px; }
.stage { flex: 1; min-height: 0; position: relative; overflow: hidden; }
.wrap { position: absolute; box-shadow: 0 1px 4px rgba(0,0,0,.25); background: #fff; touch-action: none; }
canvas { position: absolute; left: 0; top: 0; width: 100%; height: 100%; touch-action: none; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
textarea { position: absolute; margin: 0; padding: 0; border: 1px dashed #1e88e5; outline: none; background: rgba(255,255,255,.85);
  resize: none; overflow: hidden; white-space: pre; font-family: sans-serif; line-height: 1.25; min-width: 2em; user-select: text; -webkit-user-select: text; }
`;

let instanceCounter = 0;

export class InkCanvasElement extends HTMLElement {
  static observedAttributes = ['width', 'height', 'toolbar', 'readonly', 'input-mode'];

  private store: InkStore;
  private policy = new InputPolicy();
  private _tool: Tool = 'pen';
  private _color = '#111111';
  private _width = 4;
  private selection = new Set<string>();
  private gesture: Gesture | null = null;
  private eraserAt: { x: number; y: number } | null = null;
  private liveTimer: ReturnType<typeof setTimeout> | undefined;
  private editor: { el: HTMLTextAreaElement; obj: TextObj; existing: boolean } | null = null;
  private connectWaiters: { ok: () => void; fail: (e: Error) => void }[] = [];

  private root: ShadowRoot;
  private toolbarEl: HTMLDivElement;
  private stage: HTMLDivElement;
  private wrap: HTMLDivElement;
  private base: HTMLCanvasElement;
  private over: HTMLCanvasElement;
  private baseCtx: CanvasRenderingContext2D;
  private overCtx: CanvasRenderingContext2D;
  private cssScale = 1; // css px per logical unit
  private dpr = 1;
  private baseDirty = true;
  private overDirty = true;
  private raf = 0;
  private ro: ResizeObserver;

  constructor() {
    super();
    const clientId = `c${(++instanceCounter).toString(36)}${newId()}`.slice(0, 40);
    this.store = new InkStore(clientId);
    this.root = this.attachShadow({ mode: 'open' });
    this.root.innerHTML = `<style>${STYLE}</style><div class="toolbar" part="toolbar" hidden></div><div class="stage"><div class="wrap"><canvas class="base"></canvas><canvas class="over"></canvas></div></div>`;
    this.toolbarEl = this.root.querySelector('.toolbar')!;
    this.stage = this.root.querySelector('.stage')!;
    this.wrap = this.root.querySelector('.wrap')!;
    this.base = this.root.querySelector('.base')!;
    this.over = this.root.querySelector('.over')!;
    this.baseCtx = this.base.getContext('2d')!;
    this.overCtx = this.over.getContext('2d')!;
    this.ro = new ResizeObserver(() => this.layout());
    this.buildToolbar();
    this.bindInput();
    this.bindStore();
  }

  connectedCallback(): void {
    if (!this.hasAttribute('tabindex')) this.tabIndex = 0;
    this.ro.observe(this.stage);
    this.layout();
  }
  disconnectedCallback(): void { this.ro.disconnect(); cancelAnimationFrame(this.raf); this.raf = 0; }

  attributeChangedCallback(name: string): void {
    switch (name) {
      case 'width': case 'height': this.layout(); this.invalidate(true); break;
      case 'toolbar': this.updateToolbar(); break;
      case 'readonly': this.cancelGesture(); this.commitEditor(); this.setSelection([]); this.updateToolbar(); break;
      case 'input-mode': this.policy.mode = this.inputMode; this.cancelGesture(); break;
    }
  }

  // ================================================================ public API
  get tool(): Tool { return this._tool; }
  set tool(t: Tool) {
    if (!TOOLS.includes(t) || t === this._tool) return;
    this.commitEditor();
    this.cancelGesture();
    this._tool = t;
    if (t !== 'select') this.setSelection([]);
    this.updateToolbar();
    this.invalidate(false);
    this.emit('ink-tool-change', { tool: t });
  }
  get color(): string { return this._color; }
  set color(c: string) { this._color = String(c); this.updateToolbar(); this.emit('ink-tool-change', { tool: this._tool, color: this._color }); }
  get strokeWidth(): number { return this._width; }
  set strokeWidth(w: number) { const v = Number(w); if (v > 0 && v <= 200) { this._width = v; this.updateToolbar(); this.emit('ink-tool-change', { tool: this._tool, strokeWidth: v }); } }
  get readonly(): boolean { return this.hasAttribute('readonly'); }
  set readonly(v: boolean) { this.toggleAttribute('readonly', !!v); }
  get inputMode(): InputMode { const m = this.getAttribute('input-mode'); return m === 'any' || m === 'pen-only' ? m : 'auto'; }
  set inputMode(m: InputMode) { this.setAttribute('input-mode', m); }
  get penDetected(): boolean { return this.policy.penDetected; }
  get pageWidth(): number { return Math.max(1, Number(this.getAttribute('width')) || 1600); }
  get pageHeight(): number { return Math.max(1, Number(this.getAttribute('height')) || 1000); }
  get clientId(): string { return this.store.clientId; }
  get connectionStatus(): ConnectionStatus { return this.store.status; }
  get peers(): PeerInfo[] { return this.store.peers; }

  undo(): void { if (this.readonly) return; this.commitEditor(); this.cancelGesture(); this.store.history.undo(); }
  redo(): void { if (this.readonly) return; this.commitEditor(); this.cancelGesture(); this.store.history.redo(); }
  canUndo(): boolean { return this.store.history.canUndo(); }
  canRedo(): boolean { return this.store.history.canRedo(); }
  clear(): void {
    if (this.readonly) return;
    this.commitEditor(); this.cancelGesture();
    // Clear = delete everything this client currently sees (keeps concurrent peer additions; undo restores exactly this).
    const ids = this.store.list().map((o) => o.id);
    if (ids.length) this.store.applyLocal({ del: ids });
  }
  deleteSelection(): void {
    if (this.readonly || !this.selection.size) return;
    const ids = [...this.selection].filter((id) => this.store.get(id));
    this.setSelection([]);
    if (ids.length) this.store.applyLocal({ del: ids });
  }

  toJSON(): InkDocument {
    return { version: 1, width: this.pageWidth, height: this.pageHeight, objects: JSON.parse(JSON.stringify(this.store.list())) as InkObject[] };
  }
  loadJSON(doc: InkDocument): void {
    const d = sanitizeDocument(doc);
    if (!d) throw new Error('invalid ink document');
    if (this.store.status !== 'offline' && JSON.stringify(d.objects).length > 7e6) throw new Error('document too large to sync (> 7 MB of JSON)');
    this.commitEditor(); this.cancelGesture(); this.setSelection([]);
    if (d.width !== this.pageWidth) this.setAttribute('width', String(d.width));
    if (d.height !== this.pageHeight) this.setAttribute('height', String(d.height));
    this.store.replaceAll(d.objects);
  }
  exportSVG(): string { return toSVG(this.store.list(), this.pageWidth, this.pageHeight); }
  exportPNG(opts: { scale?: number; background?: string } = {}): Promise<Blob> {
    const scale = opts.scale ?? 1;
    const c = document.createElement('canvas');
    c.width = Math.round(this.pageWidth * scale);
    c.height = Math.round(this.pageHeight * scale);
    const ctx = c.getContext('2d')!;
    if (opts.background !== 'transparent') { ctx.fillStyle = opts.background ?? '#ffffff'; ctx.fillRect(0, 0, c.width, c.height); }
    ctx.scale(scale, scale);
    for (const o of this.store.list()) drawObject(ctx, o);
    return new Promise((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error('PNG encoding failed'))), 'image/png'));
  }

  connect(transport: InkTransport, opts: { room: string; user?: UserInfo }): Promise<void> {
    this.disconnect();
    const user = opts.user ?? {};
    this.store.author = (user.id || this.store.clientId).slice(0, 64);
    const p = new Promise<void>((ok, fail) => this.connectWaiters.push({ ok, fail }));
    this.store.attach(transport, opts.room, user);
    return p;
  }
  disconnect(): void {
    this.store.detach();
    for (const w of this.connectWaiters.splice(0)) w.fail(new Error('disconnected'));
  }

  // ================================================================ store wiring
  private bindStore(): void {
    const s = this.store;
    s.onchange = (source) => {
      for (const id of this.selection) if (!s.get(id)) this.selection.delete(id);
      this.invalidate(true);
      this.emit('ink-change', { source });
    };
    s.history.onchange = () => { this.updateToolbar(); this.emit('ink-history-change', { canUndo: this.canUndo(), canRedo: this.canRedo() }); };
    s.onstatus = (status) => {
      if (status === 'connected') for (const w of this.connectWaiters.splice(0)) w.ok();
      this.emit('ink-connection', { status });
    };
    s.onpeers = (peers) => { this.invalidate(false); this.emit('ink-peers', { peers }); };
    s.onlive = () => this.invalidate(false);
  }

  private emit(name: string, detail: unknown): void {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }

  // ================================================================ toolbar
  private buildToolbar(): void {
    const tb = this.toolbarEl;
    const btn = (label: string, act: string, cls = '') => `<button type="button" data-act="${act}" class="${cls}" title="${label}">${label}</button>`;
    tb.innerHTML =
      TOOLS.map((t) => `<button type="button" data-tool="${t}" aria-pressed="false">${TOOL_LABEL[t]}</button>`).join('') +
      '<span class="sep"></span>' +
      SWATCHES.map((c) => `<button type="button" class="sw" data-color="${c}" title="${c}"><span style="background:${c}"></span></button>`).join('') +
      '<input type="color" data-act="color" title="Custom color">' +
      `<select data-act="width" title="Stroke width">${WIDTHS.map((w) => `<option value="${w}">${w}px</option>`).join('')}</select>` +
      '<span class="sep"></span>' +
      btn('Undo', 'undo') + btn('Redo', 'redo') + btn('Delete', 'delete') + btn('Clear', 'clear');
    tb.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('button');
      if (!b) return;
      if (b.dataset.tool) this.tool = b.dataset.tool as Tool;
      else if (b.dataset.color) this.color = b.dataset.color;
      else switch (b.dataset.act) {
        case 'undo': this.undo(); break;
        case 'redo': this.redo(); break;
        case 'delete': this.deleteSelection(); break;
        case 'clear': this.clear(); break;
      }
    });
    tb.querySelector<HTMLInputElement>('input[type=color]')!.addEventListener('input', (e) => { this.color = (e.target as HTMLInputElement).value; });
    tb.querySelector('select')!.addEventListener('change', (e) => { this.strokeWidth = Number((e.target as HTMLSelectElement).value); });
    this.updateToolbar();
  }

  private updateToolbar(): void {
    const tb = this.toolbarEl;
    tb.hidden = !this.hasAttribute('toolbar') || this.readonly;
    tb.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === this._tool)));
    tb.querySelectorAll<HTMLButtonElement>('[data-color]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.color === this._color)));
    const sel = tb.querySelector('select')!;
    if (!WIDTHS.includes(this._width) && !sel.querySelector(`option[value="${this._width}"]`)) sel.insertAdjacentHTML('beforeend', `<option value="${this._width}">${this._width}px</option>`);
    sel.value = String(this._width);
    const ci = tb.querySelector<HTMLInputElement>('input[type=color]')!;
    if (/^#[0-9a-f]{6}$/i.test(this._color)) ci.value = this._color;
    const set = (act: string, enabled: boolean) => { tb.querySelector<HTMLButtonElement>(`[data-act="${act}"]`)!.disabled = !enabled; };
    set('undo', this.canUndo());
    set('redo', this.canRedo());
    set('delete', this.selection.size > 0);
  }

  // ================================================================ layout & rendering
  private layout(): void {
    const W = this.pageWidth, H = this.pageHeight;
    const aw = this.stage.clientWidth, ah = this.stage.clientHeight;
    if (!aw || !ah) return;
    const s = Math.min(aw / W, ah / H);
    const cw = Math.max(1, Math.floor(W * s)), ch = Math.max(1, Math.floor(H * s));
    Object.assign(this.wrap.style, { width: `${cw}px`, height: `${ch}px`, left: `${Math.floor((aw - cw) / 2)}px`, top: `${Math.floor((ah - ch) / 2)}px` });
    this.cssScale = cw / W;
    this.dpr = window.devicePixelRatio || 1;
    // Cap the backing store (iOS Safari limits canvas memory to ~16.7M pixels per canvas).
    const k = Math.min(this.dpr, Math.sqrt(16e6 / (cw * ch)));
    for (const c of [this.base, this.over]) { c.width = Math.round(cw * k); c.height = Math.round(ch * k); }
    this.positionEditor();
    this.invalidate(true);
  }

  private invalidate(base: boolean): void {
    if (base) this.baseDirty = true;
    this.overDirty = true;
    if (!this.raf && this.isConnected) this.raf = requestAnimationFrame(() => this.render());
  }

  private render(): void {
    this.raf = 0;
    if ((window.devicePixelRatio || 1) !== this.dpr) { this.layout(); }
    const kx = this.base.width / this.pageWidth;
    const moving = this.gesture?.kind === 'move' ? this.gesture : null;
    if (this.baseDirty) {
      this.baseDirty = false;
      const ctx = this.baseCtx;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.base.width, this.base.height);
      ctx.setTransform(kx, 0, 0, kx, 0, 0);
      const editing = this.editor?.existing ? this.editor.obj.id : null;
      for (const o of this.store.list()) {
        if ((moving && this.selection.has(o.id)) || o.id === editing) continue;
        drawObject(ctx, o);
      }
    }
    if (this.overDirty) {
      this.overDirty = false;
      if (this.store.pruneLive()) { /* stale previews dropped */ }
      const ctx = this.overCtx;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.over.width, this.over.height);
      ctx.setTransform(kx, 0, 0, kx, 0, 0);
      for (const e of this.store.live.values()) { ctx.globalAlpha = 0.85; drawObject(ctx, e.obj, false); }
      ctx.globalAlpha = 1;
      const g = this.gesture;
      if (g?.kind === 'stroke' || g?.kind === 'shape') drawObject(ctx, g.obj, false);
      if (moving) for (const id of this.selection) { const o = this.store.get(id); if (o) drawObject(ctx, translateObject(o, moving.dx, moving.dy), false); }
      const px = 1 / this.cssScale; // one css pixel in logical units
      ctx.lineWidth = px;
      ctx.setLineDash([4 * px, 4 * px]);
      ctx.strokeStyle = '#1e88e5';
      for (const id of this.selection) {
        const o = this.store.get(id);
        if (!o) continue;
        const b = bbox(o);
        const dx = moving?.dx ?? 0, dy = moving?.dy ?? 0;
        ctx.strokeRect(b.x + dx - 3 * px, b.y + dy - 3 * px, b.w + 6 * px, b.h + 6 * px);
      }
      if (g?.kind === 'lasso' && g.pts.length > 2) {
        ctx.beginPath();
        ctx.moveTo(g.pts[0], g.pts[1]);
        for (let i = 2; i < g.pts.length; i += 2) ctx.lineTo(g.pts[i], g.pts[i + 1]);
        ctx.closePath();
        ctx.stroke();
      }
      ctx.setLineDash([]);
      if (this.eraserAt) {
        ctx.strokeStyle = '#888';
        ctx.beginPath(); ctx.arc(this.eraserAt.x, this.eraserAt.y, this.eraserRadius(), 0, Math.PI * 2); ctx.stroke();
      }
    }
  }

  private eraserRadius(): number { return Math.max(4, 10 / this.cssScale, this._width / 2); }
  private hitTolerance(): number { return Math.max(3, 8 / this.cssScale); }

  // ================================================================ input
  private bindInput(): void {
    const el = this.over;
    el.addEventListener('pointerdown', (e) => this.onDown(e));
    el.addEventListener('pointermove', (e) => this.onMove(e));
    el.addEventListener('pointerup', (e) => this.onUp(e, false));
    el.addEventListener('pointercancel', (e) => this.onUp(e, true));
    el.addEventListener('pointerover', (e) => this.observePen(e));
    el.addEventListener('pointerleave', () => { if (this.eraserAt && !this.gesture) { this.eraserAt = null; this.invalidate(false); } });
    // iOS Safari: blocking touch defaults prevents scrolling, double-tap zoom, the magnifier
    // loupe/callout and Scribble handwriting from hijacking the canvas. Must be non-passive.
    const block = (e: Event) => { if (e.target !== this.editor?.el && e.cancelable) e.preventDefault(); };
    for (const t of ['touchstart', 'touchmove', 'gesturestart', 'gesturechange'] as const) this.wrap.addEventListener(t, block, { passive: false });
    for (const t of ['contextmenu', 'selectstart', 'dragstart'] as const) this.wrap.addEventListener(t, block);
    this.addEventListener('keydown', (e) => this.onKey(e));
  }

  private toLogical(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const r = this.over.getBoundingClientRect();
    return { x: round(((e.clientX - r.left) / r.width) * this.pageWidth), y: round(((e.clientY - r.top) / r.height) * this.pageHeight) };
  }

  private debug(e: PointerEvent, d: Decision): void {
    const info: PointerDebugInfo = {
      event: e.type, pointerType: e.pointerType, pointerId: e.pointerId, pressure: e.pressure, width: e.width, height: e.height,
      buttons: e.buttons, isPrimary: e.isPrimary, accepted: d.accept, reason: d.reason,
    };
    this.emit('ink-pointer', info);
  }

  private observePen(e: PointerEvent): void {
    if (!this.policy.observe(e)) return;
    this.emit('ink-pen-detected', { penDetected: true, pointerType: e.pointerType });
    // Sticky pen mode just engaged: a palm that was already drawing gets discarded.
    if (this.policy.active?.type === 'touch' && this.policy.touchBlocked()) { this.cancelGesture(); this.policy.reset(); }
  }

  private onDown(e: PointerEvent): void {
    if (e.target !== this.over) return;
    e.preventDefault();
    if (this.readonly) { this.debug(e, { accept: false, reason: 'readonly' }); return; }
    this.observePen(e);
    const d = this.policy.down(e);
    this.debug(e, d);
    if (!d.accept) return;
    if (d.cancelActive) this.cancelGesture();
    try { this.over.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    this.focus({ preventScroll: true });
    if (this.editor) { this.commitEditor(); this.policy.end(e); return; } // first tap just closes the text box
    this.startGesture(this.toLogical(e));
  }

  private onMove(e: PointerEvent): void {
    this.observePen(e);
    const d = this.policy.isActive(e);
    this.debug(e, d);
    if (this.tool === 'eraser' && (e.pointerType !== 'touch' || d.accept) && !this.readonly) { this.eraserAt = this.toLogical(e); if (!d.accept) this.invalidate(false); }
    if (!d.accept || !this.gesture) return;
    e.preventDefault();
    const events = typeof e.getCoalescedEvents === 'function' && this.gesture.kind === 'stroke' ? e.getCoalescedEvents() : [];
    for (const ce of events.length ? events : [e]) this.moveGesture(this.toLogical(ce));
    this.invalidate(false);
  }

  private onUp(e: PointerEvent, cancelled: boolean): void {
    const d = this.policy.isActive(e);
    this.debug(e, d);
    this.policy.end(e);
    if (!d.accept || !this.gesture) return;
    // A cancelled touch is most likely a palm/system gesture: discard. Cancelled pen/mouse: keep what was drawn.
    if (cancelled && e.pointerType === 'touch') this.cancelGesture();
    else this.endGesture(this.toLogical(e));
  }

  private onKey(e: KeyboardEvent): void {
    if (this.editor || this.readonly) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? this.redo() : this.undo(); }
    else if (mod && k === 'y') { e.preventDefault(); this.redo(); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && this.selection.size) { e.preventDefault(); this.deleteSelection(); }
    else if (e.key === 'Escape') { this.cancelGesture(); this.setSelection([]); }
  }

  // ================================================================ gestures
  private startGesture(p: { x: number; y: number }): void {
    const base = { author: this.store.author, z: this.store.nextZ(), color: this._color };
    switch (this._tool) {
      case 'pen':
        this.gesture = { kind: 'stroke', obj: { ...base, id: newId('s'), type: 'stroke', width: this._width, points: [p.x, p.y] }, sent: 0, started: false };
        this.scheduleLive();
        break;
      case 'line': case 'rect': case 'ellipse':
        this.gesture = { kind: 'shape', obj: { ...base, id: newId('h'), type: this._tool, width: this._width, x1: p.x, y1: p.y, x2: p.x, y2: p.y } };
        break;
      case 'eraser':
        this.store.history.beginGroup();
        this.gesture = { kind: 'erase', x: p.x, y: p.y };
        this.eraseAt(p.x, p.y);
        break;
      case 'text':
        this.gesture = { kind: 'tap', x: p.x, y: p.y };
        break;
      case 'select': {
        const hit = this.topHit(p.x, p.y);
        if (hit) {
          const wasSelected = this.selection.has(hit.id);
          if (!wasSelected) this.setSelection([hit.id]);
          this.gesture = { kind: 'move', x0: p.x, y0: p.y, dx: 0, dy: 0, tapId: hit.id, wasSelected };
          this.invalidate(true);
        } else {
          this.setSelection([]);
          this.gesture = { kind: 'lasso', pts: [p.x, p.y] };
        }
        break;
      }
    }
    this.invalidate(false);
  }

  private moveGesture(p: { x: number; y: number }): void {
    const g = this.gesture!;
    switch (g.kind) {
      case 'stroke': {
        const pts = g.obj.points;
        const lx = pts[pts.length - 2], ly = pts[pts.length - 1];
        if (Math.hypot(p.x - lx, p.y - ly) < 0.6) return; // drop jitter
        pts.push(p.x, p.y);
        this.scheduleLive();
        break;
      }
      case 'shape': g.obj.x2 = p.x; g.obj.y2 = p.y; this.scheduleLive(); break;
      case 'erase': {
        const steps = Math.ceil(Math.hypot(p.x - g.x, p.y - g.y) / (this.eraserRadius() / 2));
        for (let i = 1; i <= steps; i++) this.eraseAt(g.x + ((p.x - g.x) * i) / steps, g.y + ((p.y - g.y) * i) / steps);
        g.x = p.x; g.y = p.y;
        this.eraserAt = p;
        break;
      }
      case 'lasso': g.pts.push(p.x, p.y); break;
      case 'move': g.dx = round(p.x - g.x0); g.dy = round(p.y - g.y0); break;
      case 'tap': break;
    }
  }

  private endGesture(p: { x: number; y: number }): void {
    const g = this.gesture!;
    this.gesture = null;
    clearTimeout(this.liveTimer);
    this.liveTimer = undefined;
    switch (g.kind) {
      case 'stroke': this.store.applyLocal({ put: [g.obj] }); break;
      case 'shape':
        g.obj.x2 = p.x; g.obj.y2 = p.y;
        if (Math.hypot(g.obj.x2 - g.obj.x1, g.obj.y2 - g.obj.y1) < 2) { this.store.sendLive({ id: g.obj.id, end: true }); break; }
        this.store.applyLocal({ put: [g.obj] });
        break;
      case 'erase': this.store.history.endGroup(); break;
      case 'lasso': {
        if (g.pts.length < 6) break;
        const ids = this.store.list().filter((o) => { const b = bbox(o); return pointInPolygon(b.x + b.w / 2, b.y + b.h / 2, g.pts); }).map((o) => o.id);
        this.setSelection(ids);
        break;
      }
      case 'move': {
        if (g.dx || g.dy) {
          const put = [...this.selection].map((id) => this.store.get(id)).filter((o): o is InkObject => !!o).map((o) => translateObject(o, g.dx, g.dy));
          this.store.applyLocal({ put });
        } else if (g.wasSelected && g.tapId) {
          const o = this.store.get(g.tapId);
          if (o?.type === 'text') this.openEditor(o, true); // tap an already-selected text box to edit it
        }
        break;
      }
      case 'tap': {
        const hit = this.topHit(g.x, g.y);
        if (hit?.type === 'text') this.openEditor(hit, true);
        else this.openEditor({ id: newId('t'), type: 'text', author: this.store.author, z: this.store.nextZ(), color: this._color, x: g.x, y: g.y, size: this.textSize(), text: '' }, false);
        break;
      }
    }
    this.invalidate(true);
  }

  private cancelGesture(): void {
    const g = this.gesture;
    if (!g) return;
    this.gesture = null;
    clearTimeout(this.liveTimer);
    this.liveTimer = undefined;
    if (g.kind === 'stroke' || g.kind === 'shape') this.store.sendLive({ id: g.obj.id, end: true });
    if (g.kind === 'erase') this.store.history.endGroup();
    this.invalidate(true);
  }

  private scheduleLive(): void {
    if (this.liveTimer !== undefined) return;
    this.liveTimer = setTimeout(() => {
      this.liveTimer = undefined;
      const g = this.gesture;
      if (g?.kind === 'stroke') {
        if (!g.started) { this.store.sendLive({ id: g.obj.id, obj: { ...g.obj, points: g.obj.points.slice() } }); g.started = true; }
        else if (g.obj.points.length > g.sent) this.store.sendLive({ id: g.obj.id, pts: g.obj.points.slice(g.sent) });
        g.sent = g.obj.points.length;
      } else if (g?.kind === 'shape') this.store.sendLive({ id: g.obj.id, obj: { ...g.obj } });
    }, LIVE_INTERVAL);
  }

  private eraseAt(x: number, y: number): void {
    const r = this.eraserRadius();
    const ids = this.store.list().filter((o) => hitTest(o, x, y, r)).map((o) => o.id);
    if (ids.length) this.store.applyLocal({ del: ids });
  }

  private topHit(x: number, y: number): InkObject | null {
    const list = this.store.list();
    const r = this.hitTolerance();
    for (let i = list.length - 1; i >= 0; i--) if (hitTest(list[i], x, y, r)) return list[i];
    return null;
  }

  private setSelection(ids: string[]): void {
    this.selection = new Set(ids);
    this.updateToolbar();
    this.invalidate(false);
  }

  private textSize(): number { return Math.max(16, this._width * 6); }

  // ================================================================ text editor
  private openEditor(obj: TextObj, existing: boolean): void {
    this.commitEditor();
    const el = document.createElement('textarea');
    el.value = obj.text;
    el.rows = 1;
    el.setAttribute('autocapitalize', 'sentences');
    el.spellcheck = false;
    el.style.color = obj.color;
    this.editor = { el, obj, existing };
    this.wrap.appendChild(el);
    this.positionEditor();
    el.addEventListener('input', () => this.positionEditor());
    el.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.commitEditor(false, true); }
      else if (e.key === 'Escape') { e.preventDefault(); this.commitEditor(true, true); }
    });
    el.addEventListener('blur', () => this.commitEditor());
    el.focus({ preventScroll: true });
    if (existing) { el.select(); this.invalidate(true); }
  }

  private positionEditor(): void {
    const ed = this.editor;
    if (!ed) return;
    const s = this.cssScale, o = ed.obj;
    const lines = ed.el.value.split('\n');
    Object.assign(ed.el.style, {
      left: `${o.x * s}px`, top: `${o.y * s}px`, fontSize: `${o.size * s}px`,
      height: `${o.size * s * 1.25 * lines.length + 2}px`,
      width: `${Math.max(2, ...lines.map((l) => l.length + 1)) * o.size * s * 0.6 + 4}px`,
    });
  }

  private commitEditor(cancel = false, refocus = false): void {
    const ed = this.editor;
    if (!ed) return;
    this.editor = null;
    const text = ed.el.value.replace(/\s+$/, '');
    ed.el.remove();
    if (!cancel && !this.readonly) {
      if (text && text !== ed.obj.text) this.store.applyLocal({ put: [{ ...ed.obj, text: text.slice(0, 2000) }] });
      else if (!text && ed.existing) this.store.applyLocal({ del: [ed.obj.id] });
    }
    this.invalidate(true);
    if (refocus) this.focus({ preventScroll: true });
  }
}
