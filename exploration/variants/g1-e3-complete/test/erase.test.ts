import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { planErase, cutRings, sweptPolygon, ellipsePolygon, ERASE_SCALE } from '../src/core/erase.js';
import { FillEngine, flattenStroke, pointInRings, ringsArea, type FillTarget } from '../src/core/fill.js';
import { fillTap, planFill } from '../src/core/fill-tool.js';
import { InkModel, sanitizeObject } from '../src/core/model.js';
import { bounds, distToSegment, hitTest, hitTestSegment, inLasso, translatePatch } from '../src/core/geometry.js';
import { documentToSVG } from '../src/core/render.js';
import type { FillObject, InkObject, InkShapeObject, ShapeObject, StrokeObject } from '../src/core/types.js';
import { createInkServer, type InkServer } from '../src/server/server.js';
import { MemoryStorage } from '../src/server/storage.js';
import { makeClient, snapshot, waitFor, type TestClient } from './helpers.js';

const W = 1600, H = 1000;

/** Distance from (x,y) to a flat polyline. */
function distPoly(p: readonly number[], x: number, y: number): number {
  if (p.length === 2) return Math.hypot(p[0]! - x, p[1]! - y);
  let d = Infinity;
  for (let i = 0; i + 3 < p.length; i += 2) d = Math.min(d, distToSegment(x, y, p[i]!, p[i + 1]!, p[i + 2]!, p[i + 3]!));
  return d;
}

function wavy(x0: number, y: number, len: number, step = 8): number[] {
  const pts: number[] = [];
  for (let x = x0; x <= x0 + len; x += step) pts.push(x, y + 12 * Math.sin((x - x0) / 40));
  return pts;
}

function circleStroke(cx: number, cy: number, r: number): number[] {
  const pts: number[] = [];
  const n = Math.ceil((Math.PI * 2 * r) / 6) + 3;
  for (let i = 0; i <= n; i++) {
    const a = -Math.PI / 2 + (i / (n - 3)) * Math.PI * 2;
    pts.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
  }
  return pts;
}

function apply(m: InkModel, path: number[], r: number) {
  const plan = planErase(m.list(), path, r);
  m.commitEdits(plan);
  return plan;
}

const shapes = (m: InkModel | readonly InkObject[]) => (m instanceof InkModel ? m.list() : m).filter((o): o is InkShapeObject => o.type === 'inkshape');
const inAny = (ps: readonly InkShapeObject[], x: number, y: number) => ps.some((p) => pointInRings(p.rings, x, y));
const areaOf = (ps: readonly InkShapeObject[]) => ps.reduce((a, p) => a + ringsArea(p.rings), 0);

/**
 * Compare the pieces with the ideal result, sampled on a fine grid around the stroke: ink =
 * within w/2 of the exactly rendered centre-line AND at least r from the eraser path. Returns the
 * largest distance from the ideal boundary of any misclassified sample (0 if none).
 */
function maxBoundaryError(points: readonly number[], w: number, path: readonly number[], r: number, pieces: readonly InkShapeObject[], step = 0.17): number {
  const fine = points.length <= 4 ? points.slice() : flattenStroke(points, 0.002, 512);
  const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (let i = 0; i < fine.length; i += 2) {
    b.x0 = Math.min(b.x0, fine[i]!);
    b.x1 = Math.max(b.x1, fine[i]!);
    b.y0 = Math.min(b.y0, fine[i + 1]!);
    b.y1 = Math.max(b.y1, fine[i + 1]!);
  }
  let worst = 0;
  for (let x = b.x0 - w; x <= b.x1 + w; x += step)
    for (let y = b.y0 - w; y <= b.y1 + w; y += step) {
      const dc = distPoly(fine, x, y) - w / 2; // < 0: inside the ink
      if (dc > 1) continue;
      const dp = distPoly(path, x, y) - r; // < 0: inside the swept area
      const ideal = dc <= 0 && dp >= 0;
      if (ideal === inAny(pieces, x, y)) continue;
      // Misclassified: how far is it from the ideal boundary?
      const e = ideal ? Math.min(-dc, dp) : Math.min(dc > 0 ? dc : Infinity, dp < 0 ? -dp : Infinity);
      worst = Math.max(worst, e);
    }
  return worst;
}

