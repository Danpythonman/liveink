import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { InkModel, type NewInkObject } from '../src/core/model.js';
import { FillEngine, inkPolylines, isBoundary, ringArea } from '../src/core/fill.js';
import { performFill } from '../src/core/fill-tool.js';
import { fillTestDocument, FILL_PROBES } from '../src/core/fill-preset.js';
import { distToSegment, inLasso, pointInFill, translatePatch } from '../src/core/geometry.js';
import { documentToSVG } from '../src/core/render.js';
import type { FillObject, InkObject, ShapeObject } from '../src/core/types.js';
import { createInkServer, type InkServer } from '../src/server/server.js';
import { MemoryStorage } from '../src/server/storage.js';
import { makeClient, snapshot, waitFor, type TestClient } from './helpers.js';

const W = 1600, H = 1000;
const fillAt = (m: InkModel, x: number, y: number, color = '#ff0000', engine = new FillEngine()) => performFill(m, engine, { x, y, color, pageW: W, pageH: H });
const fills = (m: InkModel) => m.list().filter((o): o is FillObject => o.type === 'fill');

function square(x0: number, y0: number, s: number, width = 4): NewInkObject {
  // Dense points so C's midpoint-Bézier smoothing keeps the corners (nearly) square.
  const corners = [x0, y0, x0 + s, y0, x0 + s, y0 + s, x0, y0 + s, x0, y0];
  const pts: number[] = [];
  for (let c = 0; c < 4; c++) {
    const ax = corners[c * 2]!, ay = corners[c * 2 + 1]!, bx = corners[c * 2 + 2]!, by = corners[c * 2 + 3]!;
    for (let i = 0; i < 20; i++) pts.push(ax + ((bx - ax) * i) / 20, ay + ((by - ay) * i) / 20);
  }
  pts.push(x0, y0, x0 + 5, y0); // overlap the start
  return { type: 'stroke', color: '#000', width, points: pts } as never;
}
function circle(cx: number, cy: number, r: number, width = 4): NewInkObject {
  const pts: number[] = [];
  for (let i = 0; i <= 80; i++) pts.push(cx + r * Math.cos((i / 76) * Math.PI * 2), cy + r * Math.sin((i / 76) * Math.PI * 2));
  return { type: 'stroke', color: '#000', width, points: pts } as never;
}

/** Signed distance of (x,y) beyond the painted edge of the nearest ink (negative = under ink). */
function inkExcess(objs: readonly InkObject[], x: number, y: number): number {
  let best = Infinity;
  for (const o of objs) {
    if (!isBoundary(o)) continue;
    const { lines, r } = inkPolylines(o);
    for (const l of lines) for (let i = 0; i + 3 < l.length; i += 2) best = Math.min(best, distToSegment(x, y, l[i]!, l[i + 1]!, l[i + 2]!, l[i + 3]!) - r);
  }
  return best;
}

test('closed square: the fill is inside only, and tucks under the ink (no halo, no overshoot)', () => {
  const m = new InkModel();
  m.add(square(100, 100, 200));
  const r = fillAt(m, 200, 200);
  assert.equal(r.outcome, 'new');
  assert.equal(r.touchesEdge, false);
  const f = fills(m)[0]!;
  assert.equal(f.rings.length, 1, 'one outer ring, no holes');
  assert.ok(pointInFill(f, 200, 200));
  assert.ok(pointInFill(f, 103, 150), 'reaches the inner ink edge (inner edge at x=102)');
  assert.ok(!pointInFill(f, 97, 150), 'not outside the stroke');
  assert.ok(!pointInFill(f, 50, 50));
  // Every boundary vertex is under the painted stroke: ≥0.5 units inside the ink on the region side,
  // and never past the outer ink edge.
  for (let i = 0; i < f.rings[0]!.length; i += 2) {
    const e = inkExcess(m.list(), f.rings[0]![i]!, f.rings[0]![i + 1]!);
    assert.ok(e < -0.2, `vertex ${i / 2} is under ink (excess ${e.toFixed(2)})`);
  }
  const area = Math.abs(ringArea(f.rings[0]!));
  assert.ok(area > 196 * 196 && area < 200 * 200, `area ${area} between inner-edge and centre-line square`);
});

