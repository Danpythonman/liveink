// Document model shared by the browser component and the server.
// Every object is an immutable value identified by a stable id. The only document
// operation is `Op = { put?, del? }` (upsert whole objects / delete by id), which
// makes inverse ops and optimistic overlays trivial: each op fully determines the
// value of every id it touches.

export type Tool = 'pen' | 'eraser' | 'line' | 'rect' | 'ellipse' | 'text' | 'select';
export type InputMode = 'auto' | 'any' | 'pen-only';

interface Base {
  id: string;
  author: string;
  /** z-order key; ties broken by id. */
  z: number;
  color: string;
}
export interface StrokeObj extends Base { type: 'stroke'; width: number; points: number[] } // flat [x0,y0,x1,y1,...]
export interface ShapeObj extends Base { type: 'line' | 'rect' | 'ellipse'; width: number; x1: number; y1: number; x2: number; y2: number }
export interface TextObj extends Base { type: 'text'; x: number; y: number; size: number; text: string }
export type InkObject = StrokeObj | ShapeObj | TextObj;

export interface InkDocument { version: 1; width: number; height: number; objects: InkObject[] }

export interface Op { put?: InkObject[]; del?: string[] }

export const LIMITS = {
  maxPoints: 20000 * 2, // numbers per stroke
  maxText: 2000,
  maxObjectsPerOp: 20000,
  maxIdLen: 64,
  maxColorLen: 64,
  maxCoord: 1e6,
};

export function compareObjects(a: InkObject, b: InkObject): number {
  return a.z - b.z || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Apply an op to a map in place. Deletes run before puts. */
export function applyOp(map: Map<string, InkObject>, op: Op): void {
  if (op.del) for (const id of op.del) map.delete(id);
  if (op.put) for (const o of op.put) map.set(o.id, o);
}

/** All ids an op writes, with the value it writes (null = deleted). */
export function opWrites(op: Op): Map<string, InkObject | null> {
  const w = new Map<string, InkObject | null>();
  if (op.del) for (const id of op.del) w.set(id, null);
  if (op.put) for (const o of op.put) w.set(o.id, o);
  return w;
}

/** Build an op that restores the given "before" values. */
export function restoreOp(before: Map<string, InkObject | null>): Op {
  const put: InkObject[] = [];
  const del: string[] = [];
  for (const [id, v] of before) v ? put.push(v) : del.push(id);
  const op: Op = {};
  if (put.length) op.put = put;
  if (del.length) op.del = del;
  return op;
}

export function isEmptyOp(op: Op): boolean {
  return !op.put?.length && !op.del?.length;
}

// ---------------------------------------------------------------- validation

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= LIMITS.maxCoord;
const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

/** Returns a clean copy of a valid object (unknown fields dropped) or null. */
export function sanitizeObject(o: unknown): InkObject | null {
  if (!o || typeof o !== 'object') return null;
  const r = o as Record<string, unknown>;
  if (!isStr(r.id, LIMITS.maxIdLen) || !isStr(r.author, LIMITS.maxIdLen) || !isNum(r.z) || !isStr(r.color, LIMITS.maxColorLen)) return null;
  const base = { id: r.id, author: r.author, z: r.z, color: r.color };
  switch (r.type) {
    case 'stroke': {
      const p = r.points;
      if (!isNum(r.width) || r.width <= 0 || !Array.isArray(p) || p.length < 2 || p.length % 2 || p.length > LIMITS.maxPoints || !p.every(isNum)) return null;
      return { ...base, type: 'stroke', width: r.width, points: p.slice() };
    }
    case 'line': case 'rect': case 'ellipse':
      if (!isNum(r.width) || r.width <= 0 || !isNum(r.x1) || !isNum(r.y1) || !isNum(r.x2) || !isNum(r.y2)) return null;
      return { ...base, type: r.type, width: r.width, x1: r.x1, y1: r.y1, x2: r.x2, y2: r.y2 };
    case 'text':
      if (!isNum(r.x) || !isNum(r.y) || !isNum(r.size) || r.size <= 0 || !isStr(r.text, LIMITS.maxText)) return null;
      return { ...base, type: 'text', x: r.x, y: r.y, size: r.size, text: r.text };
  }
  return null;
}

/** Validates an op; returns a clean copy or null. */
export function sanitizeOp(op: unknown): Op | null {
  if (!op || typeof op !== 'object') return null;
  const r = op as Record<string, unknown>;
  const out: Op = {};
  if (r.put !== undefined) {
    if (!Array.isArray(r.put) || r.put.length > LIMITS.maxObjectsPerOp) return null;
    const put: InkObject[] = [];
    for (const o of r.put) { const s = sanitizeObject(o); if (!s) return null; put.push(s); }
    out.put = put;
  }
  if (r.del !== undefined) {
    if (!Array.isArray(r.del) || r.del.length > LIMITS.maxObjectsPerOp || !r.del.every((id) => isStr(id, LIMITS.maxIdLen))) return null;
    out.del = r.del.slice() as string[];
  }
  return out;
}

export function sanitizeDocument(d: unknown): InkDocument | null {
  if (!d || typeof d !== 'object') return null;
  const r = d as Record<string, unknown>;
  if (!Array.isArray(r.objects)) return null;
  const objects: InkObject[] = [];
  for (const o of r.objects) { const s = sanitizeObject(o); if (s) objects.push(s); }
  return { version: 1, width: isNum(r.width) ? r.width : 1600, height: isNum(r.height) ? r.height : 1000, objects };
}

// ---------------------------------------------------------------- geometry

export interface BBox { x: number; y: number; w: number; h: number }

export function translateObject(o: InkObject, dx: number, dy: number): InkObject {
  switch (o.type) {
    case 'stroke': return { ...o, points: o.points.map((v, i) => round(v + (i % 2 ? dy : dx))) };
    case 'text': return { ...o, x: round(o.x + dx), y: round(o.y + dy) };
    default: return { ...o, x1: round(o.x1 + dx), y1: round(o.y1 + dy), x2: round(o.x2 + dx), y2: round(o.y2 + dy) };
  }
}

export const round = (v: number) => Math.round(v * 10) / 10;

let idCounter = 0;
export function newId(prefix = ''): string {
  idCounter = (idCounter + 1) % 1e6;
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + idCounter.toString(36);
}