test('a cut stroke becomes inkshape pieces = its exact rendered ink minus the swept area', () => {
  const m = new InkModel({ author: 'a' });
  const s = m.add({ type: 'stroke', color: '#123', width: 6, points: wavy(100, 300, 400) }) as StrokeObject;
  // A vertical swipe through the middle of the stroke.
  const path = [300, 200, 300, 260, 300, 330, 300, 400];
  const r = 10;
  const plan = apply(m, path, r);
  assert.deepEqual(plan.remove, [s.id]);
  assert.equal(m.list().filter((o) => o.type === 'stroke').length, 0, 'the touched stroke is gone');
  const pieces = shapes(m);
  assert.equal(pieces.length, 2, 'two disconnected pieces → two objects');
  for (const p of pieces) {
    assert.equal(p.color, '#123');
    assert.equal(p.width, 6, 'source width kept');
    assert.equal(p.z, s.z, 'pieces keep the paint order of the original');
    assert.equal(p.author, 'a');
    assert.notEqual(p.id, s.id);
  }
  // The committed geometry is the preview's geometry: rendered ink − (path ⊕ disc r), everywhere.
  const err = maxBoundaryError(s.points, 6, path, r, pieces);
  assert.ok(err <= 0.25, `boundary error ${err.toFixed(3)} ≤ 0.25 units`);
  // An eraser stroke that misses changes nothing; one that only grazes (< 0.02 deep) neither.
  const p2 = planErase(m.list(), [900, 900, 950, 950], 10);
  assert.equal(p2.remove.length + p2.add.length + p2.update.size, 0);
  const line: InkObject[] = [{ id: 'l', type: 'stroke', author: 'a', color: '#000', z: 1, width: 4, points: [100, 100, 300, 100] }];
  assert.equal(planErase(line, [200, 115.01, 250, 115.01], 13).remove.length, 0, 'graze');
  assert.deepEqual(planErase(line, [200, 114.5, 250, 114.5], 13).remove, ['l'], 'a 0.5-unit nick cuts');
});

test('cut ends follow the eraser circle, not round caps', () => {
  // Thick horizontal stroke, vertical eraser swipe through x = 300.
  const w = 20, r = 10;
  const pts: number[] = [];
  for (let x = 100; x <= 500; x += 8) pts.push(x, 300);
  const list: InkObject[] = [{ id: 's', type: 'stroke', author: 'a', color: '#000', z: 1, width: w, points: pts }];
  const path = [300, 100, 300, 500];
  const plan = planErase(list, path, r);
  const pieces = shapes(plan.add);
  assert.equal(pieces.length, 2);
  // E1 removed the centre-line within r + w/2 = 20 and re-capped: the ink then ended at x = 290
  // only on the centre-line and was rounded off at the edges. Now the cut edge is the straight
  // edge of the swept area at x = 290 / 310 over the full width.
  for (const y of [291, 295, 300, 305, 309]) {
    assert.ok(inAny(pieces, 289.6, y), `ink just left of the cut at y=${y}`);
    assert.ok(!inAny(pieces, 290.4, y), `no ink inside the swept area at y=${y}`);
    assert.ok(inAny(pieces, 310.4, y) && !inAny(pieces, 309.6, y), `right cut edge at y=${y}`);
  }
  // Every ring vertex near the cut lies on the swept boundary (|x − 300| = r) or the stroke edge.
  for (const p of pieces)
    for (const ring of p.rings)
      for (let i = 0; i < ring.length; i += 2) {
        const x = ring[i]!, y = ring[i + 1]!;
        if (Math.abs(x - 300) > 15) continue;
        const onCut = Math.abs(Math.abs(x - 300) - r) < 0.15;
        const onEdge = Math.abs(Math.abs(y - 300) - w / 2) < 0.15;
        assert.ok(onCut || onEdge, `vertex (${x}, ${y}) on the cut or the stroke edge`);
      }
  // A round eraser dab in the middle of a thick stroke: the bite is the dab's circle.
  const dab = shapes(planErase(list, [400, 300], 6).add);
  assert.equal(dab.length, 1, 'a hole, not a split');
  assert.equal(dab[0]!.rings.length, 2, 'outer ring + the dab hole');
  assert.ok(!inAny(dab, 400, 300) && !inAny(dab, 405.5, 300) && inAny(dab, 406.5, 300));
  assert.ok(Math.abs(ringsArea(dab[0]!.rings) - (400 * w + Math.PI * 100 - Math.PI * 36)) < 2, 'area = stroke − dab');
  // Dots: a dab that covers a dot removes it; a dab that overlaps it leaves a crescent.
  const dot: InkObject[] = [{ id: 'd', type: 'stroke', author: 'a', color: '#000', z: 1, width: 6, points: [50, 50] }];
  const gone = planErase(dot, [50, 50], 5);
  assert.deepEqual(gone.remove, ['d']);
  assert.equal(gone.add.length, 0);
  const cres = planErase(dot, [56, 50], 5);
  assert.deepEqual(cres.remove, ['d']);
  const c = shapes(cres.add);
  assert.equal(c.length, 1);
  assert.ok(inAny(c, 47.5, 50) && !inAny(c, 52, 50), 'crescent');
  assert.equal(planErase(dot, [70, 50], 5).remove.length, 0, 'miss');
});

