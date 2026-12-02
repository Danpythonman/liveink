/**
 * <ink-canvas> — layered Canvas 2D + Yjs CRDT + low-latency pen input.
 *
 * Layers (inside a shadow root):
 *   canvas.static  committed objects; redrawn only when the document (or the hidden set) changes,
 *                  with an append-only fast path when new objects land on top.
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
import { ERASE_PARAMS, planErase, type ErasePlan } from '../core/erase.js';
import {
  FONT_FAMILY,
  LINE_HEIGHT,
  bounds,
  constrainShape,
  hitFill,
  hitTest,
  hitTestSegment,
  inLasso,
  inRect,
  setTextMeasurer,
  simplifyIndices,
  textLines,
  textWidth,
  translatePatch,
  translated,
  unionRect,
} from '../core/geometry.js';
import { documentToSVG, drawFill, drawLiveStroke, drawObject, drawObjects, drawShapePreview, fontFor, inFillLayer } from '../core/render.js';
import { FILL_PARAMS, inShapeInterior, type FillResult } from '../core/fill.js';
import { applyFill, decideFill, planFill, topFillAt } from '../core/fill-tool.js';
import { FillClient } from './fill-client.js';
import { historyToGIF, type GifOptions } from './gif.js';
import { HISTORY_LIMIT } from '../core/model.js';
import type { HistoryEntry, InkHistory } from '../core/history.js';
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
  type ShapeObject,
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
/** Default eraser diameter (logical units). */
const ERASER_SIZE = 20;
export const ERASER_SIZES = [10, 20, 40, 80] as const;
/** Keep-alive interval for remote eraser previews (they expire after 5 s without messages). */
const ERASE_KEEPALIVE_MS = 1000;

type Gesture =
  | { kind: 'pen'; id: string; pts: number[]; times: number[]; t0: number; predicted: number[]; sentIdx: number; lastSend: number; lastTs: number }
  | { kind: 'shape'; id: string; shape: ShapeKind; x1: number; y1: number; x2: number; y2: number; shift: boolean; lastSend: number; lastTs: number }
  | { kind: 'erase'; x: number; y: number; erased: number; lastTs: number; fills: boolean }
  | { kind: 'pixel-erase'; id: string; r: number; pts: number[]; sentIdx: number; lastSend: number; lastTs: number }
  | { kind: 'move'; sx: number; sy: number; dx: number; dy: number; ids: string[]; lastTs: number }
  | { kind: 'lasso'; pts: number[]; additive: boolean; lastTs: number; tapFill: string | null }
  | { kind: 'tap'; x: number; y: number; moved: boolean; lastTs: number; hitId: string | null };

/** Outcome of the last paint-bucket tap (debug panel, 'ink-fill' event). */
export interface FillInfo {
  outcome: 'new' | 'recolor' | 'recolor-ink' | 'shape' | 'on-ink' | 'too-small' | 'error';
  /** Tap → fill visible on screen (ms, includes the static-layer redraw). */
  ms: number;
  /** Geometry computation inside the engine (ms; 0 for the fast recolor path). */
  computeMs: number;
  worker: boolean;
  touchedEdge: boolean;
  rings: number;
  vertices: number;
  /** Size of the stored rings as JSON (bytes). */
  bytes: number;
  area: number;
  windows: number;
  objectsConsidered: number;
  id: string | null;
  params: typeof FILL_PARAMS;
  detail?: string;
}

/** Outcome of the last pixel-erase commit ('ink-erase' event, debug panel). */
export interface EraseInfo {
  /** Pen-up → document updated (planning + Yjs transaction), ms. */
  commitMs: number;
  /** longest main-thread block caused by this erase (planning too if not in the worker), ms. */
  mainThreadMs: number;
  /** Planned in the worker (false: main-thread fallback or erasePath()). */
  worker: boolean;
  /** Worker plans requested (1 normally; more if the document changed under it; 0 = synchronous). */
  workerTries: number;
  /** Transactions the apply was split into (1 = synchronous), and the apply's wall time (ms). */
  chunks: number;
  applyMs: number;
  /** Geometry planning only, ms. */
  planMs: number;
  candidates: number;
  strokesCut: number;
  shapesCut: number;
  /** already-cut ink (inkshape objects) cut again. */
  inkshapesCut: number;
  fillsCut: number;
  textsDeleted: number;
  /** inkshape objects written (new pieces) and their total ring vertices. */
  inkshapesAdded: number;
  outlineVertices: number;
  removed: number;
  added: number;
  updated: number;
  pathPoints: number;
  radius: number;
  params: typeof ERASE_PARAMS;
}

/** A swept eraser path previewed as a mask on the static/fill layers (local or remote). */
/**
 * body budget of one chunk when applying a pixel erase. Yjs's per-transaction work
 * (observers, undo merge, update encoding) roughly matches the body again, so 1 ms of body keeps
 * each chunk around 5 ms; smaller chunks don't add total work (measured: ~70 ms for 8 000 ops).
 */
const ERASE_CHUNK_BUDGET_MS = 1;

/** Previews of this client's own erases: 'local' (gesture in progress), 'local:<id>' (cut pending, §19). */
const isLocalKey = (k: string) => k === 'local' || k.startsWith('local:');

interface ErasePreview {
  pts: number[];
  r: number;
  /**
   * set while this client's cut is computed off the main thread. Objects above this z
   * (drawn after pen-up) are painted over the mask, so new ink never disappears while waiting.
   */
  zCut?: number;
  /** Points already masked on the ink (static) / fill layer since its last full redraw. */
  doneS: number;
  doneF: number;
  t: number;
  c: number;
}

interface RemoteLive {
  c: number;
  id: string;
  tool: LiveMessage['tool'];
  color: string;
  width: number;
  pts: number[];
  t: number;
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

/** HTMLElement in browsers; a stub during server-side rendering so importing never throws. */
const ElementBase: typeof HTMLElement = typeof HTMLElement !== 'undefined' ? HTMLElement : (class {} as unknown as typeof HTMLElement);

export class InkCanvasElement extends ElementBase {
  static observedAttributes = ['width', 'height', 'toolbar', 'readonly', 'input-mode', 'tool', 'color', 'stroke-width', 'background', 'eraser-mode', 'eraser-size', 'history'];

  // ---- public-ish state
  private _tool: Tool = 'pen';
  private _color = '#1f2328';
  private _strokeWidth = 4;
  private _fontSize = 28;
  private _readonly = false;
  private _recordHistory = true;
  private _historyLimit = HISTORY_LIMIT;
  /** Fallback background (the `background` attribute as parsed before the element was connected). */
  private _bgDefault = DEFAULT_BACKGROUND;
  /** Last background reported via 'ink-background-change'. */
  private lastBg = '';
  /** After the first connectedCallback, `background` attribute changes set the document's colour. */
  private attrsLive = false;
  private _eraserMode: EraserMode = 'pixel';
  private _eraserSize = ERASER_SIZE;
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
  /** Background + fill layer (fill objects, shape fills), beneath the ink. */
  private fillCanvas: HTMLCanvasElement;
  private fctx: CanvasRenderingContext2D;
  private fillMode: 'none' | 'full' = 'full';
  /** ids currently painted in the fill layer, and ids of fill objects (to classify removals). */
  private fillLayerIds = new Set<string>();
  private fillObjIds = new Set<string>();
  private staticCanvas: HTMLCanvasElement;
  private liveCanvas!: HTMLCanvasElement;
  private sctx: CanvasRenderingContext2D;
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
  private fillClient: FillClient;
  private fillBusy = 0;
  private lastFill: FillInfo | null = null;
  private pendingFillVisible: { info: FillInfo; t0: number } | null = null;
  private popupEl: HTMLDivElement;
  private popupTimer: ReturnType<typeof setTimeout> | null = null;