test('nested rings: tapping the band gives a ring with a hole; the centre is separate', () => {
  const m = new InkModel();
  m.add(circle(400, 400, 150));
  m.add(circle(400, 400, 70));
  fillAt(m, 400, 290, '#00ff00'); // band
  const band = fills(m)[0]!;
  assert.equal(band.rings.length, 2, 'outer ring + hole');
  assert.ok(pointInFill(band, 400, 290));
  assert.ok(pointInFill(band, 510, 400));
  assert.ok(!pointInFill(band, 400, 400), 'hole: the inner disc is not part of the band fill');
  assert.ok(!pointInFill(band, 400, 600), 'outside the outer circle');
  fillAt(m, 400, 400, '#0000ff');
  const disc = fills(m).find((f) => f.color === '#0000ff')!;
  assert.equal(disc.rings.length, 1);
  assert.ok(pointInFill(disc, 400, 400) && !pointInFill(disc, 400, 290));
});

test('open area: reaches the page edges, with holes for enclosed areas, not painting over them', () => {
  const m = new InkModel();
  m.add(square(100, 100, 200));
  m.add(circle(800, 500, 100));
  m.add({ type: 'stroke', color: '#000', width: 4, points: [1200, 100, 1300, 300] } as never); // open stroke: no hole
  const r = fillAt(m, 20, 20, '#ffcc00');
  assert.equal(r.outcome, 'new');
  assert.equal(r.touchesEdge, true);
  assert.equal(r.message, 'Filled background');
  const f = fills(m)[0]!;
  assert.ok(pointInFill(f, 1, 1) && pointInFill(f, 1599, 999) && pointInFill(f, 1599, 1), 'covers the page corners');
  assert.ok(!pointInFill(f, 200, 200), 'square interior is a hole');
  assert.ok(!pointInFill(f, 800, 500), 'circle interior is a hole');
  assert.ok(pointInFill(f, 1250, 150) || pointInFill(f, 1230, 230), 'area around an open stroke is filled');
  assert.ok(f.rings.length >= 3, `outer + 2 holes (got ${f.rings.length})`);
  // the page edge is exact (no sliver of unfilled page along the border)
  const outer = f.rings[0]!;
  const xs = outer.filter((_, i) => i % 2 === 0), ys = outer.filter((_, i) => i % 2 === 1);
  assert.equal(Math.min(...xs), 0);
  assert.equal(Math.max(...xs), W);
  assert.equal(Math.min(...ys), 0);
  assert.equal(Math.max(...ys), H);
});

test('stroke grid: each cell of a tic-tac-toe box fills separately', () => {
  const m = new InkModel();
  m.load(fillTestDocument());
  const engine = new FillEngine();
  for (const [x, y] of FILL_PROBES.gridCells) {
    const r = fillAt(m, x, y, '#123456', engine);
    assert.equal(r.outcome, 'new', `cell ${x},${y}`);
    assert.equal(r.touchesEdge, false);
  }
  const cells = fills(m);
  assert.equal(cells.length, 9);
  for (const f of cells) {
    const inside = FILL_PROBES.gridCells.filter(([x, y]) => pointInFill(f, x, y));
    assert.equal(inside.length, 1, 'each fill covers exactly one cell');
    assert.equal(f.rings.length, 1);
  }
});

