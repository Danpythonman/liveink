/**
 * <ink-canvas> — variant B: SVG rendering, Yjs CRDT document, time-window palm rejection.
 */
import { InkModel, randomId, sanitizeColor } from '../core/model.ts';
import { PalmGuard, type Verdict } from '../core/palm-guard.ts';
import { InkSyncProvider } from '../core/provider.ts';
import type {
  ConnectOptions, ConnectionStatus, InkDocument, InkTransport, InputMode, Peer, TextObject, Tool,
} from '../core/types.ts';
import { INPUT_MODES, TOOLS } from '../core/types.ts';
import { LINE_HEIGHT, rectContains, inflate, unionRect } from '../core/geometry.ts';
import { documentToSVG, svgToPNG } from './export.ts';
import { SvgRenderer } from './renderer.ts';
import { STYLES } from './styles.ts';
import { Toolbar } from './toolbar.ts';

export interface PointerDebugInfo {
  type: string;
  pointerType: string;
  pointerId: number;
  pressure: number;
  width: number;
  height: number;
  buttons: number;
  button: number;
  isPrimary: boolean;
  tiltX: number;
  tiltY: number;
  /** true = started/continues a gesture, false = rejected, null = informational (hover, etc.) */
  accepted: boolean | null;
  reason: string;
  time: number;
}

interface Pt { x: number; y: number }

interface Gesture {
  pointerId: number;
  pointerType: string;
  kind: Tool;
  move(pts: Pt[], e: PointerEvent): void;
  /** Called once per animation frame while active. */
  frame?(): void;
  /** cancelled=true discards when possible (palm), otherwise commits what exists. */
  end(cancelled: boolean, e?: PointerEvent): void;
  /** True while the gesture's stroke is provisional (not yet in the shared doc). */
  provisional?: () => boolean;
}

interface PendingTouchStroke {
  id: string;
  points: number[];
  color: string;
  width: number;
  startedAt: number;
}

interface TextEditor {
  ta: HTMLTextAreaElement;
  id: string | null;
  x: number;
  y: number;
  fontSize: number;
  color: string;
  original: string;
  closed: boolean;
}

const DEFAULT_W = 1600;
const DEFAULT_H = 1000;
const MIN_POINT_DIST = 0.6; // logical units between stored stroke points
const DOUBLE_TAP_MS = 420;

let activeInstance: InkCanvasElement | null = null;

const now = () => performance.now();

function localUserId(): string {
  try {
    const k = 'ink-canvas-user-id';
    let id = localStorage.getItem(k);
    if (!id) {
      id = 'u-' + randomId(10);
      localStorage.setItem(k, id);
    }
    return id;
  } catch {
    return 'u-' + randomId(10);
  }
}

export class InkCanvasElement extends HTMLElement {
  static observedAttributes = ['width', 'height', 'toolbar', 'readonly', 'input-mode', 'tool', 'color', 'stroke-width'];

  // ---- state
  private _tool: Tool = 'pen';
  private _color = '#1f2328';
  private _strokeWidth = 4;
  private _readonly = false;
  private W = DEFAULT_W;
  private H = DEFAULT_H;
  private scale = 1;

  private model: InkModel;
  private renderer: SvgRenderer;
  private guard = new PalmGuard();
  private toolbar: Toolbar;
  private provider: InkSyncProvider | null = null;
  private providerUnsubs: (() => void)[] = [];
  private lastRoom: string | null = null;
  private status: ConnectionStatus = 'disconnected';
  private peers: Peer[] = [];
  private userId = localUserId();

  // ---- DOM
  private shadow: ShadowRoot;
  private rootEl: HTMLElement;
  private stage: HTMLElement;
  private page: HTMLElement;
  private toast: HTMLElement;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private ro: ResizeObserver | null = null;
  private autoHeight: boolean | null = null;

  // ---- interaction
  private gesture: Gesture | null = null;
  private pendingTouch: PendingTouchStroke[] = [];
  private touchesDown = new Set<number>();
  private selection = new Set<string>();
  private editor: TextEditor | null = null;
  private lastTap: { t: number; x: number; y: number; id: string | null } | null = null;
  private frameRequested = false;
  private changePending: { local: boolean; remote: boolean } = { local: false, remote: false };
  private unsubModel: (() => void)[] = [];

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = STYLES;

    this.rootEl = document.createElement('div');
    this.rootEl.className = 'root';
    this.toolbar = new Toolbar({
      setTool: (t) => (this.tool = t),
      setColor: (c) => (this.color = c),
      setWidth: (w) => (this.strokeWidth = w),
      undo: () => this.undo(),
      redo: () => this.redo(),
      clear: () => this.clear(),
      deleteSelection: () => this.deleteSelection(),
    });
    this.toolbar.el.hidden = true;

    this.stage = document.createElement('div');
    this.stage.className = 'stage';
    this.stage.setAttribute('part', 'stage');
    this.page = document.createElement('div');
    this.page.className = 'page';
    this.page.setAttribute('part', 'page');
    this.renderer = new SvgRenderer(this.W, this.H);
    this.renderer.onDirty = () => this.requestFrame();
    this.page.append(this.renderer.svg);
    this.stage.append(this.page);

    this.toast = document.createElement('div');
    this.toast.className = 'toast';
    this.toast.hidden = true;

    this.rootEl.append(this.toolbar.el, this.stage, this.toolbar.popover, this.toast);
    this.shadow.append(style, this.rootEl);

