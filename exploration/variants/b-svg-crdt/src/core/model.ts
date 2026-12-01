/**
 * InkModel — the vector document on top of a Y.Doc, plus per-client undo.
 *
 * Yjs layout (see PROTOCOL.md §5):
 *   doc.getArray('objects') : Y.Array<Y.Map>   — z-order = array order
 *   each Y.Map: id, type, author, color, width, dx, dy, + type-specific keys
 *     stroke: points : Y.Array<int>  (flat x,y pairs in TENTHS of a logical unit)
 *     line:   x1 y1 x2 y2           rect/ellipse: x y w h        text: x y text fontSize
 * Moving an object only writes dx/dy (cheap, last-writer-wins per object).
 *
 * DOM-free: used by the browser component and by Node tests.
 */
import * as Y from 'yjs';
import type { InkDocument, InkObject, Rect, TextObject } from './types.ts';
import {
  distanceToObject, estimateTextBox, inflate, lassoContains, objectBounds, rectContains,
  translateObject, type TextMeasurer,
} from './geometry.ts';

/** Transaction origin for edits made by this client (tracked by the UndoManager). */
export const LOCAL_ORIGIN = Symbol('ink-local');

export interface ObjView {
  ymap: Y.Map<unknown>;
  id: string;
  /** Object in LOCAL coordinates (without dx/dy). */
  obj: InkObject;
  dx: number;
  dy: number;
  /** Local bounds (cached). */
  bounds: Rect;
}

export interface ModelChange {
  /** Objects were added/removed/reordered. */
  structural: boolean;
  /** Maps whose content changed (not including newly-added ones necessarily). */
  changed: Set<Y.Map<unknown>>;
  /** True if the change came from this client (including undo/redo). */
  local: boolean;
}

const SAFE_COLOR = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{1,30}|(rgb|rgba|hsl|hsla)\([0-9.,%\s/-]{1,60}\))$/;
export function sanitizeColor(c: unknown, fallback = '#1f2328'): string {
  return typeof c === 'string' && SAFE_COLOR.test(c.trim()) ? c.trim() : fallback;
}
const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const clampW = (v: unknown) => Math.min(200, Math.max(0.5, num(v, 4)));
const r1 = (v: number) => Math.round(v * 10) / 10;

export function randomId(len = 16): string {
  // crypto.getRandomValues works in insecure contexts (plain http on a LAN), randomUUID does not.
  const bytes = new Uint8Array(len);
  globalThis.crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += (b % 36).toString(36);
  return s;
}

/** Validates/sanitizes an untrusted object (e.g. from imported JSON). Returns null if unusable. */
export function sanitizeObject(raw: unknown, author: string): InkObject | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const base = {
    id: typeof o.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(o.id) ? o.id : randomId(),
    author: typeof o.author === 'string' ? o.author.slice(0, 64) : author,
    color: sanitizeColor(o.color),
    width: clampW(o.width),
  };
  switch (o.type) {
    case 'stroke': {
      if (!Array.isArray(o.points)) return null;
      const pts = o.points.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).map(r1);
      if (pts.length < 2) return null;
      if (pts.length % 2) pts.pop();
      return { ...base, type: 'stroke', points: pts };
    }
    case 'line':
      return { ...base, type: 'line', x1: num(o.x1), y1: num(o.y1), x2: num(o.x2), y2: num(o.y2) };
    case 'rect':
    case 'ellipse':
      return { ...base, type: o.type, x: num(o.x), y: num(o.y), w: Math.abs(num(o.w)), h: Math.abs(num(o.h)) };
    case 'text':
      if (typeof o.text !== 'string' || !o.text) return null;
      return { ...base, type: 'text', x: num(o.x), y: num(o.y), text: o.text.slice(0, 10000), fontSize: Math.min(400, Math.max(6, num(o.fontSize, 32))) };
    default:
      return null;
  }
}

