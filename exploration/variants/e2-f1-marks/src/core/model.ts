/**
 * InkModel — the vector document on top of a Y.Doc. DOM-free (usable in Node tests).
 *
 * Yjs layout:
 *   doc.getMap('objects') : Y.Map<id, Y.Map<field, value>>
 *     each object map holds the InkObject fields (id, type, author, color, z, ...).
 *     Field-level maps mean concurrent edits to different fields (e.g. move vs. recolor)
 *     merge, and per-field last-writer-wins otherwise.
 *
 * Undo: one Y.UndoManager per model tracking only `this.localOrigin`, so undo/redo only
 * ever reverts this client's own transactions (remote updates use a different origin).
 * The page background colour lives in doc.getMap('meta') ('background' key); it is tracked by
 * the same UndoManager, so setting it is one per-user undo step.
 *
 * Undo grouping is explicit: every user action calls `action()` (which stops capturing),
 * continuous gestures (eraser drag) use `continueAction()` to merge into the same step.
 */
import * as Y from 'yjs';
import { DEFAULT_BACKGROUND, type InkDocument, type InkObject, type ShapeKind, type ShapeObject } from './types.js';

export interface ChangeInfo {
  /** True if the change was made by this model (incl. its undo/redo). */
  local: boolean;
  added: Set<string>;
  updated: Set<string>;
  removed: Set<string>;
}

type Listener = (info: ChangeInfo) => void;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** Input to InkModel.add(): an object without id/author/z (those are optional). */
export type NewInkObject = DistributiveOmit<InkObject, 'id' | 'author' | 'z'> & Partial<Pick<InkObject, 'id' | 'author' | 'z'>>;

const SHAPES: ReadonlySet<string> = new Set<ShapeKind>(['line', 'rect', 'ellipse']);
const MAX_POINTS = 200_000;
const MAX_TEXT = 10_000;
/** Max total coordinates (numbers) of one fill object, and max rings. */
const MAX_FILL_COORDS = 400_000;
const MAX_FILL_RINGS = 5_000;
/** Limits for an object's bound erase masks (`erased`). */
const MAX_MASKS = 2_000;
const MAX_MASK_COORDS = 200_000;

