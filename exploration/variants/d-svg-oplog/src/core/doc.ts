// Document model: an ordered list of immutable vector objects + op application,
// op inversion (for per-user undo) and validation of untrusted input.
import type { InkDocument, InkObject, Op, UpdateProps } from './types.js';

export const LIMITS = {
  idLen: 64,
  colorLen: 64,
  maxPoints: 20000, // numbers in a stroke's flat points array (10k points)
  maxText: 5000,
  maxObjectsPerOp: 20000,
  maxCoord: 1e6,
};

/** Objects are treated as immutable; ops replace them rather than mutate. */
export class Doc {
  objects: InkObject[] = [];
  private map = new Map<string, InkObject>();

  static from(objects: readonly InkObject[]): Doc {
    const d = new Doc();
    for (const o of objects) {
      if (!d.map.has(o.id)) {
        d.objects.push(o);
        d.map.set(o.id, o);
      }
    }
    return d;
  }

  clone(): Doc {
    const d = new Doc();
    d.objects = this.objects.slice();
    d.map = new Map(this.map);
    return d;
  }

  get size(): number {
    return this.objects.length;
  }
  has(id: string): boolean {
    return this.map.has(id);
  }
  get(id: string): InkObject | undefined {
    return this.map.get(id);
  }

  /** Apply an op. Ops never throw on missing/duplicate targets; they are no-ops for those. */
  apply(op: Op): void {
    switch (op.type) {
      case 'add':
        op.objects.forEach((o, i) => {
          if (this.map.has(o.id)) return;
          const at = op.at?.[i];
          if (at === undefined) this.objects.push(o);
          else this.objects.splice(Math.max(0, Math.min(this.objects.length, at)), 0, o);
          this.map.set(o.id, o);
        });
        break;
      case 'remove': {
        const ids = new Set(op.ids.filter((id) => this.map.has(id)));
        if (!ids.size) return;
        this.objects = this.objects.filter((o) => !ids.has(o.id));
        ids.forEach((id) => this.map.delete(id));
        break;
      }
      case 'move': {
        const ids = new Set(op.ids);
        this.replace(ids, (o) => translate(o, op.dx, op.dy));
        break;
      }
      case 'update':
        this.replace(new Set([op.id]), (o) => withProps(o, op.props));
        break;
      case 'clear':
        this.objects = [];
        this.map.clear();
        break;
      case 'load': {
        const d = Doc.from(op.objects);
        this.objects = d.objects;
        this.map = d.map;
        break;
      }
    }
  }

  private replace(ids: Set<string>, fn: (o: InkObject) => InkObject): void {
    for (let i = 0; i < this.objects.length; i++) {
      const o = this.objects[i];
      if (ids.has(o.id)) {
        const n = fn(o);
        this.objects[i] = n;
        this.map.set(n.id, n);
      }
    }
  }
}

function translate(o: InkObject, dx: number, dy: number): InkObject {
  switch (o.type) {
    case 'stroke':
      return { ...o, points: o.points.map((v, i) => round(v + (i % 2 ? dy : dx))) };
    case 'text':
      return { ...o, x: round(o.x + dx), y: round(o.y + dy) };
    default:
      return { ...o, x1: round(o.x1 + dx), y1: round(o.y1 + dy), x2: round(o.x2 + dx), y2: round(o.y2 + dy) };
  }
}

const TEXT_PROPS = ['text', 'color', 'size'] as const;
const SHAPE_PROPS = ['color', 'width'] as const;
function allowedProps(o: InkObject): readonly (keyof UpdateProps)[] {
  return o.type === 'text' ? TEXT_PROPS : SHAPE_PROPS;
}

function withProps(o: InkObject, props: UpdateProps): InkObject {
  const n: Record<string, unknown> = { ...o };
  for (const k of allowedProps(o)) if (props[k] !== undefined) n[k] = props[k];
  return n as unknown as InkObject;
}

