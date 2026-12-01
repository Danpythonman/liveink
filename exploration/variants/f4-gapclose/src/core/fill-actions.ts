/**
 * Fill-tool decisions on top of the model (DOM-free; used by the component and the tests).
 *
 * A tap at (x, y) with the fill tool does, in order:
 *  1. Recolor the topmost existing fill under the point: a fill object, or a rect/ellipse whose
 *     own `fill` covers the point. Exception: when boundary ink newer than that fill object has
 *     been drawn over it (the area was subdivided after filling), a new fill is computed instead.
 *  2. Inside an unfilled rect/ellipse whose interior contains no other boundary ink: set that
 *     shape's `fill` (the innermost such shape), so the fill moves with the shape.
 *  3. Otherwise compute a new fill object with the FillEngine.
 * Every outcome that changes the document is exactly one undo step.
 */
import type { InkModel } from './model.js';
import { bounds, hitFill, inShapeInterior } from './geometry.js';
import { inkCapsules, isBoundaryInk, type FillResult } from './fill.js';
import type { FillObject, InkObject, ShapeObject } from './types.js';

export type FillPlan =
  | { kind: 'recolor-fill'; id: string }
  | { kind: 'recolor-shape'; id: string }
  | { kind: 'shape-fill'; id: string }
  | { kind: 'compute' };

const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
  a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;

/** Sample points along an object's ink (capsule centre lines, every ≤ 2 units). */
function inkSamples(o: InkObject): number[] {
  const caps = inkCapsules(o);
  const out: number[] = [];
  for (let i = 0; i < caps.length; i += 5) {
    const ax = caps[i]!, ay = caps[i + 1]!, bx = caps[i + 2]!, by = caps[i + 3]!;
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 2));
    for (let k = 0; k <= n; k++) out.push(ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n);
  }
  return out;
}

/** Has boundary ink been drawn over `fill` after it was created? */
function inkDrawnOver(list: readonly InkObject[], fillIndex: number, fill: FillObject): boolean {
  const fb = bounds(fill);
  for (let i = fillIndex + 1; i < list.length; i++) {
    const o = list[i]!;
    if (!isBoundaryInk(o) || !overlaps(bounds(o), fb)) continue;
    const s = inkSamples(o);
    for (let k = 0; k < s.length; k += 2) if (hitFill(fill, s[k]!, s[k + 1]!)) return true;
  }
  return false;
}

/** Does any other boundary ink lie (partly) inside the shape's interior? */
export function shapeInteriorHasInk(list: readonly InkObject[], shape: ShapeObject): boolean {
  const sb = bounds(shape);
  for (const o of list) {
    if (o.id === shape.id || !isBoundaryInk(o) || !overlaps(bounds(o), sb)) continue;
    const s = inkSamples(o);
    for (let k = 0; k < s.length; k += 2) if (inShapeInterior(shape, s[k]!, s[k + 1]!)) return true;
  }
  return false;
}

const isFillable = (o: InkObject): o is ShapeObject => o.type === 'rect' || o.type === 'ellipse';
const shapeArea = (o: ShapeObject) => Math.abs((o.x2 - o.x1) * (o.y2 - o.y1));

/** Decide what a fill tap at (x, y) does. `list` is the document in paint order. */
export function planFill(list: readonly InkObject[], x: number, y: number): FillPlan {
  // 1. topmost fill under the point
  for (let i = list.length - 1; i >= 0; i--) {
    const o = list[i]!;
    if (o.type === 'fill') {
      if (!hitFill(o, x, y)) continue;
      if (inkDrawnOver(list, i, o)) break; // subdivided since: make a new fill
      return { kind: 'recolor-fill', id: o.id };
    }
    if (isFillable(o) && o.fill && inShapeInterior(o, x, y)) return { kind: 'recolor-shape', id: o.id };
  }
  // 2. innermost unfilled rect/ellipse around the point, if its interior is empty
  let best: ShapeObject | null = null;
  for (const o of list) if (isFillable(o) && !o.fill && inShapeInterior(o, x, y) && (!best || shapeArea(o) < shapeArea(best))) best = o;
  if (best && !shapeInteriorHasInk(list, best)) return { kind: 'shape-fill', id: best.id };
  return { kind: 'compute' };
}

export type FillOutcome =
  | { kind: 'recolor-fill' | 'recolor-shape' | 'shape-fill'; id: string; changed: boolean }
  | { kind: 'created'; id: string; changed: true }
  | { kind: 'none'; reason: string; changed: false };

/** Apply a non-compute plan (recolor / shape fill). One undo step if anything changes. */
export function applyFillPlan(model: InkModel, plan: Exclude<FillPlan, { kind: 'compute' }>, color: string): FillOutcome {
  const o = model.get(plan.id);
  if (!o) return { kind: 'none', reason: 'object vanished', changed: false };
  if (plan.kind === 'recolor-fill') {
    if (o.color === color) return { kind: plan.kind, id: plan.id, changed: false };
    model.update({ [plan.id]: { color } });
    return { kind: plan.kind, id: plan.id, changed: true };
  }
  if (!isFillable(o)) return { kind: 'none', reason: 'not a shape', changed: false };
  if (o.fill === color) return { kind: plan.kind, id: plan.id, changed: false };
  model.update({ [plan.id]: { fill: color } as Partial<InkObject> });
  return { kind: plan.kind, id: plan.id, changed: true };
}

/** Add a computed fill as a new object (one undo step). */
export function addFillObject(model: InkModel, result: FillResult, color: string): FillOutcome {
  if (result.status !== 'ok' || !result.rings.length) {
    return { kind: 'none', reason: result.status === 'on-ink' ? 'on-ink' : result.status === 'outside' ? 'outside' : 'empty', changed: false };
  }
  const o = model.add({ type: 'fill', color, rings: result.rings });
  return { kind: 'created', id: o.id, changed: true };
}