test('a nick into the edge of a thick stroke leaves a partial bite (area check)', () => {
  const m = new InkModel({ author: 'a' });
  const s = m.add({ type: 'stroke', color: '#000', width: 20, points: [100, 300, 200, 300, 300, 300, 400, 300, 500, 300] }) as StrokeObject;
  const full = 400 * 20 + Math.PI * 100;
  // Eraser (r = 5) runs along y = 312 from x = 250 to 350: it reaches 3 units into the stroke.
  apply(m, [250, 312, 300, 312, 350, 312], 5);
  assert.equal(m.has(s.id), false);
  const ps = shapes(m);
  assert.equal(ps.length, 1, 'still one connected piece');
  const removed = full - areaOf(ps);
  // Bite = 100 × 3 band + two halves of the circular segment (r 5, depth 3) at the path's ends.
  const seg = 25 * Math.acos(2 / 5) - 2 * Math.sqrt(25 - 4);
  assert.ok(Math.abs(removed - (300 + seg)) < 3, `removed ${removed.toFixed(1)} ≈ ${(300 + seg).toFixed(1)}`);
  assert.ok(inAny(ps, 300, 300) && inAny(ps, 300, 306.5) && !inAny(ps, 300, 307.5), 'bite is 3 units deep');
  assert.ok(inAny(ps, 300, 291), 'far edge untouched');
  // E1 removed everything within r + w/2 of the path: the full width over ≥ 100 units (≥ 2000).
  assert.ok(removed < 0.25 * 100 * 20);
});

test('one erase gesture = one undo step; undo restores the originals exactly, redo re-applies', () => {
  const m = new InkModel({ author: 'a' });
  m.add({ type: 'stroke', color: '#000', width: 4, points: wavy(100, 100, 500) });
  m.add({ type: 'stroke', color: '#e00', width: 8, points: wavy(100, 140, 500) });
  m.add({ type: 'rect', color: '#00e', width: 4, x1: 150, y1: 60, x2: 400, y2: 200, fill: '#ff0' } as ShapeObject);
  m.add({ type: 'fill', color: '#0f0', rings: [[50, 50, 700, 50, 700, 300, 50, 300]] });
  m.add({ type: 'text', color: '#000', x: 320, y: 90, text: 'hello', fontSize: 20 });
  const before = snapshot(m);
  const n0 = m.size;
  const plan = apply(m, [330, 20, 330, 120, 340, 260], 12);
  assert.ok(plan.remove.length >= 4, 'two strokes, the rect and the text removed');
  assert.ok(plan.update.size === 1, 'the fill updated in place');
  assert.notEqual(snapshot(m), before);
  assert.ok(m.size > n0);
  assert.equal(m.undo(), true);
  assert.equal(snapshot(m), before, 'undo restores the exact previous document');
  assert.equal(m.canUndo(), true, 'the adds before are still undoable');
  m.redo();
  assert.notEqual(snapshot(m), before);
  const after1 = snapshot(m);
  m.undo();
  m.redo();
  assert.equal(snapshot(m), after1, 'redo is deterministic');
});

test('a fill gets a hole cut where the eraser touched it; erasing it all removes the fill', () => {
  const m = new InkModel({ author: 'a' });
  const f = m.add({ type: 'fill', color: '#f80', rings: [[100, 100, 500, 100, 500, 400, 100, 400]] }) as FillObject;
  const a0 = ringsArea(f.rings);
  apply(m, [300, 250], 30); // a dab in the middle
  const g = m.get(f.id) as FillObject;
  assert.ok(g, 'same object (updated in place)');
  assert.equal(g.color, '#f80');
  assert.equal(g.rings.length, 2, 'outer ring + hole');
  assert.ok(!pointInRings(g.rings, 300, 250), 'the centre is erased');
  assert.ok(!pointInRings(g.rings, 300 + 29, 250));
  assert.ok(pointInRings(g.rings, 300 + 31, 250), 'just outside the eraser is still filled');
  assert.ok(Math.abs(a0 - ringsArea(g.rings) - Math.PI * 900) < 15, 'area removed ≈ eraser disc');
  // A swipe right across the fill splits it into two parts (still one object).
  apply(m, [300, 50, 300, 450], 20);
  const h = m.get(f.id) as FillObject;
  assert.ok(pointInRings(h.rings, 150, 250) && pointInRings(h.rings, 450, 250));
  assert.ok(!pointInRings(h.rings, 300, 150));
  // Scrub everything: the fill object is removed.
  const scrub: number[] = [];
  for (let y = 80; y <= 420; y += 30) scrub.push(y % 60 ? 80 : 520, y, y % 60 ? 520 : 80, y);
  apply(m, scrub, 25);
  assert.equal(m.has(f.id), false);
});