/** Round to 0.01 logical units to keep payloads small and results deterministic. */
export function round(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Compute the op that undoes `op`, given the state *before* `op` is applied.
 * Returns null when `op` would not change `pre` (a no-op).
 */
export function invert(op: Op, pre: Doc): Op | null {
  switch (op.type) {
    case 'add': {
      const ids = op.objects.filter((o) => !pre.has(o.id)).map((o) => o.id);
      return ids.length ? { type: 'remove', ids: [...new Set(ids)] } : null;
    }
    case 'remove': {
      const ids = new Set(op.ids);
      const objects: InkObject[] = [];
      const at: number[] = [];
      pre.objects.forEach((o, i) => {
        if (ids.has(o.id)) {
          objects.push(o);
          at.push(i);
        }
      });
      return objects.length ? { type: 'add', objects, at } : null;
    }
    case 'move': {
      const ids = op.ids.filter((id) => pre.has(id));
      if (!ids.length || (op.dx === 0 && op.dy === 0)) return null;
      return { type: 'move', ids, dx: -op.dx, dy: -op.dy };
    }
    case 'update': {
      const o = pre.get(op.id);
      if (!o) return null;
      const prev: UpdateProps = {};
      let changed = false;
      for (const k of allowedProps(o)) {
        if (op.props[k] === undefined) continue;
        const cur = (o as unknown as Record<string, unknown>)[k];
        if (cur !== op.props[k]) changed = true;
        (prev as Record<string, unknown>)[k] = cur;
      }
      return changed ? { type: 'update', id: op.id, props: prev } : null;
    }
    case 'clear':
      return pre.size ? { type: 'add', objects: pre.objects.slice(), at: pre.objects.map((_, i) => i) } : null;
    case 'load':
      return { type: 'load', objects: pre.objects.slice() };
  }
}

// ---------------------------------------------------------------- validation

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= LIMITS.maxCoord;
const isStr = (v: unknown, max: number, min = 1): v is string =>
  typeof v === 'string' && v.length >= min && v.length <= max;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Returns a clean copy of a valid object (unknown fields dropped), or null. */
export function validateObject(v: unknown): InkObject | null {
  if (!isObj(v)) return null;
  const { id, author, color } = v;
  if (!isStr(id, LIMITS.idLen) || !isStr(author, LIMITS.idLen, 0) || !isStr(color, LIMITS.colorLen)) return null;
  const base = { id, author, color };
  switch (v.type) {
    case 'stroke': {
      const { width, points } = v;
      if (!isNum(width) || width <= 0 || width > 500) return null;
      if (!Array.isArray(points) || points.length < 2 || points.length % 2 || points.length > LIMITS.maxPoints) return null;
      if (!points.every(isNum)) return null;
      return { ...base, type: 'stroke', width, points: points.slice() };
    }
    case 'line':
    case 'rect':
    case 'ellipse': {
      const { width, x1, y1, x2, y2 } = v;
      if (!isNum(width) || width <= 0 || width > 500) return null;
      if (![x1, y1, x2, y2].every(isNum)) return null;
      return { ...base, type: v.type, width, x1, y1, x2, y2 } as InkObject;
    }
    case 'text': {
      const { x, y, size, text } = v;
      if (!isNum(x) || !isNum(y) || !isNum(size) || size <= 0 || size > 1000) return null;
      if (!isStr(text, LIMITS.maxText, 0)) return null;
      return { ...base, type: 'text', x, y, size, text };
    }
    default:
      return null;
  }
}

function validateObjects(v: unknown): InkObject[] | null {
  if (!Array.isArray(v) || v.length > LIMITS.maxObjectsPerOp) return null;
  const out: InkObject[] = [];
  for (const o of v) {
    const c = validateObject(o);
    if (!c) return null;
    out.push(c);
  }
  return out;
}

function validateIds(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > LIMITS.maxObjectsPerOp) return null;
  return v.every((id) => isStr(id, LIMITS.idLen)) ? (v as string[]).slice() : null;
}

/** Returns a clean copy of a valid op, or null. */
export function validateOp(v: unknown): Op | null {
  if (!isObj(v)) return null;
  switch (v.type) {
    case 'add': {
      const objects = validateObjects(v.objects);
      if (!objects || !objects.length) return null;
      if (v.at === undefined) return { type: 'add', objects };
      if (!Array.isArray(v.at) || v.at.length !== objects.length) return null;
      if (!v.at.every((n) => Number.isInteger(n) && n >= 0)) return null;
      return { type: 'add', objects, at: (v.at as number[]).slice() };
    }
    case 'remove': {
      const ids = validateIds(v.ids);
      return ids && ids.length ? { type: 'remove', ids } : null;
    }
    case 'move': {
      const ids = validateIds(v.ids);
      if (!ids || !ids.length || !isNum(v.dx) || !isNum(v.dy)) return null;
      return { type: 'move', ids, dx: v.dx, dy: v.dy };
    }
    case 'update': {
      if (!isStr(v.id, LIMITS.idLen) || !isObj(v.props)) return null;
      const p = v.props;
      const props: UpdateProps = {};
      if (p.text !== undefined) {
        if (!isStr(p.text, LIMITS.maxText, 0)) return null;
        props.text = p.text;
      }
      if (p.color !== undefined) {
        if (!isStr(p.color, LIMITS.colorLen)) return null;
        props.color = p.color;
      }
      if (p.size !== undefined) {
        if (!isNum(p.size) || p.size <= 0 || p.size > 1000) return null;
        props.size = p.size;
      }
      if (p.width !== undefined) {
        if (!isNum(p.width) || p.width <= 0 || p.width > 500) return null;
        props.width = p.width;
      }
      return { type: 'update', id: v.id, props };
    }
    case 'clear':
      return { type: 'clear' };
    case 'load': {
      const objects = validateObjects(v.objects);
      return objects ? { type: 'load', objects } : null;
    }
    default:
      return null;
  }
}

/** Validate an imported JSON document. Throws with a readable message when invalid. */
export function validateDocument(v: unknown): InkDocument {
  if (!isObj(v)) throw new Error('Document must be a JSON object');
  const objects = validateObjects(v.objects);
  if (!objects) throw new Error('Document has a missing or invalid "objects" array');
  const width = isNum(v.width) && v.width > 0 ? v.width : 1600;
  const height = isNum(v.height) && v.height > 0 ? v.height : 1000;
  return { format: 'ink-canvas', version: 1, width, height, objects };
}
