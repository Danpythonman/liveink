/**
 * G1: SPEC §16 (fills are walls), §17 (bucket on ink recolors it), §18 (clear to plain white).
 * §19 (erase cut off the main thread) is covered in erase-async.test.ts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { FillEngine, pointInRings, WALL_OVERLAP, type FillTarget } from '../src/core/fill.js';
import { fillTap, topFillAt } from '../src/core/fill-tool.js';
import { planErase } from '../src/core/erase.js';
import { InkModel } from '../src/core/model.js';
import { createInkServer, type InkServer } from '../src/server/server.js';
import { MemoryStorage } from '../src/server/storage.js';
import type { FillObject, InkObject, ShapeObject } from '../src/core/types.js';
import { makeClient, snapshot, waitFor, type TestClient } from './helpers.js';

const W = 1600, H = 1000;

/** A closed square stroke (a hand-drawn loop). */
function loop(x0: number, y0: number, x1: number, y1: number, width = 4, color = '#000') {
  return { type: 'stroke' as const, color, width, points: [x0, y0, x1, y0, x1, y1, x0, y1, x0, y0] };
}

/** Bucket tap against the model's current state (engine rebuilt each time, like the worker mirror). */
function bucket(m: InkModel, x: number, y: number, color: string) {
  const e = new FillEngine();
  e.setAll(m.list());
  return fillTap(m, (px, py, t: FillTarget | null) => e.compute(px, py, W, H, t), x, y, color);
}

/** Colour a viewer sees at (x, y) on the fill layer (topmost fill / filled shape), or null = page. */
function seen(m: InkModel, x: number, y: number): string | null {
  const o = topFillAt(m.list(), x, y);
  if (!o) return null;
  return o.type === 'fill' ? o.color : ((o as ShapeObject).fill ?? null);
}

const SAMPLES: [number, number][] = [];
for (let x = 50; x < W; x += 100) for (let y = 50; y < H; y += 100) SAMPLES.push([x, y]);
SAMPLES.push([400, 400], [310, 310], [490, 490]);

// ------------------------------------------------------------------ §16

test('§16.1 fill inside a loop, erase the loop, bucket the blank background: old fill kept, background has a hole', () => {
  const m = new InkModel();
  const L = m.add(loop(300, 300, 500, 500));
  const a = bucket(m, 400, 400, '#ff0000');
  assert.equal(a.decision.kind, 'new');
  m.remove([L.id]);
  const bg = bucket(m, 100, 100, '#0000ff');
  assert.equal(bg.decision.kind, 'new');
  const A = m.get(a.id!) as FillObject, BG = m.get(bg.id!) as FillObject;
  assert.equal(A.color, '#ff0000', 'old fill unchanged');
  assert.ok(pointInRings(BG.rings, 100, 100) && pointInRings(BG.rings, 1500, 900), 'background filled');
  assert.ok(!pointInRings(BG.rings, 400, 400), 'background fill has a hole where the old fill is');
  assert.equal(seen(m, 400, 400), '#ff0000');
  assert.equal(seen(m, 100, 100), '#0000ff');
});

test('§16.2 same with the background already filled: identical visible result', () => {
  const blank = new InkModel();
  {
    const L = blank.add(loop(300, 300, 500, 500));
    bucket(blank, 400, 400, '#ff0000');
    blank.remove([L.id]);
    bucket(blank, 100, 100, '#0000ff');
  }
  const filled = new InkModel();
  {
    bucket(filled, 100, 100, '#00ff00'); // whole page
    const L = filled.add(loop(300, 300, 500, 500));
    const a = bucket(filled, 400, 400, '#ff0000');
    assert.equal(a.decision.kind, 'new', '§13: the loop subdivides the background fill');
    filled.remove([L.id]);
    bucket(filled, 100, 100, '#0000ff');
    assert.equal((filled.get(a.id!) as FillObject).color, '#ff0000', 'old fill unchanged');
  }
  for (const [x, y] of SAMPLES) assert.equal(seen(filled, x, y), seen(blank, x, y), `colour at ${x},${y}`);
});

