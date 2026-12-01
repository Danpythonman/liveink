/**
 * <ink-canvas> — variant E2: variant F1 (C's layered Canvas 2D + Yjs CRDT + low-latency pen
 * input + raster→vector-trace paint bucket) plus a two-mode eraser whose pixel mode stores
 * **erase marks** (see core/erase.ts) and a synced page background colour.
 *
 * Layers (inside a shadow root), bottom to top:
 *   .page          CSS background = the document's page background (never erased)
 *   canvas.fills   committed fill objects + shape interiors
 *   canvas.static  committed ink (strokes, outlines, text)
 *                  Both committed layers are redrawn only when the document (or the hidden set)
 *                  changes, with an append-only fast path when new objects land on top. Erase
 *                  marks cut (destination-out) into both layers in paint order; an in-progress
 *                  pixel-erase gesture (local or remote) is applied incrementally to them, so
 *                  erasing costs one short stroke per frame.
 *   canvas.live    in-progress local stroke + predicted tail, shape previews, selection, lasso,
 *                  remote live strokes and cursors. `desynchronized: true` where supported.
 *   textarea       DOM overlay used only while editing text.
 */
import * as awarenessProtocol from 'y-protocols/awareness';
import { InkModel, randomId, type ChangeInfo } from '../core/model.js';
import { InkSyncProvider } from '../core/provider.js';
import { WebSocketTransport, type InkTransport } from '../core/transport.js';
import { InputPolicy, type Decision } from '../core/input-policy.js';
import type { EphemeralMessage, LiveMessage } from '../core/protocol.js';
import {
  FONT_FAMILY,
  LINE_HEIGHT,
  bounds,
  constrainShape,
  inLasso,
  inRect,
  inShapeInterior,
  pointInFill,
  setTextMeasurer,
  simplify,
  textLines,
  textWidth,
  translatePatch,
  unionRect,
} from '../core/geometry.js';
import { applyErase, documentToSVG, drawFillPassMasked, drawLiveStroke, drawObjectMasked, drawShapePreview, fontFor, hasFillPass, paintLayers, type LayerState } from '../core/render.js';
import { FillEngine, FILL_DEFAULTS, isRasterInput, sameInkGeometry, type FillOptions, type FillRegion } from '../core/fill.js';
import { MaskIndex, orphanMarks, planMove, rectsIntersect } from '../core/erase.js';
import { commitFill, planFill, type FillResult } from '../core/fill-tool.js';
import {
  DEFAULT_BACKGROUND,
  ERASER_MODES,
  INPUT_MODES,
  TOOLS,
  type EraserMode,
  type ConnectionStatus,
  type InkDocument,
  type InkObject,
  type InputMode,
  type PeerInfo,
  type Rect,
  type ShapeKind,
  type TextObject,
  type Tool,
  type UserInfo,
} from '../core/types.js';
import { Toolbar } from './toolbar.js';
import { STYLES } from './styles.js';

// ------------------------------------------------------------------ helpers

type PE = PointerEvent & { getCoalescedEvents?: () => PointerEvent[]; getPredictedEvents?: () => PointerEvent[] };

export interface PointerDebugInfo {
  type: string;
  pointerId: number;
  pointerType: string;
  pressure: number;
  width: number;
  height: number;
  tiltX: number;
  tiltY: number;
  buttons: number;
  button: number;
  isPrimary: boolean;
  accepted: boolean;
  reason: string;
  coalesced: number;
  predicted: number;
  x: number;
  y: number;
  timeStamp: number;
}

class Ring {
  private buf: number[] = [];
  constructor(private cap = 240) {}
  push(v: number) {
    this.buf.push(v);
    if (this.buf.length > this.cap) this.buf.shift();
  }
  summary() {
    if (!this.buf.length) return { avg: 0, p95: 0, max: 0, n: 0 };
    const s = [...this.buf].sort((a, b) => a - b);
    const avg = s.reduce((a, b) => a + b, 0) / s.length;
    return { avg, p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]!, max: s[s.length - 1]!, n: s.length };
  }
  clear() {
    this.buf = [];
  }
}

const USER_COLORS = ['#e5484d', '#f76b15', '#30a46c', '#0090ff', '#8e4ec6', '#d6409f', '#12a594', '#ab6400'];
const ADJ = ['Swift', 'Calm', 'Bright', 'Quiet', 'Bold', 'Lucky', 'Clever', 'Sunny'];
const NOUN = ['Otter', 'Falcon', 'Panda', 'Fox', 'Heron', 'Lynx', 'Koala', 'Orca'];

function storageGet(k: string, s: 'local' | 'session' = 'local'): string | null {
  try {
    return (s === 'local' ? localStorage : sessionStorage).getItem(k);
  } catch {
    return null;
  }
}
function storageSet(k: string, v: string | null, s: 'local' | 'session' = 'local') {
  try {
    const st = s === 'local' ? localStorage : sessionStorage;
    if (v === null) st.removeItem(k);
    else st.setItem(k, v);
  } catch {
    /* private mode etc. */
  }
}

const MAX_CANVAS_PIXELS = 16_000_000; // stay below iOS Safari's ~16.7M px per-canvas limit
const LIVE_SEND_MS = 33;
const CURSOR_SEND_MS = 50;
const MIN_POINT_DIST = 0.35;
/** Default eraser diameter (logical units), both modes. */
const DEFAULT_ERASER_SIZE = 20;
/** Minimum distance between recorded pixel-eraser points (logical units). */
const MIN_ERASE_DIST = 0.75;
/** Show the "filling…" indicator only if a fill takes longer than this. */
const FILL_BUSY_DELAY_MS = 120;

/** Last paint-bucket action, for the debug panel (`lastFill`) and the `ink-fill` event. */
export interface FillInfo extends FillResult {
  /** 'worker' = traced in the Web Worker, 'main' = on the main thread, 'none' = no trace needed. */
  mode: 'worker' | 'main' | 'none';
  x: number;
  y: number;
}

type Gesture =
  | { kind: 'pen'; id: string; pts: number[]; predicted: number[]; sentIdx: number; lastSend: number; lastTs: number }
  | { kind: 'shape'; id: string; shape: ShapeKind; x1: number; y1: number; x2: number; y2: number; shift: boolean; lastSend: number; lastTs: number }
  | { kind: 'erase'; x: number; y: number; erased: number; lastTs: number }
  | { kind: 'perase'; id: string; pts: number[]; width: number; applied: number; sentIdx: number; lastSend: number; lastTs: number }
  | { kind: 'move'; sx: number; sy: number; dx: number; dy: number; ids: string[]; lastTs: number }
  | { kind: 'lasso'; pts: number[]; additive: boolean; lastTs: number }
  | { kind: 'tap'; x: number; y: number; moved: boolean; lastTs: number; hitId: string | null };

interface RemoteLive {
  c: number;
  id: string;
  tool: LiveMessage['tool'];
  color: string;
  width: number;
  pts: number[];
  t: number;
  /** erase only: flat count of points already cut into the committed layers. */
  applied: number;
}

interface RemoteCursor {
  x: number;
  y: number;
  name: string;
  color: string;
  ptype: string;
  down: boolean;
  t: number;
}

// ------------------------------------------------------------------ element

export class InkCanvasElement extends HTMLElement {
  static observedAttributes = ['width', 'height', 'toolbar', 'readonly', 'input-mode', 'tool', 'color', 'stroke-width', 'background', 'eraser-mode', 'eraser-size'];

  // ---- public-ish state
  private _tool: Tool = 'pen';
  private _color = '#1f2328';
  private _strokeWidth = 4;
  private _fontSize = 28;
  private _readonly = false;
  private _eraserMode: EraserMode = 'pixel';
  private _eraserSize = DEFAULT_ERASER_SIZE;
  /** Background used while the document has none stored (from the initial `background` attribute). */
  private _defaultBackground = DEFAULT_BACKGROUND;
  private everConnected = false;
  private pageW = 1600;
  private pageH = 1000;
  /** Emit 'ink-pointer' debug events (the demo's debug panel turns this on). */
  pointerDebug = false;
  /** Render getPredictedEvents() tail on the live layer. */
  predict = true;
  /** Use getCoalescedEvents() for full-fidelity input. */
  coalesce = true;
  /** Also listen to pointerrawupdate (Chrome, secure contexts only) for earlier input delivery. */
  private _rawUpdate = true;
  private _lowLatency = true;

  // ---- internals
  private root: ShadowRoot;
  private stage: HTMLDivElement;
  private page: HTMLDivElement;
  private staticCanvas: HTMLCanvasElement;
  private fillCanvas: HTMLCanvasElement;
  private liveCanvas!: HTMLCanvasElement;
  private sctx: CanvasRenderingContext2D;
  private fctx: CanvasRenderingContext2D;
  /** What the committed layers already contain (append path: marks skip empty layers). */
  private layerState: LayerState = { fill: false, ink: false };
  private toastEl: HTMLDivElement;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  /** Cached render of the objects being dragged (with their masks), drawn offset each frame. */
  private dragCache: { key: string; list: readonly InkObject[]; canvas: HTMLCanvasElement; x0: number; y0: number } | null = null;
  private lctx!: CanvasRenderingContext2D;
  private editor: HTMLTextAreaElement;
  private toolbar: Toolbar;
  private ro: ResizeObserver;

  private model!: InkModel;
  private unsubModel: (() => void) | null = null;
  private policy: InputPolicy;
  private provider: InkSyncProvider | null = null;
  private awareness: awarenessProtocol.Awareness | null = null;
  private lastRoom: string | null = null;
  private user: Required<UserInfo>;
  private connStatus: ConnectionStatus = 'disconnected';

  private scale = 1;
  private dpr = 1;
  private pageRect: DOMRect | null = null;
  private rectDirty = true;

  private gesture: Gesture | null = null;
  private selection = new Set<string>();
  private editing: { id: string | null; x: number; y: number; fontSize: number; color: string; original: string } | null = null;
  private lastTap: { id: string; t: number; x: number; y: number } | null = null;
  private hoverPos: { x: number; y: number; ptype: string } | null = null;

  private remoteLive = new Map<string, RemoteLive>();
  private remoteCursors = new Map<number, RemoteCursor>();
  private peers: PeerInfo[] = [];
  private cursorTimer: ReturnType<typeof setTimeout> | null = null;
  private cursorLastSend = 0;
  private pendingCursor: Record<string, unknown> | null | undefined = undefined;
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;

  // ---- paint bucket
  private fillEngine = new FillEngine();
  private fillWorker: Worker | null | undefined = undefined; // undefined = not tried yet, null = unavailable
  private fillWorkerInk: readonly InkObject[] | null = null;
  private fillReq = 0;
  private fillPending = new Map<number, { color: string; t0: number; x: number; y: number }>();
  private fillBusyTimer: ReturnType<typeof setTimeout> | null = null;
  private fillBusyEl: HTMLDivElement;
  private _lastFill: FillInfo | null = null;
  /** Use a Web Worker for tracing when available (falls back to the main thread). */
  fillInWorker = true;

  // ---- render scheduling
  private raf = 0;
  /**
   * none: nothing to do · append: paint `staticAppend` on top · partial: repaint `staticDirty`
   * only (clipped; objects outside it are skipped) · full: repaint everything.
   */
  private staticMode: 'none' | 'full' | 'append' | 'partial' = 'full';
  private staticDirty: Rect | null = null;
  /** The document as last painted onto the committed layers (old bounds for dirty rects). */
  private paintedList: readonly InkObject[] | null = null;
  private paintedMap: Map<string, InkObject> | null = null;
  private hiddenSet = new Set<string>();
  private boundsCache = new WeakMap<InkObject, Rect>();
  private layerBoundsCache: { list: readonly InkObject[]; fill: Rect[]; ink: Rect[] } | null = null;
  private staticAppend: string[] = [];
  private liveDirty = true;
  private hiddenKey = '';