/** Validate a CSS colour-ish string (length-limited, no control chars). */
export function sanitizeColor(v: unknown): string | null {
  return typeof v === 'string' && v.length >= 1 && v.length <= 64 && !/[\u0000-\u001f<>"]/.test(v) ? v : null;
}

/** Validate an `erased` mask list: entries `[width, x0, y0, …]` with ≥ 1 point. Invalid entries are dropped. */
function sanitizeMasks(v: unknown): number[][] | undefined {
  if (!Array.isArray(v) || !v.length || v.length > MAX_MASKS) return undefined;
  const out: number[][] = [];
  let total = 0;
  for (const m of v as unknown[]) {
    if (!Array.isArray(m) || m.length < 3) continue;
    const n = 1 + ((m.length - 1) & ~1);
    total += n;
    if (total > MAX_MASK_COORDS) return undefined;
    let ok = true;
    const arr: number[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const x = m[i];
      if (!isNum(x)) {
        ok = false;
        break;
      }
      arr[i] = x;
    }
    if (!ok) continue;
    arr[0] = Math.min(Math.max(arr[0]!, 0.5), 1000);
    out.push(arr);
  }
  return out.length ? out : undefined;
}

export function randomId(len = 16): string {
  const bytes = new Uint8Array(len);
  globalThis.crypto.getRandomValues(bytes);
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < len; i++) s += chars[bytes[i]! % 36];
  return s;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === 'string';

/** Validate/normalise an untrusted object (from JSON import or a remote peer). */
export function sanitizeObject(raw: unknown): InkObject | null {
  const o = sanitizeBase(raw);
  if (!o || o.type === 'erase') return o;
  const masks = sanitizeMasks((raw as Record<string, unknown>).erased);
  if (masks) o.erased = masks;
  return o;
}

function sanitizeBase(raw: unknown): InkObject | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!isStr(o.id) || o.id.length < 1 || o.id.length > 64) return null;
  const author = isStr(o.author) ? o.author.slice(0, 64) : 'unknown';
  const color = isStr(o.color) && o.color.length <= 64 ? o.color : '#000000';
  const z = isNum(o.z) ? o.z : 0;
  const width = isNum(o.width) ? Math.min(Math.max(o.width, 0.1), 500) : 2;
  if (o.type === 'stroke') {
    if (!Array.isArray(o.points) || o.points.length < 2 || o.points.length > MAX_POINTS) return null;
    const pts = o.points as unknown[];
    const n = pts.length - (pts.length % 2);
    const points: number[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const v = pts[i];
      if (!isNum(v)) return null;
      points[i] = v;
    }
    return { id: o.id, type: 'stroke', author, color, z, width, points };
  }
  if (o.type === 'erase') {
    if (!Array.isArray(o.points) || o.points.length < 2 || o.points.length > MAX_POINTS) return null;
    const pts = o.points as unknown[];
    const n = pts.length - (pts.length % 2);
    const points: number[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const v = pts[i];
      if (!isNum(v)) return null;
      points[i] = v;
    }
    const ew = isNum(o.width) ? Math.min(Math.max(o.width, 0.5), 1000) : 20;
    return { id: o.id, type: 'erase', author, color, z, width: ew, points };
  }
  if (isStr(o.type) && SHAPES.has(o.type)) {
    if (!isNum(o.x1) || !isNum(o.y1) || !isNum(o.x2) || !isNum(o.y2)) return null;
    const shape: ShapeObject = { id: o.id, type: o.type as ShapeKind, author, color, z, width, x1: o.x1, y1: o.y1, x2: o.x2, y2: o.y2 };
    if (o.type !== 'line' && isStr(o.fill) && o.fill.length > 0 && o.fill.length <= 64) shape.fill = o.fill;
    return shape;
  }
  if (o.type === 'fill') {
    if (!Array.isArray(o.rings) || o.rings.length < 1 || o.rings.length > MAX_FILL_RINGS) return null;
    const rings: number[][] = [];
    let total = 0;
    for (const r of o.rings as unknown[]) {
      if (!Array.isArray(r)) return null;
      const n = r.length - (r.length % 2);
      if (n < 6) continue; // degenerate ring
      total += n;
      if (total > MAX_FILL_COORDS) return null;
      const ring: number[] = new Array(n);
      for (let i = 0; i < n; i++) {
        const v = r[i];
        if (!isNum(v)) return null;
        ring[i] = v;
      }
      rings.push(ring);
    }
    if (!rings.length) return null;
    return { id: o.id, type: 'fill', author, color, z, rings };
  }
  if (o.type === 'text') {
    if (!isNum(o.x) || !isNum(o.y) || !isStr(o.text)) return null;
    const fontSize = isNum(o.fontSize) ? Math.min(Math.max(o.fontSize, 4), 400) : 28;
    return { id: o.id, type: 'text', author, color, z, x: o.x, y: o.y, text: o.text.slice(0, MAX_TEXT), fontSize };
  }
  return null;
}

const roundMasks = (m: number[][]) => m.map((a) => a.map(r2));

function roundObject(o: InkObject): InkObject {
  if (o.type !== 'erase' && o.erased) o = { ...o, erased: roundMasks(o.erased) };
  switch (o.type) {
    case 'stroke':
    case 'erase':
      return { ...o, points: o.points.map(r2) };
    case 'text':
      return { ...o, x: r2(o.x), y: r2(o.y) };
    case 'fill':
      return { ...o, rings: o.rings.map((r) => r.map(r2)) };
    default:
      return { ...o, x1: r2(o.x1), y1: r2(o.y1), x2: r2(o.x2), y2: r2(o.y2) };
  }
}

export class InkModel {
  readonly doc: Y.Doc;
  readonly objectsMap: Y.Map<Y.Map<unknown>>;
  /** Document-level settings: currently only 'background'. */
  readonly metaMap: Y.Map<unknown>;
  readonly undoManager: Y.UndoManager;
  /** Transaction origin for this client's own edits (tracked by the UndoManager). */
  readonly localOrigin: object = { name: 'ink-local' };
  author: string;

  private listeners = new Set<Listener>();
  private bgListeners = new Set<(bg: string, local: boolean) => void>();
  private cache = new Map<string, InkObject>();
  private ordered: InkObject[] | null = null;
  private maxZ = 0;

