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
  /** E1: the page background colour changed (the object sets are then empty). */
  background?: boolean;
}

/** Validate a background colour value (any CSS colour string, 1–64 chars, no control chars). */
export function sanitizeColor(v: unknown): string | null {
  return typeof v === 'string' && v.length >= 1 && v.length <= 64 && !/[\u0000-\u001f<>"]/.test(v) ? v.trim() || null : null;
}

type Listener = (info: ChangeInfo) => void;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** Input to InkModel.add(): an object without id/author/z (those are optional). */
export type NewInkObject = DistributiveOmit<InkObject, 'id' | 'author' | 'z'> & Partial<Pick<InkObject, 'id' | 'author' | 'z'>>;

const SHAPES: ReadonlySet<string> = new Set<ShapeKind>(['line', 'rect', 'ellipse']);
const MAX_POINTS = 200_000;
const MAX_TEXT = 10_000;
/** Fill objects: max total coordinates (x and y) over all rings, and max ring count. */
const MAX_FILL_NUMBERS = 600_000;
const MAX_FILL_RINGS = 20_000;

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
  if (isStr(o.type) && SHAPES.has(o.type)) {
    if (!isNum(o.x1) || !isNum(o.y1) || !isNum(o.x2) || !isNum(o.y2)) return null;
    const shape: ShapeObject = { id: o.id, type: o.type as ShapeKind, author, color, z, width, x1: o.x1, y1: o.y1, x2: o.x2, y2: o.y2 };
    if (o.type !== 'line' && isStr(o.fill) && o.fill.length > 0 && o.fill.length <= 64 && o.fill !== 'none') shape.fill = o.fill;
    return shape;
  }
  if (o.type === 'fill' || o.type === 'inkshape') {
    if (!Array.isArray(o.rings) || o.rings.length < 1 || o.rings.length > MAX_FILL_RINGS) return null;
    const rings: number[][] = [];
    let total = 0;
    for (const r of o.rings as unknown[]) {
      if (!Array.isArray(r)) return null;
      const n = r.length - (r.length % 2);
      total += n;
      if (total > MAX_FILL_NUMBERS) return null;
      if (n < 6) continue;
      const ring: number[] = new Array(n);
      for (let i = 0; i < n; i++) {
        const v = r[i];
        if (!isNum(v)) return null;
        ring[i] = v;
      }
      rings.push(ring);
    }
    if (!rings.length) return null;
    if (o.type === 'inkshape') return { id: o.id, type: 'inkshape', author, color, z, rings, width };
    return { id: o.id, type: 'fill', author, color, z, rings };
  }
  if (o.type === 'text') {
    if (!isNum(o.x) || !isNum(o.y) || !isStr(o.text)) return null;
    const fontSize = isNum(o.fontSize) ? Math.min(Math.max(o.fontSize, 4), 400) : 28;
    return { id: o.id, type: 'text', author, color, z, x: o.x, y: o.y, text: o.text.slice(0, MAX_TEXT), fontSize };
  }
  return null;
}

function roundObject(o: InkObject): InkObject {
  switch (o.type) {
    case 'stroke':
      return { ...o, points: o.points.map(r2) };
    case 'text':
      return { ...o, x: r2(o.x), y: r2(o.y) };
    case 'fill':
    case 'inkshape':
      return { ...o, rings: o.rings.map((r) => r.map(r2)) };
    default:
      return { ...o, x1: r2(o.x1), y1: r2(o.y1), x2: r2(o.x2), y2: r2(o.y2) };
  }
}

export class InkModel {
  readonly doc: Y.Doc;
  readonly objectsMap: Y.Map<Y.Map<unknown>>;
  /** E1: document-level page settings: `background` (CSS colour). */
  readonly pageMap: Y.Map<unknown>;
  readonly undoManager: Y.UndoManager;
  /** Transaction origin for this client's own edits (tracked by the UndoManager). */
  readonly localOrigin: object = { name: 'ink-local' };
  author: string;