test('§16.3 two touching fills of the same colour: recoloring one leaves the other (no colour merge)', () => {
  const m = new InkModel();
  m.add(loop(300, 300, 700, 500));
  const mid = m.add({ type: 'stroke', color: '#000', width: 4, points: [500, 300, 500, 500] });
  const hair = bucket(m, 400, 400, '#8b4513');
  const tree = bucket(m, 600, 400, '#8b4513');
  assert.equal(hair.decision.kind, 'new');
  assert.equal(tree.decision.kind, 'new');
  m.remove([mid.id]); // the fills now touch directly, same colour
  const r = bucket(m, 400, 400, '#f5d76e');
  assert.equal(r.decision.kind, 'recolor');
  assert.equal(r.id, hair.id);
  assert.equal((m.get(tree.id!) as FillObject).color, '#8b4513', 'the tree stays brown');
  assert.equal(seen(m, 600, 400), '#8b4513');
  assert.equal(seen(m, 400, 400), '#f5d76e');
  // And the other way round (the lower fill is the one left alone).
  const r2 = bucket(m, 600, 400, '#00aa00');
  assert.equal(r2.id, tree.id);
  assert.equal((m.get(hair.id!) as FillObject).color, '#f5d76e');
});

test('§16.4 (§13 case) shape drawn on a filled background: bucket inside fills only the shape', () => {
  const m = new InkModel();
  const bg = bucket(m, 100, 100, '#00ff00');
  m.add(loop(300, 300, 500, 500));
  const a = bucket(m, 400, 400, '#ff0000');
  assert.equal(a.decision.kind, 'new');
  assert.notEqual(a.id, bg.id);
  assert.equal((m.get(bg.id!) as FillObject).color, '#00ff00', 'background keeps its colour');
  assert.equal(seen(m, 100, 100), '#00ff00');
  assert.equal(seen(m, 400, 400), '#ff0000');
  const A = m.get(a.id!) as FillObject;
  assert.ok(!pointInRings(A.rings, 250, 400) && !pointInRings(A.rings, 550, 400), 'only the shape');
});

test('§16 blank region next to a fill (no ink between): new fill overlaps it slightly, no seam', () => {
  const m = new InkModel();
  const L = m.add(loop(300, 300, 500, 500));
  const a = bucket(m, 400, 400, '#ff0000');
  m.remove([L.id]);
  const bg = bucket(m, 100, 100, '#0000ff');
  const BG = m.get(bg.id!) as FillObject;
  const A = m.get(a.id!) as FillObject;
  // A's left edge sits somewhere around x≈300; find it and check BG reaches a bit past it.
  let edge = 300;
  while (pointInRings(A.rings, edge - 0.1, 400)) edge -= 0.1;
  assert.ok(pointInRings(BG.rings, edge + WALL_OVERLAP / 2, 400), 'overlaps into the neighbour');
  assert.ok(!pointInRings(BG.rings, edge + WALL_OVERLAP * 3, 400), 'but only slightly');
});

test('§16 tapping a fill with a newer fill on top recolors it (visible area, not stacked)', () => {
  const m = new InkModel();
  const bg = bucket(m, 100, 100, '#00ff00');
  const L = m.add(loop(300, 300, 500, 500));
  bucket(m, 400, 400, '#ff0000');
  m.remove([L.id]);
  const n = m.size;
  const r = bucket(m, 100, 100, '#0000ff');
  assert.equal(r.decision.kind, 'recolor');
  assert.equal(r.id, bg.id);
  assert.equal(m.size, n, 'no new object');
});

// ------------------------------------------------------------------ §17

test('§17.1 tap on a stroke recolors only that stroke (one undo step)', () => {
  const m = new InkModel();
  const s1 = m.add({ type: 'stroke', color: '#000000', width: 6, points: [100, 100, 400, 100] });
  const s2 = m.add({ type: 'stroke', color: '#000000', width: 6, points: [100, 200, 400, 200] });
  const n = m.size;
  const r = bucket(m, 250, 101, '#ff0000');
  assert.equal(r.decision.kind, 'recolor-ink');
  assert.equal(r.id, s1.id);
  assert.equal(m.get(s1.id)!.color, '#ff0000');
  assert.equal(m.get(s2.id)!.color, '#000000');
  assert.equal(m.size, n);
  // §17.5 undo restores the original colour.
  m.undo();
  assert.equal(m.get(s1.id)!.color, '#000000');
  // Same colour → nothing changes, nothing to undo.
  const before = m.canUndo();
  const same = bucket(m, 250, 100, '#000000');
  assert.equal(same.decision.kind, 'recolor-ink');
  assert.equal((same.decision as { same: boolean }).same, true);
  assert.equal(m.canUndo(), before);
});

test('§17.2 tap on a rect outline changes its outline colour, not its fill', () => {
  const m = new InkModel();
  const r = m.add({ type: 'rect', color: '#000000', width: 6, x1: 100, y1: 100, x2: 300, y2: 300, fill: '#00ff00' });
  const t = bucket(m, 100, 200, '#ff0000');
  assert.equal(t.decision.kind, 'recolor-ink');
  const o = m.get(r.id) as ShapeObject;
  assert.equal(o.color, '#ff0000');
  assert.equal(o.fill, '#00ff00');
});