  // ---- latency / frame stats
  private pendingInputTs = 0; // earliest unpainted input event timestamp
  private paintedInputTs = 0; // earliest input painted in the previous frame (for ≈present latency)
  private lastFrameTs = 0;
  private statFrame = new Ring();
  private statDraw = new Ring();
  private statPresent = new Ring();
  private statCoalesced = new Ring();
  private statStaticMs = new Ring(60);
  private statLiveMs = new Ring(60);
  private statEraseMs = new Ring(120);
  private eventsThisSecond = 0;
  private eventsPerSecond = 0;
  private eventsSecondStart = 0;
  private lastHistory = { canUndo: false, canRedo: false };
  private features = {
    coalesced: typeof PointerEvent !== 'undefined' && 'getCoalescedEvents' in PointerEvent.prototype,
    predicted: typeof PointerEvent !== 'undefined' && 'getPredictedEvents' in PointerEvent.prototype,
    rawUpdate: typeof window !== 'undefined' && 'onpointerrawupdate' in window,
    desynchronized: false,
  };

  constructor() {
    super();
    this.root = this.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = STYLES;
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.setAttribute('part', 'wrap');
    this.toolbar = new Toolbar({
      setTool: (t) => (this.tool = t),
      setColor: (c) => (this.color = c),
      setWidth: (w) => (this.strokeWidth = w),
      undo: () => this.undo(),
      redo: () => this.redo(),
      clear: () => this.clear(),
      deleteSelection: () => this.deleteSelection(),
      toggleEraserMode: () => {
        this.eraserMode = this._eraserMode === 'pixel' ? 'object' : 'pixel';
        this.showToast(this._eraserMode === 'pixel' ? 'Pixel eraser — erases only where you rub' : 'Object eraser — removes whole strokes and shapes');
      },
      setEraserSize: (sz) => (this.eraserSize = sz),
      setBackground: (c) => this.setBackground(c),
    });
    this.toolbar.el.setAttribute('part', 'toolbar');
    this.stage = document.createElement('div');
    this.stage.className = 'stage';
    this.page = document.createElement('div');
    this.page.className = 'page';
    this.page.setAttribute('part', 'page');
    this.page.style.background = DEFAULT_BACKGROUND;
    this.fillCanvas = document.createElement('canvas');
    this.fillCanvas.className = 'fills';
    this.fctx = this.fillCanvas.getContext('2d')!;
    this.staticCanvas = document.createElement('canvas');
    this.staticCanvas.className = 'static';
    this.sctx = this.staticCanvas.getContext('2d')!;
    this.editor = document.createElement('textarea');
    this.editor.className = 'editor';
    this.editor.hidden = true;
    this.editor.spellcheck = false;
    this.editor.setAttribute('autocapitalize', 'sentences');
    this.editor.setAttribute('aria-label', 'Text');
    this.page.append(this.fillCanvas, this.staticCanvas);
    this.createLiveCanvas();
    this.page.append(this.editor);
    this.fillBusyEl = document.createElement('div');
    this.fillBusyEl.className = 'fill-busy';
    this.fillBusyEl.textContent = 'filling…';
    this.fillBusyEl.hidden = true;
    this.page.append(this.fillBusyEl);
    this.toastEl = document.createElement('div');
    this.toastEl.className = 'ink-toast';
    this.toastEl.hidden = true;
    this.toastEl.setAttribute('role', 'status');
    this.stage.append(this.page, this.toastEl);
    wrap.append(this.toolbar.el, this.stage, this.toolbar.popover);
    this.root.append(style, wrap);

    const mctx = document.createElement('canvas').getContext('2d')!;
    setTextMeasurer((t, fs) => {
      mctx.font = fontFor(fs);
      return mctx.measureText(t).width;
    });

    const savedId = storageGet('ink-canvas-user-id');
    const id = savedId ?? randomId(10);
    if (!savedId) storageSet('ink-canvas-user-id', id);
    const hash = [...id].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
    this.user = { id, name: `${ADJ[hash % 8]} ${NOUN[(hash >>> 3) % 8]}`, color: USER_COLORS[(hash >>> 6) % 8]! };

    this.policy = new InputPolicy(() => {
      storageSet('ink-canvas-pen-detected', '1', 'session');
      this.emit('ink-pen-detected', { pointerType: 'pen' });
    });
    if (storageGet('ink-canvas-pen-detected', 'session') === '1') this.policy.penDetected = true;

    this.setModel(new InkModel({ author: this.user.id }));

    this.ro = new ResizeObserver(() => this.layout());
    this.bindEditor();
    this.addEventListener('keydown', this.onKeyDown);
  }

  // ================================================================ lifecycle

  connectedCallback() {
    this.everConnected = true;
    if (!this.hasAttribute('tabindex')) this.tabIndex = 0;
    this.style.setProperty('--ink-aspect', `${this.pageW} / ${this.pageH}`);
    this.ro.observe(this.stage);
    window.addEventListener('scroll', this.markRectDirty, { capture: true, passive: true });
    window.addEventListener('resize', this.markRectDirty, { passive: true });
    this.watchDpr();
    this.layout();
    this.syncToolbar();
    this.updateCursorStyle();
  }

  disconnectedCallback() {
    this.ro.disconnect();
    this.fillWorker?.terminate();
    this.fillWorker = undefined;
    this.fillWorkerInk = null;
    window.removeEventListener('scroll', this.markRectDirty, { capture: true });
    window.removeEventListener('resize', this.markRectDirty);
    this.dprQuery?.removeEventListener('change', this.onDprChange);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  attributeChangedCallback(name: string, _old: string | null, v: string | null) {
    switch (name) {
      case 'width':
      case 'height': {
        const n = Number(v);
        const val = Number.isFinite(n) && n >= 10 && n <= 20000 ? n : name === 'width' ? 1600 : 1000;
        if (name === 'width') this.pageW = val;
        else this.pageH = val;
        this.style.setProperty('--ink-aspect', `${this.pageW} / ${this.pageH}`);
        this.layout();
        break;
      }
      case 'readonly':
        this.readonly = v !== null;
        break;
      case 'input-mode':
        this.inputMode = (INPUT_MODES as readonly string[]).includes(v ?? '') ? (v as InputMode) : 'auto';
        break;
      case 'tool':
        if (v && (TOOLS as readonly string[]).includes(v)) this.tool = v as Tool;
        break;
      case 'color':
        if (v) this.color = v;
        break;
      case 'stroke-width':
        if (v && Number(v) > 0) this.strokeWidth = Number(v);
        break;
      case 'background':
        // Before the element is first connected the attribute is the *default* background (used
        // while the document has none stored; not synced). Later changes set the document's
        // background like setBackground() (synced, undoable).
        if (!this.everConnected) {
          this._defaultBackground = v || DEFAULT_BACKGROUND;
          this.applyBackground();
        } else if (v && v !== this.background) this.setBackground(v);
        break;
      case 'eraser-mode':
        if (v && (ERASER_MODES as readonly string[]).includes(v)) this.eraserMode = v as EraserMode;
        break;
      case 'eraser-size':
        if (v && Number(v) > 0) this.eraserSize = Number(v);
        break;
      case 'toolbar':
        this.layout();
        break;
    }
  }

  // ================================================================ public API

  get tool(): Tool {
    return this._tool;
  }
  set tool(t: Tool) {
    if (!(TOOLS as readonly string[]).includes(t) || t === this._tool) return;
    this.commitEditor();
    this.cancelGesture();
    this._tool = t;
    if (t !== 'select' && this.selection.size) this.setSelection([]);
    this.syncToolbar();
    this.updateCursorStyle();
    this.invalidateLive();
    this.emit('ink-tool-change', { tool: t, eraserMode: this._eraserMode });
  }

  /** Eraser mode: 'pixel' (erase marks, default) or 'object' (delete whole objects). */
  get eraserMode(): EraserMode {
    return this._eraserMode;
  }
  set eraserMode(m: EraserMode) {
    if (!(ERASER_MODES as readonly string[]).includes(m) || m === this._eraserMode) return;
    if (this.gesture?.kind === 'erase' || this.gesture?.kind === 'perase') this.cancelGesture();
    this._eraserMode = m;
    if (this.getAttribute('eraser-mode') !== m && this.hasAttribute('eraser-mode')) this.setAttribute('eraser-mode', m);
    this.syncToolbar();
    this.invalidateLive();
    this.emit('ink-tool-change', { tool: this._tool, eraserMode: m });
  }

  /** Eraser diameter in logical units (both modes). */
  get eraserSize(): number {
    return this._eraserSize;
  }
  set eraserSize(v: number) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return;
    this._eraserSize = Math.min(Math.max(n, 2), 400);
    this.syncToolbar();
    this.invalidateLive();
  }

  /** Page background colour (document-level, synced). Setting it = setBackground(). */
  get background(): string {
    return this.model.storedBackground ?? this._defaultBackground;
  }
  set background(c: string) {
    this.setBackground(c);
  }

  /** Set the page background colour: synced to all peers, one per-user undo step. Never erasable. */
  setBackground(color: string): void {
    if (this._readonly || typeof color !== 'string' || !color) return;
    this.model.setBackground(color);
  }

  get color(): string {
    return this._color;
  }
  set color(c: string) {
    if (typeof c !== 'string' || !c) return;
    this._color = c;
    if (this.editing) {
      this.editing.color = c;
      this.editor.style.color = c;
    }
    this.syncToolbar();
  }

  get strokeWidth(): number {
    return this._strokeWidth;
  }
  set strokeWidth(w: number) {
    const n = Number(w);
    if (!Number.isFinite(n) || n <= 0) return;
    this._strokeWidth = Math.min(n, 200);
    this.syncToolbar();
  }

  /** Font size for new text (logical units). Not part of the shared API. */
  get fontSize(): number {
    return this._fontSize;
  }
  set fontSize(v: number) {
    if (Number.isFinite(v) && v >= 4) this._fontSize = v;
  }

  get readonly(): boolean {
    return this._readonly;
  }
  set readonly(v: boolean) {
    v = !!v;
    if (v === this._readonly) return;
    this._readonly = v;
    if (v) {
      this.commitEditor();
      this.cancelGesture();
      this.setSelection([]);
      this.sendCursor(null);
    }
    if (this.hasAttribute('readonly') !== v) this.toggleAttribute('readonly', v);
    this.layout();
  }

  // Note: shadows HTMLElement.inputMode (the virtual-keyboard hint), as required by the shared API.
  override get inputMode(): InputMode {
    return this.policy.mode;
  }
  override set inputMode(m: InputMode) {
    if (!(INPUT_MODES as readonly string[]).includes(m)) return;
    this.policy.mode = m;
    if (m !== 'any' && this.gesture && this.policy.active?.type === 'touch' && this.policy.touchBlocked()) this.cancelGesture();
    if (this.getAttribute('input-mode') !== m) this.setAttribute('input-mode', m);
  }

  get penDetected(): boolean {
    return this.policy.penDetected;
  }

  /** Forget the sticky pen detection (debug helper; not part of the shared API). */
  resetPenDetection() {
    this.policy.penDetected = false;
    storageSet('ink-canvas-pen-detected', null, 'session');
  }

  /** Paint-bucket raster resolution in grid cells per logical unit (default 2). */
  get fillResolution(): number {
    return this.fillEngine.opts.scale;
  }
  set fillResolution(v: number) {
    if (!(Number(v) > 0) || Number(v) > 8) return;
    this.setFillOptions({ scale: Number(v) });
  }
  /** Current fill algorithm parameters (resolution, max cells, grow-under-ink, simplification ε). */
  get fillOptions(): Required<FillOptions> & { effectiveScale: number } {
    return { ...this.fillEngine.opts, effectiveScale: this.fillEngine.scaleFor(this.pageW, this.pageH) };
  }
  setFillOptions(o: FillOptions) {
    this.fillEngine = new FillEngine({ ...this.fillEngine.opts, ...o });
    this.fillWorker?.terminate();
    this.fillWorker = undefined;
    this.fillWorkerInk = null;
  }
  /** Last paint-bucket action (outcome, timing, stored size, touched edge…), or null. */
  get lastFill(): FillInfo | null {
    return this._lastFill ? { ...this._lastFill } : null;
  }