test('preset: every item fills as specified', () => {
  const m = new InkModel();
  m.load(fillTestDocument());
  const engine = new FillEngine();
  const P = FILL_PROBES;
  const at = (p: readonly number[], c: string) => fillAt(m, p[0]!, p[1]!, c, engine);
  // 1 closed loop
  let r = at(P.loopInside, '#e5484d');
  assert.equal(r.outcome, 'new');
  assert.equal(r.touchesEdge, false);
  // 3 ring band + centre
  r = at(P.ringBand, '#30a46c');
  assert.equal(r.rings, 2, 'ring has one hole');
  r = at(P.ringCenter, '#0090ff');
  assert.equal(r.outcome, 'new');
  // 5 rect / ellipse → the shapes' own fill
  r = at(P.rectInside, '#f5b400');
  assert.equal(r.outcome, 'shape');
  assert.equal((m.get('p-rect') as ShapeObject).fill, '#f5b400');
  r = at(P.ellipseInside, '#8e4ec6');
  assert.equal(r.outcome, 'shape');
  // 6 thin + thick loops
  assert.equal(at(P.thinInside, '#12a594').touchesEdge, false);
  assert.equal(at(P.thickInside, '#d6409f').touchesEdge, false);
  // 7 text is not a boundary: the thick loop's fill passes under the "Aa" label
  const thick = fills(m).find((f) => f.color === '#d6409f')!;
  assert.ok(pointInFill(thick, 1195, 590), 'fill passes under text');
  // 2 gap case (documented F1 behaviour): a ~4-unit gap LEAKS — the fill escapes to the background.
  r = at(P.gapInside, '#ab6400');
  assert.equal(r.outcome, 'new');
  assert.equal(r.touchesEdge, true, 'F1 has no gap closing: the 4-unit gap leaks');
  assert.equal(r.message, 'Filled background');
  const leak = fills(m).find((f) => f.color === '#ab6400')!;
  assert.ok(pointInFill(leak, 40, 40) && pointInFill(leak, 510, 230));
  assert.ok(!pointInFill(leak, ...(P.loopInside as [number, number])), 'enclosed areas stay holes');
  assert.ok(r.ms < 2000, `background fill took ${r.ms.toFixed(1)} ms`);
});

test('no halo or overshoot on thin (1) and thick (20) loops', () => {
  const m = new InkModel();
  m.load(fillTestDocument());
  const engine = new FillEngine();
  for (const p of [FILL_PROBES.thinInside, FILL_PROBES.thickInside, FILL_PROBES.loopInside, FILL_PROBES.ringBand]) fillAt(m, p[0], p[1], '#ff0000', engine);
  const ink = m.list();
  for (const f of fills(m)) {
    let worst = -Infinity;
    for (const ring of f.rings) for (let i = 0; i < ring.length; i += 2) worst = Math.max(worst, inkExcess(ink, ring[i]!, ring[i + 1]!));
    assert.ok(worst <= 0, `all fill boundary vertices are under ink (worst excess ${worst.toFixed(2)})`);
  }
  // overshoot check for the thin loop: points just outside its outer edge are not filled
  const thin = fills(m)[0]!;
  const thinObj = m.get('p-thin') as Extract<InkObject, { type: 'stroke' }>;
  let leaks = 0;
  for (let i = 0; i < thinObj.points.length; i += 8) {
    const x = thinObj.points[i]!, y = thinObj.points[i + 1]!;
    const dx = x - 920, dy = y - 590, d = Math.hypot(dx, dy);
    if (pointInFill(thin, x + (dx / d) * 1.2, y + (dy / d) * 1.2)) leaks++;
  }
  assert.equal(leaks, 0, 'thin-loop fill does not show outside the 1-unit line');
});

test('gap case at the raster level: a 4-unit gap leaks, a fully closed loop does not', () => {
  const engine = new FillEngine();
  const doc = fillTestDocument();
  const gap = doc.objects.filter((o) => o.id === 'p-gap');
  const r = engine.compute(gap, W, H, 510, 230)!;
  assert.equal(r.touchesEdge, true);
  const loop = doc.objects.filter((o) => o.id === 'p-loop');
  assert.equal(engine.compute(loop, W, H, 200, 230)!.touchesEdge, false);
});

test('recolor of a fill and of a shape; each is one undo step', () => {
  const m = new InkModel();
  m.add(square(100, 100, 200));
  const rect = m.add({ type: 'rect', color: '#000', width: 4, x1: 500, y1: 100, x2: 700, y2: 300 }) as ShapeObject;
  assert.equal(fillAt(m, 200, 200, '#ff0000').outcome, 'new');
  const r2 = fillAt(m, 150, 250, '#00ff00');
  assert.equal(r2.outcome, 'recolor-fill');
  assert.equal(fills(m).length, 1);
  assert.equal(fills(m)[0]!.color, '#00ff00');
  assert.equal(fillAt(m, 150, 250, '#00ff00').outcome, 'same-color');
  // shape
  assert.equal(fillAt(m, 600, 200, '#0000ff').outcome, 'shape');
  assert.equal((m.get(rect.id) as ShapeObject).fill, '#0000ff');
  assert.equal(fills(m).length, 1, 'no fill object for an empty rect');
  assert.equal(fillAt(m, 600, 200, '#ff00ff').outcome, 'recolor-shape');
  assert.equal((m.get(rect.id) as ShapeObject).fill, '#ff00ff');
  // the shape fill moves with the shape
  m.update({ [rect.id]: translatePatch(m.get(rect.id)!, 300, 0) });
  assert.equal(fillAt(m, 900, 200, '#ffffff').outcome, 'recolor-shape');
  // undo steps: recolor-shape ×2, (move), shape fill, recolor-fill, new fill
  m.undo();
  assert.equal((m.get(rect.id) as ShapeObject).fill, '#ff00ff');
  m.undo(); // move
  m.undo();
  assert.equal((m.get(rect.id) as ShapeObject).fill, '#0000ff');
  m.undo();
  assert.equal((m.get(rect.id) as ShapeObject).fill, undefined, 'shape fill undone');
  m.undo();
  assert.equal(fills(m)[0]!.color, '#ff0000', 'recolor undone');
  m.undo();
  assert.equal(fills(m).length, 0, 'fill undone');
});