  constructor(opts: { doc?: Y.Doc; author?: string } = {}) {
    this.doc = opts.doc ?? new Y.Doc();
    this.author = opts.author ?? randomId(10);
    this.objectsMap = this.doc.getMap('objects');
    this.metaMap = this.doc.getMap('meta');
    this.undoManager = new Y.UndoManager([this.objectsMap, this.metaMap], {
      trackedOrigins: new Set([this.localOrigin]),
      captureTimeout: 1e12, // grouping is explicit via stopCapturing()
    });
    this.rebuildCache();
    this.objectsMap.observeDeep((events, tr) => this.onDeep(events, tr));
    this.metaMap.observe((ev, tr) => {
      if (!ev.keysChanged.has('background')) return;
      const local = tr.origin === this.localOrigin || tr.origin === this.undoManager;
      const bg = this.background;
      for (const l of this.bgListeners) l(bg, local);
    });
  }

  // ------------------------------------------------------------------ background

  /** Explicitly stored page background, or null if the document never set one. */
  get storedBackground(): string | null {
    return sanitizeColor(this.metaMap.get('background'));
  }

  /** Effective page background (stored value or the default white). */
  get background(): string {
    return this.storedBackground ?? DEFAULT_BACKGROUND;
  }

  /** Set the page background colour (synced; one undo step). Returns false if invalid/unchanged. */
  setBackground(color: string): boolean {
    const c = sanitizeColor(color);
    if (!c || c === this.storedBackground) return false;
    this.action(() => this.metaMap.set('background', c));
    return true;
  }

  onBackground(fn: (bg: string, local: boolean) => void): () => void {
    this.bgListeners.add(fn);
    return () => this.bgListeners.delete(fn);
  }

  // ------------------------------------------------------------------ reading