  private listeners = new Set<Listener>();
  private cache = new Map<string, InkObject>();
  private ordered: InkObject[] | null = null;
  private maxZ = 0;

  constructor(opts: { doc?: Y.Doc; author?: string } = {}) {
    this.doc = opts.doc ?? new Y.Doc();
    this.author = opts.author ?? randomId(10);
    this.objectsMap = this.doc.getMap('objects');
    this.pageMap = this.doc.getMap('page');
    this.undoManager = new Y.UndoManager([this.objectsMap, this.pageMap], {
      trackedOrigins: new Set([this.localOrigin]),
      captureTimeout: 1e12, // grouping is explicit via stopCapturing()
    });
    this.rebuildCache();
    this.objectsMap.observeDeep((events, tr) => this.onDeep(events, tr));
    this.pageMap.observe((ev, tr) => {
      if (!ev.keysChanged.has('background')) return;
      const info: ChangeInfo = { local: tr.origin === this.localOrigin || tr.origin === this.undoManager, added: new Set(), updated: new Set(), removed: new Set(), background: true };
      for (const l of this.listeners) l(info);
    });
  }

  /** The document's background colour, or null when none was set (= DEFAULT_BACKGROUND). */
  get backgroundRaw(): string | null {
    return sanitizeColor(this.pageMap.get('background'));
  }

  /** Effective page background colour. */
  get background(): string {
    return this.backgroundRaw ?? DEFAULT_BACKGROUND;
  }

  /** Set the page background (one undo step; null resets to the default). No-op if unchanged. */
  setBackground(color: string | null): void {
    const c = color === null ? null : sanitizeColor(color);
    if (color !== null && !c) throw new Error('invalid background colour');
    if (c === this.backgroundRaw) return;
    this.action(() => {
      if (c === null) this.pageMap.delete('background');
      else this.pageMap.set('background', c);
    });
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
    return { format: 'ink-canvas', version: 1, width, height, background: this.background, objects: this.list().map((o) => structuredClone(o)) };
  }

  // ------------------------------------------------------------------ writing

