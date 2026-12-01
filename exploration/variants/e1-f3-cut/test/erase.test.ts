import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { planErase, cutRings, sweptPolygon, ellipsePolygon } from '../src/core/erase.js';
import { FillEngine, flattenStroke, pointInRings, ringsArea } from '../src/core/fill.js';
import { fillTap } from '../src/core/fill-tool.js';
import { InkModel } from '../src/core/model.js';
import { distToSegment } from '../src/core/geometry.js';
import { documentToSVG } from '../src/core/render.js';
import type { FillObject, InkObject, ShapeObject, StrokeObject } from '../src/core/types.js';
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

test('pixel erase splits a stroke into two pieces; the kept ink is unchanged away from the cut', () => {
  const m = new InkModel({ author: 'a' });
  const s = m.add({ type: 'stroke', color: '#123', width: 6, points: wavy(100, 300, 400) }) as StrokeObject;
  const fine = (p: readonly number[]) => flattenStroke(p, 0.002, 512); // ≈ the exact rendered curve
  const before = fine(s.points);
  // A vertical swipe through the middle of the stroke.
  const path = [300, 200, 300, 260, 300, 330, 300, 400];
  const r = 10;
  const plan = apply(m, path, r);
  assert.deepEqual(plan.remove, [s.id]);
  const pieces = m.list().filter((o): o is StrokeObject => o.type === 'stroke');
  assert.equal(pieces.length, 2, 'two pieces');
  for (const p of pieces) {
    assert.equal(p.color, '#123');
    assert.equal(p.width, 6);
    assert.equal(p.z, s.z, 'pieces keep the paint order of the original');
    assert.equal(p.author, 'a');
    assert.notEqual(p.id, s.id);
    // No kept centre-line point is within r + w/2 of the eraser path: the round caps end on the
    // eraser's boundary, so no remaining ink lies inside the swept area.
    for (let i = 0; i < p.points.length; i += 2) assert.ok(distPoly(path, p.points[i]!, p.points[i + 1]!) >= r + 3 - 0.02);
  }
  // Away from the cut the pieces RENDER like the original: compare the rendered (smoothed,
  // flattened) centre-lines of the pieces with the original's, both ways, within 0.1 units.
  const all = pieces.map((p) => fine(p.points));
  for (const c of all)
    for (let i = 0; i < c.length; i += 2) assert.ok(distPoly(before, c[i]!, c[i + 1]!) < 0.1, 'rendered piece lies on the original curve');
  for (let i = 0; i < before.length; i += 2) {
    const x = before[i]!, y = before[i + 1]!;
    if (Math.abs(x - 300) < r + 3 + 2) continue;
    const d = Math.min(...all.map((p) => distPoly(p, x, y)));
    assert.ok(d < 0.1, `piece follows original at (${x.toFixed(1)}, ${y.toFixed(1)}): ${d}`);
  }
  // The gap: no piece reaches x ∈ (300 − r, 300 + r) along the stroke.
  for (const p of pieces) for (let i = 0; i < p.points.length; i += 2) assert.ok(Math.abs(p.points[i]! - 300) >= r);
  // An eraser stroke that misses changes nothing.
  const p2 = planErase(m.list(), [900, 900, 950, 950], 10);
  assert.equal(p2.remove.length + p2.add.length + p2.update.size, 0);
});

test('cuts that end exactly on a vertex still keep the far piece; a dot stroke is erased whole', () => {
  const pts: number[] = [];
  for (let x = 100; x <= 700; x += 8) pts.push(x, 300);
  const list: InkObject[] = [{ id: 's', type: 'stroke', author: 'a', color: '#000', z: 1, width: 12, points: pts }];
  // R = r + w/2 = 16: the removed interval is exactly (384, 416), both on vertices.
  const plan = planErase(list, [400, 100, 400, 500], 10);
  assert.equal(plan.add.length, 2);
  const xs = plan.add.map((o) => (o as StrokeObject).points);
  assert.equal(xs[0]![xs[0]!.length - 2], 384);
  assert.equal(xs[1]![0], 416);
  const dot: InkObject[] = [{ id: 'd', type: 'stroke', author: 'a', color: '#000', z: 1, width: 6, points: [50, 50] }];
  assert.deepEqual(planErase(dot, [56, 50], 5).remove, ['d'], 'within r + w/2');
  assert.equal(planErase(dot, [70, 50], 5).remove.length, 0);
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
    return (x: number, y: number) => e.compute(x, y, W, H);
  };
  const r1 = engine()(400, 400);
  assert.equal(r1.touchedEdge, false, 'closed loop: enclosed');
  // Erase a gap through the outline at the right side (x = 520).
  apply(m, [520, 380, 520, 420], 6);
  assert.equal(m.list().filter((o) => o.type === 'stroke').length, 2, 'the loop stroke (open, overlapping ends) cut once = two pieces');
  const r2 = engine()(400, 400);
  assert.equal(r2.touchedEdge, true, 'leaks through the erased gap');
  // Through the component API (fillTap): a new fill that covers the background.
  const t = fillTap(m, engine(), 400, 400, '#0af');
  assert.equal(t.decision.kind, 'new');
  assert.ok(t.result?.touchedEdge);
});