  get lowLatency(): boolean {
    return this._lowLatency;
  }
  /** Toggle the desynchronized live context (recreates the live canvas). */
  set lowLatency(v: boolean) {
    if (!!v === this._lowLatency) return;
    this._lowLatency = !!v;
    this.cancelGesture();
    this.createLiveCanvas();
    this.layout();
  }

  get rawUpdate(): boolean {
    return this._rawUpdate;
  }
  set rawUpdate(v: boolean) {
    this._rawUpdate = !!v;
    this.createLiveCanvas();
    this.layout();
  }

  get width(): number {
    return this.pageW;
  }
  get height(): number {
    return this.pageH;
  }

  get connectionStatus(): ConnectionStatus {
    return this.connStatus;
  }
  get peerList(): PeerInfo[] {
    return this.peers.slice();
  }
  get selectedIds(): string[] {
    return [...this.selection];
  }
  get objectCount(): number {
    return this.model.size;
  }
  get userInfo(): Required<UserInfo> {
    return { ...this.user };
  }

  undo() {
    if (this.gesture) return;
    this.commitEditor();
    this.model.undo();
    this.afterHistoryAction();
  }
  redo() {
    if (this.gesture) return;
    this.commitEditor();
    this.model.redo();
    this.afterHistoryAction();
  }
  canUndo(): boolean {
    return this.model.canUndo();
  }
  canRedo(): boolean {
    return this.model.canRedo();
  }
  clear() {
    if (this._readonly) return;
    this.cancelEditor();
    this.cancelGesture();
    this.setSelection([]);
    this.model.clear();
  }
  deleteSelection() {
    if (this._readonly || !this.selection.size) return;
    const ids = [...this.selection];
    this.setSelection([]);
    // Erase marks left with nothing beneath them are dropped in the same undo step.
    this.model.remove([...ids, ...orphanMarks(this.model.list(), new Set(ids))]);
  }