test('a rect with other ink inside gets a fill object, not a shape fill; taps on ink do nothing', () => {
  const m = new InkModel();
  const rect = m.add({ type: 'rect', color: '#000', width: 4, x1: 100, y1: 100, x2: 400, y2: 400 }) as ShapeObject;
  m.add({ type: 'stroke', color: '#000', width: 4, points: [250, 90, 250, 410] } as never); // splits the rect
  const r = fillAt(m, 150, 250);
  assert.equal(r.outcome, 'new');
  assert.equal((m.get(rect.id) as ShapeObject).fill, undefined);
  const f = fills(m)[0]!;
  assert.ok(pointInFill(f, 150, 250) && !pointInFill(f, 350, 250), 'only the left half');
  assert.equal(fillAt(m, 250, 250).outcome, 'on-ink');
  assert.equal(fills(m).length, 1);
});

test('undo/redo of a fill', () => {
  const m = new InkModel();
  m.add(square(100, 100, 200));
  fillAt(m, 200, 200);
  assert.equal(fills(m).length, 1);
  const before = JSON.stringify(fills(m)[0]);
  m.undo();
  assert.equal(fills(m).length, 0);
  assert.equal(m.size, 1, 'the stroke stays');
  m.redo();
  assert.equal(fills(m).length, 1);
  assert.equal(JSON.stringify(fills(m)[0]), before);
});

test('fills are static, round-trip through JSON, export to SVG beneath ink, lasso by bounds', () => {
  const m = new InkModel();
  const sq = m.add(square(100, 100, 200));
  m.add({ type: 'rect', color: '#000', width: 4, x1: 500, y1: 100, x2: 700, y2: 300 });
  fillAt(m, 200, 200, '#ff0000');
  fillAt(m, 600, 200, '#00ff00');
  const f = fills(m)[0]!;
  m.update({ [sq.id]: translatePatch(sq, 500, 500) });
  assert.deepEqual(fills(m)[0]!.rings, f.rings, 'moving the outline does not change the fill');
  m.remove([sq.id]);
  assert.equal(fills(m).length, 1, 'erasing the outline does not remove the fill');
  const json = JSON.parse(JSON.stringify(m.toJSON(W, H)));
  const m2 = new InkModel();
  m2.load(json);
  assert.deepEqual(m2.toJSON(W, H), m.toJSON(W, H));
  const svg = documentToSVG(m.toJSON(W, H), '#fff');
  assert.match(svg, /<path d="M[^"]+Z" fill="#ff0000" fill-rule="evenodd"/);
  assert.match(svg, /<rect [^>]*fill="#00ff00" stroke="none"/);
  assert.ok(svg.indexOf('fill-rule="evenodd"') < svg.indexOf('stroke="#000"'), 'fills come before ink in the SVG');
  assert.ok(inLasso(f, [90, 90, 320, 90, 320, 320, 90, 320]));
  assert.ok(!inLasso(f, [150, 150, 320, 150, 320, 320, 150, 320]), 'partially inside → not selected');
});

test('sanitize rejects malformed fills', () => {
  const m = new InkModel();
  const n = m.load({
    objects: [
      { id: 'a', type: 'fill', color: '#f00', rings: [[0, 0, 10, 0, 10, 10]] },
      { id: 'b', type: 'fill', color: '#f00', rings: [[0, 0, 'x', 0, 10, 10]] },
      { id: 'c', type: 'fill', color: '#f00', rings: [] },
      { id: 'd', type: 'fill', color: '#f00', rings: [[0, 0, 1, 1]] },
      { id: 'e', type: 'rect', x1: 0, y1: 0, x2: 1, y2: 1, fill: 42 },
    ],
  });
  assert.equal(n, 2);
  assert.equal((m.get('e') as ShapeObject).fill, undefined);
});