  private remoteLive = new Map<string, RemoteLive>();
  /** Eraser previews: 'local' for this client's gesture, 'local:<id>' while its cut is pending, '<clientId>:<id>' for remote ones. */
  private erasePreviews = new Map<string, ErasePreview>();
  private lastErase: EraseInfo | null = null;
  private statMaskMs = new Ring(240);
  private remoteCursors = new Map<number, RemoteCursor>();
  private peers: PeerInfo[] = [];
  private cursorTimer: ReturnType<typeof setTimeout> | null = null;
  private cursorLastSend = 0;
  private pendingCursor: Record<string, unknown> | null | undefined = undefined;
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;

  // ---- render scheduling
  private raf = 0;
  private staticMode: 'none' | 'full' | 'append' = 'full';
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
      toggleEraserMode: () => this.toggleEraserMode(),
      setEraserSize: (n) => (this.eraserSize = n),
      setBackground: (c) => this.setBackground(c),
    });
    this.toolbar.el.setAttribute('part', 'toolbar');
    this.stage = document.createElement('div');
    this.stage.className = 'stage';
    this.page = document.createElement('div');
    this.page.className = 'page';
    this.page.setAttribute('part', 'page');
    this.fillCanvas = document.createElement('canvas');
    this.fillCanvas.className = 'fills';
    this.fctx = this.fillCanvas.getContext('2d', { alpha: false })!;
    this.staticCanvas = document.createElement('canvas');
    this.staticCanvas.className = 'static';
    // Transparent: committed ink over the separate fill layer, so adding or recoloring a fill
    // redraws only the fill layer and stroke commits keep the append-only fast path.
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
    this.popupEl = document.createElement('div');
    this.popupEl.className = 'popup';
    this.popupEl.setAttribute('role', 'status');
    this.popupEl.hidden = true;
    this.stage.append(this.page, this.popupEl);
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

    this.fillClient = new FillClient(() => this.model.list());
    this.setModel(new InkModel({ author: this.user.id }));

    this.ro = new ResizeObserver(() => this.layout());
    this.bindEditor();
    this.addEventListener('keydown', this.onKeyDown);
  }

  // ================================================================ lifecycle

  connectedCallback() {
    if (!this.hasAttribute('tabindex')) this.tabIndex = 0;
    this.style.setProperty('--ink-aspect', `${this.pageW} / ${this.pageH}`);
    this.ro.observe(this.stage);
    window.addEventListener('scroll', this.markRectDirty, { capture: true, passive: true });
    window.addEventListener('resize', this.markRectDirty, { passive: true });
    this.watchDpr();
    this.layout();
    this.syncToolbar();
    this.updateCursorStyle();
    this.attrsLive = true;
  }

  disconnectedCallback() {
    this.ro.disconnect();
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
      case 'history':
        this.recordHistory = v !== 'off';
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
        // Before the element is connected the attribute is only the fallback shown while the
        // document has no background of its own (so a page's markup never overwrites a room's
        // colour on join). Later changes set the document's background (synced, undoable).
        if (!this.attrsLive) {
          this._bgDefault = v && this.validColor(v) ? v : DEFAULT_BACKGROUND;
          this.onBackgroundChanged(false);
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
    this.emit('ink-tool-change', { tool: t });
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

  /** 'pixel' (default) cuts the swept area out of objects, 'object' deletes whole objects. */
  get eraserMode(): EraserMode {
    return this._eraserMode;
  }
  set eraserMode(m: EraserMode) {
    if (!(ERASER_MODES as readonly string[]).includes(m) || m === this._eraserMode) return;
    if (this.gesture?.kind === 'erase' || this.gesture?.kind === 'pixel-erase') this.cancelGesture();
    this._eraserMode = m;
    if (this.attrsLive && this.getAttribute('eraser-mode') !== m) this.setAttribute('eraser-mode', m);
    this.syncToolbar();
    this.invalidateLive();
    this.emit('ink-eraser-change', { mode: m, size: this._eraserSize });
  }

  /** Eraser diameter in logical units (both modes). Default 20. */
  get eraserSize(): number {
    return this._eraserSize;
  }
  set eraserSize(v: number) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return;
    const c = Math.min(Math.max(n, 2), 400);
    if (c === this._eraserSize) return;
    this._eraserSize = c;
    this.syncToolbar();
    this.invalidateLive();
    this.emit('ink-eraser-change', { mode: this._eraserMode, size: c });
  }

  /** Switch pixel ↔ object eraser (what tapping the active eraser button does), with a popup. */
  toggleEraserMode() {
    this.eraserMode = this._eraserMode === 'pixel' ? 'object' : 'pixel';
    this.popup(this._eraserMode === 'pixel' ? 'Pixel eraser: erases only where you rub' : 'Object eraser: deletes whole objects');
  }

  /**
   * page background colour. Document-level, synced and per-user undoable.
   * Reading gives the effective colour (the document's, else the `background` attribute's
   * initial value, else white).
   */
  get background(): string {
    return this.model.backgroundRaw ?? this._bgDefault;
  }
  set background(c: string) {
    this.setBackground(c);
  }

  /** Set the page background colour (one undo step; syncs). Returns false for an invalid colour or in readonly mode. */
  setBackground(color: string): boolean {
    if (this._readonly || typeof color !== 'string' || !this.validColor(color)) return false;
    if (color === this.background && this.model.backgroundRaw !== null) return true;
    this.model.setBackground(color);
    return true;
  }

  private validColor(c: string): boolean {
    if (!c || c.length > 64) return false;
    if (c === 'transparent') return true;
    try {
      return typeof CSS === 'undefined' || !CSS.supports ? true : CSS.supports('color', c);
    } catch {
      return true;
    }
  }

  /** Background as painted on the page / fill layer ('transparent' shows as white on screen). */
  private paintBg(): string {
    const b = this.background;
    return b === 'transparent' ? '#ffffff' : b;
  }

  private onBackgroundChanged(local: boolean) {
    const bg = this.background;
    this.page.style.background = this.paintBg();
    this.fillMode = 'full';
    this.liveDirty = true;
    this.schedule();
    this.syncToolbar();
    if (bg !== this.lastBg) {
      const first = this.lastBg === '';
      this.lastBg = bg;
      if (!first) this.emit('ink-background-change', { background: bg, origin: local ? 'local' : 'remote' });
    }
  }

  /**
   * Pixel-erase along a path of logical points (flat [x0,y0,x1,y1,…]) with the given diameter
   * (default: eraserSize), exactly like one eraser gesture: one undo step, synced. Headless hosts
   * and tests use it; the eraser tool calls the same code at pen-up.
   */
  erasePath(points: number[], size = this._eraserSize): EraseInfo | null {
    if (this._readonly || !Array.isArray(points) || points.length < 2) return null;
    return this.commitPixelErase(points.filter((v) => Number.isFinite(v)), Math.max(1, size / 2));
  }

  /** Outcome of the last pixel-erase commit (null before the first one). */
  get lastEraseInfo(): EraseInfo | null {
    return this.lastErase ? { ...this.lastErase } : null;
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
  /** clear to a plain white page (one undo step); `keepBackground` keeps the colour. */
  clear(opts: { keepBackground?: boolean } = {}) {
    if (this._readonly) return;
    this.cancelEditor();
    this.cancelGesture();
    this.setSelection([]);
    this.model.clear(opts);
  }
  deleteSelection() {
    if (this._readonly || !this.selection.size) return;
    const ids = [...this.selection];
    this.setSelection([]);
    this.model.withHistory({ a: 'delete' }, () => this.model.remove(ids));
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
  exportSVG(opts: { background?: string } = {}): string {
    const bg = opts.background ?? this.background;
    return documentToSVG(this.toJSON(), bg);
  }
  /** Record this client's steps into the room's history (attribute `history="off"` disables). */
  get recordHistory(): boolean {
    return this._recordHistory;
  }
  set recordHistory(v: boolean) {
    this._recordHistory = !!v;
    this.model.recordHistory = this._recordHistory;
  }
  /** History size cap in bytes (default 2 MB); older steps are folded into a starting snapshot. */
  get historyLimit(): number {
    return this.model.historyLimit;
  }
  set historyLimit(v: number) {
    if (v > 0) this._historyLimit = this.model.historyLimit = v;
  }

  /** The room's drawing history: every step in order, with timings (see the README). */
  exportHistory(): InkHistory {
    return { format: 'ink-canvas-history', version: 1, width: this.pageW, height: this.pageH, entries: this.historyEntries() };
  }

  /**
   * Replay the drawing history as an animated GIF. Pass `history` (from exportHistory(), e.g.
   * saved earlier) to render that instead of this room's.
   */
  async exportGIF(opts: GifOptions & { history?: InkHistory } = {}): Promise<Blob> {
    const { history, ...rest } = opts;
    if (history) return historyToGIF(history.entries, history.width, history.height, rest);
    await this.whenErased();
    return historyToGIF(this.historyEntries(), this.pageW, this.pageH, rest);
  }

  private historyEntries(): HistoryEntry[] {
    const h = this.model.history();
    if (h.length || (!this.model.size && this.model.backgroundRaw === null)) return h;
    // Nothing recorded yet (e.g. a drawing from before 0.2): the current page as a start.
    const base: HistoryEntry = { t: Date.now(), u: '', a: 'base', add: this.model.list().map((o) => structuredClone(o)), n: 0 };
    if (this.model.backgroundRaw !== null) base.bg = this.model.backgroundRaw;
    return [base];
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
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    drawObjects(ctx, this.model.list());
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
    this.remoteLive.clear();
    for (const k of [...this.erasePreviews.keys()]) if (!isLocalKey(k) && this.erasePreviews.delete(k)) this.invalidateStatic();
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
      eventsPerSecond: performance.now() - this.eventsSecondStart > 2000 ? 0 : this.eventsPerSecond,
      features: { ...this.features, rawUpdateActive: this.rawActive() },
      settings: { predict: this.predict, coalesce: this.coalesce, lowLatency: this._lowLatency, rawUpdate: this._rawUpdate },
      dpr: this.dpr,
      scale: +this.scale.toFixed(4),
      objects: this.model.size,
      rtt: this.provider?.rtt ?? -1,
      net: this.provider ? { ...this.provider.stats } : null,
      fill: this.lastFill ? { ...this.lastFill } : null,
      erase: this.lastErase ? { ...this.lastErase } : null,
      /** Per-frame cost of the eraser preview masks (ms, only frames that drew a mask). */
      eraseMaskMs: r(this.statMaskMs.summary()),
      eraser: { mode: this._eraserMode, size: this._eraserSize },
      background: this.background,
    };
  }

  /** Outcome of the last paint-bucket tap (null before the first one). */
  get lastFillInfo(): FillInfo | null {
    return this.lastFill ? { ...this.lastFill } : null;
  }

  /** True while a fill computation is running (the "Filling…" state). */
  get filling(): boolean {
    return this.fillBusy > 0;
  }

  /**
   * Programmatic paint-bucket tap at logical (x, y) with the current colour (same rules as a
   * tap with the fill tool). Resolves with the outcome.
   */
  fillAt(x: number, y: number): Promise<FillInfo | null> {
    return this.doFill(x, y);
  }
  resetStats() {
    for (const r of [this.statFrame, this.statDraw, this.statPresent, this.statCoalesced, this.statStaticMs, this.statLiveMs, this.statMaskMs]) r.clear();
  }

  // ================================================================ model binding

  private setModel(m: InkModel) {
    this.unsubModel?.();
    if (this.model && this.model !== m) this.model.destroy();
    this.model = m;
    m.recordHistory = this._recordHistory;
    m.historyLimit = this._historyLimit;
    const off1 = m.onChange((info) => this.onModelChange(info));
    const um = m.undoManager;
    const h = () => this.emitHistory();
    um.on('stack-item-added', h);
    um.on('stack-item-popped', h);
    um.on('stack-cleared', h);
    this.unsubModel = () => {
      off1();
      um.off('stack-item-added', h);
      um.off('stack-item-popped', h);
      um.off('stack-cleared', h);
    };
    this.fillClient.reset(m.list());
    this.fillLayerIds = new Set(m.list().filter(inFillLayer).map((o) => o.id));
    this.fillObjIds = new Set(m.list().filter((o) => o.type === 'fill').map((o) => o.id));
    this.erasePreviews.clear();
    this.invalidateStatic();
    this.onBackgroundChanged(false);
    this.emitHistory();
  }

  private onModelChange(info: ChangeInfo) {
    if (info.background) {
      this.onBackgroundChanged(info.local);
      this.emitHistory();
      if (!info.added.size && !info.updated.size && !info.removed.size) return;
    }
    this.fillClient.apply([...info.added, ...info.updated], info.removed, (id) => this.model.get(id));
    // Remote live strokes are replaced by their committed object (same id) seamlessly.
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
    // Which layers does the change touch? Fill objects live only in the fill layer; a filled
    // shape is in both (its fill below, its outline in the ink layer).
    let fillLayer = false;
    let inkChanged = false;
    const inkAdded = new Set<string>();
    let inkNonAppend = false;
    for (const set of [info.added, info.updated, info.removed]) {
      for (const id of set) {
        const cur = this.model.get(id);
        if (this.fillLayerIds.has(id) || (cur && inFillLayer(cur))) fillLayer = true;
        const ink = cur ? cur.type !== 'fill' : !this.fillObjIds.has(id);
        if (!ink) continue;
        inkChanged = true;
        if (set === info.added && cur) inkAdded.add(id);
        else inkNonAppend = true;
      }
      for (const id of set) {
        const cur = this.model.get(id);
        if (cur && inFillLayer(cur)) this.fillLayerIds.add(id);
        else this.fillLayerIds.delete(id);
        if (cur?.type === 'fill') this.fillObjIds.add(id);
        else this.fillObjIds.delete(id);
      }
    }
    // chunks of this client's own pending erase change nothing visible (the preview
    // mask already shows the cut result), so they don't trigger redraws; one redraw follows the end.
    const quiet = info.local && this.quietIds !== null && [info.added, info.updated, info.removed].every((set) => [...set].every((id) => this.quietIds!.has(id)));
    if (quiet) {
      fillLayer = false;
      inkChanged = false;
    } else if (!info.local && (fillLayer || inkChanged) && [...this.erasePreviews.keys()].some((k) => !isLocalKey(k))) {
      // A peer's erase is landing in chunks under its preview mask: redraw once, when its preview
      // ends ('live-end' redraws), instead of on every chunk. Fallback: at most 2 s later.
      if (fillLayer) this.deferredFill = true;
      if (inkChanged) this.deferredInk = true;
      fillLayer = inkChanged = false;
      this.deferTimer ??= setTimeout(() => this.flushDeferredRedraw(), 2000);
    }
    if (fillLayer) this.fillMode = 'full';
    if (inkChanged) {
      // Incremental ink rendering: new ink objects on top only → just paint them.
      const onlyAppend = !inkNonAppend && inkAdded.size > 0 && this.staticMode !== 'full' && !this.hiddenIds().some((id) => inkAdded.has(id));
      if (onlyAppend) {
        const ink = this.model.list().filter((o) => o.type !== 'fill');
        const tail = ink.slice(ink.length - inkAdded.size);
        if (tail.every((o) => inkAdded.has(o.id))) {
          this.staticMode = 'append';
          this.staticAppend.push(...tail.map((o) => o.id));
        } else this.staticMode = 'full';
      } else {
        this.staticMode = 'full';
      }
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
      eraserMode: this._eraserMode,
      eraserSize: this._eraserSize,
      background: this.background,
      canUndo: this.model.canUndo(),
      canRedo: this.model.canRedo(),
      hasSelection: this.selection.size > 0,
    });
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
      if (this.addPoint(x, y, ce.shiftKey, ce.timeStamp)) used++;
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
    if (this.gesture && this.gesture.kind !== 'tap') this.addPoint(x, y, e.shiftKey, e.timeStamp);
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

  private topHit(x: number, y: number, tol: number, mode: 'area' | 'outline'): InkObject | null {
    const list = this.model.list();
    // Pass 1: precise outline hit wins (so a stroke inside a rect is selectable).
    for (let i = list.length - 1; i >= 0; i--) if (hitTest(list[i]!, x, y, tol, 'outline')) return list[i]!;
    if (mode === 'area') {
      // Pass 2: the visible fill under the point (fill object or filled shape interior).
      const f = this.topFillAt(x, y, true);
      if (f) return f;
      // Pass 3: unfilled shape interiors.
      for (let i = list.length - 1; i >= 0; i--) if (hitTest(list[i]!, x, y, tol, 'area')) return list[i]!;
    }
    return null;
  }

  /** Topmost object of the fill layer under (x,y): a fill object, or (if `shapes`) a filled rect/ellipse interior. */
  private topFillAt(x: number, y: number, shapes: boolean): InkObject | null {
    return topFillAt(this.model.list(), x, y, shapes);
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
        this.gesture = { kind: 'pen', id: randomId(), pts: [x, y], times: [0], t0: ts, predicted: [], sentIdx: 0, lastSend: 0, lastTs: ts };
        break;
      case 'line':
      case 'rect':
      case 'ellipse':
        this.gesture = { kind: 'shape', id: randomId(), shape: this._tool, x1: x, y1: y, x2: x, y2: y, shift: e.shiftKey, lastSend: 0, lastTs: ts };
        break;
      case 'eraser': {
        if (this._eraserMode === 'pixel') {
          // Cut geometry: record the swept path; the static/fill layers are masked live (here and,
          // via ephemeral 'erase' messages, on every peer) and the cut is committed at pen-up.
          const r = this._eraserSize / 2;
          const id = randomId();
          this.gesture = { kind: 'pixel-erase', id, r, pts: [x, y], sentIdx: 0, lastSend: 0, lastTs: ts };
          this.erasePreviews.set('local', { pts: this.gesture.pts, r, doneS: 0, doneF: 0, t: performance.now(), c: this.model.doc.clientID });
          this.hoverPos = { x, y, ptype: e.pointerType };
          break;
        }
        // Fills are erased only by a gesture that starts on a fill and not on ink, so erasing
        // strokes never wipes the fills underneath.
        const tol = this._eraserSize / 2 + 4 / this.scale;
        const onInk = this.model.list().some((o) => hitTest(o, x, y, tol, 'outline'));
        const fills = !onInk && !!this.topFillAt(x, y, true);
        this.gesture = { kind: 'erase', x, y, erased: 0, lastTs: ts, fills };
        this.eraseAlong(x, y, x, y);
        break;
      }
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
        } else if ((hit && this.selection.has(hit.id)) || (sb && inRect(sb, x, y, tol) && (!hit || hit.type === 'fill'))) {
          this.gesture = { kind: 'move', sx: x, sy: y, dx: 0, dy: 0, ids: [...this.selection], lastTs: ts };
          this.lastTapCheck(hit, x, y);
        } else if (hit?.type === 'fill') {
          // On a fill (not ink): a tap selects it, a drag starts a lasso (a page-wide background
          // fill would otherwise make lasso selection impossible).
          if (!e.shiftKey) this.setSelection([]);
          this.gesture = { kind: 'lasso', pts: [x, y], additive: e.shiftKey, lastTs: ts, tapFill: hit.id };
        } else if (hit) {
          this.setSelection([hit.id]);
          this.gesture = { kind: 'move', sx: x, sy: y, dx: 0, dy: 0, ids: [hit.id], lastTs: ts };
          this.lastTapCheck(hit, x, y);
        } else {
          if (!e.shiftKey) this.setSelection([]);
          this.gesture = { kind: 'lasso', pts: [x, y], additive: e.shiftKey, lastTs: ts, tapFill: null };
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
  private addPoint(x: number, y: number, shift: boolean, ts: number): boolean {
    const g = this.gesture;
    if (!g) return false;
    switch (g.kind) {
      case 'pen': {
        const n = g.pts.length;
        const lx = g.pts[n - 2]!, ly = g.pts[n - 1]!;
        if (Math.hypot(x - lx, y - ly) < MIN_POINT_DIST) return false;
        g.pts.push(x, y);
        g.times.push(Math.max(g.times[g.times.length - 1]!, Math.round(ts - g.t0)));
        return true;
      }
      case 'shape': {
        g.shift = shift;
        if (g.x2 === x && g.y2 === y) return false;
        g.x2 = x;
        g.y2 = y;
        return true;
      }
      case 'pixel-erase': {
        const n = g.pts.length;
        this.hoverPos = { x, y, ptype: this.policy.active?.type ?? 'mouse' };
        if (Math.hypot(x - g.pts[n - 2]!, y - g.pts[n - 1]!) < MIN_POINT_DIST) return true;
        g.pts.push(x, y);
        return true;
      }
      case 'erase': {
        this.eraseAlong(g.x, g.y, x, y);
        g.x = x;
        g.y = y;
        this.hoverPos = { x, y, ptype: this.policy.active?.type ?? 'mouse' };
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

  private eraseAlong(ax: number, ay: number, bx: number, by: number) {
    const g = this.gesture;
    if (!g || g.kind !== 'erase') return;
    const tol = this._eraserSize / 2 + 4 / this.scale;
    const list = this.model.list();
    const hits: string[] = [];
    for (const o of list) if (hitTestSegment(o, ax, ay, bx, by, tol)) hits.push(o.id);
    const unfill = new Map<string, Partial<InkObject>>();
    if (g.fills) {
      const len = Math.hypot(bx - ax, by - ay);
      const steps = Math.max(1, Math.ceil(len / Math.max(1, tol * 0.75)));
      for (let i = 0; i <= steps; i++) {
        const t = i / steps, px = ax + (bx - ax) * t, py = ay + (by - ay) * t;
        for (const o of list) {
          if (o.type === 'fill') {
            if (!hits.includes(o.id) && hitFill(o, px, py)) hits.push(o.id);
          } else if (inFillLayer(o) && !unfill.has(o.id) && inShapeInterior(o as ShapeObject, px, py)) unfill.set(o.id, { fill: '' } as Partial<InkObject>);
        }
      }
    }
    if (!hits.length && !unfill.size) return;
    // First deletion opens a new undo step; the rest of the drag merges into it.
    let merge = g.erased > 0;
    this.model.withHistory({ a: 'erase' }, () => {
      if (hits.length) {
        this.model.remove(hits, merge);
        merge = true;
      }
      for (const id of hits) unfill.delete(id);
      if (unfill.size) this.model.update(unfill, merge);
    });
    g.erased += hits.length + unfill.size;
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
        const keep = g.pts.length > 4 ? simplifyIndices(g.pts, 0.2) : g.times.map((_, i) => i);
        const pts: number[] = [], times: number[] = [];
        for (const i of keep) {
          pts.push(g.pts[i * 2]!, g.pts[i * 2 + 1]!);
          times.push(g.times[i] ?? 0);
        }
        this.model.withHistory({ a: 'stroke', pt: { [g.id]: times } }, () =>
          this.model.add({ id: g.id, type: 'stroke', color: this._color, width: this._strokeWidth, points: pts }),
        );
        this.provider?.sendEphemeral({ k: 'live-end', c: this.model.doc.clientID, id: g.id });
        break;
      }
      case 'shape': {
        const [x2, y2] = this.shapeEnd(g);
        if (Math.hypot(x2 - g.x1, y2 - g.y1) >= 2) {
          this.model.withHistory({ a: 'shape' }, () => this.model.add({ id: g.id, type: g.shape, color: this._color, width: this._strokeWidth, x1: g.x1, y1: g.y1, x2, y2 }));
        }
        this.provider?.sendEphemeral({ k: 'live-end', c: this.model.doc.clientID, id: g.id });
        break;
      }
      case 'erase':
        break;
      case 'pixel-erase':
        this.queuePixelErase(g.id, g.pts, g.r);
        break;
      case 'move': {
        if (Math.abs(g.dx) > 0.01 || Math.abs(g.dy) > 0.01) {
          const patches = new Map<string, Partial<InkObject>>();
          for (const id of g.ids) {
            const o = this.model.get(id);
            if (o) patches.set(id, translatePatch(o, g.dx, g.dy));
          }
          this.model.withHistory({ a: 'move' }, () => this.model.update(patches));
        } else if (this.pendingEdit) {
          const o = this.model.get(this.pendingEdit);
          if (o?.type === 'text') this.openEditor(o.x, o.y, o);
        }
        this.pendingEdit = null;
        break;
      }
      case 'lasso': {
        if (g.tapFill) {
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (let i = 0; i < g.pts.length; i += 2) {
            x0 = Math.min(x0, g.pts[i]!);
            x1 = Math.max(x1, g.pts[i]!);
            y0 = Math.min(y0, g.pts[i + 1]!);
            y1 = Math.max(y1, g.pts[i + 1]!);
          }
          if (Math.max(x1 - x0, y1 - y0) < 10 / this.scale) {
            this.setSelection(g.additive ? [...this.selection, g.tapFill] : [g.tapFill]);
            break;
          }
        }
        if (g.pts.length >= 6) {
          const picked = this.model.list().filter((o) => inLasso(o, g.pts)).map((o) => o.id);
          this.setSelection(g.additive ? [...this.selection, ...picked] : picked);
        }
        break;
      }
      case 'tap': {
        if (this._tool === 'fill' && !g.moved && e.type !== 'pointercancel') void this.doFill(g.x, g.y);
        if (this._tool === 'text' && !g.moved && e.type !== 'pointercancel') {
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

  private cancelGesture() {
    const g = this.gesture;
    if (!g) return;
    this.gesture = null;
    if (g.kind === 'pen' || g.kind === 'shape' || g.kind === 'pixel-erase') this.provider?.sendEphemeral({ k: 'live-end', c: this.model.doc.clientID, id: g.id });
    if (g.kind === 'pixel-erase') {
      this.erasePreviews.delete('local');
      this.invalidateStatic(); // drop the preview mask
    }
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

  // ================================================================ pixel eraser (cut geometry)

  /** Erases whose cut is being computed off the main thread. */
  private eraseQueue: Promise<unknown> = Promise.resolve();
  private erasesPending = 0;
  /** Peer changes whose redraw is deferred while a peer's erase lands (see onModelChange). */
  private deferredInk = false;
  private deferredFill = false;
  private deferTimer: ReturnType<typeof setTimeout> | null = null;

  private flushDeferredRedraw() {
    if (this.deferTimer) clearTimeout(this.deferTimer);
    this.deferTimer = null;
    if (this.deferredInk) this.staticMode = 'full';
    if (this.deferredFill) this.fillMode = 'full';
    this.deferredInk = this.deferredFill = false;
    this.schedule();
  }
  /** Ids written by the chunked erase being applied right now (no redraw for them). */
  private quietIds: Set<string> | null = null;

  /**
   * at pen-up, keep the preview (as 'local:<id>'), compute the cut in the worker, and
   * apply it as one undo step. Erases are applied in gesture order; input continues meanwhile.
   */
  private queuePixelErase(id: string, pts: number[], r: number) {
    const key = 'local:' + id;
    const p = this.erasePreviews.get('local');
    this.erasePreviews.delete('local');
    const list = this.model.list();
    const zCut = list.length ? list[list.length - 1]!.z : 0;
    if (p) {
      p.zCut = zCut;
      this.erasePreviews.set(key, p);
    }
    const model = this.model;
    this.erasesPending++;
    const done = (info: EraseInfo | null | void) => {
      this.erasesPending--;
      this.erasePreviews.delete(key);
      this.provider?.sendEphemeral({ k: 'live-end', c: this.model.doc.clientID, id });
      // Worker path: the layers already show the result (old ink + this mask = the cut pieces),
      // so no full redraw — on a big page that redraw is the most expensive frame of the erase.
      if (!info?.worker) this.invalidateStatic();
      else this.schedule();
    };
    this.eraseQueue = this.eraseQueue
      .then(() => (this.model === model ? this.commitPixelEraseAsync(pts, r, zCut) : null))
      .catch((err) => { console.warn('ink-canvas: erase failed', err); return null; })
      .then(done);
  }

  /** Resolves once every pending pixel erase has been applied (tests, hosts that export right after). */
  whenErased(): Promise<void> {
    return this.eraseQueue.then(() => undefined);
  }

  /**
   * Plan the cut in the worker against the document as of now. When it comes back, every object
   * it removes or changes must still be the same (no edit, local or remote, in between);
   * otherwise it is planned again on the current document. After 3 tries, plan synchronously.
   */
  private async commitPixelEraseAsync(pts: number[], r: number, zCut: number): Promise<EraseInfo | null> {
    const t0 = performance.now();
    const model = this.model;
    for (let attempt = 0; attempt < 3; attempt++) {
      const asOf = new Map(model.list().map((o) => [o.id, o] as const));
      let plan: ErasePlan;
      try {
        plan = await this.fillClient.erase(pts, r, zCut);
      } catch (err) {
        if (String(err).includes('destroyed')) return null;
        break;
      }
      if (this.model !== model) return null;
      const touched = [...plan.remove, ...plan.update.keys()];
      if (touched.every((id) => { const cur = model.get(id); return !!cur && cur === asOf.get(id); })) {
        // Apply in time-sliced chunks (one undo step) so even a page-wide wipe doesn't freeze input.
        const add = plan.add.map((o) => ({ ...o, author: o.author || this.user.id }));
        const ta = performance.now();
        this.quietIds = new Set([...plan.remove, ...add.map((o) => o.id), ...plan.update.keys()]);
        let st;
        try {
          st = await model.commitEditsChunked({ remove: plan.remove, add, update: plan.update }, ERASE_CHUNK_BUDGET_MS);
        } finally {
          this.quietIds = null;
        }
        return this.reportErase(plan, r, t0, { mainThreadMs: st.maxChunkMs, worker: true, workerTries: attempt + 1, chunks: st.chunks, applyMs: performance.now() - ta });
      }
    }
    return this.commitPixelErase(pts, r, t0, zCut);
  }

  /** Plan (on this thread) and apply a pixel erase as one transaction (= one undo step). */
  private commitPixelErase(pts: number[], r: number, t0 = performance.now(), zCut = Infinity): EraseInfo {
    return this.applyErasePlan(planErase(this.model.list().filter((o) => o.z <= zCut), pts, r), r, t0, 0);
  }

  private applyErasePlan(plan: ErasePlan, r: number, t0: number, workerTries: number): EraseInfo {
    const ta = performance.now();
    const add = plan.add.map((o) => ({ ...o, author: o.author || this.user.id }));
    this.model.commitEdits({ remove: plan.remove, add, update: plan.update });
    const applyMs = performance.now() - ta;
    return this.reportErase(plan, r, t0, { mainThreadMs: (workerTries ? 0 : plan.stats.ms) + applyMs, worker: workerTries > 0, workerTries, chunks: 1, applyMs });
  }

  private reportErase(plan: ErasePlan, r: number, t0: number, x: { mainThreadMs: number; worker: boolean; workerTries: number; chunks: number; applyMs: number }): EraseInfo {
    const st = plan.stats;
    const now = performance.now();
    const info: EraseInfo = {
      commitMs: +(now - t0).toFixed(2),
      mainThreadMs: +x.mainThreadMs.toFixed(2),
      worker: x.worker,
      workerTries: x.workerTries,
      chunks: x.chunks,
      applyMs: +x.applyMs.toFixed(2),
      planMs: +st.ms.toFixed(2),
      candidates: st.candidates,
      strokesCut: st.strokesCut,
      shapesCut: st.shapesCut,
      inkshapesCut: st.inkshapesCut,
      fillsCut: st.fillsCut,
      textsDeleted: st.textsDeleted,
      inkshapesAdded: plan.add.filter((o) => o.type === 'inkshape').length,
      outlineVertices: st.outlineVertices,
      removed: plan.remove.length,
      added: plan.add.length,
      updated: plan.update.size,
      pathPoints: st.pathPoints,
      radius: r,
      params: ERASE_PARAMS,
    };
    this.lastErase = info;
    this.emit('ink-erase', { ...info });
    return info;
  }

  /**
   * Mask the swept paths of all active eraser previews on the ink layer (destination-out) and the
   * fill layer (painted with the background colour, which is what the cut will reveal). Only the
   * points added since the last call are drawn, so the per-frame cost does not depend on the size
   * of the document; a full redraw of a layer resets its counters and re-masks whole paths.
   */
  private drawEraseMasks(k: number) {
    if (!this.erasePreviews.size) return;
    const t0 = performance.now();
    let drew = false;
    const run = (ctx: CanvasRenderingContext2D, p: ErasePreview, from: number) => {
      const n = p.pts.length >> 1;
      if (from >= n) return;
      drew = true;
      const pts = p.pts;
      ctx.beginPath();
      if (n === 1) {
        ctx.arc(pts[0]!, pts[1]!, p.r, 0, Math.PI * 2);
        ctx.fill();
        return;
      }
      const s = Math.max(0, from - 1);
      ctx.moveTo(pts[s * 2]!, pts[s * 2 + 1]!);
      for (let i = s + 1; i < n; i++) ctx.lineTo(pts[i * 2]!, pts[i * 2 + 1]!);
      ctx.stroke();
    };
    const setup = (ctx: CanvasRenderingContext2D, op: GlobalCompositeOperation, color: string, r: number) => {
      ctx.setTransform(k, 0, 0, k, 0, 0);
      ctx.globalCompositeOperation = op;
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = r * 2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
    };
    const bg = this.paintBg();
    let zS = Infinity, zF = Infinity;
    for (const p of this.erasePreviews.values()) {
      const n = p.pts.length >> 1;
      if (p.doneS < n) {
        setup(this.sctx, 'destination-out', '#000', p.r);
        run(this.sctx, p, p.doneS);
        p.doneS = n;
        if (p.zCut !== undefined) zS = Math.min(zS, p.zCut);
      }
      if (p.doneF < n) {
        setup(this.fctx, 'source-over', bg, p.r);
        run(this.fctx, p, p.doneF);
        p.doneF = n;
        if (p.zCut !== undefined) zF = Math.min(zF, p.zCut);
      }
    }
    this.sctx.globalCompositeOperation = 'source-over';
    this.fctx.globalCompositeOperation = 'source-over';
    // objects added after a pending erase's pen-up are newer than the cut: paint them
    // back over its mask (they are the top of the paint order, so drawing them last is correct).
    if (zS !== Infinity || zF !== Infinity) {
      const hidden = new Set(this.hiddenIds());
      const list = this.model.list();
      let i = list.length;
      while (i > 0 && list[i - 1]!.z > Math.min(zS, zF)) i--;
      this.fctx.setTransform(k, 0, 0, k, 0, 0);
      this.sctx.setTransform(k, 0, 0, k, 0, 0);
      for (; i < list.length; i++) {
        const o = list[i]!;
        if (hidden.has(o.id)) continue;
        if (o.z > zF && inFillLayer(o)) drawFill(this.fctx, o);
        if (o.z > zS && o.type !== 'fill') drawObject(this.sctx, o);
      }
    }
    if (drew) this.statMaskMs.push(performance.now() - t0);
  }

  // ================================================================ paint bucket

  private fillInfo(outcome: FillInfo['outcome'], r: FillResult | null, id: string | null, detail?: string): FillInfo {
    const bytes = r && r.rings.length ? JSON.stringify(r.rings).length : 0;
    return {
      outcome,
      ms: 0,
      computeMs: r ? +r.stats.ms.toFixed(1) : 0,
      worker: this.fillClient.usingWorker,
      touchedEdge: r?.touchedEdge ?? false,
      rings: r?.rings.length ?? 0,
      vertices: r?.vertices ?? 0,
      bytes,
      area: r ? Math.round(r.area) : 0,
      windows: r?.stats.windows ?? 0,
      objectsConsidered: r?.stats.objectsConsidered ?? 0,
      id,
      params: FILL_PARAMS,
      detail,
    };
  }

  /** Report a fill outcome once it is visible (after the next static redraw) or right away. */
  private reportFill(info: FillInfo, t0: number, changed: boolean) {
    if (changed) {
      this.pendingFillVisible = { info, t0 };
      return;
    }
    info.ms = +(performance.now() - t0).toFixed(1);
    this.lastFill = info;
    this.emit('ink-fill', { ...info });
  }

  private async doFill(x: number, y: number): Promise<FillInfo | null> {
    if (this._readonly) return null;
    const t0 = performance.now();
    const color = this._color;
    const plan = planFill(this.model.list(), x, y, color);
    if (plan.kind === 'recolor-ink') {
      // the bucket on visible ink recolors that object.
      const id = applyFill(this.model, plan, color);
      const info = this.fillInfo('recolor-ink', null, id, plan.target.type);
      this.reportFill(info, t0, !plan.same);
      if (!plan.same) this.popup(plan.target.type === 'text' ? 'Recolored text' : 'Recolored line');
      return info;
    }
    // Fast path: tapping an existing fill that nothing newer overlaps → recolor, no geometry.
    if (plan.kind === 'recolor') {
      const id = applyFill(this.model, plan, color);
      const info = this.fillInfo('recolor', null, id, 'fast path (no newer ink overlaps)');
      this.reportFill(info, t0, !plan.same);
      return info;
    }
    this.fillBusy++;
    const indicator = setTimeout(() => this.popup('Filling…', true), 120);
    let r: FillResult;
    try {
      r = await this.fillClient.compute(x, y, this.pageW, this.pageH, plan.target ? { id: plan.target.id, z: plan.target.z } : null);
    } catch (err) {
      const info = this.fillInfo('error', null, null, String(err));
      this.reportFill(info, t0, false);
      this.popup('Fill failed');
      return info;
    } finally {
      clearTimeout(indicator);
      this.fillBusy--;
      this.hidePopup('Filling…');
    }
    if (this._readonly) return null;
    const target = plan.target ? (this.model.get(plan.target.id) ?? null) : null;
    const d = decideFill(this.model.list(), target, r, x, y, color);
    const id = applyFill(this.model, d, color);
    const outcome: FillInfo['outcome'] = d.kind;
    const info = this.fillInfo(outcome, r, id, d.kind === 'shape' ? d.target.type + ' fill property' : undefined);
    this.reportFill(info, t0, d.kind === 'new' || d.kind === 'shape' || (d.kind === 'recolor' && !d.same));
    if (d.kind === 'on-ink') this.popup('Too close to a line');
    else if (d.kind === 'too-small') this.popup('Area too small to fill');
    else if (d.kind === 'new' && r.touchedEdge) this.popup('Filled background');
    return info;
  }

  /** Brief status popup in the canvas (same look as the demo's "pen detected" toast). */
  private popup(msg: string, sticky = false) {
    const el = this.popupEl;
    el.textContent = msg;
    el.hidden = false;
    el.classList.remove('show');
    void el.offsetWidth;
    el.classList.add('show');
    if (this.popupTimer) clearTimeout(this.popupTimer);
    this.popupTimer = sticky ? null : setTimeout(() => this.hidePopup(), 1600);
  }

  private hidePopup(onlyIf?: string) {
    if (onlyIf !== undefined && this.popupEl.textContent !== onlyIf) return;
    if (this.popupTimer) clearTimeout(this.popupTimer);
    this.popupTimer = null;
    this.popupEl.classList.remove('show');
    this.popupEl.hidden = true;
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
    const id = ed.id;
    if (id && this.model.has(id)) {
      if (!text.trim()) this.model.withHistory({ a: 'text' }, () => this.model.remove([id]));
      else if (text !== ed.original) this.model.withHistory({ a: 'text' }, () => this.model.update({ [id]: { text } as Partial<InkObject> }));
    } else if (text.trim()) {
      this.model.withHistory({ a: 'text' }, () => this.model.add({ type: 'text', color: ed.color, x: ed.x, y: ed.y, text, fontSize: ed.fontSize }));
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
      this.setSelection(this.model.list().map((o) => o.id));
    } else if (!mod && !e.altKey && !this._readonly) {
      const map: Record<string, Tool> = { p: 'pen', e: 'eraser', l: 'line', r: 'rect', o: 'ellipse', t: 'text', v: 'select', f: 'fill' };
      const tool = map[k];
      if (tool) {
        e.preventDefault();
        if (tool === 'eraser' && this._tool === 'eraser') this.toggleEraserMode();
        else this.tool = tool;
      } else if ((e.key === '[' || e.key === ']') && this._tool === 'eraser') {
        e.preventDefault();
        const i = ERASER_SIZES.findIndex((v) => v >= this._eraserSize);
        const cur = i < 0 ? ERASER_SIZES.length - 1 : i;
        this.eraserSize = ERASER_SIZES[Math.max(0, Math.min(ERASER_SIZES.length - 1, cur + (e.key === ']' ? 1 : -1)))]!;
      }
    }
  };

  // ================================================================ sync: presence, live strokes

  private onEphemeral(m: EphemeralMessage) {
    if (!m || typeof m !== 'object' || typeof m.c !== 'number' || typeof m.id !== 'string') return;
    const key = m.c + ':' + m.id;
    if (m.k === 'live-end') {
      this.remoteLive.delete(key);
      // The peer's cut was committed in the UPDATE that precedes this message: drop the mask.
      if (this.erasePreviews.delete(key)) this.invalidateStatic();
      this.invalidateLive();
      return;
    }
    if (m.k === 'erase') {
      if (!Array.isArray(m.pts)) return;
      const r = Number(m.r);
      if (!(r > 0 && r <= 500)) return;
      const pts = m.pts.filter((v) => typeof v === 'number' && Number.isFinite(v));
      let p = this.erasePreviews.get(key);
      if (!p) {
        p = { pts: [], r, doneS: 0, doneF: 0, t: 0, c: m.c };
        this.erasePreviews.set(key, p);
      }
      const from = Math.max(0, Math.floor(Number(m.from) || 0));
      if (from < p.pts.length) {
        p.pts.length = from - (from % 2);
        p.doneS = p.doneF = 0;
        this.invalidateStatic();
      }
      for (let i = 0; i + 1 < pts.length; i += 2) p.pts.push(pts[i]!, pts[i + 1]!);
      p.t = performance.now();
      this.invalidateLive();
      this.scheduleSweep();
      return;
    }
    if (m.k !== 'live' || !Array.isArray(m.pts) || this.model.has(m.id)) return;
    const pts = m.pts.filter((v) => typeof v === 'number' && Number.isFinite(v));
    let l = this.remoteLive.get(key);
    if (!l) {
      l = { c: m.c, id: m.id, tool: m.tool, color: String(m.color), width: Number(m.width) || 2, pts: [], t: 0 };
      this.remoteLive.set(key, l);
    }
    if (m.tool === 'pen') {
      const from = Math.max(0, Math.floor(Number(m.from) || 0));
      if (from < l.pts.length) l.pts.length = from - (from % 2);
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
      for (const [k, l] of this.remoteLive) if (now - l.t > 5000) this.remoteLive.delete(k);
      let masks = false;
      for (const [k, p] of this.erasePreviews) if (!isLocalKey(k) && now - p.t > 5000 && this.erasePreviews.delete(k)) masks = true;
      if (masks) this.invalidateStatic();
      this.invalidateLive();
      if (this.remoteLive.size || [...this.erasePreviews.keys()].some((k) => !isLocalKey(k)) || [...this.remoteCursors.values()].some((c) => now - c.t < 7000)) this.scheduleSweep();
    }, 500);
  }

  private onAwarenessChange = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
    const aw = this.awareness;
    if (!aw) return;
    const self = this.model.doc.clientID;
    const now = performance.now();
    for (const c of removed) {
      this.remoteCursors.delete(c);
      for (const [k, l] of this.remoteLive) if (l.c === c) this.remoteLive.delete(k);
      for (const [k, p] of this.erasePreviews) if (!isLocalKey(k) && p.c === c && this.erasePreviews.delete(k)) this.invalidateStatic();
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
    if (!g || !this.provider) return;
    if (g.kind === 'pixel-erase') {
      if (now - g.lastSend < LIVE_SEND_MS) return;
      if (g.sentIdx >= g.pts.length && now - g.lastSend < ERASE_KEEPALIVE_MS) {
        this.scheduleLiveFlush();
        return;
      }
      // Chunk so one message stays far below the 64 KiB JSON limit.
      const end = Math.min(g.pts.length, g.sentIdx + 4000);
      const pts = g.pts.slice(g.sentIdx, end).map((v) => Math.round(v * 10) / 10);
      this.provider.sendEphemeral({ k: 'erase', c: this.model.doc.clientID, id: g.id, r: g.r, pts, from: g.sentIdx });
      g.sentIdx = end;
      g.lastSend = now;
      this.scheduleLiveFlush();
      return;
    }
    if (g.kind !== 'pen' && g.kind !== 'shape') return;
    if (now - g.lastSend < LIVE_SEND_MS) return;
    const c = this.model.doc.clientID;
    if (g.kind === 'pen') {
      if (g.sentIdx >= g.pts.length) return;
      const pts = g.pts.slice(g.sentIdx).map((v) => Math.round(v * 10) / 10);
      this.provider.sendEphemeral({ k: 'live', c, id: g.id, tool: 'pen', color: this._color, width: this._strokeWidth, pts, from: g.sentIdx });
      g.sentIdx = g.pts.length;
    } else {
      const [x2, y2] = this.shapeEnd(g);
      this.provider.sendEphemeral({ k: 'live', c, id: g.id, tool: g.shape, color: this._color, width: this._strokeWidth, pts: [g.x1, g.y1, x2, y2], from: 0 });
    }
    g.lastSend = now;
  }

  private liveFlushTimer: ReturnType<typeof setTimeout> | null = null;
  /** While an eraser gesture is held still, keep sending (throttled points / keep-alives). */
  private scheduleLiveFlush() {
    if (this.liveFlushTimer) return;
    this.liveFlushTimer = setTimeout(() => {
      this.liveFlushTimer = null;
      if (this.gesture?.kind === 'pixel-erase') this.sendLive(performance.now());
    }, LIVE_SEND_MS + 2);
  }

  // ================================================================ rendering

  private hiddenIds(): string[] {
    const ids: string[] = [];
    if (this.editing?.id) ids.push(this.editing.id);
    if (this.gesture?.kind === 'move') ids.push(...this.gesture.ids);
    return ids;
  }

  private updateHidden() {
    const key = this.hiddenIds().sort().join(',');
    if (key !== this.hiddenKey) {
      this.hiddenKey = key;
      this.invalidateStatic();
    }
  }

  private invalidateStatic() {
    if (this.deferTimer) clearTimeout(this.deferTimer);
    this.deferTimer = null;
    this.deferredInk = this.deferredFill = false;
    this.staticMode = 'full';
    this.fillMode = 'full';
    this.staticAppend = [];
    this.liveDirty = true;
    this.schedule();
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
    if (this.staticMode !== 'none' || this.fillMode !== 'none') {
      const t0 = performance.now();
      const hidden = this.staticMode === 'full' || this.fillMode === 'full' ? new Set(this.hiddenIds()) : null;
      if (this.fillMode === 'full') {
        const f = this.fctx;
        f.setTransform(1, 0, 0, 1, 0, 0);
        f.fillStyle = '#ffffff';
        f.fillStyle = this.paintBg();
        f.fillRect(0, 0, this.fillCanvas.width, this.fillCanvas.height);
        f.setTransform(k, 0, 0, k, 0, 0);
        for (const o of this.model.list()) if (inFillLayer(o) && !hidden!.has(o.id)) drawFill(f, o);
        this.fillMode = 'none';
        for (const p of this.erasePreviews.values()) p.doneF = 0;
      }
      const ctx = this.sctx;
      if (this.staticMode === 'none') {
        /* ink unchanged */
      } else if (this.staticMode === 'full') {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, this.staticCanvas.width, this.staticCanvas.height);
        ctx.setTransform(k, 0, 0, k, 0, 0);
        for (const o of this.model.list()) if (o.type !== 'fill' && !hidden!.has(o.id)) drawObject(ctx, o);
      } else {
        ctx.setTransform(k, 0, 0, k, 0, 0);
        for (const id of this.staticAppend) {
          const o = this.model.get(id);
          if (o) drawObject(ctx, o);
        }
      }
      if (this.staticMode !== 'none') for (const p of this.erasePreviews.values()) p.doneS = 0; // (append also draws over the mask)
      this.staticMode = 'none';
      this.staticAppend = [];
      this.statStaticMs.push(performance.now() - t0);
      if (this.pendingFillVisible) {
        const { info, t0: ft0 } = this.pendingFillVisible;
        this.pendingFillVisible = null;
        info.ms = +(performance.now() - ft0).toFixed(1);
        this.lastFill = info;
        this.emit('ink-fill', { ...info });
      }
    }
    this.drawEraseMasks(k);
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

  private drawLive(k: number) {
    const ctx = this.lctx;
    const c = this.liveCanvas;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.setTransform(k, 0, 0, k, 0, 0);
    const px = 1 / this.scale; // one CSS pixel in logical units
    const g = this.gesture;

    // Objects being moved (hidden from the static layer meanwhile).
    if (g?.kind === 'move') for (const id of g.ids) {
      const o = this.model.get(id);
      if (o) drawObject(ctx, translated(o, g.dx, g.dy), { withFill: true });
    }

    // Remote in-progress strokes.
    for (const l of this.remoteLive.values()) {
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
      const active = g?.kind === 'erase' || g?.kind === 'pixel-erase';
      ctx.beginPath();
      ctx.arc(this.hoverPos.x, this.hoverPos.y, this._eraserSize / 2, 0, Math.PI * 2);
      ctx.fillStyle = active ? 'rgba(229,72,77,0.12)' : 'rgba(15,23,42,0.04)';
      ctx.fill();
      ctx.strokeStyle = active ? 'rgba(229,72,77,0.8)' : 'rgba(15,23,42,0.45)';
      ctx.lineWidth = 1.25 * px;
      if (this._eraserMode === 'object') ctx.setLineDash([4 * px, 3 * px]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // Remote erasers: a faint ring at the tip of each remote pixel-erase gesture.
    for (const [key, p] of this.erasePreviews) {
      if (isLocalKey(key) || p.pts.length < 2) continue;
      ctx.beginPath();
      ctx.arc(p.pts[p.pts.length - 2]!, p.pts[p.pts.length - 1]!, p.r, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(229,72,77,0.55)';
      ctx.lineWidth = 1.25 * px;
      ctx.stroke();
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

/** Register the element (default tag `<ink-canvas>`). No-op outside browsers or if already defined. */
export function defineInkCanvas(tag = 'ink-canvas') {
  if (typeof customElements === 'undefined') return;
  if (!customElements.get(tag)) customElements.define(tag, class extends InkCanvasElement {});
}

declare global {
  interface HTMLElementTagNameMap {
    'ink-canvas': InkCanvasElement;
  }
}
