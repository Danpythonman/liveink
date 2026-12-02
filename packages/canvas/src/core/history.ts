/**
 * Drawing history: the timed list of steps that produced a document, and a replay engine.
 * DOM-free. Recording lives in InkModel; this file defines the format and how to play it.
 *
 * Each entry is the *result* of one step as a diff (removed ids, added objects, changed fields,
 * background), so replay applies it directly and never recomputes erase or fill geometry.
 */
import type { InkObject } from './types.js';
import { sanitizeObject, sanitizeColor } from './model.js';

export type HistoryAction =
  | 'stroke'
  | 'shape'
  | 'text'
  | 'erase'
  | 'fill'
  | 'move'
  | 'delete'
  | 'edit'
  | 'clear'
  | 'background'
  | 'load'
  | 'undo'
  | 'redo'
  | 'base';

export interface HistoryEntry {
  /** When the step finished: ms since the epoch, on the room's shared clock (see SPEC §21). */
  t: number;
  /** Author id. Empty for `base`. */
  u: string;
  /** What kind of step this was. */
  a: HistoryAction;
  /** Object ids removed (applied first). */
  del?: string[];
  /** Objects added or replaced, in full (applied second). `base`: the whole starting state. */
  add?: InkObject[];
  /** Field changes to existing objects (applied last). */
  upd?: Record<string, Partial<InkObject>>;
  /** Present when the page background changed; null = back to the default. */
  bg?: string | null;
  /** Pen strokes in `add`: per point, ms since the stroke's first point. */
  pt?: Record<string, number[]>;
  /** `base` only: how many steps this base folds in, in total. */
  n?: number;
}

export interface InkHistory {
  format: 'ink-canvas-history';
  version: 1;
  width: number;
  height: number;
  entries: HistoryEntry[];
}

const ACTIONS: ReadonlySet<string> = new Set<HistoryAction>(['stroke', 'shape', 'text', 'erase', 'fill', 'move', 'delete', 'edit', 'clear', 'background', 'load', 'undo', 'redo', 'base']);

/** Basic shape check for an entry read from a peer or a file (objects are sanitised on apply). */
export function isHistoryEntry(v: unknown): v is HistoryEntry {
  if (!v || typeof v !== 'object') return false;
  const e = v as Record<string, unknown>;
  return typeof e.t === 'number' && Number.isFinite(e.t) && typeof e.a === 'string' && ACTIONS.has(e.a);
}

/**
 * The entries replay should use: invalid ones dropped, and only one leading `base` kept (the one
 * that folds the most steps). A `base` after the first real step is ignored.
 */
export function normalizeHistory(entries: readonly unknown[]): HistoryEntry[] {
  const valid = entries.filter(isHistoryEntry);
  let i = 0;
  let best: HistoryEntry | null = null;
  while (i < valid.length && valid[i]!.a === 'base') {
    const b = valid[i]!;
    if (!best || (b.n ?? 0) > (best.n ?? 0)) best = b;
    i++;
  }
  const rest = valid.slice(i).filter((e) => e.a !== 'base');
  return (best ? [best, ...rest] : rest).map(cleanEntry);
}

/** Sanitise the objects and background in an untrusted entry. */
function cleanEntry(e: HistoryEntry): HistoryEntry {
  const out: HistoryEntry = { t: e.t, u: typeof e.u === 'string' ? e.u : '', a: e.a };
  if (Array.isArray(e.del)) out.del = e.del.filter((id): id is string => typeof id === 'string');
  if (Array.isArray(e.add)) out.add = e.add.map((o) => sanitizeObject(o)).filter((o): o is InkObject => !!o);
  if (e.upd && typeof e.upd === 'object') out.upd = e.upd;
  if (e.bg !== undefined) out.bg = e.bg === null ? null : sanitizeColor(e.bg);
  if (e.pt && typeof e.pt === 'object') out.pt = e.pt;
  if (typeof e.n === 'number') out.n = e.n;
  return out;
}

export interface HistoryState {
  objects: Map<string, InkObject>;
  /** null = default background. */
  background: string | null;
}

export function emptyState(): HistoryState {
  return { objects: new Map(), background: null };
}

/** Apply one entry to a state, in place. */
export function applyEntry(s: HistoryState, e: HistoryEntry): void {
  if (e.a === 'base') {
    s.objects.clear();
    s.background = null;
  }
  for (const id of e.del ?? []) s.objects.delete(id);
  for (const o of e.add ?? []) if (o && typeof o.id === 'string') s.objects.set(o.id, o);
  if (e.upd) {
    for (const [id, patch] of Object.entries(e.upd)) {
      const o = s.objects.get(id);
      if (o && patch && typeof patch === 'object') s.objects.set(id, sanitizeObject({ ...o, ...patch, id: o.id, type: o.type }) ?? o);
    }
  }
  if (e.bg !== undefined) s.background = e.bg;
}

