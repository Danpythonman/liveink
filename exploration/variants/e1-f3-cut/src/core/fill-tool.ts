/**
 * Paint-bucket decision rules (DOM-free, shared by <ink-canvas> and the tests):
 *
 *   1. Topmost fill-layer object under the tap (a fill object, or a filled rect/ellipse interior)
 *      → recolor it. Fast path: if no ink newer than it overlaps its bounds, recolor without any
 *      geometry. Otherwise the region is computed; if newer ink split the old fill (region area
 *      < 90 % of the old area) a new fill is created on top instead.
 *   2. Unfilled rect/ellipse whose interior holds no other ink (the free region has no holes and
 *      its area equals the shape's interior area within 1 %) → set the shape's `fill` property.
 *   3. Otherwise → a new fill object with the computed rings.
 */
import { bounds, hitFill, hitTest } from './geometry.js';
import { inShapeInterior, ringsArea, ringsBounds, shapeInnerArea, type FillResult } from './fill.js';
import type { InkModel } from './model.js';
import type { InkObject, Rect, ShapeObject } from './types.js';

export const isFillLayer = (o: InkObject) => o.type === 'fill' || ((o.type === 'rect' || o.type === 'ellipse') && !!o.fill);

/** Topmost object of the fill layer under (x,y): a fill object, or (if `shapes`) a filled rect/ellipse interior. */
export function topFillAt(list: readonly InkObject[], x: number, y: number, shapes = true): InkObject | null {
  for (let i = list.length - 1; i >= 0; i--) {
    const o = list[i]!;
    if (o.type === 'fill') {
      if (hitFill(o, x, y)) return o;
    } else if (shapes && isFillLayer(o) && inShapeInterior(o as ShapeObject, x, y)) return o;
  }
  return null;
}

const meet = (a: Rect, b: Rect) => a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;
const isBoundary = (o: InkObject) => o.type !== 'fill' && o.type !== 'text';

/** Could ink drawn (or moved) after `target` have split it? Conservative bounding-box test. */
export function mightSubdivide(list: readonly InkObject[], target: InkObject): boolean {
  if (target.type === 'fill') {
    const fb = ringsBounds(target.rings);
    return list.some((o) => o.z > target.z && isBoundary(o) && meet(bounds(o), fb));
  }
  const sh = target as ShapeObject;
  const inner = { x: Math.min(sh.x1, sh.x2) + sh.width / 2, y: Math.min(sh.y1, sh.y2) + sh.width / 2, w: Math.abs(sh.x2 - sh.x1) - sh.width, h: Math.abs(sh.y2 - sh.y1) - sh.width };
  return list.some((o) => o.id !== sh.id && isBoundary(o) && meet(bounds(o), inner));
}

const fillColor = (o: InkObject) => (o.type === 'fill' ? o.color : (o as ShapeObject).fill);

export type FillPlan = { kind: 'recolor'; target: InkObject; same: boolean } | { kind: 'geometry'; target: InkObject | null } | { kind: 'on-ink' };

/**
 * Step 1: decide whether the tap can be answered without geometry. A tap on visible ink is
 * never a fill (fills are tucked under the ink, so they must not be recolored through it).
 */
export function planFill(list: readonly InkObject[], x: number, y: number, color: string): FillPlan {
  for (let i = list.length - 1; i >= 0; i--) if (isBoundary(list[i]!) && hitTest(list[i]!, x, y, 0, 'outline')) return { kind: 'on-ink' };
  const target = topFillAt(list, x, y, true);
  if (target && !mightSubdivide(list, target)) return { kind: 'recolor', target, same: fillColor(target) === color };
  return { kind: 'geometry', target };
}

export type FillDecision =
  | { kind: 'recolor'; target: InkObject; same: boolean }
  | { kind: 'shape'; target: ShapeObject }
  | { kind: 'new'; rings: number[][] }
  | { kind: 'on-ink' }
  | { kind: 'too-small' };

/** Step 2: decide from the computed region. `target` is the plan's target (re-read from the model). */
export function decideFill(list: readonly InkObject[], target: InkObject | null, r: FillResult, x: number, y: number, color: string): FillDecision {
  if (r.onInk) return { kind: 'on-ink' };
  if (target) {
    const old = target.type === 'fill' ? ringsArea(target.rings) : shapeInnerArea(target as ShapeObject);
    const now = target.type === 'fill' ? r.area : r.rawArea;
    if (now >= 0.9 * old) return { kind: 'recolor', target, same: fillColor(target) === color };
  } else if (r.holes === 0) {
    for (let i = list.length - 1; i >= 0; i--) {
      const o = list[i]!;
      if ((o.type !== 'rect' && o.type !== 'ellipse') || o.fill || !inShapeInterior(o, x, y)) continue;
      const inner = shapeInnerArea(o);
      if (inner > 0 && Math.abs(r.rawArea - inner) <= 0.01 * inner + 2) return { kind: 'shape', target: o };
    }
  }
  if (!r.rings.length) return { kind: 'too-small' };
  return { kind: 'new', rings: r.rings };
}

/** Apply a decision as one undo step. Returns the id of the affected object, or null. */
export function applyFill(model: InkModel, d: FillDecision | FillPlan, color: string): string | null {
  switch (d.kind) {
    case 'recolor':
      if (!d.same) {
        if (d.target.type === 'fill') model.update({ [d.target.id]: { color } as Partial<InkObject> });
        else model.update({ [d.target.id]: { fill: color } as Partial<InkObject> });
      }
      return d.target.id;
    case 'shape':
      model.update({ [d.target.id]: { fill: color } as Partial<InkObject> });
      return d.target.id;
    case 'new':
      return model.add({ type: 'fill', color, rings: d.rings }).id;
    default:
      return null;
  }
}

/** Synchronous convenience (tests, main-thread hosts): a full paint-bucket tap. */
export function fillTap(model: InkModel, compute: (x: number, y: number) => FillResult, x: number, y: number, color: string): { decision: FillDecision | FillPlan; id: string | null; result: FillResult | null } {
  const list = model.list();
  const plan = planFill(list, x, y, color);
  if (plan.kind === 'on-ink') return { decision: plan, id: null, result: null };
  if (plan.kind === 'recolor') return { decision: plan, id: applyFill(model, plan, color), result: null };
  const r = compute(x, y);
  const target = plan.target ? (model.get(plan.target.id) ?? null) : null;
  const d = decideFill(model.list(), target, r, x, y, color);
  return { decision: d, id: applyFill(model, d, color), result: r };
}