test('erasing a gap through a closed loop makes the bucket leak (erased ink is gone for the fill engine)', () => {
  const m = new InkModel({ author: 'a' });
  m.add({ type: 'stroke', color: '#000', width: 4, points: circleStroke(400, 400, 120) });
  const engine = () => {
    const e = new FillEngine();
    e.setAll(m.list());
    return (x: number, y: number, t: FillTarget | null = null) => e.compute(x, y, W, H, t);
  };
  const r1 = engine()(400, 400);
  assert.equal(r1.touchedEdge, false, 'closed loop: enclosed');
  // Erase a gap through the outline at the right side (x = 520).
  apply(m, [520, 380, 520, 420], 6);
  assert.equal(m.list().filter((o) => o.type === 'stroke').length, 0);
  assert.equal(shapes(m).length, 1, 'the loop (overlapping ends) cut once = one open C-shaped inkshape');
  const r2 = engine()(400, 400);
  assert.equal(r2.touchedEdge, true, 'leaks through the erased gap');
  // Through the component API (fillTap): a new fill that covers the background.
  const t = fillTap(m, engine(), 400, 400, '#0af');
  assert.equal(t.decision.kind, 'new');
  assert.ok(t.result?.touchedEdge);
});

test('an inkshape is a bucket wall: a nicked loop stays closed; tap on an inkshape is "on ink"', () => {
  const m = new InkModel({ author: 'a' });
  m.add({ type: 'stroke', color: '#000', width: 12, points: circleStroke(400, 400, 120) });
  // Nick the outer edge only (r 5 path 4 units outside the ink's outer edge − 3 units deep).
  apply(m, [400 + 126 + 2, 380, 400 + 126 + 2, 420], 5);
  const ps = shapes(m);
  assert.equal(ps.length, 1);
  assert.equal(m.list().filter((o) => o.type === 'stroke').length, 0);
  const e = new FillEngine();
  e.setAll(m.list());
  const r = e.compute(400, 400, W, H);
  assert.equal(r.touchedEdge, false, 'still enclosed: the inkshape is a wall');
  assert.ok(r.area > Math.PI * 110 * 110 && r.area < Math.PI * 124 * 124, 'fills the disc, tucked under the ink, not past it');
  assert.ok(!pointInRings(r.rings, 400 + 125, 400), 'the fill does not reach the outer edge of the ink');
  // Tapping on the inkshape's ink is a tap on ink.
  assert.equal(planFill(m.list(), 400, 400, '#f00').kind, 'geometry', 'inside the loop: a normal fill tap');
  assert.equal(planFill(m.list(), 400, 400 - 120, '#f00').kind, 'recolor-ink');
  // Erasing a gap all the way through the (inkshape) loop makes it leak.
  apply(m, [400, 260, 400, 300], 8);
  assert.equal(shapes(m).length, 1, 'one C-shaped piece');
  e.setAll(m.list());
  assert.equal(e.compute(400, 400, W, H).touchedEdge, true, 'leaks through the gap cut into the inkshape');
});