  toJSON(): InkDocument {
    return this.model.toJSON(this.pageW, this.pageH);
  }
  loadJSON(doc: InkDocument | string) {
    const d = typeof doc === 'string' ? JSON.parse(doc) : doc;
    this.cancelEditor();
    this.cancelGesture();
    this.setSelection([]);
    this.model.load(d);
  }
  /** SVG export (erasing reproduced with <mask>s). `background: 'transparent'` omits the page colour. */
  exportSVG(opts: { background?: string } = {}): string {
    return documentToSVG(this.toJSON(), opts.background ?? this.background);
  }
  exportPNG(opts: { scale?: number; background?: string } = {}): Promise<Blob> {
    let scale = opts.scale ?? 1;
    if (!(scale > 0)) scale = 1;
    if (this.pageW * this.pageH * scale * scale > MAX_CANVAS_PIXELS) scale = Math.sqrt(MAX_CANVAS_PIXELS / (this.pageW * this.pageH));
    const c = document.createElement('canvas');
    c.width = Math.round(this.pageW * scale);
    c.height = Math.round(this.pageH * scale);
    const ctx = c.getContext('2d')!;
    const bg = opts.background ?? this.background;
    if (bg && bg !== 'transparent') {
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, c.width, c.height);
    }
    // Same two-layer paint as the screen: erase marks cut into the layers, never the background.
    const mk = () => {
      const l = document.createElement('canvas');
      l.width = c.width;
      l.height = c.height;
      const lc = l.getContext('2d')!;
      lc.setTransform(scale, 0, 0, scale, 0, 0);
      return { l, lc };
    };
    const f = mk(), i = mk();
    paintLayers({ fill: f.lc, ink: i.lc }, this.model.list());
    ctx.drawImage(f.l, 0, 0);
    ctx.drawImage(i.l, 0, 0);
    f.l.width = i.l.width = 0;
    return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('PNG encoding failed'))), 'image/png'));
  }

  /**
   * Join a room. `transport` may be any InkTransport or a ws:// URL string.
   * Resolves after the first full sync; rejects on a fatal protocol error.
   * Edits made before/while offline are kept and merged on (re)connect.
   * Switching to a *different* room starts from an empty document.
   */
  connect(transport: InkTransport | string, opts: { room: string; user?: UserInfo }): Promise<void> {
    if (!opts || typeof opts.room !== 'string' || !opts.room) return Promise.reject(new Error('connect(): opts.room is required'));
    this.disconnect();
    if (this.lastRoom !== null && this.lastRoom !== opts.room) {
      this.setSelection([]);
      this.cancelEditor();
      this.setModel(new InkModel({ author: this.user.id }));
    }
    this.lastRoom = opts.room;
    const u = opts.user ?? {};
    this.user = { id: u.id || this.user.id, name: u.name || this.user.name, color: u.color || this.user.color };
    this.model.author = this.user.id;
    const t = typeof transport === 'string' ? new WebSocketTransport(transport) : transport;
    const aw = new awarenessProtocol.Awareness(this.model.doc);
    aw.setLocalState({ user: { id: this.user.id, name: this.user.name, color: this.user.color }, cursor: null });
    aw.on('change', this.onAwarenessChange);
    this.awareness = aw;
    return new Promise<void>((resolve, reject) => {
      let done = false;
      this.provider = new InkSyncProvider(
        this.model.doc,
        aw,
        t,
        { room: opts.room, user: this.user },
        {
          onStatus: (s, detail) => {
            this.connStatus = s;
            this.emit('ink-connection', { status: s, ...detail });
            if (s === 'synced' && !done) {
              done = true;
              resolve();
            }
          },
          onEphemeral: (m) => this.onEphemeral(m),
          onError: (err) => {
            this.emit('ink-error', err);
            if (err.fatal && !done) {
              done = true;
              reject(new Error(err.message || err.code));
            }
          },
        },
      );
    });
  }

  disconnect() {
    if (this.provider) {
      this.provider.destroy();
      this.provider = null;
    }
    if (this.awareness) {
      this.awareness.off('change', this.onAwarenessChange);
      this.awareness.destroy();
      this.awareness = null;
    }
    if ([...this.remoteLive.values()].some((l) => l.tool === 'erase')) this.invalidateStatic();
    this.remoteLive.clear();
    this.remoteCursors.clear();
    this.setPeers([]);
    if (this.connStatus !== 'disconnected') {
      this.connStatus = 'disconnected';
      this.emit('ink-connection', { status: 'disconnected' });
    }
    this.invalidateLive();
  }

  /** The underlying transport (for demos: pause/resume to simulate offline). */
  get transport(): InkTransport | null {
    return this.provider?.transport ?? null;
  }

  /** Latency / frame statistics for the debug panel. */
  getStats() {
    const r = (x: { avg: number; p95: number; max: number; n: number }) => ({ avg: +x.avg.toFixed(2), p95: +x.p95.toFixed(2), max: +x.max.toFixed(2), n: x.n });
    return {
      frameInterval: r(this.statFrame.summary()),
      inputToDraw: r(this.statDraw.summary()),
      inputToPresent: r(this.statPresent.summary()),
      coalescedPerEvent: r(this.statCoalesced.summary()),
      staticRenderMs: r(this.statStaticMs.summary()),
      liveRenderMs: r(this.statLiveMs.summary()),
      /** Per-frame cost of cutting in-progress pixel erases into the committed layers. */
      liveEraseMs: r(this.statEraseMs.summary()),
      eventsPerSecond: performance.now() - this.eventsSecondStart > 2000 ? 0 : this.eventsPerSecond,
      features: { ...this.features, rawUpdateActive: this.rawActive() },
      settings: { predict: this.predict, coalesce: this.coalesce, lowLatency: this._lowLatency, rawUpdate: this._rawUpdate },
      dpr: this.dpr,
      scale: +this.scale.toFixed(4),
      objects: this.model.size,
      rtt: this.provider?.rtt ?? -1,
      net: this.provider ? { ...this.provider.stats } : null,
      fill: this._lastFill ? { ...this._lastFill } : null,
      fillOptions: this.fillOptions,
      eraseMarks: MaskIndex.for(this.model.list()).marks.length,
    };
  }
  resetStats() {
    for (const r of [this.statFrame, this.statDraw, this.statPresent, this.statCoalesced, this.statStaticMs, this.statLiveMs, this.statEraseMs]) r.clear();
  }

  // ================================================================ model binding

  private setModel(m: InkModel) {
    this.unsubModel?.();
    if (this.model && this.model !== m) this.model.destroy();
    this.model = m;
    const off1 = m.onChange((info) => this.onModelChange(info));
    const off2 = m.onBackground((bg, local) => {
      this.applyBackground();
      this.syncToolbar();
      this.emit('ink-background-change', { background: bg, origin: local ? 'local' : 'remote' });
    });
    this.applyBackground();
    const um = m.undoManager;
    const h = () => this.emitHistory();
    um.on('stack-item-added', h);
    um.on('stack-item-popped', h);
    um.on('stack-cleared', h);
    this.unsubModel = () => {
      off1();
      off2();
      um.off('stack-item-added', h);
      um.off('stack-item-popped', h);
      um.off('stack-cleared', h);
    };
    this.invalidateStatic();
    this.emitHistory();
  }

  private onModelChange(info: ChangeInfo) {
    // Remote live strokes are replaced by their committed object (same id) seamlessly.
    // (A committed remote erase mark is applied again by the append/full redraw below.)
    if (info.added.size && this.remoteLive.size) {
      for (const [k, l] of this.remoteLive) if (info.added.has(l.id)) this.remoteLive.delete(k);
    }
    // Prune selection of vanished objects.
    let selChanged = false;
    for (const id of info.removed) if (this.selection.delete(id)) selChanged = true;
    if (selChanged) {
      if (this.gesture?.kind === 'move') this.gesture.ids = this.gesture.ids.filter((id) => this.model.has(id));
      this.emitSelection();
    }
    // Incremental static rendering: new objects on top only → just paint them.
    const onlyAppend =
      info.removed.size === 0 &&
      info.updated.size === 0 &&
      info.added.size > 0 &&
      this.staticMode !== 'full' &&
      !this.hiddenIds().some((id) => info.added.has(id));
    // Fills live on their own layer and erase marks cut both layers, so any new *topmost*
    // object (stroke, fill or erase mark) can be painted incrementally.
    if (onlyAppend) {
      const list = this.model.list();
      const tail = list.slice(list.length - info.added.size);
      if (tail.every((o) => info.added.has(o.id))) {
        this.staticMode = 'append';
        this.staticAppend.push(...tail.map((o) => o.id));
      } else this.staticMode = 'full';
    } else if (this.staticMode !== 'full') {
      // Repaint only the area touched by the change: old bounds (as painted) + new bounds.
      let r: Rect | null = null;
      for (const id of [...info.removed, ...info.updated]) {
        const old = this.paintedObj(id);
        if (old) r = unionRect(r, this.ob(old));
      }
      for (const id of [...info.added, ...info.updated]) {
        const o = this.model.get(id);
        if (o) r = unionRect(r, this.ob(o));
      }
      this.invalidateRect(r);
    }
    this.liveDirty = true;
    this.schedule();
    if (this.editing?.id && info.removed.has(this.editing.id)) this.editing.id = null; // keep typing; re-added on commit
    this.emit('ink-change', {
      origin: info.local ? 'local' : 'remote',
      added: [...info.added],
      updated: [...info.updated],
      removed: [...info.removed],
    });
    this.emitHistory();
    this.syncToolbar();
  }

  private afterHistoryAction() {
    this.emitHistory();
    this.syncToolbar();
  }

  private emitHistory() {
    const s = { canUndo: this.model.canUndo(), canRedo: this.model.canRedo() };
    if (s.canUndo !== this.lastHistory.canUndo || s.canRedo !== this.lastHistory.canRedo) {
      this.lastHistory = s;
      this.emit('ink-history-change', s);
      this.syncToolbar();
    }
  }

  private emit(name: string, detail: unknown) {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }

  private syncToolbar() {
    this.toolbar.sync({
      tool: this._tool,
      color: this._color,
      width: this._strokeWidth,
      canUndo: this.model.canUndo(),
      canRedo: this.model.canRedo(),
      hasSelection: this.selection.size > 0,
      eraserMode: this._eraserMode,
      eraserSize: this._eraserSize,
      background: this.background,
    });
  }

  private applyBackground() {
    const bg = this.background;
    this.page.style.background = bg === 'transparent' ? 'transparent' : bg;
  }

  private showToast(msg: string) {
    this.toastEl.textContent = msg;
    this.toastEl.hidden = false;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toastEl.hidden = true;
      this.toastTimer = null;
    }, 1600);
  }

  private setSelection(ids: Iterable<string>) {
    const next = new Set([...ids].filter((id) => this.model.has(id)));
    if (next.size === this.selection.size && [...next].every((id) => this.selection.has(id))) return;
    this.selection = next;
    this.emitSelection();
    this.invalidateLive();
  }

  private emitSelection() {
    this.syncToolbar();
    this.emit('ink-selection-change', { ids: [...this.selection] });
  }

  // ================================================================ layout

  private dprQuery: MediaQueryList | null = null;
  private onDprChange = () => {
    this.watchDpr();
    this.layout();
  };
  private watchDpr() {
    this.dprQuery?.removeEventListener('change', this.onDprChange);
    if (typeof matchMedia !== 'function') return;
    this.dprQuery = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    this.dprQuery.addEventListener?.('change', this.onDprChange);
  }

  private markRectDirty = () => {
    this.rectDirty = true;
  };

  private layout() {
    if (!this.isConnected) return;
    const sw = this.stage.clientWidth, sh = this.stage.clientHeight;
    if (sw <= 0 || sh <= 0) return;
    const pad = 12;
    const scale = Math.max(0.05, Math.min((sw - pad) / this.pageW, (sh - pad) / this.pageH));
    const cssW = Math.max(1, Math.floor(this.pageW * scale));
    const cssH = Math.max(1, Math.floor(this.pageH * scale));
    let dpr = window.devicePixelRatio || 1;
    // Cap backing store size (iOS Safari silently fails on huge canvases).
    if (cssW * cssH * dpr * dpr > MAX_CANVAS_PIXELS) dpr = Math.sqrt(MAX_CANVAS_PIXELS / (cssW * cssH));
    this.scale = cssW / this.pageW;
    this.dpr = dpr;
    this.page.style.width = cssW + 'px';
    this.page.style.height = cssH + 'px';
    const bw = Math.round(cssW * dpr), bh = Math.round(cssH * dpr);
    for (const c of [this.fillCanvas, this.staticCanvas, this.liveCanvas]) {
      if (c.width !== bw || c.height !== bh) {
        c.width = bw;
        c.height = bh;
      }
    }
    this.rectDirty = true;
    this.positionEditor();
    this.invalidateStatic();
  }

  private createLiveCanvas() {
    const old = this.liveCanvas;
    const c = document.createElement('canvas');
    c.className = 'live';
    c.setAttribute('part', 'live');
    let ctx: CanvasRenderingContext2D | null = null;
    if (this._lowLatency) {
      try {
        ctx = c.getContext('2d', { desynchronized: true, alpha: true } as CanvasRenderingContext2DSettings);
      } catch {
        ctx = null;
      }
    }
    if (!ctx) ctx = c.getContext('2d')!;
    const attrs = (ctx as CanvasRenderingContext2D & { getContextAttributes?: () => { desynchronized?: boolean } }).getContextAttributes?.();
    this.features.desynchronized = !!attrs?.desynchronized;
    if (old) {
      this.unbindPointer(old);
      c.width = old.width;
      c.height = old.height;
      old.replaceWith(c);
    } else {
      this.page.append(c);
    }
    this.liveCanvas = c;
    this.lctx = ctx;
    this.bindPointer(c);
    this.updateCursorStyle();
    this.invalidateLive();
  }

  private updateCursorStyle() {
    if (!this.liveCanvas) return;
    const cur: Record<Tool, string> = { pen: 'crosshair', eraser: 'cell', line: 'crosshair', rect: 'crosshair', ellipse: 'crosshair', text: 'text', select: 'default', fill: 'crosshair' };
    this.liveCanvas.style.cursor = cur[this._tool];
  }

  private toLogical(clientX: number, clientY: number): [number, number] {
    if (this.rectDirty || !this.pageRect) {
      this.pageRect = this.page.getBoundingClientRect();
      this.rectDirty = false;
    }
    const r = this.pageRect;
    const s = r.width / this.pageW || this.scale;
    return [(clientX - r.left) / s, (clientY - r.top) / s];
  }

  // ================================================================ pointer input

  private rawActive(): boolean {
    return this._rawUpdate && this.features.rawUpdate && typeof isSecureContext !== 'undefined' && isSecureContext;
  }

  private bindPointer(c: HTMLCanvasElement) {
    c.addEventListener('pointerdown', this.onPointerDown);
    c.addEventListener('pointermove', this.onPointerMove);
    if (this.rawActive()) c.addEventListener('pointerrawupdate', this.onRawUpdate as EventListener);
    c.addEventListener('pointerup', this.onPointerUp);
    c.addEventListener('pointercancel', this.onPointerCancel);
    c.addEventListener('lostpointercapture', this.onLostCapture);
    c.addEventListener('pointerleave', this.onPointerLeave);
    // iOS Safari: preventing touch defaults suppresses scrolling, the magnifier, callouts
    // and Apple Pencil Scribble (handwriting-to-text) on the canvas.
    c.addEventListener('touchstart', this.onTouch, { passive: false });
    c.addEventListener('touchmove', this.onTouch, { passive: false });
    c.addEventListener('touchend', this.onTouch, { passive: false });
    c.addEventListener('contextmenu', this.prevent);
    c.addEventListener('selectstart', this.prevent);
    c.addEventListener('dragstart', this.prevent);
    c.addEventListener('gesturestart', this.prevent); // Safari pinch
    c.addEventListener('dblclick', this.prevent); // double-tap zoom
  }

  private unbindPointer(c: HTMLCanvasElement) {
    c.removeEventListener('pointerdown', this.onPointerDown);
    c.removeEventListener('pointermove', this.onPointerMove);
    c.removeEventListener('pointerrawupdate', this.onRawUpdate as EventListener);
    c.removeEventListener('pointerup', this.onPointerUp);
    c.removeEventListener('pointercancel', this.onPointerCancel);
    c.removeEventListener('lostpointercapture', this.onLostCapture);
    c.removeEventListener('pointerleave', this.onPointerLeave);
    c.removeEventListener('touchstart', this.onTouch);
    c.removeEventListener('touchmove', this.onTouch);
    c.removeEventListener('touchend', this.onTouch);
    c.removeEventListener('contextmenu', this.prevent);
    c.removeEventListener('selectstart', this.prevent);
    c.removeEventListener('dragstart', this.prevent);
    c.removeEventListener('gesturestart', this.prevent);
    c.removeEventListener('dblclick', this.prevent);
  }

  private prevent = (e: Event) => {
    if (!this._readonly) e.preventDefault();
  };

  private onTouch = (e: TouchEvent) => {
    if (this._readonly) return;
    if (e.cancelable) e.preventDefault();
  };

  private debug(e: PointerEvent, accepted: boolean, reason: string, coalesced = 0, predicted = 0, typeOverride?: string) {
    if (!this.pointerDebug) return;
    const [x, y] = this.toLogical(e.clientX, e.clientY);
    const info: PointerDebugInfo = {
      type: typeOverride ?? e.type,
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      pressure: e.pressure,
      width: e.width,
      height: e.height,
      tiltX: e.tiltX,
      tiltY: e.tiltY,
      buttons: e.buttons,
      button: e.button,
      isPrimary: e.isPrimary,
      accepted,
      reason,
      coalesced,
      predicted,
      x: Math.round(x),
      y: Math.round(y),
      timeStamp: e.timeStamp,
    };
    this.emit('ink-pointer', info);
  }

  private countEvent(ts: number) {
    if (ts - this.eventsSecondStart > 1000) {
      this.eventsPerSecond = this.eventsThisSecond;
      this.eventsThisSecond = 0;
      this.eventsSecondStart = ts;
    }
    this.eventsThisSecond++;
  }

  private noteInput(ts: number) {
    // Some browsers (old Safari) use epoch timestamps; only trust same-timebase values.
    const now = performance.now();
    if (!(ts > 0 && ts <= now + 5 && now - ts < 1000)) ts = now;
    if (!this.pendingInputTs || ts < this.pendingInputTs) this.pendingInputTs = ts;
  }

  private onPointerDown = (e: PointerEvent) => {
    const penNow = this.policy.observe(e);
    if (penNow && this.gesture && this.policy.active?.type === 'touch' && this.policy.mode === 'auto') this.cancelGesture();
    if (this._readonly) {
      this.debug(e, false, 'readonly');
      return;
    }
    e.preventDefault();
    const decision: Decision = this.policy.decideDown(e);
    this.debug(e, decision.accept, decision.reason);
    if (!decision.accept) return;
    if (decision.cancelActive) this.cancelGesture();

    // While editing text, a tap elsewhere commits the text (and with the text tool, does nothing else).
    if (this.editing) {
      this.commitEditor();
      if (this._tool === 'text') return;
    }
    this.policy.begin(e);
    try {
      (e.target as Element).setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    this.focus({ preventScroll: true });
    this.rectDirty = true;
    const [x, y] = this.toLogical(e.clientX, e.clientY);
    this.noteInput(e.timeStamp);
    this.startGesture(e, x, y);
    this.sendCursorFrom(e, x, y, true);
    this.schedule();
  };

  private onRawUpdate = (e: PE) => {
    if (!this.policy.isActive(e.pointerId) || !this.gesture) return;
    this.consumeMove(e, false);
  };

  private onPointerMove = (e: PE) => {
    const penNow = this.policy.observe(e);
    if (penNow && this.gesture && this.policy.active?.type === 'touch' && this.policy.mode === 'auto') this.cancelGesture();
    if (this._readonly) return;
    const [x, y] = this.toLogical(e.clientX, e.clientY);
    if (!this.policy.isActive(e.pointerId) || !this.gesture) {
      const isTouch = e.pointerType === 'touch';
      const reason = isTouch ? this.policy.touchBlocked() ?? (this.policy.active ? 'not the active pointer' : 'touch without contact') : e.buttons ? 'not the active pointer' : 'hover';
      this.debug(e, false, reason);
      if (!isTouch) {
        this.hoverPos = { x, y, ptype: e.pointerType };
        if (this._tool === 'eraser') this.invalidateLive();
        this.sendCursorFrom(e, x, y, false);
      }
      return;
    }
    const n = this.consumeMove(e, true);
    this.debug(e, true, 'drawing', n.coalesced, n.predicted);
    this.sendCursorFrom(e, x, y, true);
  };

  /** Feed coalesced points of a move/rawupdate into the active gesture. */
  private consumeMove(e: PE, withPrediction: boolean): { coalesced: number; predicted: number } {
    const g = this.gesture!;
    let evs: PointerEvent[] = [];
    if (this.coalesce && e.getCoalescedEvents) {
      try {
        evs = e.getCoalescedEvents();
      } catch {
        evs = [];
      }
    }
    if (!evs.length) evs = [e];
    this.statCoalesced.push(evs.length);
    let used = 0;
    for (const ce of evs) {
      if (ce.timeStamp < g.lastTs) continue; // already consumed via pointerrawupdate
      const [x, y] = this.toLogical(ce.clientX, ce.clientY);
      if (this.addPoint(x, y, ce.shiftKey)) used++;
      g.lastTs = ce.timeStamp;
      this.countEvent(ce.timeStamp);
    }
    if (used) this.noteInput(evs[0]!.timeStamp);
    let predicted = 0;
    if (withPrediction && g.kind === 'pen') {
      g.predicted = [];
      if (this.predict && e.getPredictedEvents) {
        try {
          for (const pe of e.getPredictedEvents()) {
            const [x, y] = this.toLogical(pe.clientX, pe.clientY);
            g.predicted.push(x, y);
          }
        } catch {
          /* ignore */
        }
        predicted = g.predicted.length / 2;
      }
    }
    if (used || predicted) this.invalidateLive();
    return { coalesced: evs.length, predicted };
  }

  private onPointerUp = (e: PointerEvent) => {
    this.policy.observe(e);
    if (!this.policy.isActive(e.pointerId)) {
      this.debug(e, false, this._readonly ? 'readonly' : 'not the active pointer');
      return;
    }
    this.debug(e, true, 'end');
    const [x, y] = this.toLogical(e.clientX, e.clientY);
    if (this.gesture && this.gesture.kind !== 'tap') this.addPoint(x, y, e.shiftKey);
    this.policy.end();
    this.finishGesture(e);
    this.sendCursorFrom(e, x, y, false);
    if (e.pointerType === 'touch') this.sendCursor(null);
  };

  private onPointerCancel = (e: PointerEvent) => {
    if (!this.policy.isActive(e.pointerId)) {
      this.debug(e, false, 'cancel (inactive pointer)');
      return;
    }
    this.debug(e, false, 'pointercancel: ' + (e.pointerType === 'touch' ? 'touch stroke discarded' : 'stroke kept'));
    const type = this.policy.active?.type;
    this.policy.end();
    // A cancelled touch is usually the browser deciding it was a palm/gesture: discard it.
    if (type === 'touch') this.cancelGesture();
    else this.finishGesture(e);
  };

  private onLostCapture = (e: PointerEvent) => {
    if (!this.policy.isActive(e.pointerId)) return;
    this.debug(e, true, 'lost capture → end');
    this.policy.end();
    this.finishGesture(e);
  };

  private onPointerLeave = (e: PointerEvent) => {
    if (this.policy.isActive(e.pointerId)) return;
    if (e.pointerType !== 'touch') {
      this.hoverPos = null;
      this.sendCursor(null);
      this.invalidateLive();
    }
  };

  // ================================================================ gestures

  private tol(): number {
    return (this.policy.active?.type === 'touch' ? 14 : 8) / this.scale;
  }

  /** Topmost object under the point. Mask-aware: erased parts are not hittable. */
  private topHit(x: number, y: number, tol: number, mode: 'area' | 'outline'): InkObject | null {
    const list = this.model.list();
    const mi = MaskIndex.for(list);
    // Pass 1: precise outline hit wins (so a stroke inside a rect is selectable). Fills have no outline.
    for (let i = list.length - 1; i >= 0; i--) if (mi.visibleHit(list[i]!, x, y, tol, 'outline')) return list[i]!;
    if (mode === 'area') {
      // Pass 2: a fill under the point (where there's no ink), topmost first.
      for (let i = list.length - 1; i >= 0; i--) {
        const o = list[i]!;
        if (o.type === 'fill' && pointInFill(o, x, y) && !mi.pointErased(o, x, y, i)) return o;
      }
      // Pass 3: rect/ellipse interiors (and text boxes).
      for (let i = list.length - 1; i >= 0; i--) {
        const o = list[i]!;
        if (o.type !== 'fill' && o.type !== 'erase' && mi.visibleHit(o, x, y, tol, 'area')) return o;
      }
    }
    return null;
  }

  private selectionBounds(dx = 0, dy = 0): Rect | null {
    let r: Rect | null = null;
    for (const id of this.selection) {
      const o = this.model.get(id);
      if (o) r = unionRect(r, bounds(o));
    }
    return r ? { x: r.x + dx, y: r.y + dy, w: r.w, h: r.h } : null;
  }

  private startGesture(e: PointerEvent, x: number, y: number) {
    const ts = e.timeStamp;
    switch (this._tool) {
      case 'pen':
        this.gesture = { kind: 'pen', id: randomId(), pts: [x, y], predicted: [], sentIdx: 0, lastSend: 0, lastTs: ts };
        break;
      case 'line':
      case 'rect':
      case 'ellipse':
        this.gesture = { kind: 'shape', id: randomId(), shape: this._tool, x1: x, y1: y, x2: x, y2: y, shift: e.shiftKey, lastSend: 0, lastTs: ts };
        break;
      case 'eraser':
        this.hoverPos = { x, y, ptype: e.pointerType };
        if (this._eraserMode === 'pixel') {
          this.gesture = { kind: 'perase', id: randomId(), pts: [x, y], width: this._eraserSize, applied: 0, sentIdx: 0, lastSend: 0, lastTs: ts };
        } else {
          this.gesture = { kind: 'erase', x, y, erased: 0, lastTs: ts };
          this.eraseFillAt(x, y);
          this.eraseAlong(x, y, x, y);
        }
        break;
      case 'fill':
        this.gesture = { kind: 'tap', x, y, moved: false, lastTs: ts, hitId: null };
        break;
      case 'text': {
        const hit = this.topHit(x, y, this.tol(), 'area');
        this.gesture = { kind: 'tap', x, y, moved: false, lastTs: ts, hitId: hit?.type === 'text' ? hit.id : null };
        break;
      }
      case 'select': {
        const tol = this.tol();
        const sb = this.selectionBounds();
        const hit = this.topHit(x, y, tol, 'area');
        if (hit && e.shiftKey) {
          const next = new Set(this.selection);
          if (next.has(hit.id)) next.delete(hit.id);
          else next.add(hit.id);
          this.setSelection(next);
          this.gesture = { kind: 'tap', x, y, moved: false, lastTs: ts, hitId: null };
        } else if ((hit && this.selection.has(hit.id)) || (sb && inRect(sb, x, y, tol) && !hit)) {
          this.gesture = { kind: 'move', sx: x, sy: y, dx: 0, dy: 0, ids: [...this.selection], lastTs: ts };
          this.lastTapCheck(hit, x, y);
        } else if (hit) {
          this.setSelection([hit.id]);
          this.gesture = { kind: 'move', sx: x, sy: y, dx: 0, dy: 0, ids: [hit.id], lastTs: ts };
          this.lastTapCheck(hit, x, y);
        } else {
          if (!e.shiftKey) this.setSelection([]);
          this.gesture = { kind: 'lasso', pts: [x, y], additive: e.shiftKey, lastTs: ts };
        }
        break;
      }
    }
    this.updateHidden();
  }

  /** Double-tap on a text object with the select tool → edit it. */
  private lastTapCheck(hit: InkObject | null, x: number, y: number) {
    const now = performance.now();
    if (hit && hit.type === 'text') {
      const lt = this.lastTap;
      if (lt && lt.id === hit.id && now - lt.t < 450 && Math.hypot(lt.x - x, lt.y - y) < 30 / this.scale) {
        this.lastTap = null;
        this.pendingEdit = hit.id;
        return;
      }
      this.lastTap = { id: hit.id, t: now, x, y };
    } else this.lastTap = null;
  }
  private pendingEdit: string | null = null;

  /** Returns true if the point changed the gesture. */
  private addPoint(x: number, y: number, shift: boolean): boolean {
    const g = this.gesture;
    if (!g) return false;
    switch (g.kind) {
      case 'pen': {
        const n = g.pts.length;
        const lx = g.pts[n - 2]!, ly = g.pts[n - 1]!;
        if (Math.hypot(x - lx, y - ly) < MIN_POINT_DIST) return false;
        g.pts.push(x, y);
        return true;
      }
      case 'shape': {
        g.shift = shift;
        if (g.x2 === x && g.y2 === y) return false;
        g.x2 = x;
        g.y2 = y;
        return true;
      }
      case 'erase': {
        this.eraseAlong(g.x, g.y, x, y);
        g.x = x;
        g.y = y;
        this.hoverPos = { x, y, ptype: this.policy.active?.type ?? 'mouse' };
        return true;
      }
      case 'perase': {
        this.hoverPos = { x, y, ptype: this.policy.active?.type ?? 'mouse' };
        const n = g.pts.length;
        if (Math.hypot(x - g.pts[n - 2]!, y - g.pts[n - 1]!) < MIN_ERASE_DIST) return true;
        g.pts.push(x, y);
        return true;
      }
      case 'move': {
        g.dx = x - g.sx;
        g.dy = y - g.sy;
        return true;
      }
      case 'lasso': {
        const n = g.pts.length;
        if (Math.hypot(x - g.pts[n - 2]!, y - g.pts[n - 1]!) < 2 / this.scale) return false;
        g.pts.push(x, y);
        return true;
      }
      case 'tap':
        if (Math.hypot(x - g.x, y - g.y) > 10 / this.scale) g.moved = true;
        return false;
    }
  }

  /**
   * Eraser down: if the gesture starts on a fill and not on ink, delete the topmost fill there
   * (or clear a rect/ellipse's own fill). Fills are never erased by dragging over them, so
   * erasing strokes doesn't wipe the fills underneath.
   */
  private eraseFillAt(x: number, y: number) {
    const g = this.gesture;
    if (!g || g.kind !== 'erase') return;
    const tol = this._eraserSize / 2 + 4 / this.scale;
    const list = this.model.list();
    const mi = MaskIndex.for(list);
    if (list.some((o) => o.type !== 'fill' && mi.visibleHitSegment(o, x, y, x, y, tol))) return;
    for (let i = list.length - 1; i >= 0; i--) {
      const o = list[i]!;
      if (o.type === 'fill' && pointInFill(o, x, y) && !mi.pointErased(o, x, y, i)) {
        this.model.remove([o.id, ...orphanMarks(list, new Set([o.id]))]);
        g.erased++;
        return;
      }
      if ((o.type === 'rect' || o.type === 'ellipse') && o.fill && inShapeInterior(o, x, y) && !mi.pointErased(o, x, y, i)) {
        this.model.update({ [o.id]: { fill: null } });
        g.erased++;
        return;
      }
    }
  }

  private eraseAlong(ax: number, ay: number, bx: number, by: number) {
    const g = this.gesture;
    if (!g || g.kind !== 'erase') return;
    const tol = this._eraserSize / 2 + 4 / this.scale;
    const hits: string[] = [];
    const list = this.model.list();
    const mi = MaskIndex.for(list);
    for (const o of list) if (o.type !== 'fill' && mi.visibleHitSegment(o, ax, ay, bx, by, tol)) hits.push(o.id);
    if (!hits.length) return;
    hits.push(...orphanMarks(list, new Set(hits)));
    // First deletion opens a new undo step; the rest of the drag merges into it.
    this.model.remove(hits, g.erased > 0);
    g.erased += hits.length;
  }

  private shapeEnd(g: Extract<Gesture, { kind: 'shape' }>): [number, number] {
    return g.shift ? constrainShape(g.shape, g.x1, g.y1, g.x2, g.y2) : [g.x2, g.y2];
  }

  private finishGesture(e: PointerEvent) {
    const g = this.gesture;
    this.gesture = null;
    if (!g) return;
    switch (g.kind) {
      case 'pen': {
        const pts = g.pts.length > 4 ? simplify(g.pts, 0.2) : g.pts;
        this.model.add({ id: g.id, type: 'stroke', color: this._color, width: this._strokeWidth, points: pts });
        this.provider?.sendEphemeral({ k: 'live-end', c: this.model.doc.clientID, id: g.id });
        break;
      }
      case 'shape': {
        const [x2, y2] = this.shapeEnd(g);
        if (Math.hypot(x2 - g.x1, y2 - g.y1) >= 2) {
          this.model.add({ id: g.id, type: g.shape, color: this._color, width: this._strokeWidth, x1: g.x1, y1: g.y1, x2, y2 });
        }
        this.provider?.sendEphemeral({ k: 'live-end', c: this.model.doc.clientID, id: g.id });
        break;
      }
      case 'erase':
        break;
      case 'perase':
        this.commitPixelErase(g);
        break;
      case 'move': {
        if (Math.abs(g.dx) > 0.01 || Math.abs(g.dy) > 0.01) {
          // Marks are bound to what they erased: moved objects carry their masks along (see
          // planMove); orphaned marks are removed. All in one undo step.
          const list = this.model.list();
          const plan = planMove(list, g.ids, g.dx, g.dy, this.model.nextZ());
          const patches = new Map<string, Record<string, unknown>>();
          for (const id of g.ids) {
            const o = this.model.get(id);
            if (o) patches.set(id, { ...translatePatch(o, g.dx, g.dy), ...plan.patches.get(id) });
          }
          this.model.action(() => {
            this.model.update(patches, true);
            if (plan.removeIds.length) this.model.remove(plan.removeIds, true);
          });
        } else if (this.pendingEdit) {
          const o = this.model.get(this.pendingEdit);
          if (o?.type === 'text') this.openEditor(o.x, o.y, o);
        }
        this.pendingEdit = null;
        break;
      }
      case 'lasso': {
        if (g.pts.length >= 6) {
          const list = this.model.list();
          const mi = MaskIndex.for(list);
          const picked = list.filter((o) => inLasso(o, g.pts) && !mi.fullyErased(o)).map((o) => o.id);
          this.setSelection(g.additive ? [...this.selection, ...picked] : picked);
        }
        break;
      }
      case 'tap': {
        if (this._tool === 'fill' && !g.moved && e.type !== 'pointercancel') {
          this.runFill(g.x, g.y);
        } else if (this._tool === 'text' && !g.moved && e.type !== 'pointercancel') {
          const hit = g.hitId ? this.model.get(g.hitId) : null;
          if (hit && hit.type === 'text') this.openEditor(hit.x, hit.y, hit);
          else this.openEditor(g.x, g.y - this._fontSize * 0.5, null);
        }
        break;
      }
    }
    this.updateHidden();
    this.invalidateLive();
  }

  /** Pen-up of a pixel-erase gesture: store it as one erase mark (one undo step). */
  private commitPixelErase(g: Extract<Gesture, { kind: 'perase' }>) {
    const pts = g.pts.length > 4 ? simplify(g.pts, 0.2) : g.pts;
    const r = g.width / 2;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i + 1 < pts.length; i += 2) {
      x0 = Math.min(x0, pts[i]!);
      x1 = Math.max(x1, pts[i]!);
      y0 = Math.min(y0, pts[i + 1]!);
      y1 = Math.max(y1, pts[i + 1]!);
    }
    const mb = { x: x0 - r, y: y0 - r, w: x1 - x0 + 2 * r, h: y1 - y0 + 2 * r };
    // Erasing over nothing (only background) stores nothing.
    const touches = this.model.list().some((o) => o.type !== 'erase' && rectsIntersect(bounds(o), mb));
    if (touches) this.model.add({ id: g.id, type: 'erase', color: '#000000', width: g.width, points: pts });
    this.provider?.sendEphemeral({ k: 'live-end', c: this.model.doc.clientID, id: g.id });
  }

  private cancelGesture() {
    const g = this.gesture;
    if (!g) return;
    this.gesture = null;
    if (g.kind === 'pen' || g.kind === 'shape' || g.kind === 'perase') this.provider?.sendEphemeral({ k: 'live-end', c: this.model.doc.clientID, id: g.id });
    if (g.kind === 'perase') this.invalidateRect(this.pointsRect(g.pts, g.width)); // un-erase the preview cut into the layers
    if (this.policy.active) {
      try {
        this.liveCanvas.releasePointerCapture(this.policy.active.id);
      } catch {
        /* ignore */
      }
    }
    this.policy.end();
    this.pendingEdit = null;
    this.updateHidden();
    this.invalidateLive();
  }

  // ================================================================ text editing

  private bindEditor() {
    const ed = this.editor;
    ed.addEventListener('input', () => this.sizeEditor());
    ed.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        this.cancelEditor();
        this.focus({ preventScroll: true });
      } else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        this.commitEditor();
        this.focus({ preventScroll: true });
      }
    });
    ed.addEventListener('blur', () => {
      // Defer: blur also fires when the editor is being removed programmatically.
      setTimeout(() => {
        if (this.editing && this.root.activeElement !== ed) this.commitEditor();
      }, 0);
    });
    // Pointer events inside the editor must not reach the canvas logic.
    ed.addEventListener('pointerdown', (e) => e.stopPropagation());
  }

  private openEditor(x: number, y: number, existing: TextObject | null) {
    this.commitEditor();
    this.editing = {
      id: existing?.id ?? null,
      x,
      y,
      fontSize: existing?.fontSize ?? this._fontSize,
      color: existing?.color ?? this._color,
      original: existing?.text ?? '',
    };
    if (existing) this.setSelection([]);
    const ed = this.editor;
    ed.value = existing?.text ?? '';
    ed.style.color = this.editing.color;
    ed.hidden = false;
    this.positionEditor();
    this.updateHidden();
    // Must happen synchronously inside the pointerup handler so iOS shows the keyboard.
    ed.focus({ preventScroll: true });
    const len = ed.value.length;
    try {
      ed.setSelectionRange(len, len);
    } catch {
      /* ignore */
    }
  }

  private positionEditor() {
    const ed = this.editing;
    if (!ed) return;
    const fsPx = ed.fontSize * this.scale;
    // iOS Safari zooms the page when focusing a field with font-size < 16px:
    // render at ≥16px and scale the element down with a transform instead.
    const k = fsPx < 16 ? fsPx / 16 : 1;
    this.editorK = k;
    const el = this.editor;
    el.style.left = ed.x * this.scale + 'px';
    el.style.top = ed.y * this.scale + 'px';
    el.style.font = `${fsPx / k}px ${FONT_FAMILY}`;
    el.style.lineHeight = String(LINE_HEIGHT);
    el.style.transform = k === 1 ? '' : `scale(${k})`;
    this.sizeEditor();
  }
  private editorK = 1;

  private sizeEditor() {
    const ed = this.editing;
    if (!ed) return;
    const lines = textLines(this.editor.value || ' ');
    let w = 0;
    for (const l of lines) w = Math.max(w, textWidth(l, ed.fontSize));
    const px = this.scale / this.editorK;
    this.editor.style.width = Math.ceil((w + ed.fontSize * 1.2) * px) + 'px';
    this.editor.style.height = Math.ceil(lines.length * ed.fontSize * LINE_HEIGHT * px + 2) + 'px';
  }

  private commitEditor() {
    const ed = this.editing;
    if (!ed) return;
    this.editing = null;
    const text = this.editor.value.replace(/\s+$/, '');
    this.editor.hidden = true;
    this.editor.value = '';
    if (ed.id && this.model.has(ed.id)) {
      if (!text.trim()) this.model.remove([ed.id]);
      else if (text !== ed.original) this.model.update({ [ed.id]: { text } as Partial<InkObject> });
    } else if (text.trim()) {
      this.model.add({ type: 'text', color: ed.color, x: ed.x, y: ed.y, text, fontSize: ed.fontSize });
    }
    this.updateHidden();
  }

  private cancelEditor() {
    if (!this.editing) return;
    this.editing = null;
    this.editor.hidden = true;
    this.editor.value = '';
    this.updateHidden();
  }

  // ================================================================ keyboard

  private onKeyDown = (e: KeyboardEvent) => {
    const t = e.composedPath()[0] as HTMLElement | undefined;
    if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT')) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === 'z') {
      e.preventDefault();
      if (this._readonly) return;
      if (e.shiftKey) this.redo();
      else this.undo();
    } else if (mod && k === 'y') {
      e.preventDefault();
      if (!this._readonly) this.redo();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && this.selection.size) {
      e.preventDefault();
      this.deleteSelection();
    } else if (e.key === 'Escape') {
      this.cancelGesture();
      this.setSelection([]);
    } else if (mod && k === 'a' && this._tool === 'select') {
      e.preventDefault();
      this.setSelection(this.model.list().filter((o) => o.type !== 'erase').map((o) => o.id));
    } else if (!mod && !e.altKey && !this._readonly) {
      const map: Record<string, Tool> = { p: 'pen', e: 'eraser', l: 'line', r: 'rect', o: 'ellipse', t: 'text', v: 'select', f: 'fill' };
      const tool = map[k];
      if (tool === 'eraser' && this._tool === 'eraser') {
        e.preventDefault();
        this.eraserMode = this._eraserMode === 'pixel' ? 'object' : 'pixel'; // E again toggles the mode
        this.showToast(this._eraserMode === 'pixel' ? 'Pixel eraser' : 'Object eraser');
      } else if (tool) {
        e.preventDefault();
        this.tool = tool;
      }
    }
  };

  // ================================================================ sync: presence, live strokes

  private onEphemeral(m: EphemeralMessage) {
    if (!m || typeof m !== 'object' || typeof m.c !== 'number' || typeof m.id !== 'string') return;
    const key = m.c + ':' + m.id;
    if (m.k === 'live-end') {
      const l = this.remoteLive.get(key);
      this.remoteLive.delete(key);
      // A cancelled remote erase (no committed mark) was already cut into our layers: repaint.
      if (l?.tool === 'erase' && !this.model.has(l.id)) this.invalidateRect(this.pointsRect(l.pts, l.width));
      this.invalidateLive();
      return;
    }
    if (m.k !== 'live' || !Array.isArray(m.pts) || this.model.has(m.id)) return;
    const pts = m.pts.filter((v) => typeof v === 'number' && Number.isFinite(v));
    let l = this.remoteLive.get(key);
    if (!l) {
      const width = Math.min(Math.max(Number(m.width) || 2, 0.5), 1000);
      l = { c: m.c, id: m.id, tool: m.tool, color: String(m.color), width, pts: [], t: 0, applied: 0 };
      this.remoteLive.set(key, l);
    }
    if (m.tool === 'pen' || m.tool === 'erase') {
      const from = Math.max(0, Math.floor(Number(m.from) || 0));
      if (from < l.pts.length) {
        l.pts.length = from - (from % 2);
        if (l.tool === 'erase' && l.applied > l.pts.length) this.invalidateRect(this.pointsRect(l.pts, l.width)); // resent: repaint
      }
      l.pts.push(...pts);
    } else {
      l.pts = pts.slice(0, 4);
    }
    l.t = performance.now();
    this.invalidateLive();
    this.scheduleSweep();
  }

  /** Remove stale remote live strokes/cursors (peer vanished mid-stroke) and fade cursors. */
  private scheduleSweep() {
    if (this.sweepTimer) return;
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null;
      const now = performance.now();
      for (const [k, l] of this.remoteLive)
        if (now - l.t > 5000) {
          this.remoteLive.delete(k);
          if (l.tool === 'erase' && !this.model.has(l.id)) this.invalidateRect(this.pointsRect(l.pts, l.width));
        }
      this.invalidateLive();
      if (this.remoteLive.size || [...this.remoteCursors.values()].some((c) => now - c.t < 7000)) this.scheduleSweep();
    }, 500);
  }

  private onAwarenessChange = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
    const aw = this.awareness;
    if (!aw) return;
    const self = this.model.doc.clientID;
    const now = performance.now();
    for (const c of removed) {
      this.remoteCursors.delete(c);
      for (const [k, l] of this.remoteLive)
        if (l.c === c) {
          this.remoteLive.delete(k);
          if (l.tool === 'erase' && !this.model.has(l.id)) this.invalidateRect(this.pointsRect(l.pts, l.width));
        }
    }
    for (const c of [...added, ...updated]) {
      if (c === self) continue;
      const st = aw.getStates().get(c) as { user?: { name?: string; color?: string }; cursor?: { x: number; y: number; ptype?: string; down?: boolean } | null } | undefined;
      const cur = st?.cursor;
      if (cur && Number.isFinite(cur.x) && Number.isFinite(cur.y)) {
        const prev = this.remoteCursors.get(c);
        const moved = !prev || prev.x !== cur.x || prev.y !== cur.y;
        this.remoteCursors.set(c, {
          x: cur.x,
          y: cur.y,
          name: String(st?.user?.name ?? 'Guest').slice(0, 40),
          color: String(st?.user?.color ?? '#888'),
          ptype: String(cur.ptype ?? ''),
          down: !!cur.down,
          t: moved ? now : prev!.t,
        });
      } else this.remoteCursors.delete(c);
    }
    const peers: PeerInfo[] = [];
    aw.getStates().forEach((st, c) => {
      if (c === self) return;
      const u = (st as { user?: { id?: string; name?: string; color?: string } }).user;
      if (!u) return;
      peers.push({ clientId: c, id: String(u.id ?? ''), name: String(u.name ?? 'Guest'), color: String(u.color ?? '#888') });
    });
    this.setPeers(peers);
    this.invalidateLive();
    this.scheduleSweep();
  };

  private setPeers(peers: PeerInfo[]) {
    const key = (p: PeerInfo[]) => p.map((x) => `${x.clientId}|${x.name}|${x.color}`).sort().join(',');
    if (key(peers) === key(this.peers)) return;
    this.peers = peers;
    this.emit('ink-peers', { peers: peers.slice(), count: peers.length });
  }

  private sendCursorFrom(e: PointerEvent, x: number, y: number, down: boolean) {
    if (!this.awareness) return;
    this.sendCursor({ x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, ptype: e.pointerType, down, tool: this._tool });
  }

  /** Throttled awareness cursor update (null hides the cursor). */
  private sendCursor(cur: Record<string, unknown> | null) {
    if (!this.awareness) return;
    this.pendingCursor = cur;
    const now = performance.now();
    const flush = () => {
      this.cursorTimer = null;
      if (!this.awareness || this.pendingCursor === undefined) return;
      this.cursorLastSend = performance.now();
      this.awareness.setLocalStateField('cursor', this.pendingCursor);
      this.pendingCursor = undefined;
    };
    if (now - this.cursorLastSend >= CURSOR_SEND_MS) flush();
    else if (!this.cursorTimer) this.cursorTimer = setTimeout(flush, CURSOR_SEND_MS - (now - this.cursorLastSend));
  }

  private sendLive(now: number) {
    const g = this.gesture;
    if (!g || !this.provider || (g.kind !== 'pen' && g.kind !== 'shape' && g.kind !== 'perase')) return;
    if (now - g.lastSend < LIVE_SEND_MS) return;
    const c = this.model.doc.clientID;
    if (g.kind === 'pen' || g.kind === 'perase') {
      if (g.sentIdx >= g.pts.length) return;
      const pts = g.pts.slice(g.sentIdx).map((v) => Math.round(v * 10) / 10);
      if (g.kind === 'pen') this.provider.sendEphemeral({ k: 'live', c, id: g.id, tool: 'pen', color: this._color, width: this._strokeWidth, pts, from: g.sentIdx });
      else this.provider.sendEphemeral({ k: 'live', c, id: g.id, tool: 'erase', color: '#000000', width: g.width, pts, from: g.sentIdx });
      g.sentIdx = g.pts.length;
    } else {
      const [x2, y2] = this.shapeEnd(g);
      this.provider.sendEphemeral({ k: 'live', c, id: g.id, tool: g.shape, color: this._color, width: this._strokeWidth, pts: [g.x1, g.y1, x2, y2], from: 0 });
    }
    g.lastSend = now;
  }

  // ================================================================ paint bucket

  private fillRequest(x: number, y: number) {
    return { x, y, color: this._color, pageW: this.pageW, pageH: this.pageH, inkTol: 0 };
  }

  /** Paint-bucket tap at logical (x, y). */
  private runFill(x: number, y: number) {
    if (this._readonly) return;
    const t0 = performance.now();
    const req = this.fillRequest(x, y);
    const planned = planFill(this.model, req, t0);
    if (planned) {
      this.afterFill(planned, 'none', x, y);
      return;
    }
    const w = this.getFillWorker();
    if (w) {
      const ink = this.model.list().filter(isRasterInput); // boundary ink + erase marks
      const prev = this.fillWorkerInk;
      if (!prev || !sameInkGeometry(prev, ink)) {
        w.postMessage({ t: 'ink', objs: ink });
        this.fillWorkerInk = ink;
      }
      const id = ++this.fillReq;
      this.fillPending.set(id, { color: req.color, t0, x, y });
      w.postMessage({ t: 'fill', req: id, pageW: this.pageW, pageH: this.pageH, x, y });
      this.updateFillBusy();
      return;
    }
    const region = this.fillEngine.compute(this.model.list(), this.pageW, this.pageH, x, y);
    this.afterFill(commitFill(this.model, region, req.color, t0, { x, y }), 'main', x, y);
  }

  private getFillWorker(): Worker | null {
    if (!this.fillInWorker) return null;
    if (this.fillWorker !== undefined) return this.fillWorker;
    this.fillWorker = null;
    if (typeof Worker === 'undefined') return null;
    try {
      const w = new Worker(new URL('./ink-fill-worker.js', import.meta.url), { type: 'module', name: 'ink-fill' });
      w.onmessage = (e: MessageEvent) => this.onFillWorkerMessage(e.data);
      w.onerror = (e) => {
        e.preventDefault?.();
        this.fillWorkerFailed();
      };
      if (this.fillEngine.opts.scale !== FILL_DEFAULTS.scale || this.fillEngine.opts.epsilon !== FILL_DEFAULTS.epsilon || this.fillEngine.opts.growUnits !== FILL_DEFAULTS.growUnits || this.fillEngine.opts.maxCells !== FILL_DEFAULTS.maxCells) {
        w.postMessage({ t: 'fill-opts', opts: this.fillEngine.opts }); // applied with the next fill
      }
      this.fillWorker = w;
    } catch {
      this.fillWorker = null;
    }
    return this.fillWorker;
  }

  /** Worker could not load or crashed: finish pending fills on the main thread, stop using it. */
  private fillWorkerFailed() {
    this.fillWorker?.terminate();
    this.fillWorker = null;
    const pending = [...this.fillPending.values()];
    this.fillPending.clear();
    for (const p of pending) {
      const region = this.fillEngine.compute(this.model.list(), this.pageW, this.pageH, p.x, p.y);
      this.afterFill(commitFill(this.model, region, p.color, p.t0, p), 'main', p.x, p.y);
    }
    this.updateFillBusy();
  }

  private onFillWorkerMessage(m: { t: string; req: number; region?: FillRegion | null; message?: string }) {
    const p = this.fillPending.get(m.req);
    if (!p) return;
    this.fillPending.delete(m.req);
    if (m.t === 'fill') {
      if (!this._readonly) this.afterFill(commitFill(this.model, m.region ?? null, p.color, p.t0, p), 'worker', p.x, p.y);
    } else {
      const region = this.fillEngine.compute(this.model.list(), this.pageW, this.pageH, p.x, p.y);
      this.afterFill(commitFill(this.model, region, p.color, p.t0, p), 'main', p.x, p.y);
    }
    this.updateFillBusy();
  }

  private updateFillBusy() {
    if (!this.fillPending.size) {
      if (this.fillBusyTimer) clearTimeout(this.fillBusyTimer);
      this.fillBusyTimer = null;
      this.fillBusyEl.hidden = true;
      return;
    }
    if (!this.fillBusyTimer && this.fillBusyEl.hidden) {
      this.fillBusyTimer = setTimeout(() => {
        this.fillBusyTimer = null;
        if (this.fillPending.size) this.fillBusyEl.hidden = false;
      }, FILL_BUSY_DELAY_MS);
    }
  }

  private afterFill(r: FillResult, mode: FillInfo['mode'], x: number, y: number) {
    const info: FillInfo = { ...r, mode, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
    this._lastFill = info;
    this.emit('ink-fill', info);
  }

  // ================================================================ rendering

  private hiddenIds(): string[] {
    const ids: string[] = [];
    if (this.editing?.id) ids.push(this.editing.id);
    if (this.gesture?.kind === 'move') ids.push(...this.gesture.ids);
    return ids;
  }

  private updateHidden() {
    const ids = this.hiddenIds();
    const key = ids.sort().join(',');
    if (key !== this.hiddenKey) {
      this.hiddenKey = key;
      const next = new Set(ids);
      let r: Rect | null = null;
      for (const id of new Set([...next, ...this.hiddenSet])) {
        if (next.has(id) && this.hiddenSet.has(id)) continue;
        const o = this.model.get(id) ?? this.paintedObj(id);
        if (o) r = unionRect(r, this.ob(o));
      }
      this.hiddenSet = next;
      if (r) this.invalidateRect(r);
    }
  }

  /** Cached bounds per (immutable) object. */
  private ob(o: InkObject): Rect {
    let b = this.boundsCache.get(o);
    if (!b) {
      b = bounds(o);
      this.boundsCache.set(o, b);
    }
    return b;
  }

  private paintedObj(id: string): InkObject | undefined {
    if (!this.paintedList) return undefined;
    if (!this.paintedMap) this.paintedMap = new Map(this.paintedList.map((o) => [o.id, o]));
    return this.paintedMap.get(id);
  }

  private invalidateStatic() {
    this.staticMode = 'full';
    this.staticAppend = [];
    this.staticDirty = null;
    this.liveDirty = true;
    this.schedule();
  }

  /** Repaint only `r` (logical units) of the committed layers; big areas fall back to a full repaint. */
  private invalidateRect(r: Rect | null) {
    if (!r) return;
    if (this.staticMode === 'full') return;
    if (this.staticMode === 'append') {
      for (const id of this.staticAppend) {
        const o = this.model.get(id);
        if (o) r = unionRect(r, this.ob(o));
      }
      this.staticAppend = [];
    }
    const d = unionRect(this.staticDirty, { x: r.x - 3, y: r.y - 3, w: r.w + 6, h: r.h + 6 });
    if (d.w * d.h > 0.6 * this.pageW * this.pageH) {
      this.invalidateStatic();
      return;
    }
    this.staticDirty = d;
    this.staticMode = 'partial';
    this.liveDirty = true;
    this.schedule();
  }

  private pointsRect(pts: readonly number[], width: number, from = 0): Rect | null {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = from; i + 1 < pts.length; i += 2) {
      x0 = Math.min(x0, pts[i]!);
      x1 = Math.max(x1, pts[i]!);
      y0 = Math.min(y0, pts[i + 1]!);
      y1 = Math.max(y1, pts[i + 1]!);
    }
    if (!(x0 <= x1)) return null;
    const h = width / 2 + 1;
    return { x: x0 - h, y: y0 - h, w: x1 - x0 + 2 * h, h: y1 - y0 + 2 * h };
  }

  /** Bounds of what each committed layer holds (for skipping empty-area live cuts). */
  private layerBounds() {
    const list = this.model.list();
    if (this.layerBoundsCache?.list !== list) {
      const fill: Rect[] = [], ink: Rect[] = [];
      for (const o of list) {
        if (o.type === 'erase') continue;
        if (hasFillPass(o)) fill.push(this.ob(o));
        if (o.type !== 'fill') ink.push(this.ob(o));
      }
      this.layerBoundsCache = { list, fill, ink };
    }
    return this.layerBoundsCache;
  }

  private invalidateLive() {
    this.liveDirty = true;
    this.schedule();
  }

  private schedule() {
    if (!this.raf && this.isConnected) this.raf = requestAnimationFrame(this.frame);
  }

  private frame = (ts: number) => {
    this.raf = 0;
    if (this.lastFrameTs) {
      const dt = ts - this.lastFrameTs;
      if (dt < 250) this.statFrame.push(dt);
    }
    this.lastFrameTs = ts;
    // The previous frame's drawing is presented by now (≈ vsync): input→present estimate.
    if (this.paintedInputTs) {
      this.statPresent.push(Math.max(0, performance.now() - this.paintedInputTs));
      this.paintedInputTs = 0;
    }
    const k = this.dpr * this.scale;
    const layers = { fill: this.fctx, ink: this.sctx };
    if (this.staticMode !== 'none') {
      const t0 = performance.now();
      if (this.staticMode === 'full') {
        for (const ctx of [this.fctx, this.sctx]) {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
          ctx.setTransform(k, 0, 0, k, 0, 0);
        }
        this.layerState = paintLayers(layers, this.model.list(), { fill: false, ink: false }, new Set(this.hiddenIds()));
        // In-progress erases (ours and remote) sit on top of everything committed: re-cut them.
        if (this.gesture?.kind === 'perase') this.gesture.applied = 0;
        for (const l of this.remoteLive.values()) l.applied = 0;
      } else if (this.staticMode === 'partial' && this.staticDirty) {
        // Clip to the dirty rect, clear it, repaint just the objects (and marks) overlapping it.
        const r = this.staticDirty;
        const x0 = Math.max(0, Math.floor(r.x * k) - 1), y0 = Math.max(0, Math.floor(r.y * k) - 1);
        const x1 = Math.ceil((r.x + r.w) * k) + 1, y1 = Math.ceil((r.y + r.h) * k) + 1;
        for (const ctx of [this.fctx, this.sctx]) {
          ctx.save();
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.beginPath();
          ctx.rect(x0, y0, x1 - x0, y1 - y0);
          ctx.clip();
          ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
          ctx.setTransform(k, 0, 0, k, 0, 0);
        }
        const lr = { x: (x0 - 1) / k, y: (y0 - 1) / k, w: (x1 - x0 + 2) / k, h: (y1 - y0 + 2) / k };
        const objs = this.model.list().filter((o) => rectsIntersect(this.ob(o), lr));
        const st = paintLayers(layers, objs, { fill: false, ink: false }, new Set(this.hiddenIds()));
        this.layerState.fill ||= st.fill;
        this.layerState.ink ||= st.ink;
        this.fctx.restore();
        this.sctx.restore();
        if (this.gesture?.kind === 'perase') this.gesture.applied = 0;
        for (const l of this.remoteLive.values()) l.applied = 0;
      } else {
        this.fctx.setTransform(k, 0, 0, k, 0, 0);
        this.sctx.setTransform(k, 0, 0, k, 0, 0);
        const objs: InkObject[] = [];
        for (const id of this.staticAppend) {
          const o = this.model.get(id);
          if (o) objs.push(o);
        }
        paintLayers(layers, objs, this.layerState);
      }
      this.staticMode = 'none';
      this.staticAppend = [];
      this.staticDirty = null;
      this.paintedList = this.model.list();
      this.paintedMap = null;
      this.statStaticMs.push(performance.now() - t0);
    }
    this.applyLiveErases(k);
    if (this.liveDirty) {
      const t0 = performance.now();
      this.liveDirty = false;
      this.drawLive(k);
      const t1 = performance.now();
      this.statLiveMs.push(t1 - t0);
      if (this.pendingInputTs) {
        this.statDraw.push(Math.max(0, t1 - this.pendingInputTs));
        this.paintedInputTs = this.pendingInputTs;
        this.pendingInputTs = 0;
        this.schedule(); // one more frame to sample present latency
      }
    }
    this.sendLive(performance.now());
  };

  /**
   * Cut the not-yet-applied part of in-progress pixel erases (local gesture + remote live
   * erases) into the committed layers: one short destination-out stroke per frame.
   */
  private applyLiveErases(k: number) {
    const lb = this.layerBounds();
    const cut = (pts: number[], width: number, applied: number): number => {
      if (pts.length <= applied) return applied;
      const from = Math.max(0, applied - 2);
      const r = this.pointsRect(pts, width, from);
      // Only touch a layer if it has content under this piece of the eraser path.
      for (const [ctx, bs] of [[this.fctx, lb.fill], [this.sctx, lb.ink]] as const) {
        if (!r || !bs.some((b) => rectsIntersect(b, r))) continue;
        ctx.setTransform(k, 0, 0, k, 0, 0);
        applyErase(ctx, pts, width, from);
      }
      return pts.length;
    };
    const g = this.gesture;
    const t0 = performance.now();
    let did = false;
    if (g?.kind === 'perase' && g.pts.length > g.applied) {
      g.applied = cut(g.pts, g.width, g.applied);
      did = true;
    }
    for (const l of this.remoteLive.values())
      if (l.tool === 'erase' && l.pts.length > l.applied) {
        l.applied = cut(l.pts, l.width, l.applied);
        did = true;
      }
    if (did) this.statEraseMs.push(performance.now() - t0);
  }

  /** Objects being dragged, rendered once (with the masks that apply to them) into a cache. */
  private dragImage(ids: readonly string[], k: number) {
    const list = this.model.list();
    const key = ids.join(',') + '|' + k;
    if (this.dragCache && this.dragCache.key === key && this.dragCache.list === list) return this.dragCache;
    const set = new Set(ids);
    const objs = list.filter((o) => set.has(o.id) && o.type !== 'erase');
    let b: Rect | null = null;
    for (const o of objs) b = unionRect(b, bounds(o));
    if (this.dragCache) this.dragCache.canvas.width = 0;
    this.dragCache = null;
    if (!b) return null;
    const pad = 4;
    const x0 = Math.floor((b.x - pad) * k), y0 = Math.floor((b.y - pad) * k);
    const w = Math.max(1, Math.min(8192, Math.ceil((b.x + b.w + pad) * k) - x0)), h = Math.max(1, Math.min(8192, Math.ceil((b.y + b.h + pad) * k) - y0));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(k, 0, 0, k, -x0, -y0);
    const mi = MaskIndex.for(list);
    const masks = new Map(objs.map((o) => [o.id, mi.effectiveMasks(o)]));
    for (const o of objs) if (hasFillPass(o)) drawFillPassMasked(ctx, o, {}, masks.get(o.id));
    for (const o of objs) if (o.type !== 'fill') drawObjectMasked(ctx, o, {}, masks.get(o.id));
    this.dragCache = { key, list, canvas, x0, y0 };
    return this.dragCache;
  }

  private drawLive(k: number) {
    const ctx = this.lctx;
    const c = this.liveCanvas;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.setTransform(k, 0, 0, k, 0, 0);
    const px = 1 / this.scale; // one CSS pixel in logical units
    const g = this.gesture;

    // Objects being moved (hidden from the static layer meanwhile).
    if (g?.kind === 'move') {
      const img = this.dragImage(g.ids, k);
      if (img) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(img.canvas, img.x0 + Math.round(g.dx * k), img.y0 + Math.round(g.dy * k));
        ctx.setTransform(k, 0, 0, k, 0, 0);
      }
    } else if (this.dragCache) {
      this.dragCache.canvas.width = 0;
      this.dragCache = null;
    }

    // Remote in-progress strokes (remote erases are cut into the committed layers instead).
    for (const l of this.remoteLive.values()) {
      if (l.tool === 'erase') continue;
      if (l.tool === 'pen') drawLiveStroke(ctx, l.pts, l.pts.length, l.color, l.width);
      else if (l.pts.length === 4) drawShapePreview(ctx, l.tool, l.pts[0]!, l.pts[1]!, l.pts[2]!, l.pts[3]!, l.color, l.width);
    }

    // Local in-progress stroke (+ predicted tail, never committed).
    if (g?.kind === 'pen') drawLiveStroke(ctx, g.pts, g.pts.length, this._color, this._strokeWidth, this.predict ? g.predicted : undefined);
    else if (g?.kind === 'shape') {
      const [x2, y2] = this.shapeEnd(g);
      drawShapePreview(ctx, g.shape, g.x1, g.y1, x2, y2, this._color, this._strokeWidth);
    }

    // Selection.
    const accent = '#5b5bd6';
    if (this.selection.size) {
      const dx = g?.kind === 'move' ? g.dx : 0, dy = g?.kind === 'move' ? g.dy : 0;
      ctx.lineWidth = px;
      ctx.strokeStyle = 'rgba(91,91,214,0.55)';
      ctx.setLineDash([]);
      if (this.selection.size > 1) {
        for (const id of this.selection) {
          const o = this.model.get(id);
          if (!o) continue;
          const b = bounds(o);
          ctx.strokeRect(b.x + dx - 2 * px, b.y + dy - 2 * px, b.w + 4 * px, b.h + 4 * px);
        }
      }
      const sb = this.selectionBounds(dx, dy);
      if (sb) {
        const p = 6 * px;
        ctx.fillStyle = 'rgba(91,91,214,0.06)';
        ctx.fillRect(sb.x - p, sb.y - p, sb.w + 2 * p, sb.h + 2 * p);
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.5 * px;
        ctx.setLineDash([6 * px, 4 * px]);
        ctx.strokeRect(sb.x - p, sb.y - p, sb.w + 2 * p, sb.h + 2 * p);
        ctx.setLineDash([]);
        ctx.fillStyle = '#fff';
        for (const [hx, hy] of [[sb.x - p, sb.y - p], [sb.x + sb.w + p, sb.y - p], [sb.x - p, sb.y + sb.h + p], [sb.x + sb.w + p, sb.y + sb.h + p]] as const) {
          ctx.beginPath();
          ctx.arc(hx, hy, 4 * px, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
    }

    // Lasso.
    if (g?.kind === 'lasso' && g.pts.length >= 4) {
      ctx.beginPath();
      ctx.moveTo(g.pts[0]!, g.pts[1]!);
      for (let i = 2; i < g.pts.length; i += 2) ctx.lineTo(g.pts[i]!, g.pts[i + 1]!);
      ctx.closePath();
      ctx.fillStyle = 'rgba(91,91,214,0.08)';
      ctx.fill();
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5 * px;
      ctx.setLineDash([5 * px, 4 * px]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Eraser ring.
    if (this._tool === 'eraser' && this.hoverPos && !this._readonly) {
      ctx.beginPath();
      const active = g?.kind === 'erase' || g?.kind === 'perase';
      ctx.arc(this.hoverPos.x, this.hoverPos.y, this._eraserSize / 2, 0, Math.PI * 2);
      ctx.fillStyle = active ? (this._eraserMode === 'pixel' ? 'rgba(91,91,214,0.08)' : 'rgba(229,72,77,0.12)') : 'rgba(15,23,42,0.04)';
      ctx.fill();
      ctx.strokeStyle = active ? (this._eraserMode === 'pixel' ? 'rgba(91,91,214,0.85)' : 'rgba(229,72,77,0.8)') : 'rgba(15,23,42,0.45)';
      ctx.lineWidth = 1.25 * px;
      if (this._eraserMode === 'object') ctx.setLineDash([3 * px, 2.5 * px]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Remote cursors.
    const now = performance.now();
    for (const cur of this.remoteCursors.values()) {
      const age = now - cur.t;
      if (age > 7000) continue;
      const alpha = age < 5000 ? 1 : 1 - (age - 5000) / 2000;
      ctx.globalAlpha = Math.max(0, alpha);
      ctx.save();
      ctx.translate(cur.x, cur.y);
      ctx.scale(px, px);
      ctx.fillStyle = cur.color;
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      if (cur.ptype === 'pen' || cur.ptype === 'touch') {
        ctx.beginPath();
        ctx.arc(0, 0, cur.down ? 5 : 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, 16);
        ctx.lineTo(4.5, 12);
        ctx.lineTo(8, 19);
        ctx.lineTo(10.5, 18);
        ctx.lineTo(7.2, 11.2);
        ctx.lineTo(12.5, 11);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
      ctx.font = `600 11px ${FONT_FAMILY}`;
      const tw = ctx.measureText(cur.name).width;
      const lx = 10, ly = cur.ptype === 'mouse' ? 20 : 8;
      ctx.beginPath();
      const rr = (x: number, y: number, w: number, h: number, r: number) => {
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + w, y, x + w, y + h, r);
        ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r);
        ctx.arcTo(x, y, x + w, y, r);
        ctx.closePath();
      };
      rr(lx, ly, tw + 12, 18, 6);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.textBaseline = 'middle';
      ctx.fillText(cur.name, lx + 6, ly + 9.5);
      ctx.restore();
      ctx.globalAlpha = 1;
    }
  }
}

export function defineInkCanvas(tag = 'ink-canvas') {
  if (!customElements.get(tag)) customElements.define(tag, class extends InkCanvasElement {});
}

declare global {
  interface HTMLElementTagNameMap {
    'ink-canvas': InkCanvasElement;
  }
}