function readObject(m: Y.Map<unknown>): InkObject | null {
  const type = m.get('type');
  const base = {
    id: String(m.get('id') ?? ''),
    author: String(m.get('author') ?? ''),
    color: sanitizeColor(m.get('color')),
    width: clampW(m.get('width')),
  };
  switch (type) {
    case 'stroke': {
      const arr = m.get('points');
      const raw = arr instanceof Y.Array ? (arr.toArray() as number[]) : [];
      const pts = new Array<number>(raw.length);
      for (let i = 0; i < raw.length; i++) pts[i] = num(raw[i]) / 10;
      if (pts.length % 2) pts.pop();
      return { ...base, type, points: pts };
    }
    case 'line':
      return { ...base, type, x1: num(m.get('x1')), y1: num(m.get('y1')), x2: num(m.get('x2')), y2: num(m.get('y2')) };
    case 'rect':
    case 'ellipse':
      return { ...base, type, x: num(m.get('x')), y: num(m.get('y')), w: num(m.get('w')), h: num(m.get('h')) };
    case 'text':
      return { ...base, type, x: num(m.get('x')), y: num(m.get('y')), text: String(m.get('text') ?? ''), fontSize: num(m.get('fontSize'), 32) };
    default:
      return null;
  }
}

function writeObject(o: InkObject): Y.Map<unknown> {
  const m = new Y.Map<unknown>();
  m.set('id', o.id);
  m.set('type', o.type);
  m.set('author', o.author);
  m.set('color', o.color);
  m.set('width', o.width);
  m.set('dx', 0);
  m.set('dy', 0);
  switch (o.type) {
    case 'stroke': {
      const arr = new Y.Array<number>();
      arr.push(o.points.map((v) => Math.round(v * 10)));
      m.set('points', arr);
      break;
    }
    case 'line':
      m.set('x1', r1(o.x1)); m.set('y1', r1(o.y1)); m.set('x2', r1(o.x2)); m.set('y2', r1(o.y2));
      break;
    case 'rect':
    case 'ellipse':
      m.set('x', r1(o.x)); m.set('y', r1(o.y)); m.set('w', r1(o.w)); m.set('h', r1(o.h));
      break;
    case 'text':
      m.set('x', r1(o.x)); m.set('y', r1(o.y)); m.set('text', o.text); m.set('fontSize', o.fontSize);
      break;
  }
  return m;
}

type Listener = (c: ModelChange) => void;
type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;
export type NewObject = DistributiveOmit<InkObject, 'id' | 'author'> & { id?: string };

export class InkModel {
  readonly doc: Y.Doc;
  readonly objects: Y.Array<Y.Map<unknown>>;
  readonly undoManager: Y.UndoManager;
  author: string;
  /** Optional precise text measurement (the DOM renderer provides one). */
  measureText: TextMeasurer = estimateTextBox;

  private views = new WeakMap<Y.Map<unknown>, ObjView>();
  private index: Map<string, Y.Map<unknown>> | null = null;
  private listeners = new Set<Listener>();
  private historyListeners = new Set<() => void>();
  private actionDepth = 0;

  constructor(opts: { doc?: Y.Doc; author?: string } = {}) {
    this.doc = opts.doc ?? new Y.Doc();
    this.author = opts.author ?? 'local';
    this.objects = this.doc.getArray<Y.Map<unknown>>('objects');
    this.undoManager = new Y.UndoManager(this.objects, {
      trackedOrigins: new Set([LOCAL_ORIGIN]),
      // We delimit undo steps explicitly with begin/endAction (stopCapturing),
      // so a slow stroke never splits into multiple undo steps.
      captureTimeout: 2 ** 30,
    });
    const emitHistory = () => this.historyListeners.forEach((l) => l());
    this.undoManager.on('stack-item-added', emitHistory);
    this.undoManager.on('stack-item-popped', emitHistory);
    this.undoManager.on('stack-cleared', emitHistory);

    this.objects.observeDeep((events, tr) => {
      let structural = false;
      const changed = new Set<Y.Map<unknown>>();
      for (const ev of events) {
        if (ev.target === this.objects) {
          structural = true;
          continue;
        }
        let t: Y.AbstractType<unknown> | null = ev.target;
        while (t && t.parent !== this.objects) t = t.parent as Y.AbstractType<unknown> | null;
        if (t instanceof Y.Map) {
          changed.add(t);
          this.views.delete(t);
        }
      }
      if (structural) this.index = null;
      const local = tr.origin === LOCAL_ORIGIN || tr.origin === this.undoManager;
      const change: ModelChange = { structural, changed, local };
      this.listeners.forEach((l) => l(change));
    });
  }