test('shapes: a cut rect/ellipse/line becomes inkshape pieces; a filled shape also yields a fill object', () => {
  const m = new InkModel({ author: 'a' });
  const rect = m.add({ type: 'rect', color: '#00e', width: 4, x1: 100, y1: 100, x2: 300, y2: 250, fill: '#ff0' } as ShapeObject) as ShapeObject;
  const ell = m.add({ type: 'ellipse', color: '#e00', width: 6, x1: 400, y1: 100, x2: 700, y2: 300 } as ShapeObject) as ShapeObject;
  const ln = m.add({ type: 'line', color: '#0a0', width: 4, x1: 100, y1: 500, x2: 700, y2: 500 } as ShapeObject) as ShapeObject;
  // One stroke of the eraser through the rect's top edge, the ellipse's left edge, and the line.
  apply(m, [200, 80, 200, 120], 8);
  apply(m, [390, 200, 410, 200], 8);
  apply(m, [400, 480, 400, 520], 8);
  assert.equal(m.has(rect.id) || m.has(ell.id) || m.has(ln.id), false, 'the shapes were replaced');
  const fills = m.list().filter((o): o is FillObject => o.type === 'fill');
  const byColor = (c: string) => shapes(m).filter((s) => s.color === c);
  assert.equal(byColor('#00e').length, 1, 'rect outline cut once → one piece');
  assert.equal(byColor('#e00').length, 1, 'ellipse outline cut once → one piece');
  assert.equal(byColor('#0a0').length, 2, 'line cut in the middle → two pieces');
  // The rect piece keeps its rounded outer corners and sharp inner corners (lineJoin round).
  const rp = byColor('#00e');
  assert.ok(inAny(rp, 99, 99), 'outer corner: inside the round join');
  assert.ok(!inAny(rp, 98.2, 98.2), 'outer corner is rounded (radius w/2 around the vertex)');
  assert.ok(inAny(rp, 101.8, 101.8) && !inAny(rp, 102.3, 102.3), 'inner corner is sharp at (102, 102)');
  assert.ok(!inAny(rp, 200, 100) && inAny(rp, 300, 175) && inAny(rp, 100, 175), 'cut at the top, sides intact');
  // The ellipse piece covers its outline away from the cut and not the interior.
  assert.ok(inAny(byColor('#e00'), 700, 200) && inAny(byColor('#e00'), 550, 100) && !inAny(byColor('#e00'), 550, 200) && !inAny(byColor('#e00'), 400, 200));
  // Line pieces: cut ends straight (the eraser circle), far ends round.
  const lp = byColor('#0a0');
  assert.ok(inAny(lp, 391.8, 501.8) && !inAny(lp, 392.2, 500) && inAny(lp, 408.2, 498.2));
  assert.ok(inAny(lp, 98.5, 500) && !inAny(lp, 98.5, 501.9), 'round cap at the far end');
  // The filled rect's interior is now a fill object (same colour and z) with the swept area cut out.
  assert.equal(fills.length, 1);
  assert.equal(fills[0]!.color, '#ff0');
  assert.equal(fills[0]!.z, rect.z);
  assert.ok(pointInRings(fills[0]!.rings, 200, 175));
  assert.ok(!pointInRings(fills[0]!.rings, 200, 104), 'interior near the eraser is cut');

  // Erasing only the interior of a filled shape keeps the shape (outline) and moves the paint
  // into a fill object; an unfilled shape's interior is empty space (nothing to erase).
  const r2 = m.add({ type: 'rect', color: '#000', width: 4, x1: 900, y1: 100, x2: 1300, y2: 400, fill: '#0ff' } as ShapeObject) as ShapeObject;
  const r3 = m.add({ type: 'ellipse', color: '#000', width: 4, x1: 900, y1: 500, x2: 1300, y2: 800 } as ShapeObject) as ShapeObject;
  const p = apply(m, [1100, 250], 20);
  assert.ok(m.has(r2.id));
  assert.equal((m.get(r2.id) as ShapeObject).fill, undefined, 'fill property cleared');
  assert.equal(p.add.length, 1);
  const f2 = m.get(p.add[0]!.id) as FillObject;
  assert.equal(f2.color, '#0ff');
  assert.ok(!pointInRings(f2.rings, 1100, 250) && pointInRings(f2.rings, 950, 150));
  const p3 = planErase(m.list(), [1100, 650], 20);
  assert.equal(p3.remove.length + p3.add.length + p3.update.size, 0, 'unfilled interior: no change');
  assert.ok(m.has(r3.id));
});

test('text is deleted whole when the eraser touches its box', () => {
  const m = new InkModel({ author: 'a' });
  const t = m.add({ type: 'text', color: '#000', x: 100, y: 100, text: 'Hello', fontSize: 30 });
  assert.equal(planErase(m.list(), [100, 200, 300, 200], 10).remove.length, 0, 'near miss');
  const p = apply(m, [110, 145, 110, 230], 10);
  assert.deepEqual(p.remove, [t.id]);
  assert.equal(m.size, 0);
});