  onChange(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  get size(): number {
    return this.cache.size;
  }

  get(id: string): InkObject | undefined {
    return this.cache.get(id);
  }

  has(id: string): boolean {
    return this.cache.has(id);
  }

  /** All objects in paint order (cached until the next change). Do not mutate. */
  list(): readonly InkObject[] {
    if (!this.ordered) {
      this.ordered = [...this.cache.values()].sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    return this.ordered;
  }

  /** True if `id` paints above every other object (used for incremental rendering). */
  isTopmost(id: string): boolean {
    const l = this.list();
    return l.length > 0 && l[l.length - 1]!.id === id;
  }

  toJSON(width: number, height: number): InkDocument {
    const doc: InkDocument = { format: 'ink-canvas', version: 1, width, height, objects: this.list().map((o) => structuredClone(o)) };
    const bg = this.storedBackground;
    if (bg) doc.background = bg;
    return doc;
  }

  // ------------------------------------------------------------------ writing

  /** Start a new undo step and run `fn` in a local transaction. */
  action(fn: () => void): void {
    this.undoManager.stopCapturing();
    this.doc.transact(fn, this.localOrigin);
  }

  /** Run `fn` in a local transaction merged into the current undo step. */
  continueAction(fn: () => void): void {
    this.doc.transact(fn, this.localOrigin);
  }

  nextZ(): number {
    return Math.floor(this.maxZ) + 1;
  }

  /** Create a new object. Missing id/author/z are filled in. Returns the stored object. */
  add(obj: NewInkObject, merge = false): InkObject {
    const full = sanitizeObject({ id: randomId(), author: this.author, z: this.nextZ(), ...obj });
    if (!full) throw new Error('invalid object');
    const o = roundObject(full);
    const run = merge ? this.continueAction.bind(this) : this.action.bind(this);
    run(() => this.objectsMap.set(o.id, this.toYMap(o)));
    return o;
  }

  /** Patch fields of objects: map of id -> partial fields (`null` deletes a field). One undo step. */
  update(patches: Map<string, Partial<InkObject> | Record<string, unknown>> | Record<string, Partial<InkObject> | Record<string, unknown>>, merge = false): void {
    const entries = patches instanceof Map ? [...patches] : Object.entries(patches);
    const run = merge ? this.continueAction.bind(this) : this.action.bind(this);
    run(() => {
      for (const [id, patch] of entries) {
        const m = this.objectsMap.get(id);
        if (!m) continue;
        for (const [k, v] of Object.entries(patch)) {
          if (k === 'id' || k === 'type' || v === undefined) continue;
          if (v === null) {
            m.delete(k);
            continue;
          }
          m.set(
            k,
            k === 'erased' && Array.isArray(v)
              ? roundMasks(v as number[][])
              : k === 'points' && Array.isArray(v)
              ? (v as number[]).map(r2)
              : k === 'rings' && Array.isArray(v)
                ? (v as number[][]).map((r) => r.map(r2))
                : typeof v === 'number'
                  ? r2(v)
                  : v,
          );
        }
      }
    });
  }

  remove(ids: Iterable<string>, merge = false): void {
    const list = [...ids].filter((id) => this.objectsMap.has(id));
    if (!list.length) return;
    const run = merge ? this.continueAction.bind(this) : this.action.bind(this);
    run(() => {
      for (const id of list) this.objectsMap.delete(id);
    });
  }

  clear(): void {
    if (this.objectsMap.size === 0) return;
    this.action(() => {
      for (const id of [...this.objectsMap.keys()]) this.objectsMap.delete(id);
    });
  }

  /**
   * Replace the whole document (one undo step). Invalid objects are skipped. Returns count loaded.
   * The background is replaced too: the document's `background`, or the default if it has none.
   */
  load(doc: unknown): number {
    const raw = doc && typeof doc === 'object' ? (doc as { objects?: unknown }).objects : undefined;
    if (!Array.isArray(raw)) throw new Error('Invalid ink document: missing "objects" array');
    const objs: InkObject[] = [];
    const seen = new Set<string>();
    for (const r of raw) {
      const o = sanitizeObject(r);
      if (!o) continue;
      if (seen.has(o.id)) o.id = randomId();
      seen.add(o.id);
      objs.push(roundObject(o));
    }
    const bg = sanitizeColor((doc as { background?: unknown }).background);
    this.action(() => {
      for (const id of [...this.objectsMap.keys()]) this.objectsMap.delete(id);
      for (const o of objs) this.objectsMap.set(o.id, this.toYMap(o));
      if (bg && bg !== this.storedBackground) this.metaMap.set('background', bg);
      else if (!bg && this.metaMap.has('background')) this.metaMap.delete('background');
    });
    return objs.length;
  }

  undo(): boolean {
    this.undoManager.stopCapturing();
    return this.undoManager.undo() !== null;
  }

  redo(): boolean {
    this.undoManager.stopCapturing();
    return this.undoManager.redo() !== null;
  }

  canUndo(): boolean {
    return this.undoManager.canUndo();
  }

  canRedo(): boolean {
    return this.undoManager.canRedo();
  }

  destroy(): void {
    this.undoManager.destroy();
    this.listeners.clear();
    this.bgListeners.clear();
  }

  // ------------------------------------------------------------------ internals

  private toYMap(o: InkObject): Y.Map<unknown> {
    const m = new Y.Map<unknown>();
    for (const [k, v] of Object.entries(o)) if (v !== undefined) m.set(k, v);
    return m;
  }

  private readObject(m: Y.Map<unknown>, key: string): InkObject | null {
    const o = sanitizeObject(m.toJSON());
    return o && o.id === key ? o : null;
  }

  private rebuildCache(): void {
    this.cache.clear();
    this.maxZ = 0;
    this.objectsMap.forEach((m, key) => {
      const o = m instanceof Y.Map ? this.readObject(m, key) : null;
      if (o) {
        this.cache.set(key, o);
        if (o.z > this.maxZ) this.maxZ = o.z;
      }
    });
    this.ordered = null;
  }

  private onDeep(events: Y.YEvent<any>[], tr: Y.Transaction): void {
    const info: ChangeInfo = {
      local: tr.origin === this.localOrigin || tr.origin === this.undoManager,
      added: new Set(),
      updated: new Set(),
      removed: new Set(),
    };
    const touched = new Set<string>();
    for (const ev of events) {
      if (ev.target === this.objectsMap) {
        for (const [key, change] of (ev as Y.YMapEvent<unknown>).changes.keys) {
          touched.add(key);
          if (change.action === 'delete') info.removed.add(key);
          else info.added.add(key);
        }
      } else {
        const key = ev.path[0];
        if (typeof key === 'string') touched.add(key);
      }
    }
    for (const key of touched) {
      const m = this.objectsMap.get(key);
      const o = m instanceof Y.Map ? this.readObject(m, key) : null;
      if (o) {
        if (!info.added.has(key)) info.updated.add(key);
        info.removed.delete(key);
        this.cache.set(key, o);
        if (o.z > this.maxZ) this.maxZ = o.z;
      } else {
        if (this.cache.delete(key)) info.removed.add(key);
        info.added.delete(key);
        info.updated.delete(key);
      }
    }
    this.ordered = null;
    for (const l of this.listeners) l(info);
  }
}