  /** Start a new undo step and run `fn` in a local transaction. */
  action(fn: () => void): void {
    this.flushPending();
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

  /** Patch fields of objects: map of id -> partial fields. One undo step. */
  update(patches: Map<string, Partial<InkObject>> | Record<string, Partial<InkObject>>, merge = false): void {
    const entries = patches instanceof Map ? [...patches] : Object.entries(patches);
    const run = merge ? this.continueAction.bind(this) : this.action.bind(this);
    run(() => {
      for (const [id, patch] of entries) {
        const m = this.objectsMap.get(id);
        if (!m) continue;
        for (const [k, v] of Object.entries(patch)) {
          if (k === 'id' || k === 'type' || v === undefined) continue;
          m.set(
            k,
            k === 'points' && Array.isArray(v)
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

  /**
   * SPEC §18: remove every object and reset the page background to the default white, as one
   * undo step. `keepBackground` leaves the background colour as it is.
   */
  clear(opts: { keepBackground?: boolean } = {}): void {
    const resetBg = !opts.keepBackground && this.backgroundRaw !== null;
    if (this.objectsMap.size === 0 && !resetBg) return;
    this.action(() => {
      for (const id of [...this.objectsMap.keys()]) this.objectsMap.delete(id);
      if (resetBg) this.pageMap.delete('background');
    });
  }

  /** Replace the whole document (one undo step). Invalid objects are skipped. Returns count loaded. */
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
      // The background is part of the document: a file without one resets it to the default.
      if (bg && bg !== this.backgroundRaw) this.pageMap.set('background', bg);
      else if (!bg && this.pageMap.has('background')) this.pageMap.delete('background');
    });
    return objs.length;
  }

  /**
   * E1: apply a batch of edits (removals, additions with explicit ids, field patches) as ONE
   * transaction = one undo step (used by the pixel eraser's commit). Returns the added objects.
   */
  /** Rest of a chunked commit still to be applied (SPEC §19); run before any other local edit. */
  private pendingFlush: (() => void) | null = null;

  /** Apply the rest of an in-progress chunked commit now (before another edit, undo or redo). */
  flushPending(): void {
    const f = this.pendingFlush;
    if (f) {
      this.pendingFlush = null;
      f();
    }
  }

  /**
   * SPEC §19: like commitEdits(), as ONE undo step, but split into transactions of at most
   * `budgetMs` each, with `yieldFn` between them, so a huge erase does not block the main thread.
   * If any other local edit, undo or redo starts meanwhile, the rest is applied first,
   * synchronously, so the undo step stays whole and separate from that edit. Peers receive the
   * chunks as separate updates (the eraser's preview mask hides the partial state until it ends).
   */
  async commitEditsChunked(
    edits: { remove?: Iterable<string>; add?: InkObject[]; update?: Map<string, Partial<InkObject>> },
    budgetMs = 8,
    yieldFn: () => Promise<void> = () => new Promise((r) => setTimeout(r, 0)),
  ): Promise<{ chunks: number; maxChunkMs: number }> {
    this.flushPending();
    const stats = { chunks: 0, maxChunkMs: 0 };
    type Op = () => void;
    const ops: Op[] = [];
    for (const id of edits.remove ?? []) ops.push(() => this.objectsMap.delete(id));
    for (const raw of edits.add ?? []) {
      const o = sanitizeObject(raw);
      if (o) ops.push(() => { if (!this.objectsMap.has(o.id)) this.objectsMap.set(o.id, this.toYMap(roundObject(o))); });
    }
    if (edits.update?.size) {
      const upd = edits.update;
      ops.push(() => {
        const live = new Map([...upd].filter(([id]) => this.objectsMap.has(id)));
        if (live.size) this.update(live, true);
      });
    }
    if (!ops.length) return stats;
    let i = 0;
    const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const runChunk = (all: boolean) => {
      const t0 = clock();
      this.doc.transact(() => {
        // Check the budget every 16 ops (one op is ~20 µs).
        while (i < ops.length && (all || (i & 15) !== 15 || clock() - t0 < budgetMs)) ops[i++]!();
      }, this.localOrigin);
      stats.chunks++;
      stats.maxChunkMs = Math.max(stats.maxChunkMs, clock() - t0);
    };
    this.undoManager.stopCapturing(); // a new undo step; later chunks merge into it
    runChunk(false);
    while (i < ops.length) {
      let flushed = false;
      this.pendingFlush = () => {
        flushed = true;
        runChunk(true);
      };
      await yieldFn();
      if (flushed) return stats;
      this.pendingFlush = null;
      runChunk(false);
    }
    return stats;
  }

  commitEdits(edits: { remove?: Iterable<string>; add?: InkObject[]; update?: Map<string, Partial<InkObject>> }): InkObject[] {
    const remove = [...(edits.remove ?? [])].filter((id) => this.objectsMap.has(id));
    const add: InkObject[] = [];
    for (const raw of edits.add ?? []) {
      const o = sanitizeObject(raw);
      if (o && !this.objectsMap.has(o.id)) add.push(roundObject(o));
    }
    const upd = [...(edits.update ?? [])].filter(([id]) => this.objectsMap.has(id));
    if (!remove.length && !add.length && !upd.length) return [];
    this.action(() => {
      for (const id of remove) this.objectsMap.delete(id);
      for (const o of add) this.objectsMap.set(o.id, this.toYMap(o));
      if (upd.length) this.update(new Map(upd), true);
    });
    return add;
  }

  undo(): boolean {
    this.flushPending();
    this.undoManager.stopCapturing();
    return this.undoManager.undo() !== null;
  }

  redo(): boolean {
    this.flushPending();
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
  }

  // ------------------------------------------------------------------ internals

  private toYMap(o: InkObject): Y.Map<unknown> {
    const m = new Y.Map<unknown>();
    for (const [k, v] of Object.entries(o)) m.set(k, v);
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