test('shapes: a cut rect/ellipse/line becomes stroke pieces; a filled shape also yields a fill object', () => {
  const m = new InkModel({ author: 'a' });
  const rect = m.add({ type: 'rect', color: '#00e', width: 4, x1: 100, y1: 100, x2: 300, y2: 250, fill: '#ff0' } as ShapeObject) as ShapeObject;
  const ell = m.add({ type: 'ellipse', color: '#e00', width: 6, x1: 400, y1: 100, x2: 700, y2: 300 } as ShapeObject) as ShapeObject;
  const ln = m.add({ type: 'line', color: '#0a0', width: 4, x1: 100, y1: 500, x2: 700, y2: 500 } as ShapeObject) as ShapeObject;
  // One stroke of the eraser through the rect's top edge, the ellipse's left edge, and the line.
  apply(m, [200, 80, 200, 120], 8);
  apply(m, [390, 200, 410, 200], 8);
  apply(m, [400, 480, 400, 520], 8);
  assert.equal(m.has(rect.id) || m.has(ell.id) || m.has(ln.id), false, 'the shapes were replaced');
  const strokes = m.list().filter((o): o is StrokeObject => o.type === 'stroke');
  const fills = m.list().filter((o): o is FillObject => o.type === 'fill');
  const byColor = (c: string) => strokes.filter((s) => s.color === c);
  assert.equal(byColor('#00e').length, 1, 'rect outline cut once → one open piece');
  assert.equal(byColor('#e00').length, 1, 'ellipse outline cut once → one open piece');
  assert.equal(byColor('#0a0').length, 2, 'line cut in the middle → two pieces');
  // The line pieces are exact 2-point strokes on the original line.
  for (const s of byColor('#0a0')) {
    assert.equal(s.points.length, 4);
    assert.equal(s.points[1], 500);
    assert.equal(s.points[3], 500);
  }
  // The rect piece keeps its sharp corners (corner points duplicated) and passes through all 4 corners.
  const rp = byColor('#00e')[0]!.points;
  for (const [cx, cy] of [[100, 100], [300, 100], [300, 250], [100, 250]] as const) {
    let dup = 0;
    for (let i = 0; i < rp.length; i += 2) if (rp[i] === cx && rp[i + 1] === cy) dup++;
    assert.equal(dup, 2, `corner (${cx},${cy}) duplicated`);
  }
  // The ellipse piece lies on the ellipse.
  for (let i = 0; i < byColor('#e00')[0]!.points.length; i += 2) {
    const x = byColor('#e00')[0]!.points[i]!, y = byColor('#e00')[0]!.points[i + 1]!;
    const e = ((x - 550) / 150) ** 2 + ((y - 200) / 100) ** 2;
    assert.ok(Math.abs(e - 1) < 0.01);
  }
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
  // Clear keeps the background (it is not an object).
  m.add({ type: 'stroke', color: '#000', width: 4, points: [1, 1, 5, 5] });
  m.clear();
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
  const rings = sw.map((p) => p.flatMap((v) => [v.x / 8, v.y / 8]));
  assert.ok(Math.abs(ringsArea(rings) - (100 * 20 + Math.PI * 100)) < 3);
  const e = ellipsePolygon({ x1: 0, y1: 0, x2: 100, y2: 100 });
  assert.ok(e.length > 60);
  assert.equal(cutRings([[0, 0, 50, 0, 50, 50, 0, 50]], sw), null, 'untouched ring');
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
  assert.equal(A.model.list().filter((o) => o.type === 'stroke' && o.color === '#000').length, 20, 'each black stroke split in two');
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