  onChange(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  onHistory(l: () => void): () => void {
    this.historyListeners.add(l);
    return () => this.historyListeners.delete(l);
  }

  // ------------------------------------------------------------------ queries
  get size() {
    return this.objects.length;
  }
  private getIndex(): Map<string, Y.Map<unknown>> {
    if (!this.index) {
      this.index = new Map();
      for (const m of this.objects) {
        const id = m.get('id');
        if (typeof id === 'string' && !this.index.has(id)) this.index.set(id, m);
      }
    }
    return this.index;
  }
  getMap(id: string): Y.Map<unknown> | undefined {
    return this.getIndex().get(id);
  }
  has(id: string) {
    return this.getIndex().has(id);
  }

  view(m: Y.Map<unknown>): ObjView | null {
    let v = this.views.get(m);
    if (v) return v;
    const obj = readObject(m);
    if (!obj) return null;
    v = { ymap: m, id: obj.id, obj, dx: num(m.get('dx')), dy: num(m.get('dy')), bounds: objectBounds(obj, this.measureText) };
    this.views.set(m, v);
    return v;
  }
  viewById(id: string): ObjView | null {
    const m = this.getMap(id);
    return m ? this.view(m) : null;
  }
  /** All views in z-order (bottom first). */
  allViews(): ObjView[] {
    const out: ObjView[] = [];
    for (const m of this.objects) {
      const v = this.view(m);
      if (v) out.push(v);
    }
    return out;
  }
  /** Object with translation applied (absolute coords). */
  get(id: string): InkObject | null {
    const v = this.viewById(id);
    return v ? translateObject(v.obj, v.dx, v.dy) : null;
  }
  list(): InkObject[] {
    return this.allViews().map((v) => translateObject(v.obj, v.dx, v.dy));
  }
  /** Absolute bounds of an object. */
  boundsOf(id: string): Rect | null {
    const v = this.viewById(id);
    return v ? { ...v.bounds, x: v.bounds.x + v.dx, y: v.bounds.y + v.dy } : null;
  }
  /** Invalidate cached text metrics (e.g. once fonts have loaded). */
  invalidateViews() {
    this.views = new WeakMap();
  }

  /** Topmost object within `tol` of (x,y), optionally filtered. */
  hitTest(x: number, y: number, tol: number, filter?: (v: ObjView) => boolean): string | null {
    const arr = this.objects.toArray();
    for (let i = arr.length - 1; i >= 0; i--) {
      const v = this.view(arr[i]);
      if (!v || (filter && !filter(v))) continue;
      const lx = x - v.dx, ly = y - v.dy;
      if (!rectContains(inflate(v.bounds, tol), lx, ly)) continue;
      if (distanceToObject(v.obj, lx, ly, this.measureText) <= tol) return v.id;
    }
    return null;
  }
  /** All objects within `r` of the segment a→b (sampled). Used by the eraser. */
  hitSegment(ax: number, ay: number, bx: number, by: number, r: number): string[] {
    const len = Math.hypot(bx - ax, by - ay);
    const steps = Math.max(1, Math.ceil(len / Math.max(1, r * 0.5)));
    const hits: string[] = [];
    for (const v of this.allViews()) {
      const b = inflate(v.bounds, r);
      const segBox = { x: Math.min(ax, bx) - v.dx, y: Math.min(ay, by) - v.dy, w: Math.abs(bx - ax), h: Math.abs(by - ay) };
      if (segBox.x > b.x + b.w || segBox.y > b.y + b.h || segBox.x + segBox.w < b.x || segBox.y + segBox.h < b.y) continue;
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const x = ax + (bx - ax) * t - v.dx, y = ay + (by - ay) * t - v.dy;
        if (rectContains(b, x, y) && distanceToObject(v.obj, x, y, this.measureText) <= r) {
          hits.push(v.id);
          break;
        }
      }
    }
    return hits;
  }
  /** Ids of objects mostly inside the lasso polygon (absolute coords). */
  lasso(poly: number[]): string[] {
    const out: string[] = [];
    for (const v of this.allViews()) {
      const local = poly.map((c, i) => (i % 2 ? c - v.dy : c - v.dx));
      if (lassoContains(local, v.obj, this.measureText)) out.push(v.id);
    }
    return out;
  }