/** Paint order, the same as InkModel.list(). */
export function orderObjects(objs: Iterable<InkObject>): InkObject[] {
  return [...objs].sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Fold entries into one `base` entry (used by compaction). */
export function foldHistory(entries: readonly HistoryEntry[]): HistoryEntry {
  const norm = normalizeHistory(entries);
  const s = emptyState();
  let n = 0;
  let t = 0;
  for (const e of norm) {
    applyEntry(s, e);
    n += e.a === 'base' ? (e.n ?? 0) : 1;
    t = Math.max(t, e.t);
  }
  const base: HistoryEntry = { t, u: '', a: 'base', add: orderObjects(s.objects.values()), n };
  if (s.background !== null) base.bg = s.background;
  return base;
}

export interface ReplayOptions {
  /** Playback speed multiplier (default 1 = real time). */
  speed?: number;
  /** Longest idle gap in the replay, in replay ms (default 1000). Real timings are untouched. */
  maxPause?: number;
}

export interface ReplayFrame {
  /** Objects in paint order, including partly drawn strokes. Do not mutate. */
  objects: readonly InkObject[];
  /** null = default background. */
  background: string | null;
  /** Changes whenever the picture changes; equal keys mean identical frames. */
  key: string;
}

/**
 * Plays a history back on a virtual clock. Steps run one after another: the idle gap before a
 * step is its real gap (divided by `speed`, capped at `maxPause`), then a pen stroke takes as
 * long as it took to draw, while other steps are instant.
 */
export class HistoryReplay {
  readonly entries: readonly HistoryEntry[];
  /** Replay time at which each step starts and finishes (ms). */
  readonly starts: readonly number[];
  readonly ends: readonly number[];
  /** Total replay length (ms). */
  readonly duration: number;
  private readonly speed: number;

  private cursor = -1;
  private state = emptyState();
  private ordered: InkObject[] | null = null;

  constructor(entries: readonly unknown[], opts: ReplayOptions = {}) {
    this.entries = normalizeHistory(entries);
    this.speed = opts.speed && opts.speed > 0 ? opts.speed : 1;
    const maxPause = opts.maxPause ?? 1000;
    const starts: number[] = [];
    const ends: number[] = [];
    let realEnd = -Infinity;
    let v = 0;
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      const dur = e.a === 'base' ? 0 : drawDuration(e);
      const realFinish = Math.max(e.t, realEnd);
      const gap = i === 0 || e.a === 'base' ? 0 : Math.max(0, realFinish - dur - realEnd);
      const start = v + Math.min(gap / this.speed, maxPause);
      const end = start + dur / this.speed;
      starts.push(start);
      ends.push(end);
      v = end;
      realEnd = realFinish;
    }
    this.starts = starts;
    this.ends = ends;
    this.duration = v;
  }

  /** The picture at replay time `ms`. Fast for increasing times; going back replays from the start. */
  frameAt(ms: number): ReplayFrame {
    // Last step finished by `ms`.
    let lo = 0, hi = this.ends.length - 1, done = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.ends[mid]! <= ms) {
        done = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    if (done < this.cursor) {
      this.state = emptyState();
      this.cursor = -1;
      this.ordered = null;
    }
    while (this.cursor < done) {
      applyEntry(this.state, this.entries[++this.cursor]!);
      this.ordered = null;
    }
    if (!this.ordered) this.ordered = orderObjects(this.state.objects.values());
    let objects: readonly InkObject[] = this.ordered;
    let partial = 0;
    const next = this.entries[done + 1];
    if (next?.pt && ms >= this.starts[done + 1]!) {
      const elapsed = (ms - this.starts[done + 1]!) * this.speed;
      const extra: InkObject[] = [];
      for (const o of next.add ?? []) {
        const times = next.pt[o.id];
        if (!times || o.type !== 'stroke') continue;
        let k = 0;
        while (k < times.length && times[k]! <= elapsed) k++;
        if (k < 1) continue;
        partial += k;
        extra.push({ ...o, points: o.points.slice(0, Math.max(2, k * 2)) });
      }
      if (extra.length) objects = [...this.ordered, ...extra];
    }
    return { objects, background: this.state.background, key: `${done}:${partial}` };
  }
}

/** How long a step takes to draw in real ms (pen strokes only). */
function drawDuration(e: HistoryEntry): number {
  let d = 0;
  if (e.pt) for (const times of Object.values(e.pt)) if (Array.isArray(times) && times.length) d = Math.max(d, Number(times[times.length - 1]) || 0);
  return Math.max(0, Math.min(d, 10 * 60_000));
}