test('engine caches the ink raster between fills; timing on the preset', () => {
  const doc = fillTestDocument();
  const engine = new FillEngine();
  const a = engine.compute(doc.objects, W, H, 40, 40)!;
  const b = engine.compute(doc.objects, W, H, 200, 230)!;
  assert.equal(a.stats.rasterCached, false);
  assert.equal(b.stats.rasterCached, true);
  assert.equal(a.stats.scale, 2);
  // a colour / shape-fill change keeps the raster; moving a stroke invalidates it
  const recolored = doc.objects.map((o) => (o.id === 'p-rect' ? { ...o, fill: '#f00' } : o.id === 'p-loop' ? { ...o, color: '#f00' } : o));
  assert.equal(engine.compute(recolored, W, H, 200, 230)!.stats.rasterCached, true);
  const moved = doc.objects.map((o) => (o.id === 'p-loop' ? { ...o, ...translatePatch(o, 1, 0) } : o)) as InkObject[];
  assert.equal(engine.compute(moved, W, H, 200, 230)!.stats.rasterCached, false);
  const ms = (x: number) => x.toFixed(1);
  console.log(`  # preset timings (Node): background ${ms(a.stats.totalMs)} ms (raster ${ms(a.stats.rasterMs)}, flood ${ms(a.stats.floodMs)}, grow ${ms(a.stats.growMs)}, trace ${ms(a.stats.traceMs)}; ${a.stats.vertices} vertices), loop ${ms(b.stats.totalMs)} ms`);
});

// ---------------------------------------------------------------- two clients over the real server

let srv: InkServer;
const open: TestClient[] = [];
before(async () => {
  srv = await createInkServer({ port: 0, host: '127.0.0.1', storage: new MemoryStorage(), saveDebounceMs: 20, roomIdleMs: 50, log: () => {} });
});
after(async () => {
  for (const c of open) c.close();
  await srv.close();
});

test('two clients: a fill syncs and converges; concurrent fill + recolor merge', async () => {
  const A = makeClient(srv.port, 'fill-sync', 'A');
  const B = makeClient(srv.port, 'fill-sync', 'B');
  open.push(A, B);
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  A.model.load(fillTestDocument());
  await waitFor(() => B.model.size === A.model.size, 3000, 'preset sync');
  const rA = fillAt(A.model, 200, 230, '#ff0000');
  await waitFor(() => B.model.has(rA.id!), 3000, 'fill sync');
  assert.deepEqual(B.model.get(rA.id!), A.model.get(rA.id!));
  // Concurrent: B recolors A's fill while A fills the ring band, and B fills the rect.
  fillAt(B.model, 200, 230, '#00ff00');
  const rA2 = fillAt(A.model, 830, 135, '#0000ff');
  fillAt(B.model, 255, 590, '#ffff00');
  await waitFor(() => snapshot(A.model) === snapshot(B.model) && A.model.has(rA2.id!) && (A.model.get('p-rect') as ShapeObject).fill === '#ffff00', 3000, 'convergence');
  assert.equal(A.model.get(rA.id!)!.color, '#00ff00');
  // Per-user undo: A's undo removes A's ring fill only.
  A.model.undo();
  await waitFor(() => !B.model.has(rA2.id!), 3000, 'undo sync');
  assert.equal(B.model.get(rA.id!)!.color, '#00ff00', "B's recolor untouched");
  // Y-level sanity: the fill is stored as one nested map with a rings field
  const ymap = A.model.doc.getMap('objects').get(rA.id!) as Y.Map<unknown>;
  assert.equal(ymap.get('type'), 'fill');
  assert.ok(Array.isArray(ymap.get('rings')));
});