    this.model = new InkModel({ author: this.userId });
    this.bindModel();
    this.bindInput();
  }

  // =================================================================== lifecycle
  connectedCallback() {
    for (const p of ['tool', 'color', 'strokeWidth', 'readonly', 'inputMode'] as const) this.upgradeProperty(p);
    this.ro = new ResizeObserver(() => this.layout());
    this.ro.observe(this);
    this.layout();
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('online', this.onOnline);
    document.addEventListener('visibilitychange', this.onOnline);
    // Text metrics change once web/system fonts are ready.
    document.fonts?.ready.then(() => {
      this.model.invalidateViews();
      this.renderSelection();
    });
    this.updateToolbar();
  }

  disconnectedCallback() {
    this.ro?.disconnect();
    this.ro = null;
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('online', this.onOnline);
    document.removeEventListener('visibilitychange', this.onOnline);
    if (activeInstance === this) activeInstance = null;
  }

  attributeChangedCallback(name: string, _old: string | null, val: string | null) {
    switch (name) {
      case 'width':
      case 'height': {
        const v = Math.round(Number(val));
        const ok = Number.isFinite(v) && v >= 10 && v <= 20000;
        if (name === 'width') this.W = ok ? v : DEFAULT_W;
        else this.H = ok ? v : DEFAULT_H;
        this.renderer.setSize(this.W, this.H);
        this.layout();
        break;
      }
      case 'toolbar':
        this.toolbar.el.hidden = val === null;
        if (val === null) this.toolbar.closePopover();
        this.layout();
        break;
      case 'readonly':
        this.setReadonly(val !== null);
        break;
      case 'input-mode':
        this.inputMode = (val ?? 'auto') as InputMode;
        break;
      case 'tool':
        if (val) this.tool = val as Tool;
        break;
      case 'color':
        if (val) this.color = val;
        break;
      case 'stroke-width':
        if (val) this.strokeWidth = Number(val);
        break;
    }
  }

  private upgradeProperty(prop: 'tool' | 'color' | 'strokeWidth' | 'readonly' | 'inputMode') {
    if (Object.prototype.hasOwnProperty.call(this, prop)) {
      const v = (this as unknown as Record<string, unknown>)[prop];
      delete (this as unknown as Record<string, unknown>)[prop];
      (this as unknown as Record<string, unknown>)[prop] = v;
    }
  }

  // =================================================================== properties
  get tool(): Tool {
    return this._tool;
  }
  set tool(t: Tool) {
    if (!TOOLS.includes(t) || t === this._tool) return;
    this.endGesture(false);
    this.commitEditor();
    this._tool = t;
    if (t !== 'select') this.setSelection([]);
    this.renderer.setEraser(null);
    this.page.dataset.tool = t;
    this.provider?.setAwareness({ tool: t });
    this.updateToolbar();
    this.emit('ink-tool-change', { tool: t, color: this._color, strokeWidth: this._strokeWidth });
  }
  get color(): string {
    return this._color;
  }
  set color(c: string) {
    const v = sanitizeColor(c, this._color);
    if (v === this._color) return;
    this._color = v;
    if (this.editor) {
      this.editor.color = v;
      this.editor.ta.style.color = v;
    }
    this.provider?.setAwareness({ color: v });
    this.updateToolbar();
    this.emit('ink-tool-change', { tool: this._tool, color: v, strokeWidth: this._strokeWidth });
  }
  get strokeWidth(): number {
    return this._strokeWidth;
  }
  set strokeWidth(w: number) {
    const v = Math.min(200, Math.max(0.5, Number(w)));
    if (!Number.isFinite(v) || v === this._strokeWidth) return;
    this._strokeWidth = v;
    this.updateToolbar();
    this.emit('ink-tool-change', { tool: this._tool, color: this._color, strokeWidth: v });
  }
  get readonly(): boolean {
    return this._readonly;
  }
  set readonly(v: boolean) {
    if (v) this.setAttribute('readonly', '');
    else this.removeAttribute('readonly');
  }
  override get inputMode(): InputMode {
    return this.guard.mode;
  }
  override set inputMode(m: string) {
    const mode = (INPUT_MODES as readonly string[]).includes(m) ? (m as InputMode) : 'auto';
    if (mode === this.guard.mode) return;
    this.guard.mode = mode;
    if (this.getAttribute('input-mode') !== mode) this.setAttribute('input-mode', mode);
    this.updateToolbar();
  }
  get penDetected(): boolean {
    return this.guard.penDetected;
  }
  get width(): number {
    return this.W;
  }
  get height(): number {
    return this.H;
  }
  /** Ids of selected objects. */
  get selectedIds(): string[] {
    return [...this.selection];
  }
  get connectionStatus(): ConnectionStatus {
    return this.status;
  }
  /** Palm-rejection internals (for debug UIs). */
  get penState() {
    const t = now();
    return {
      penDetected: this.guard.penDetected,
      penDown: this.guard.penDown,
      penHovering: this.guard.penHovering,
      msSinceLastPen: Number.isFinite(this.guard.lastPenAt) ? Math.round(t - this.guard.lastPenAt) : null,
      windowActive: this.guard.windowActive(t),
      graceMs: this.guard.graceMs,
      retroMs: this.guard.retroMs,
      mode: this.guard.mode,
    };
  }

  private setReadonly(v: boolean) {
    if (v === this._readonly) return;
    if (v) {
      this.endGesture(false);
      this.commitEditor();
      this.setSelection([]);
      this.renderer.setEraser(null);
      this.provider?.setAwareness({ cursor: null });
    }
    this._readonly = v;
    if (v) this.page.dataset.readonly = '';
    else delete this.page.dataset.readonly;
    this.updateToolbar();
  }

  // =================================================================== actions
  undo() {
    if (this._readonly) return;
    this.endGesture(false);
    this.commitEditor();
    this.model.undo();
  }
  redo() {
    if (this._readonly) return;
    this.endGesture(false);
    this.commitEditor();
    this.model.redo();
  }
  canUndo() {
    return this.model.canUndo();
  }
  canRedo() {
    return this.model.canRedo();
  }
  clear() {
    if (this._readonly) return;
    this.endGesture(false);
    this.closeEditor(false);
    if (this.model.size === 0) return;
    this.model.clear();
    this.setSelection([]);
    this.showToast('Canvas cleared', 'Undo', () => this.undo());
  }
  deleteSelection() {
    if (this._readonly || this.selection.size === 0) return;
    const ids = [...this.selection];
    this.model.action(() => this.model.remove(ids));
    this.setSelection([]);
  }
  /** Forget a previously detected pen so fingers draw again (input-mode "auto"). */
  resetPenDetection() {
    this.guard.reset();
    this.updateToolbar();
  }

  // =================================================================== data
  toJSON(): InkDocument {
    return this.model.toJSON(this.W, this.H);
  }
  loadJSON(doc: InkDocument | string) {
    const d = typeof doc === 'string' ? JSON.parse(doc) : doc;
    this.endGesture(false);
    this.closeEditor(false);
    this.setSelection([]);
    this.model.loadJSON(d);
  }
  exportSVG(): string {
    return documentToSVG(this.toJSON());
  }
  async exportPNG(opts: { scale?: number; background?: string } = {}): Promise<Blob> {
    const bg = opts.background ?? '#ffffff';
    const svg = documentToSVG(this.toJSON(), bg === 'transparent' ? null : bg);
    return svgToPNG(svg, this.W, this.H, opts.scale ?? 2, bg);
  }

  // =================================================================== sync
  async connect(transport: InkTransport, opts: ConnectOptions): Promise<void> {
    if (!opts || typeof opts.room !== 'string' || !opts.room) throw new TypeError('connect(): opts.room is required');
    this.disconnect();
    // Joining a *different* room must not merge the previous room's drawing into it.
    if (this.lastRoom !== null && this.lastRoom !== opts.room) this.replaceModel();
    this.lastRoom = opts.room;
    const u = opts.user ?? {};
    if (u.id) this.userId = u.id;
    this.model.author = this.userId;
    const user = {
      id: this.userId,
      name: (u.name || 'Anonymous').slice(0, 48),
      color: /^#[0-9a-fA-F]{3,8}$/.test(u.color ?? '') ? (u.color as string) : '#6366f1',
    };
    const p = new InkSyncProvider(this.model.doc, transport, { room: opts.room, user });
    this.provider = p;
    p.setAwareness({ tool: this._tool, color: this._color, cursor: null });
    this.providerUnsubs = [
      p.on('status', (s) => {
        this.status = s;
        this.emit('ink-connection', { status: s, room: opts.room });
      }),
      p.on('peers', (peers) => {
        this.peers = peers;
        this.renderer.setCursors(peers);
        this.emit('ink-peers', { peers, count: peers.length });
      }),
      p.on('error', (err) => this.emit('ink-error', err)),
    ];
    await p.start();
  }

  disconnect() {
    const p = this.provider;
    if (!p) return;
    this.provider = null;
    p.destroy();
    this.providerUnsubs.forEach((u) => u());
    this.providerUnsubs = [];
    this.status = 'disconnected';
    this.peers = [];
    this.renderer.setCursors([]);
    this.emit('ink-connection', { status: 'disconnected', room: p.room });
    this.emit('ink-peers', { peers: [], count: 0 });
  }

  private onOnline = () => {
    if (document.visibilityState !== 'hidden') this.provider?.reconnectNow();
  };

  private replaceModel() {
    this.unsubModel.forEach((u) => u());
    this.model.undoManager.destroy();
    this.model = new InkModel({ author: this.userId });
    this.selection.clear();
    this.bindModel();
    this.emit('ink-history-change', { canUndo: false, canRedo: false });
  }

  private bindModel() {
    this.renderer.setModel(this.model);
    this.unsubModel = [
      this.model.onChange((c) => {
        if (c.local) this.changePending.local = true;
        else this.changePending.remote = true;
        if (c.structural && this.selection.size) {
          for (const id of this.selection) if (!this.model.has(id)) this.selection.delete(id);
        }
        if (this.editor?.id && !this.model.has(this.editor.id)) this.closeEditor(false);
        this.requestFrame();
      }),
      this.model.onHistory(() => {
        this.updateToolbar();
        this.emit('ink-history-change', { canUndo: this.model.canUndo(), canRedo: this.model.canRedo() });
      }),
    ];
  }

  // =================================================================== layout
  private layout() {
    if (!this.isConnected) return;
    const tbH = this.toolbar.el.hidden ? 0 : this.toolbar.el.offsetHeight;
    const hostW = this.clientWidth;
    let availH = this.clientHeight - tbH;
    if (hostW <= 0) return; // not rendered (e.g. inside a hidden tab)
    if (this.autoHeight === null) this.autoHeight = this.clientHeight <= 120;
    const pad = 12;
    if (this.autoHeight) {
      // Host has no explicit height: size it from the page aspect ratio.
      const want = Math.round(((hostW - pad * 2) * this.H) / this.W + pad * 2 + tbH);
      if (Math.abs(this.offsetHeight - want) > 1) this.style.height = `${want}px`;
      availH = want - tbH;
    }
    const aw = Math.max(1, hostW - pad * 2), ah = Math.max(1, availH - pad * 2);
    this.scale = Math.max(0.01, Math.min(aw / this.W, ah / this.H));
    this.page.style.width = `${this.W * this.scale}px`;
    this.page.style.height = `${this.H * this.scale}px`;
    this.renderer.scale = this.scale;
    this.renderer.setCursors(this.peers);
    this.renderSelection();
    this.positionEditor();
  }

  // =================================================================== frame loop
  private requestFrame() {
    if (this.frameRequested) return;
    this.frameRequested = true;
    requestAnimationFrame(() => this.frame());
  }

  private frame() {
    this.frameRequested = false;
    this.gesture?.frame?.();
    this.flushPendingTouch(false);
    const changed = this.renderer.flush();
    if (changed) this.renderSelection();
    if (this.changePending.local || this.changePending.remote) {
      const detail = { local: this.changePending.local, remote: this.changePending.remote };
      this.changePending = { local: false, remote: false };
      this.emit('ink-change', detail);
    }
    if (this.pendingTouch.length || this.gesture?.provisional?.()) this.requestFrame();
  }

  // =================================================================== input
  private bindInput() {
    const pg = this.page;
    const opts = { passive: false } as const;
    pg.addEventListener('pointerdown', (e) => this.onPointerDown(e), opts);
    pg.addEventListener('pointermove', (e) => this.onPointerMove(e), opts);
    pg.addEventListener('pointerup', (e) => this.onPointerUp(e, false), opts);
    pg.addEventListener('pointercancel', (e) => this.onPointerUp(e, true), opts);
    pg.addEventListener('lostpointercapture', (e) => {
      if (this.gesture && this.gesture.pointerId === e.pointerId) this.onPointerUp(e, true);
    });
    for (const t of ['pointerover', 'pointerenter', 'pointerout', 'pointerleave'] as const) {
      pg.addEventListener(t, (e) => this.onPointerInfo(e));
    }
    // iOS/iPadOS Safari: preventing touchstart/touchmove (non-passive) suppresses the
    // magnifier loupe, text selection callout, double-tap zoom and Apple Pencil Scribble.
    const blockTouch = (e: TouchEvent) => {
      if (this.isFromEditor(e)) return;
      if (e.cancelable) e.preventDefault();
    };
    pg.addEventListener('touchstart', blockTouch, opts);
    pg.addEventListener('touchmove', blockTouch, opts);
    const touchEnd = (e: TouchEvent) => {
      // Safety net: if a pointerup was ever missed, don't let a stale id block touch forever.
      if (e.touches.length === 0) this.touchesDown.clear();
      blockTouch(e);
    };
    pg.addEventListener('touchend', touchEnd, opts);
    pg.addEventListener('touchcancel', touchEnd, opts);
    this.stage.addEventListener('touchmove', blockTouch, opts);
    // Safari pinch gesture events.
    for (const t of ['gesturestart', 'gesturechange', 'gestureend']) pg.addEventListener(t, (e) => e.preventDefault(), opts);
    pg.addEventListener('contextmenu', (e) => {
      if (!this.isFromEditor(e)) e.preventDefault();
    });
    pg.addEventListener('selectstart', (e) => {
      if (!this.isFromEditor(e)) e.preventDefault();
    });
    pg.addEventListener('dragstart', (e) => e.preventDefault());
    pg.addEventListener('dblclick', (e) => {
      if (!this.isFromEditor(e)) e.preventDefault();
    });
    // Close the palette popover on outside interaction.
    this.shadow.addEventListener('pointerdown', (e) => this.toolbar.handleOutsidePointer(e.composedPath()), true);
    this.rootEl.addEventListener('focusin', () => (activeInstance = this));
  }

  private isFromEditor(e: Event) {
    return !!this.editor && e.composedPath().includes(this.editor.ta);
  }

  private toLogical(e: { clientX: number; clientY: number }): Pt {
    const r = this.renderer.svg.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * this.W, y: ((e.clientY - r.top) / r.height) * this.H };
  }

  private debug(e: PointerEvent, accepted: boolean | null, reason: string) {
    if (!this.hasDebugListeners) return;
    const info: PointerDebugInfo = {
      type: e.type, pointerType: e.pointerType || 'unknown', pointerId: e.pointerId,
      pressure: e.pressure, width: e.width, height: e.height, buttons: e.buttons, button: e.button,
      isPrimary: e.isPrimary, tiltX: e.tiltX ?? 0, tiltY: e.tiltY ?? 0, accepted, reason, time: Math.round(now()),
    };
    this.dispatchEvent(new CustomEvent('ink-pointer-debug', { detail: info, bubbles: true, composed: true }));
  }
  /** Set by demo/debug tooling to receive 'ink-pointer-debug' events (off by default for performance). */
  debugPointer = false;
  private get hasDebugListeners() {
    return this.debugPointer;
  }

  /** Feeds the palm guard; handles the first-pen transition. */
  private observePen(e: PointerEvent) {
    if (this.guard.observe(e, now())) this.onFirstPen();
  }

  private onFirstPen() {
    // Retroactive palm guard: provisional touch strokes (started < retroMs ago) are discarded.
    let discarded = this.pendingTouch.length;
    for (const p of this.pendingTouch) this.renderer.removePending(p.id);
    this.pendingTouch = [];
    const g = this.gesture;
    if (g && g.pointerType === 'touch') {
      if (g.provisional?.()) discarded++;
      this.gesture = null;
      g.end(true);
    }
    this.updateToolbar();
    this.emit('ink-pen-detected', { discardedTouchStrokes: discarded });
  }

  private onPointerInfo(e: PointerEvent) {
    this.observePen(e);
    if ((e.type === 'pointerleave' || e.type === 'pointerout') && !this.gesture) {
      if (e.type === 'pointerleave') {
        this.renderer.setEraser(null);
        this.provider?.setAwareness({ cursor: null });
        delete this.page.dataset.hover;
      }
    }
    // over/out also fire when crossing child SVG shapes; only enter/leave are interesting to log.
    if (e.type === 'pointerenter' || e.type === 'pointerleave') {
      const pen = e.pointerType === 'pen';
      this.debug(e, null, pen ? (e.type === 'pointerenter' ? 'pen entered (hover) → touch blocked' : 'pen left → grace period starts') : e.type === 'pointerenter' ? 'entered page' : 'left page');
    }
  }

  private onPointerDown(e: PointerEvent) {
    activeInstance = this;
    const t = now();
    this.observePen(e);
    if (e.pointerType === 'touch') this.touchesDown.add(e.pointerId);
    if (this.isFromEditor(e)) return;
    if (e.cancelable) e.preventDefault();

    let v: Verdict;
    if (this._readonly) v = { accept: false, reason: 'readonly' };
    else v = this.guard.classifyDown(e, t);

    if (v.accept && e.pointerType === 'touch' && this.touchesDown.size > 1)
      v = { accept: false, reason: 'touch rejected: another finger is already down (multi-touch ignored)' };

    if (v.accept && this.gesture && this.gesture.pointerId !== e.pointerId) {
      if (e.pointerType === 'pen' && this.gesture.pointerType !== 'pen') {
        // Pen wins over a concurrent touch/mouse gesture (the touch was likely the palm).
        const g = this.gesture;
        this.gesture = null;
        g.end(g.pointerType === 'touch');
      } else {
        v = { accept: false, reason: 'another pointer is already drawing' };
      }
    }
    if (v.accept && this.editor) {
      // Tapping outside an open text box just commits it.
      this.commitEditor();
      if (this._tool === 'text') v = { accept: false, reason: 'committed text box' };
    }
    this.debug(e, v.accept, v.reason);
    if (!v.accept) return;

    try {
      this.page.setPointerCapture(e.pointerId);
    } catch { /* pointer may already be gone */ }
    this.flushPendingTouch(true); // a new gesture confirms earlier provisional touch strokes
    const p = this.toLogical(e);
    this.gesture = this.startGesture(e, p);
    this.updateAwarenessCursor(p, true);
    this.requestFrame();
  }

  private onPointerMove(e: PointerEvent) {
    this.observePen(e);
    const g = this.gesture;
    if (g && g.pointerId === e.pointerId) {
      if (e.buttons === 0 && (e.pointerType === 'mouse' || e.pointerType === 'pen')) {
        // The release happened somewhere we didn't get a pointerup (e.g. outside the window).
        this.onPointerUp(e, false);
        return;
      }
      if (e.cancelable) e.preventDefault();
      const pts = this.coalescedPoints(e);
      g.move(pts, e);
      this.updateAwarenessCursor(pts[pts.length - 1], true);
      this.debug(e, true, `drawing (${g.kind})`);
      this.requestFrame();
      return;
    }
    // Hover (mouse / pen in range): eraser preview, select-cursor, remote cursor.
    if (e.pointerType !== 'touch' && !this._readonly) {
      const p = this.toLogical(e);
      this.updateAwarenessCursor(p, false);
      if (this._tool === 'eraser') this.renderer.setEraser({ ...p, r: this.eraserRadius(), active: false });
      if (this._tool === 'select' && e.pointerType === 'mouse') {
        const hit = this.model.hitTest(p.x, p.y, 6 / this.scale);
        if (hit) this.page.dataset.hover = 'object';
        else delete this.page.dataset.hover;
      }
    }
    const reason = e.pointerType === 'pen' && e.buttons === 0 ? 'pen hover → touch blocked' : g ? 'ignored: not the active pointer' : 'hover';
    this.debug(e, null, reason);
  }

  private onPointerUp(e: PointerEvent, cancelled: boolean) {
    this.observePen(e);
    if (e.pointerType === 'touch') this.touchesDown.delete(e.pointerId);
    const g = this.gesture;
    if (g && g.pointerId === e.pointerId) {
      this.gesture = null;
      // A browser pointercancel commits what was drawn (losing ink is worse than keeping it).
      g.end(false, e);
      this.debug(e, true, cancelled ? 'gesture ended (pointercancel)' : 'gesture ended');
      if (e.pointerType === 'touch') this.provider?.setAwareness({ cursor: null, drawing: false });
      else this.provider?.setAwareness({ drawing: false });
      if (this._tool === 'eraser' && e.pointerType === 'touch') this.renderer.setEraser(null);
      this.requestFrame();
      return;
    }
    this.debug(e, null, cancelled ? 'cancel (not drawing)' : 'up (not drawing)');
  }

  /**
   * Points of all coalesced events (higher fidelity on 120–240 Hz pens). Defensive: some
   * engines (seen in Firefox) can report coalesced events with bogus (0,0) coordinates, so
   * the list is only trusted if it is consistent with the dispatched event.
   */
  private coalescedPoints(e: PointerEvent): Pt[] {
    let evs: PointerEvent[] = [];
    try {
      evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    } catch {
      evs = [];
    }
    if (evs.length > 1) {
      const last = evs[evs.length - 1];
      const consistent =
        Math.abs(last.clientX - e.clientX) < 2 && Math.abs(last.clientY - e.clientY) < 2 &&
        evs.every((c) => c.clientX !== 0 || c.clientY !== 0);
      if (consistent) return evs.map((c) => this.toLogical(c));
    }
    return [this.toLogical(e)];
  }

  private updateAwarenessCursor(p: Pt, drawing: boolean) {
    if (!this.provider) return;
    this.provider.setAwareness({ cursor: { x: Math.round(p.x), y: Math.round(p.y) }, drawing });
  }

  /** End the active gesture (e.g. tool change, undo while drawing). */
  private endGesture(cancelled: boolean) {
    const g = this.gesture;
    if (!g) return;
    this.gesture = null;
    g.end(cancelled);
  }

  private eraserRadius() {
    return Math.max(8, this._strokeWidth * 1.5);
  }

  private hitTolerance(pointerType: string) {
    return (pointerType === 'touch' ? 14 : 7) / this.scale;
  }

  // =================================================================== gestures
  private startGesture(e: PointerEvent, p: Pt): Gesture {
    switch (this._tool) {
      case 'pen': return this.penGesture(e, p);
      case 'eraser': return this.eraserGesture(e, p);
      case 'line':
      case 'rect':
      case 'ellipse': return this.shapeGesture(e, p, this._tool);
      case 'text': return this.textGesture(e, p);
      case 'select': return this.selectGesture(e, p);
    }
  }

  private penGesture(e: PointerEvent, p0: Pt): Gesture {
    const m = this.model;
    const id = randomId();
    const color = this._color, width = this._strokeWidth;
    const startedAt = now();
    const provisionalFor = this.guard.provisionalMs(e.pointerType);
    let provisional = provisionalFor > 0;
    const pts: number[] = [p0.x, p0.y];
    let sent = 0;
    let sx = p0.x, sy = p0.y; // smoothed position
    let rawLast = p0;
    let ended = false;
    const alpha = e.pointerType === 'mouse' ? 0.6 : 0.5;

    const commitStart = () => {
      m.beginAction();
      m.create({ type: 'stroke', id, color, width, points: pts.slice() });
      sent = pts.length;
    };
    if (!provisional) commitStart();
    else this.renderer.setPending(id, pts, color, width);

    const promoteIfDue = (force: boolean) => {
      if (!provisional) return;
      if (!force && now() - startedAt < provisionalFor) return;
      provisional = false;
      this.renderer.removePending(id);
      commitStart();
    };
    const flush = () => {
      if (provisional) {
        this.renderer.setPending(id, pts, color, width);
        return;
      }
      if (sent < pts.length) {
        m.appendPoints(id, pts.slice(sent));
        sent = pts.length;
      }
    };
    return {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      kind: 'pen',
      provisional: () => provisional,
      move: (list) => {
        for (const q of list) {
          rawLast = q;
          sx += (q.x - sx) * alpha;
          sy += (q.y - sy) * alpha;
          const lx = pts[pts.length - 2], ly = pts[pts.length - 1];
          if (Math.hypot(sx - lx, sy - ly) < MIN_POINT_DIST) continue;
          pts.push(sx, sy);
        }
      },
      frame: () => {
        promoteIfDue(false);
        flush();
      },
      end: (cancelled) => {
        if (ended) return;
        ended = true;
        // Finish exactly where the pointer lifted (smoothing lags slightly).
        const lx = pts[pts.length - 2], ly = pts[pts.length - 1];
        if (Math.hypot(rawLast.x - lx, rawLast.y - ly) >= MIN_POINT_DIST * 0.5) pts.push(rawLast.x, rawLast.y);
        if (provisional) {
          if (cancelled) {
            this.renderer.removePending(id);
            return;
          }
          // Keep it provisional until its window elapses (the pen may still show up).
          this.renderer.setPending(id, pts, color, width);
          this.pendingTouch.push({ id, points: pts, color, width, startedAt });
          this.requestFrame();
          return;
        }
        flush();
        m.endAction();
      },
    };
  }

  /** Commits provisional touch strokes whose window elapsed (or all of them if force). */
  private flushPendingTouch(force: boolean) {
    if (!this.pendingTouch.length) return;
    const t = now();
    const keep: PendingTouchStroke[] = [];
    for (const p of this.pendingTouch) {
      if (!force && t - p.startedAt < this.guard.retroMs) {
        keep.push(p);
        continue;
      }
      this.renderer.removePending(p.id);
      this.model.action(() => this.model.create({ type: 'stroke', id: p.id, color: p.color, width: p.width, points: p.points }));
    }
    this.pendingTouch = keep;
  }

  private eraserGesture(e: PointerEvent, p0: Pt): Gesture {
    const m = this.model;
    const r = this.eraserRadius();
    let last = p0;
    let began = false;
    const erase = (a: Pt, b: Pt) => {
      const hits = m.hitSegment(a.x, a.y, b.x, b.y, r);
      if (!hits.length) return;
      if (!began) {
        m.beginAction();
        began = true;
      }
      m.remove(hits);
    };
    erase(p0, p0);
    this.renderer.setEraser({ ...p0, r, active: true });
    return {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      kind: 'eraser',
      move: (list) => {
        for (const q of list) {
          erase(last, q);
          last = q;
        }
        this.renderer.setEraser({ ...last, r, active: true });
      },
      end: () => {
        if (began) m.endAction();
        this.renderer.setEraser(e.pointerType === 'touch' ? null : { ...last, r, active: false });
      },
    };
  }

  private shapeGesture(e: PointerEvent, p0: Pt, kind: 'line' | 'rect' | 'ellipse'): Gesture {
    const m = this.model;
    const color = this._color, width = this._strokeWidth;
    let id: string | null = null;
    let cur = p0;
    let dirty = false;
    const threshold = 3 / this.scale;
    const geom = (q: Pt): Record<string, number> =>
      kind === 'line'
        ? { x1: p0.x, y1: p0.y, x2: q.x, y2: q.y }
        : { x: Math.min(p0.x, q.x), y: Math.min(p0.y, q.y), w: Math.abs(q.x - p0.x), h: Math.abs(q.y - p0.y) };
    const flush = () => {
      if (!dirty) return;
      dirty = false;
      if (!id) {
        if (Math.hypot(cur.x - p0.x, cur.y - p0.y) < threshold) return;
        m.beginAction();
        id = m.create({ type: kind, color, width, ...geom(cur) } as Parameters<InkModel['create']>[0]);
      } else m.setProps(id, geom(cur));
    };
    return {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      kind,
      move: (list, ev) => {
        let q = list[list.length - 1];
        if (ev.shiftKey && kind !== 'line') {
          // Shift: square / circle.
          const s = Math.max(Math.abs(q.x - p0.x), Math.abs(q.y - p0.y));
          q = { x: p0.x + Math.sign(q.x - p0.x || 1) * s, y: p0.y + Math.sign(q.y - p0.y || 1) * s };
        }
        cur = q;
        dirty = true;
      },
      frame: flush,
      end: () => {
        flush();
        if (id) m.endAction();
      },
    };
  }

  private textGesture(e: PointerEvent, p0: Pt): Gesture {
    let cur = p0;
    return {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      kind: 'text',
      move: (list) => (cur = list[list.length - 1]),
      end: (cancelled) => {
        if (cancelled || Math.hypot(cur.x - p0.x, cur.y - p0.y) * this.scale > 12) return;
        const hit = this.model.hitTest(p0.x, p0.y, this.hitTolerance(e.pointerType), (v) => v.obj.type === 'text');
        if (hit) this.editText(hit);
        else {
          const fontSize = this.fontSizeFor(this._strokeWidth);
          this.openEditor({ id: null, x: p0.x, y: p0.y - fontSize * 0.6, fontSize, color: this._color, text: '' });
        }
      },
    };
  }

  private fontSizeFor(w: number) {
    return Math.round(Math.min(160, Math.max(14, 18 + w * 3)));
  }

  private selectGesture(e: PointerEvent, p0: Pt): Gesture {
    const m = this.model;
    const tol = this.hitTolerance(e.pointerType);
    const hit = m.hitTest(p0.x, p0.y, tol);
    const selBounds = this.selectionBounds();
    const insideSel = !!selBounds && rectContains(inflate(selBounds, 6 / this.scale), p0.x, p0.y);
    let mode: 'move' | 'lasso';
    if (hit && !this.selection.has(hit) && !insideSel) {
      if (e.shiftKey) this.setSelection([...this.selection, hit]);
      else this.setSelection([hit]);
      mode = 'move';
    } else if (hit || insideSel) {
      if (hit && e.shiftKey) {
        const s = new Set(this.selection);
        s.delete(hit);
        this.setSelection([...s]);
      }
      mode = 'move';
    } else {
      mode = 'lasso';
    }
    const lasso: number[] = [p0.x, p0.y];
    const origins = new Map<string, { dx: number; dy: number }>();
    for (const id of this.selection) {
      const v = m.viewById(id);
      if (v) origins.set(id, { dx: v.dx, dy: v.dy });
    }
    let cur = p0;
    let moved = false;
    let began = false;
    const flushMove = () => {
      if (mode !== 'move' || !moved || origins.size === 0) return;
      if (!began) {
        m.beginAction();
        began = true;
      }
      const ddx = cur.x - p0.x, ddy = cur.y - p0.y;
      const out = new Map<string, { dx: number; dy: number }>();
      for (const [id, o] of origins) out.set(id, { dx: o.dx + ddx, dy: o.dy + ddy });
      m.setOffsets(out);
    };
    return {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      kind: 'select',
      move: (list) => {
        cur = list[list.length - 1];
        if (!moved && Math.hypot(cur.x - p0.x, cur.y - p0.y) * this.scale > (e.pointerType === 'touch' ? 6 : 3)) moved = true;
        if (mode === 'lasso' && moved) {
          for (const q of list) {
            const lx = lasso[lasso.length - 2], ly = lasso[lasso.length - 1];
            if (Math.hypot(q.x - lx, q.y - ly) * this.scale >= 3) lasso.push(q.x, q.y);
          }
          this.renderer.setLasso(lasso);
        }
      },
      frame: flushMove,
      end: (cancelled) => {
        if (mode === 'move') {
          flushMove();
          if (began) m.endAction();
          if (!moved && !cancelled) this.handleSelectTap(p0, hit);
        } else {
          this.renderer.setLasso(null);
          if (cancelled) return;
          if (moved && lasso.length >= 6) {
            const ids = m.lasso(lasso);
            this.setSelection(e.shiftKey ? [...this.selection, ...ids] : ids);
          } else {
            this.setSelection(e.shiftKey ? [...this.selection] : []);
            this.handleSelectTap(p0, null);
          }
        }
      },
    };
  }

  /** Double-tap / double-click on a text object (select tool) opens it for editing. */
  private handleSelectTap(p: Pt, hit: string | null) {
    const t = now();
    const prev = this.lastTap;
    this.lastTap = { t, x: p.x, y: p.y, id: hit };
    if (!prev || !hit || prev.id !== hit || t - prev.t > DOUBLE_TAP_MS) return;
    if (Math.hypot(p.x - prev.x, p.y - prev.y) * this.scale > 24) return;
    this.lastTap = null;
    const v = this.model.viewById(hit);
    if (v?.obj.type === 'text') this.editText(hit);
  }

  // =================================================================== selection
  private setSelection(ids: Iterable<string>) {
    const next = new Set([...ids].filter((id) => this.model.has(id)));
    const same = next.size === this.selection.size && [...next].every((id) => this.selection.has(id));
    this.selection = next;
    this.renderSelection();
    if (!same) {
      this.updateToolbar();
      this.emit('ink-selection-change', { ids: [...next] });
    }
  }
  private selectionBounds() {
    let r = null;
    for (const id of this.selection) r = unionRect(r, this.model.boundsOf(id));
    return r;
  }
  private renderSelection() {
    this.renderer.setSelection(this.selection);
  }
  /** Programmatic selection (headless API). */
  select(ids: string[]) {
    this.setSelection(ids);
  }

  // =================================================================== text editing
  private editText(id: string) {
    const v = this.model.viewById(id);
    if (!v || v.obj.type !== 'text') return;
    const o = v.obj as TextObject;
    this.setSelection([]);
    this.openEditor({ id, x: o.x + v.dx, y: o.y + v.dy, fontSize: o.fontSize, color: o.color, text: o.text });
  }

  private openEditor(o: { id: string | null; x: number; y: number; fontSize: number; color: string; text: string }) {
    this.commitEditor();
    const ta = document.createElement('textarea');
    ta.className = 'text-editor';
    ta.setAttribute('autocapitalize', 'sentences');
    ta.setAttribute('autocomplete', 'off');
    ta.setAttribute('spellcheck', 'false');
    ta.setAttribute('aria-label', 'Text');
    ta.rows = 1;
    ta.value = o.text;
    ta.style.color = o.color;
    const ed: TextEditor = { ta, id: o.id, x: o.x, y: o.y, fontSize: o.fontSize, color: o.color, original: o.text, closed: false };
    this.editor = ed;
    if (o.id) this.renderer.setHidden(o.id, true);
    ta.addEventListener('input', () => this.positionEditor());
    ta.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        this.commitEditor();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        this.closeEditor(false);
      }
    });
    ta.addEventListener('blur', () => {
      // Defer: blur also fires when the element is being removed.
      setTimeout(() => {
        if (this.editor === ed) this.commitEditor();
      }, 0);
    });
    this.page.append(ta);
    this.positionEditor();
    // Must happen synchronously inside the pointerup handler for iOS to show the keyboard.
    ta.focus({ preventScroll: true });
    const end = ta.value.length;
    ta.setSelectionRange(end, end);
  }

  private positionEditor() {
    const ed = this.editor;
    if (!ed) return;
    const ta = ed.ta;
    const px = ed.fontSize * this.scale;
    // iOS Safari zooms the page when focusing an input with font-size < 16px: render at
    // ≥16px and scale down visually instead.
    const fs = Math.max(16, px);
    const k = px / fs;
    ta.style.fontSize = `${fs}px`;
    ta.style.transform = k !== 1 ? `scale(${k})` : '';
    ta.style.left = `${ed.x * this.scale}px`;
    ta.style.top = `${ed.y * this.scale}px`;
    const lines = ta.value.split('\n');
    const ctx = measureCtx();
    let w = 0;
    if (ctx) {
      ctx.font = `${fs}px ${getComputedStyle(ta).fontFamily || 'sans-serif'}`;
      for (const l of lines) w = Math.max(w, ctx.measureText(l).width);
    } else w = Math.max(...lines.map((l) => l.length)) * fs * 0.56;
    ta.style.width = `${Math.ceil(w + fs * 0.6)}px`;
    ta.style.height = `${Math.ceil(lines.length * fs * LINE_HEIGHT)}px`;
  }

  private commitEditor() {
    this.closeEditor(true);
  }

  private closeEditor(commit: boolean) {
    const ed = this.editor;
    if (!ed || ed.closed) return;
    ed.closed = true;
    this.editor = null;
    const text = ed.ta.value.replace(/\s+$/, '');
    if (commit && !this._readonly) {
      if (ed.id) {
        if (this.model.has(ed.id)) {
          const id = ed.id;
          const before = this.model.viewById(id)?.obj as TextObject | undefined;
          if (!text) this.model.action(() => this.model.remove([id]));
          else if (text !== ed.original || (before && before.color !== ed.color))
            this.model.action(() => this.model.setProps(id, { text, color: ed.color }));
        }
      } else if (text) {
        this.model.action(() =>
          this.model.create({ type: 'text', color: ed.color, width: this._strokeWidth, x: ed.x, y: ed.y, text, fontSize: ed.fontSize }),
        );
      }
    }
    if (ed.id) this.renderer.setHidden(ed.id, false);
    ed.ta.remove();
  }

  // =================================================================== keyboard
  private onKeyDown = (e: KeyboardEvent) => {
    if (activeInstance !== this || this._readonly) return;
    const target = e.composedPath()[0] as HTMLElement | undefined;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.redo();
      else this.undo();
    } else if (mod && k === 'y') {
      e.preventDefault();
      this.redo();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && this.selection.size) {
      e.preventDefault();
      this.deleteSelection();
    } else if (e.key === 'Escape') {
      this.setSelection([]);
      this.toolbar.closePopover();
    } else if (e.key === 'Enter' && this.selection.size === 1) {
      const id = [...this.selection][0];
      if (this.model.viewById(id)?.obj.type === 'text') {
        e.preventDefault();
        this.editText(id);
      }
    } else if (!mod && !e.altKey) {
      const map: Record<string, Tool> = { v: 'select', p: 'pen', e: 'eraser', l: 'line', r: 'rect', o: 'ellipse', t: 'text' };
      if (map[k]) this.tool = map[k];
    }
  };

  // =================================================================== misc
  private updateToolbar() {
    this.page.dataset.tool = this._tool;
    this.toolbar.update({
      tool: this._tool,
      color: this._color,
      strokeWidth: this._strokeWidth,
      canUndo: this.model.canUndo(),
      canRedo: this.model.canRedo(),
      selectionCount: this.selection.size,
      readonly: this._readonly,
      penMode: this.guard.penDetected && this.guard.mode === 'auto',
    });
  }

  private showToast(text: string, action?: string, fn?: () => void) {
    this.toast.replaceChildren();
    const span = document.createElement('span');
    span.textContent = text;
    this.toast.append(span);
    if (action && fn) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = action;
      b.addEventListener('click', () => {
        fn();
        this.toast.hidden = true;
      });
      this.toast.append(b);
    }
    this.toast.hidden = false;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => (this.toast.hidden = true), 4500);
  }

  private emit(name: string, detail: unknown) {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }
}

let _measure: CanvasRenderingContext2D | null | undefined;
function measureCtx() {
  if (_measure === undefined) _measure = document.createElement('canvas').getContext('2d');
  return _measure;
}

export function defineInkCanvas(tag = 'ink-canvas') {
  if (!customElements.get(tag)) customElements.define(tag, InkCanvasElement);
}

declare global {
  interface HTMLElementTagNameMap {
    'ink-canvas': InkCanvasElement;
  }
}