  // ---------------------------------------------------------------- mutations
  /** Starts a new undo step. Everything until endAction() is one undo step. */
  beginAction() {
    if (this.actionDepth++ === 0) this.undoManager.stopCapturing();
  }
  endAction() {
    if (this.actionDepth > 0 && --this.actionDepth === 0) this.undoManager.stopCapturing();
  }
  transact(fn: () => void) {
    this.doc.transact(fn, LOCAL_ORIGIN);
  }
  /** One self-contained undoable action. */
  action(fn: () => void) {
    this.beginAction();
    try {
      this.transact(fn);
    } finally {
      this.endAction();
    }
  }

  create(o: NewObject): string {
    const obj = { ...o, id: o.id ?? randomId(), author: this.author } as InkObject;
    this.transact(() => this.objects.push([writeObject(obj)]));
    return obj.id;
  }
  /** Appends points (logical units) to a stroke. */
  appendPoints(id: string, pts: number[]) {
    const m = this.getMap(id);
    const arr = m?.get('points');
    if (!(arr instanceof Y.Array) || pts.length === 0) return;
    this.transact(() => arr.push(pts.map((v) => Math.round(v * 10))));
  }
  /** Sets scalar properties (geometry for shapes, text, color...). */
  setProps(id: string, props: Record<string, string | number>) {
    const m = this.getMap(id);
    if (!m) return;
    this.transact(() => {
      for (const [k, v] of Object.entries(props)) {
        if (k === 'id' || k === 'type' || k === 'points' || k === 'author') continue;
        const val = typeof v === 'number' ? r1(v) : v;
        if (m.get(k) !== val) m.set(k, val);
      }
    });
  }
  /** Sets absolute translation for several objects. */
  setOffsets(offsets: Map<string, { dx: number; dy: number }>) {
    this.transact(() => {
      for (const [id, { dx, dy }] of offsets) {
        const m = this.getMap(id);
        if (!m) continue;
        m.set('dx', r1(dx));
        m.set('dy', r1(dy));
      }
    });
  }
  remove(ids: Iterable<string>) {
    const set = new Set(ids);
    if (set.size === 0) return;
    this.transact(() => {
      const arr = this.objects.toArray();
      // delete from the end so indices stay valid; merge contiguous runs
      for (let i = arr.length - 1; i >= 0; i--) {
        if (!set.has(arr[i].get('id') as string)) continue;
        let j = i;
        while (j - 1 >= 0 && set.has(arr[j - 1].get('id') as string)) j--;
        this.objects.delete(j, i - j + 1);
        i = j;
      }
    });
  }
  clear() {
    this.action(() => {
      if (this.objects.length) this.objects.delete(0, this.objects.length);
    });
  }

  undo() {
    this.undoManager.undo();
  }
  redo() {
    this.undoManager.redo();
  }
  canUndo() {
    return this.undoManager.canUndo();
  }
  canRedo() {
    return this.undoManager.canRedo();
  }

  // --------------------------------------------------------------------- JSON
  toJSON(width: number, height: number): InkDocument {
    return { format: 'ink-canvas', version: 1, width, height, objects: this.list() };
  }
  /** Replaces the whole document (one undoable action). Invalid objects are skipped. */
  loadJSON(doc: unknown): number {
    if (typeof doc !== 'object' || doc === null || !Array.isArray((doc as InkDocument).objects))
      throw new TypeError('Not an ink-canvas document: missing "objects" array');
    const objs: InkObject[] = [];
    const seen = new Set<string>();
    for (const raw of (doc as InkDocument).objects) {
      const o = sanitizeObject(raw, this.author);
      if (!o) continue;
      if (seen.has(o.id)) o.id = randomId();
      seen.add(o.id);
      objs.push(o);
    }
    this.action(() => {
      if (this.objects.length) this.objects.delete(0, this.objects.length);
      this.objects.push(objs.map(writeObject));
    });
    return objs.length;
  }
}

export type { TextObject };