test('the eraser never affects the page background; background set/undo/JSON/SVG', () => {
  const m = new InkModel({ author: 'a' });
  assert.equal(m.background, '#ffffff');
  assert.equal(m.toJSON(W, H).background, '#ffffff');
  m.setBackground('#fdf6e3');
  assert.equal(m.background, '#fdf6e3');
  m.add({ type: 'stroke', color: '#000', width: 4, points: wavy(100, 100, 300) });
  apply(m, [0, 0, 1600, 1000, 0, 1000, 1600, 0, 800, 100], 200);
  assert.equal(m.background, '#fdf6e3', 'erasing everything leaves the background');
  m.undo(); // undo the erase
  m.undo(); // undo the stroke
  assert.equal(m.background, '#fdf6e3');
  m.undo(); // undo the background change
  assert.equal(m.background, '#ffffff');
  assert.equal(m.backgroundRaw, null);
  m.redo();
  assert.equal(m.background, '#fdf6e3');
  // Clear({ keepBackground }) keeps the background (SPEC §18 option).
  m.add({ type: 'stroke', color: '#000', width: 4, points: [1, 1, 5, 5] });
  m.clear({ keepBackground: true });
  assert.equal(m.size, 0);
  assert.equal(m.background, '#fdf6e3');
  // JSON round trip.
  const json = m.toJSON(W, H);
  const m2 = new InkModel();
  m2.load(JSON.parse(JSON.stringify(json)));
  assert.equal(m2.background, '#fdf6e3');
  m2.load({ format: 'ink-canvas', version: 1, width: W, height: H, objects: [] });
  assert.equal(m2.background, '#ffffff', 'a file without a background resets it');
  m2.undo();
  assert.equal(m2.background, '#fdf6e3', 'load is undoable including the background');
  // SVG export paints it unless transparent.
  assert.match(documentToSVG(json, json.background), /<rect width="100%" height="100%" fill="#fdf6e3"\/>/);
  assert.doesNotMatch(documentToSVG(json, 'transparent'), /height="100%" fill=/);
  assert.throws(() => m.setBackground('x'.repeat(100)));
  // A no-op set does not create an undo step.
  const before = m.undoManager.undoStack.length;
  m.setBackground('#fdf6e3');
  assert.equal(m.undoManager.undoStack.length, before);
});

test('cut geometry helpers: swept polygon area and ring cut', () => {
  const sw = sweptPolygon([100, 100, 200, 100], 10);
  const rings = sw.map((p) => p.flatMap((v) => [v.x / ERASE_SCALE, v.y / ERASE_SCALE]));
  assert.ok(Math.abs(ringsArea(rings) - (100 * 20 + Math.PI * 100)) < 3);
  const e = ellipsePolygon({ x1: 0, y1: 0, x2: 100, y2: 100 });
  assert.ok(e.length > 60);
  assert.equal(cutRings([[0, 0, 50, 0, 50, 50, 0, 50]], sw), null, 'untouched ring');
});

test('one undo step restores the original stroke exactly (same id and fields)', () => {
  const m = new InkModel({ author: 'a' });
  const s = m.add({ type: 'stroke', color: '#e00', width: 9, points: wavy(100, 200, 300) }) as StrokeObject;
  const orig = structuredClone(m.get(s.id));
  const before = snapshot(m);
  const plan = apply(m, [250, 150, 250, 250, 260, 300], 12);
  assert.ok(plan.add.length >= 2);
  assert.equal(m.undoManager.undoStack.length, 2, 'add + erase = two steps');
  m.undo();
  assert.deepEqual(m.get(s.id), orig);
  assert.equal(snapshot(m), before);
  assert.equal(shapes(m).length, 0);
});

test('inkshape: hit-test, tap/lasso select, move, delete, object eraser', () => {
  const m = new InkModel({ author: 'a' });
  m.add({ type: 'stroke', color: '#000', width: 10, points: [100, 100, 200, 100, 300, 100] });
  apply(m, [200, 50, 200, 150], 10);
  const [left, right] = shapes(m).sort((a, b) => bounds(a).x - bounds(b).x);
  assert.ok(left && right);
  // Hit-test: on the ink (also within tolerance of its edge), not in the cut gap.
  assert.ok(hitTest(left, 150, 100, 0) && hitTest(left, 150, 104, 0));
  assert.ok(!hitTest(left, 150, 107, 0) && hitTest(left, 150, 107, 3), 'tolerance around the edge');
  assert.ok(!hitTest(left, 200, 100, 4) && !hitTest(right, 200, 100, 4), 'the gap is empty');
  assert.ok(hitTest(left, 150, 100, 0, 'area'), 'select-tool hit');
  // Bounds = the outline (cut edge at x = 190, round cap at x = 95).
  const b = bounds(left);
  assert.ok(Math.abs(b.x - 95) < 0.15 && Math.abs(b.x + b.w - 190) < 0.15 && Math.abs(b.y - 95) < 0.15 && Math.abs(b.h - 10) < 0.3);
  // Lasso: around the left piece only.
  assert.ok(inLasso(left, [80, 80, 195, 80, 195, 120, 80, 120]));
  assert.ok(!inLasso(right, [80, 80, 195, 80, 195, 120, 80, 120]));
  // Move (the select tool's patch) translates all rings.
  m.update({ [left.id]: translatePatch(left, 10, 50) });
  const moved = m.get(left.id) as InkShapeObject;
  assert.ok(hitTest(moved, 160, 150, 0) && !hitTest(moved, 150, 100, 0));
  m.undo();
  assert.deepEqual(m.get(left.id), left, 'undo of the move');
  // Object eraser: a drag segment over the piece hits it.
  assert.ok(hitTestSegment(right, 250, 80, 250, 120, 2));
  assert.ok(!hitTestSegment(right, 200, 80, 200, 120, 2));
  m.remove([right.id]);
  assert.equal(shapes(m).length, 1);
});