test('§17.3 a tap 1 unit beside a thin line fills the area instead', () => {
  const m = new InkModel();
  const L = m.add(loop(300, 300, 500, 500, 2)); // painted from x=299 to x=301
  const t = bucket(m, 302, 400, '#ff0000');
  assert.equal(t.decision.kind, 'new');
  assert.equal(m.get(L.id)!.color, '#000');
  // On the painted width itself → recolor.
  assert.equal(bucket(m, 300.9, 400, '#0000ff').decision.kind, 'recolor-ink');
});

test('§17.4 overlapping strokes: only the topmost changes', () => {
  const m = new InkModel();
  const a = m.add({ type: 'stroke', color: '#111111', width: 8, points: [100, 300, 500, 300] });
  const b = m.add({ type: 'stroke', color: '#222222', width: 8, points: [300, 100, 300, 500] });
  const t = bucket(m, 300, 300, '#ff0000');
  assert.equal(t.id, b.id);
  assert.equal(m.get(b.id)!.color, '#ff0000');
  assert.equal(m.get(a.id)!.color, '#111111');
});

test('§17 text and cut pieces: text recolors its text colour; only the tapped piece of a cut stroke changes', () => {
  const m = new InkModel();
  const tx = m.add({ type: 'text', color: '#000000', x: 600, y: 600, text: 'Hello', fontSize: 40 });
  const t = bucket(m, 620, 620, '#ff0000');
  assert.equal(t.id, tx.id);
  assert.equal(m.get(tx.id)!.color, '#ff0000');

  const s = m.add({ type: 'stroke', color: '#000000', width: 10, points: [100, 800, 500, 800] });
  const plan = planErase(m.list(), [300, 760, 300, 840], 10);
  m.commitEdits({ remove: plan.remove, add: plan.add, update: plan.update });
  assert.ok(!m.has(s.id));
  const pieces = m.list().filter((o) => o.type === 'inkshape');
  assert.equal(pieces.length, 2);
  const r = bucket(m, 150, 800, '#00aa00');
  assert.equal(r.decision.kind, 'recolor-ink');
  const after = m.list().filter((o) => o.type === 'inkshape');
  assert.deepEqual(after.map((o) => o.color).sort(), ['#000000', '#00aa00']);
});

// ------------------------------------------------------------------ §18

test('§18 clear() removes everything and resets the background to white; one undo restores all', () => {
  const m = new InkModel();
  m.add(loop(300, 300, 500, 500));
  bucket(m, 400, 400, '#ff0000');
  m.add({ type: 'text', color: '#000', x: 10, y: 10, text: 'hi', fontSize: 20 });
  m.setBackground('#fdf6e3');
  const before = JSON.stringify(m.toJSON(W, H));
  m.clear();
  assert.equal(m.size, 0);
  assert.equal(m.background, '#ffffff');
  m.undo();
  assert.equal(JSON.stringify(m.toJSON(W, H)), before, 'objects and the old background are back');
  // Only a background set: clear still resets it.
  const m2 = new InkModel();
  m2.setBackground('#123456');
  m2.clear();
  assert.equal(m2.background, '#ffffff');
});

let srv: InkServer;
const open: TestClient[] = [];
before(async () => {
  srv = await createInkServer({ port: 0, host: '127.0.0.1', storage: new MemoryStorage(), saveDebounceMs: 20, roomIdleMs: 50, log: () => {} });
});
after(async () => {
  for (const c of open) c.close();
  await srv.close();
});

test('§18 clear syncs: both clients see an empty white page, undo brings everything back on both', async () => {
  const A = makeClient(srv.port, 'clear18', 'A');
  const B = makeClient(srv.port, 'clear18', 'B');
  open.push(A, B);
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  A.model.add(loop(300, 300, 500, 500));
  bucket(A.model, 400, 400, '#ff0000');
  A.model.setBackground('#fdf6e3');
  const full = snapshot(A.model);
  await waitFor(() => snapshot(B.model) === full, 3000, 'B has the drawing');
  A.model.clear();
  await waitFor(() => B.model.size === 0 && B.model.background === '#ffffff', 3000, 'B cleared');
  A.model.undo();
  await waitFor(() => snapshot(B.model) === full, 3000, 'B restored');
  assert.equal(B.model.background, '#fdf6e3');
});

export type { InkObject };