test('fill on top of a fill: ink drawn over a filled background subdivides it (SPEC §13)', () => {
  const m = new InkModel();
  const bg = fillAt(m, 800, 500, '#00ff00');
  assert.equal(bg.outcome, 'new');
  assert.equal(bg.touchesEdge, true);

  // A closed stroke drawn on the filled background, then the bucket inside it → a new fill.
  m.add(square(300, 300, 200));
  const inner = fillAt(m, 400, 400, '#ff0000');
  assert.equal(inner.outcome, 'new', 'creates a new fill instead of recoloring the background');
  assert.notEqual(inner.id, bg.id);
  assert.equal((m.get(bg.id!) as FillObject).color, '#00ff00', 'background keeps its color');
  assert.equal(fills(m).length, 2);

  // A rect drawn on the background → the bucket sets the shape's own fill.
  const rect = m.add({ type: 'rect', color: '#000', width: 4, x1: 900, y1: 300, x2: 1100, y2: 500 } as never) as ShapeObject;
  assert.equal(fillAt(m, 1000, 400, '#0000ff').outcome, 'shape');
  assert.equal((m.get(rect.id) as ShapeObject).fill, '#0000ff');
  assert.equal((m.get(bg.id!) as FillObject).color, '#00ff00');

  // An open scribble on the background doesn't subdivide it → tapping the background recolors it.
  m.add({ type: 'stroke', color: '#000', width: 4, points: [1300, 800, 1350, 820, 1400, 800] } as never);
  const re = fillAt(m, 100, 900, '#ffff00');
  assert.equal(re.outcome, 'recolor-fill');
  assert.equal(re.id, bg.id);
  assert.equal(fills(m).length, 2, 'no duplicate stacked fill');
});

test('hairline gaps (sub-pixel, look closed on screen) do not leak; visible gaps still do', () => {
  // A loop whose two ends come within `gap` units edge-to-edge (round caps), e.g. where
  // scribble lines cross at a shallow angle. Bucket outside, then check the loop's inside.
  const loop = (gap: number, w = 4) => {
    const pts: number[] = [];
    const path = [100, 100, 300, 100, 300, 300, 100, 300, 100, 100 + w + gap];
    for (let i = 0; i + 3 < path.length; i += 2)
      for (let k = 0; k < 20; k++) pts.push(path[i]! + ((path[i + 2]! - path[i]!) * k) / 20, path[i + 1]! + ((path[i + 3]! - path[i + 1]!) * k) / 20);
    pts.push(path[path.length - 2]!, path[path.length - 1]!);
    return { type: 'stroke', color: '#000', width: w, points: pts } as never;
  };
  for (const [gap, leaks] of [[0.4, false], [4, true]] as const) {
    const m = new InkModel();
    m.add(loop(gap));
    const r = fillAt(m, 50, 50);
    assert.equal(r.outcome, 'new');
    const f = fills(m)[0]!;
    assert.equal(pointInFill(f, 200, 200), leaks, `gap ${gap}: inside the loop ${leaks ? 'is' : 'is not'} filled`);
  }
});

test('ink touching the page edge: filling the open area is not inverted (page corners kept)', () => {
  // Regression: border snapping duplicated the page-corner vertices, dropCollinear removed both
  // copies, and an edge-touching ring collapsed onto the ink outline → the fill painted the
  // scribble's inside instead of the tapped open area.
  const blob = (pts: number[]) => ({ type: 'stroke', color: '#e5484d', width: 16, points: pts }) as never;
  for (const [name, pts] of [
    ['off the bottom edge', [400, 1030, 400, 600, 800, 400, 1200, 600, 1200, 1030]],
    ['through a page corner', [-20, 700, 300, 700, 300, 300, 0, -20]],
  ] as const) {
    const m = new InkModel();
    m.add(blob([...pts]));
    const r = fillAt(m, 1550, 50);
    assert.equal(r.outcome, 'new', name);
    assert.equal(r.touchesEdge, true, name);
    const f = fills(m)[0]!;
    assert.ok(pointInFill(f, 1550, 50), `${name}: the tapped point is filled`);
    assert.ok(pointInFill(f, 1590, 990) && pointInFill(f, 10, 10) === !name.includes('corner'), `${name}: open page corners filled`);
  }
  // Enclosed side of the arch stays empty.
  const m = new InkModel();
  m.add(blob([400, 1030, 400, 600, 800, 400, 1200, 600, 1200, 1030]));
  fillAt(m, 1550, 50);
  assert.ok(!pointInFill(fills(m)[0]!, 800, 800), 'inside the arch (cut off by the page edge) is not filled');
});