test('re-erasing an inkshape subtracts again: largest piece keeps its id, undo restores it', () => {
  const m = new InkModel({ author: 'a' });
  m.add({ type: 'stroke', color: '#00f', width: 16, points: [100, 300, 300, 300, 500, 300] });
  apply(m, [500, 250, 500, 350], 10); // trims the right end (cap included) → one piece
  assert.equal(shapes(m).length, 1);
  const [p0] = shapes(m);
  assert.ok(p0);
  const a0 = ringsArea(p0.rings);
  const before = snapshot(m);
  // A partial nick (does not split): updated in place.
  const nick = apply(m, [200, 312, 260, 312], 6);
  assert.equal(nick.update.size, 1);
  assert.equal(nick.add.length + nick.remove.length, 0);
  const p1 = m.get(p0.id) as InkShapeObject;
  const a1 = ringsArea(p1.rings);
  assert.ok(a0 - a1 > 60 * 2 && a0 - a1 < 60 * 4 + 60, `nick removed ${(a0 - a1).toFixed(1)}`);
  assert.ok(!pointInRings(p1.rings, 230, 307) && pointInRings(p1.rings, 230, 305));
  // A split at x = 150: the larger right part keeps the id, the left part is new.
  const split = apply(m, [150, 250, 150, 350], 5);
  assert.equal(split.update.size, 1);
  assert.equal(split.add.length, 1);
  assert.ok(pointInRings((m.get(p0.id) as InkShapeObject).rings, 400, 300));
  assert.ok(pointInRings((split.add[0] as InkShapeObject).rings, 120, 300));
  assert.equal((split.add[0] as InkShapeObject).color, '#00f');
  // Undo twice restores the state before the nick exactly.
  m.undo();
  m.undo();
  assert.equal(snapshot(m), before);
  // Scrubbing the whole thing removes it.
  const scrub: number[] = [];
  for (let x = 80; x <= 520; x += 10) scrub.push(x, x % 20 ? 280 : 320);
  apply(m, scrub, 25);
  assert.equal(shapes(m).length, 0);
});

test('inkshape JSON round trip, SVG export, sanitize', () => {
  const m = new InkModel({ author: 'a' });
  m.add({ type: 'stroke', color: '#123456', width: 8, points: wavy(100, 100, 300) });
  m.add({ type: 'rect', color: '#f00', width: 6, x1: 500, y1: 100, x2: 700, y2: 300 } as ShapeObject);
  apply(m, [250, 50, 250, 200], 8);
  apply(m, [600, 80, 600, 120], 8);
  assert.equal(shapes(m).length, 3);
  const json = JSON.parse(JSON.stringify(m.toJSON(W, H)));
  const m2 = new InkModel({ author: 'b' });
  m2.load(json);
  assert.equal(snapshot(m2), snapshot(m), 'identical after a JSON round trip');
  const s0 = json.objects.find((o: InkObject) => o.type === 'inkshape');
  assert.deepEqual(Object.keys(s0).sort(), ['author', 'color', 'id', 'rings', 'type', 'width', 'z']);
  const svg = documentToSVG(m.toJSON(W, H), '#fff');
  assert.equal((svg.match(/<path d="M[^"]+Z" fill="#123456" fill-rule="evenodd"\/>/g) ?? []).length, 2, 'stroke pieces as even-odd paths');
  assert.match(svg, /fill="#f00" fill-rule="evenodd"/);
  assert.doesNotMatch(svg, /<g class="fills">/, 'inkshapes are ink, not fills');
  // Sanitize: bad rings are rejected, short rings dropped, width clamped/defaulted.
  assert.equal(sanitizeObject({ id: 'x', type: 'inkshape', rings: [] }), null);
  assert.equal(sanitizeObject({ id: 'x', type: 'inkshape', rings: [[0, 0, 1, 'a', 2, 2]] }), null);
  const ok = sanitizeObject({ id: 'x', type: 'inkshape', rings: [[0, 0, 10, 0, 10, 10], [1, 1]] }) as InkShapeObject;
  assert.equal(ok.rings.length, 1);
  assert.equal(ok.width, 2);
});

// ------------------------------------------------------------------ sync

let srv: InkServer;
const open: TestClient[] = [];
before(async () => {
  srv = await createInkServer({ port: 0, host: '127.0.0.1', storage: new MemoryStorage(), saveDebounceMs: 20, roomIdleMs: 50, log: () => {} });
});
after(async () => {
  for (const c of open) c.close();
  await srv.close();
});
const client = (room: string, name: string) => {
  const c = makeClient(srv.port, room, name);
  open.push(c);
  return c;
};

test('two clients converge after a concurrent pixel erase + draw; per-user undo of the erase', async () => {
  const A = client('erase-conv', 'A');
  const B = client('erase-conv', 'B');
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  for (let i = 0; i < 10; i++) A.model.add({ type: 'stroke', color: '#000', width: 4, points: wavy(100, 100 + i * 30, 600) });
  A.model.add({ type: 'fill', color: '#ff0', rings: [[50, 50, 800, 50, 800, 450, 50, 450]] });
  await waitFor(() => B.model.size === 11);
  // Concurrently: A erases a vertical swath while B draws new strokes and recolours the fill.
  const fill = B.model.list().find((o) => o.type === 'fill')!;
  const plan = planErase(A.model.list(), [400, 60, 400, 440], 15);
  A.model.commitEdits(plan);
  for (let i = 0; i < 5; i++) B.model.add({ type: 'stroke', color: '#f00', width: 4, points: [380, 120 + i * 50, 420, 130 + i * 50] });
  B.model.update({ [fill.id]: { color: '#0ff' } as Partial<InkObject> });
  await waitFor(() => snapshot(A.model) === snapshot(B.model), 3000, 'convergence');
  const f = A.model.get(fill.id) as FillObject;
  assert.equal(f.color, '#0ff', "B's recolour and A's cut merge (different fields)");
  assert.ok(!pointInRings(f.rings, 400, 250), "A's cut is kept");
  assert.equal(A.model.list().filter((o) => o.type === 'stroke' && o.color === '#f00').length, 5, "B's concurrent strokes survive (drawn after A's cut started)");
  assert.equal(A.model.list().filter((o) => o.type === 'stroke' && o.color === '#000').length, 0, 'every black stroke was cut');
  assert.equal(A.model.list().filter((o) => o.type === 'inkshape' && o.color === '#000').length, 20, 'each black stroke → two inkshape pieces');
  // A undoes its erase: only A's cut is reverted; B's strokes and recolour stay.
  A.model.undo();
  await waitFor(() => snapshot(A.model) === snapshot(B.model) && A.model.list().filter((o) => o.type === 'stroke' && o.color === '#000').length === 10, 3000, 'undo sync');
  assert.equal((B.model.get(fill.id) as FillObject).color, '#0ff');
  assert.ok(pointInRings((B.model.get(fill.id) as FillObject).rings, 400, 250));
  assert.equal(B.model.list().filter((o) => o.type === 'stroke' && o.color === '#f00').length, 5);
});

test('background colour syncs between clients and undo is per user', async () => {
  const A = client('bg-sync', 'A');
  const B = client('bg-sync', 'B');
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  A.model.setBackground('#223344');
  await waitFor(() => B.model.background === '#223344');
  assert.equal(B.model.canUndo(), false, "A's background change is not on B's undo stack");
  B.model.add({ type: 'stroke', color: '#fff', width: 4, points: [10, 10, 50, 50] });
  A.model.undo();
  await waitFor(() => B.model.background === '#ffffff');
  assert.equal(B.model.size, 1);
  // A late joiner gets the background.
  A.model.redo();
  await waitFor(() => B.model.background === '#223344');
  const C = client('bg-sync', 'C');
  await C.provider.whenSynced();
  assert.equal(C.model.background, '#223344');
  assert.equal(C.model.toJSON(W, H).background, '#223344');
});
