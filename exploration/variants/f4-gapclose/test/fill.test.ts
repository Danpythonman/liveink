import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { InkModel } from '../src/core/model.js';
import { FillEngine, FILL_GAP_UNITS, inkCapsules, fillResolution } from '../src/core/fill.js';
import { planFill, applyFillPlan, addFillObject } from '../src/core/fill-actions.js';
import { fillPresetDocument, FILL_PRESET_PROBES, wobblyLoop } from '../src/core/fill-preset.js';
import { bounds, hitFill, hitTest, inLasso, translatePatch } from '../src/core/geometry.js';
import { documentToSVG } from '../src/core/render.js';
import { createInkServer, type InkServer } from '../src/server/server.js';
import { MemoryStorage } from '../src/server/storage.js';
import { makeClient, snapshot, waitFor, type TestClient } from './helpers.js';
import { FILL_GAP_TOLERANCES, type FillObject, type InkObject } from '../src/core/types.js';

const W = 1600, H = 1000;
let zc = 1;
const mk = (o: Record<string, unknown>): InkObject => ({ id: 'o' + zc, author: 't', z: zc++, color: '#000', ...o }) as InkObject;

/** Dense polyline along a closed polygon (so stroke smoothing barely rounds the corners). */
function densePoly(corners: number[], step = 5): number[] {
  const out: number[] = [];
  const n = corners.length / 2;
  for (let i = 0; i < n; i++) {
    const ax = corners[i * 2]!, ay = corners[i * 2 + 1]!, bx = corners[((i + 1) % n) * 2]!, by = corners[((i + 1) % n) * 2 + 1]!;
    const k = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
    for (let j = 0; j < k; j++) out.push(ax + ((bx - ax) * j) / k, ay + ((by - ay) * j) / k);
  }
  out.push(corners[0]!, corners[1]!, corners[0]! + (corners[2]! - corners[0]!) * 0.05, corners[1]! + (corners[3]! - corners[1]!) * 0.05);
  return out;
}
const square = (x0: number, y0: number, x1: number, y1: number, width = 4) => mk({ type: 'stroke', width, points: densePoly([x0, y0, x1, y0, x1, y1, x0, y1]) });
const circle = (cx: number, cy: number, r: number, width = 4) => mk({ type: 'stroke', width, points: wobblyLoop(cx, cy, r, width, { wobble: 0 }) });

function engineFor(objs: InkObject[]) {
  const e = new FillEngine(W, H);
  e.setObjects(objs);
  return e;
}
const asFill = (rings: number[][]): FillObject => ({ id: 'f', author: '', z: 0, color: '#f00', type: 'fill', rings });
function area(rings: number[][]): number {
  let a = 0;
  for (const p of rings) {
    let s = 0;
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) s += (p[j]! - p[i]!) * (p[j + 1]! + p[i + 1]!);
    a += Math.abs(s / 2) * (a === 0 ? 1 : -1); // outer minus holes (outer is first)
  }
  return a;
}

/** Every fill vertex near ink must lie under the ink (no halo) and not beyond its centre line. */
function assertUnderInk(rings: number[][], objs: InkObject[], label: string, skip?: (x: number, y: number) => boolean) {
  const caps: number[] = [];
  for (const o of objs) inkCapsules(o, caps);
  let checked = 0;
  for (const r of rings) {
    for (let i = 0; i < r.length; i += 2) {
      const x = r[i]!, y = r[i + 1]!;
      if (x <= 0.5 || y <= 0.5 || x >= W - 0.5 || y >= H - 0.5) continue; // page edge
      if (skip?.(x, y)) continue;
      let best = Infinity, rad = 0;
      for (let k = 0; k < caps.length; k += 5) {
        const ax = caps[k]!, ay = caps[k + 1]!, bx = caps[k + 2]!, by = caps[k + 3]!;
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        let t = l2 ? ((x - ax) * dx + (y - ay) * dy) / l2 : 0;
        t = Math.max(0, Math.min(1, t));
        const d = Math.hypot(ax + t * dx - x, ay + t * dy - y);
        if (d - caps[k + 4]! < best - rad) {
          best = d;
          rad = caps[k + 4]!;
        }
      }
      if (best > rad + 3) continue; // a gap seal across free space, not next to ink
      checked++;
      assert.ok(best < rad, `${label}: vertex (${x},${y}) is ${(best - rad).toFixed(2)} outside the ink edge (halo)`);
    }
  }
  assert.ok(checked > 0, `${label}: no vertex next to ink was checked`);
}

test('fill resolution and tolerance table', () => {
  assert.equal(fillResolution(1600, 1000), 1);
  assert.deepEqual(FILL_GAP_UNITS, { off: 0, small: 4, medium: 6, large: 12 });
});

test('closed square: the fill is inside only, under the ink, corners not rounded (every tolerance)', () => {
  const sq = square(100, 100, 300, 300);
  const e = engineFor([sq]);
  for (const tol of FILL_GAP_TOLERANCES) {
    const r = e.fill(200, 200, FILL_GAP_UNITS[tol]);
    assert.equal(r.status, 'ok');
    assert.equal(r.touchedEdge, false, tol);
    assert.equal(r.rings.length, 1, tol);
    const f = asFill(r.rings);
    assert.ok(hitFill(f, 200, 200));
    assert.ok(!hitFill(f, 50, 50) && !hitFill(f, 310, 200), `${tol}: nothing outside`);
    for (const [x, y] of [[103, 103], [297, 103], [297, 297], [103, 297]] as const) assert.ok(hitFill(f, x, y), `${tol}: corner (${x},${y}) filled`);
    const b = bounds(f);
    assert.ok(b.x > 98.5 && b.x < 101.5 && b.x + b.w > 298.5 && b.x + b.w < 301.5, `${tol}: fill edge sits between ink edge and centre line (${b.x})`);
    assertUnderInk(r.rings, [sq], `square/${tol}`);
  }
});

test('nested rings: ring fill has a hole, centre is its own region', () => {
  const outer = circle(500, 500, 150), inner = circle(500, 500, 90);
  const e = engineFor([outer, inner]);
  for (const tol of FILL_GAP_TOLERANCES) {
    const ring = e.fill(500, 380, FILL_GAP_UNITS[tol]);
    assert.equal(ring.rings.length, 2, `${tol}: outer + hole`);
    const f = asFill(ring.rings);
    assert.ok(hitFill(f, 500, 380) && hitFill(f, 500, 620) && hitFill(f, 380, 500) && hitFill(f, 620, 500), `${tol}: whole ring`);
    assert.ok(!hitFill(f, 500, 500) && !hitFill(f, 500, 330), `${tol}: not centre / outside`);
    // fill edges sit 60 % of the half-width (1.2) under each ink edge: radii 149.2 and 90.8
    const expected = Math.PI * (149.2 ** 2 - 90.8 ** 2);
    assert.ok(Math.abs(area(ring.rings) - expected) / expected < 0.03, `${tol}: ring area ${area(ring.rings)} vs ${expected}`);
    assertUnderInk(ring.rings, [outer, inner], `ring/${tol}`);
    const centre = asFill(e.fill(500, 500, FILL_GAP_UNITS[tol]).rings);
    assert.ok(hitFill(centre, 500, 500) && !hitFill(centre, 500, 380));
  }
});

test('open area: fill reaches the page edge and has holes where enclosed areas are', () => {
  const objs = [square(100, 100, 300, 300), circle(700, 500, 120), circle(1200, 300, 80)];
  const e = engineFor(objs);
  for (const tol of FILL_GAP_TOLERANCES) {
    const r = e.fill(20, 20, FILL_GAP_UNITS[tol]);
    assert.equal(r.touchedEdge, true);
    assert.equal(r.rings.length, 4, `${tol}: page + 3 holes`);
    const f = asFill(r.rings);
    for (const [x, y] of [[0.5, 0.5], [1599.5, 999.5], [800, 990], [1599.5, 1]] as const) assert.ok(hitFill(f, x, y), `${tol}: (${x},${y}) incl. page corners`);
    assert.ok(!hitFill(f, 200, 200) && !hitFill(f, 700, 500) && !hitFill(f, 1200, 300), `${tol}: holes`);
    assertUnderInk(r.rings, objs, `open/${tol}`);
  }
});

test('stroke grid: each cell of a tic-tac-toe grid fills separately', () => {
  const x0 = 400, y0 = 300, s = 240, c = s / 3;
  const st = (pts: number[]) => mk({ type: 'stroke', width: 4, points: pts });
  const objs = [
    st([x0 - 5, y0, x0 + s + 5, y0]),
    st([x0 + s, y0 - 5, x0 + s, y0 + s + 5]),
    st([x0 + s + 5, y0 + s, x0 - 5, y0 + s]),
    st([x0, y0 + s + 5, x0, y0 - 5]),
    st([x0 + c, y0 - 15, x0 + c, y0 + s + 15]),
    st([x0 + 2 * c, y0 - 15, x0 + 2 * c, y0 + s + 15]),
    st([x0 - 15, y0 + c, x0 + s + 15, y0 + c]),
    st([x0 - 15, y0 + 2 * c, x0 + s + 15, y0 + 2 * c]),
  ];
  const e = engineFor(objs);
  for (const tol of FILL_GAP_TOLERANCES) {
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++) {
        const cx = x0 + c * (i + 0.5), cy = y0 + c * (j + 0.5);
        const r = e.fill(cx, cy, FILL_GAP_UNITS[tol]);
        assert.equal(r.touchedEdge, false);
        const f = asFill(r.rings);
        const a = area(r.rings);
        assert.ok(Math.abs(a - (c - 1.6) ** 2) < 0.06 * c * c, `${tol} cell ${i},${j}: area ${a}`);
        assert.ok(!hitFill(f, cx + c, cy) && !hitFill(f, cx, cy + c) && hitFill(f, cx - c / 2 + 2.5, cy - c / 2 + 2.5), `${tol} cell ${i},${j}: bounded, corner reached`);
      }
  }
});

test('gap closing: expected leak behaviour per tolerance, seal without bulge', () => {
  // ink-edge openings of 4 and 14 units at the top of each loop
  const g4 = mk({ type: 'stroke', width: 4, points: wobblyLoop(300, 400, 150, 4, { wobble: 0, gapEdge: 4 }) });
  const g14 = mk({ type: 'stroke', width: 4, points: wobblyLoop(900, 400, 150, 4, { wobble: 0, gapEdge: 14 }) });
  const e = engineFor([g4, g14]);
  // Sealed when the opening < about 2g − 1: off seals nothing, small/medium seal 4, large seals 14.
  const expectLeak = { off: [true, true], small: [false, true], medium: [false, true], large: [false, false] } as const;
  for (const tol of FILL_GAP_TOLERANCES) {
    for (const [k, cx] of [[0, 300], [1, 900]] as const) {
      const r = e.fill(cx, 400, FILL_GAP_UNITS[tol]);
      assert.equal(r.touchedEdge, expectLeak[tol][k], `${tol}: loop ${k} leak`);
      const f = asFill(r.rings);
      assert.ok(hitFill(f, cx, 400));
      if (!expectLeak[tol][k]) {
        assert.ok(!hitFill(f, cx, 250 - 5) && !hitFill(f, cx, 250 - 2.5), `${tol}: seal does not bulge out of the gap`);
        assert.ok(hitFill(f, cx, 250 + 6), `${tol}: fill reaches up to the gap`);
        assert.ok(hitFill(f, cx - 20, 250 + 4.5) && hitFill(f, cx + 20, 250 + 4.5), `${tol}: fill reaches the ink beside the gap`);
        // the seal across the opening itself is (by design) not under ink
        assertUnderInk(r.rings, [g4, g14], `gap/${tol}`, (x, y) => Math.abs(x - cx) < (k ? 9 : 4) && Math.abs(y - 250) < 4);
      }
    }
  }
});

test('narrow passage: the gap radius adapts so thin regions still fill', () => {
  const thin = square(200, 200, 600, 214); // free interior ≈ 10 units high
  const e = engineFor([thin]);
  for (const tol of FILL_GAP_TOLERANCES) {
    const r = e.fill(400, 207, FILL_GAP_UNITS[tol]);
    const f = asFill(r.rings);
    assert.equal(r.touchedEdge, false);
    assert.ok(hitFill(f, 205, 207) && hitFill(f, 595, 207) && hitFill(f, 400, 203.5), `${tol}: whole channel`);
    if (tol === 'medium' || tol === 'large') assert.equal(r.adaptive, true);
  }
});

test('preset: every probe behaves as documented at every tolerance', () => {
  const doc = fillPresetDocument();
  const e = engineFor(doc.objects);
  for (const tol of FILL_GAP_TOLERANCES) {
    for (const p of FILL_PRESET_PROBES) {
      const r = e.fill(p.x, p.y, FILL_GAP_UNITS[tol]);
      assert.equal(r.status, 'ok', `${tol}/${p.name}`);
      assert.equal(r.touchedEdge, p.leaks[tol], `${tol}/${p.name}: leak`);
      const f = asFill(r.rings);
      assert.ok(hitFill(f, p.x, p.y), `${tol}/${p.name}: contains tap`);
      if (p.outside && !p.leaks[tol]) assert.ok(!hitFill(f, p.outside[0], p.outside[1]), `${tol}/${p.name}: bounded`);
    }
  }
  const m = new InkModel();
  m.load(doc);
  for (const p of FILL_PRESET_PROBES) if (p.action) assert.equal(planFill(m.list(), p.x, p.y).kind, p.action, p.name);
});

test('tap on ink / outside the page does nothing', () => {
  const sq = square(100, 100, 300, 300, 10);
  const e = engineFor([sq]);
  assert.equal(e.fill(100, 200, 6).status, 'on-ink');
  assert.equal(e.fill(-5, 200, 6).status, 'outside');
});

test('raster cache: incremental for added ink, rebuilt on removal / change', () => {
  const a = square(100, 100, 300, 300), b = circle(700, 500, 100);
  const e = new FillEngine(W, H);
  e.setObjects([a]);
  e.setObjects([a, b]);
  assert.equal(e.rebuilds, 0);
  assert.equal(e.fill(700, 500, 6).touchedEdge, false);
  e.setObjects([a]);
  assert.equal(e.rebuilds, 1);
  assert.equal(e.fill(700, 500, 6).touchedEdge, true);
});

test('recolor of a fill and of a shape; shape fill only when its interior is empty', () => {
  const m = new InkModel({ author: 'me' });
  const e = new FillEngine(W, H);
  m.add({ type: 'stroke', color: '#000', width: 4, points: densePoly([100, 100, 300, 100, 300, 300, 100, 300]) });
  const rect = m.add({ type: 'rect', color: '#000', width: 4, x1: 500, y1: 100, x2: 700, y2: 300 });
  m.add({ type: 'ellipse', color: '#000', width: 4, x1: 800, y1: 100, x2: 1000, y2: 300 });
  m.add({ type: 'stroke', color: '#000', width: 4, points: [850, 200, 950, 200] }); // ink inside the ellipse

  // new fill
  let plan = planFill(m.list(), 200, 200);
  assert.equal(plan.kind, 'compute');
  e.setObjects(m.list());
  const out = addFillObject(m, e.fill(200, 200, 6), '#ff0000');
  assert.equal(out.kind, 'created');
  const fillId = (out as { id: string }).id;
  // recolor it
  plan = planFill(m.list(), 200, 200);
  assert.deepEqual(plan, { kind: 'recolor-fill', id: fillId });
  assert.equal(applyFillPlan(m, plan as never, '#00ff00').changed, true);
  assert.equal(m.get(fillId)!.color, '#00ff00');
  assert.equal(applyFillPlan(m, plan as never, '#00ff00').changed, false, 'same colour: no-op');
  m.undo();
  assert.equal(m.get(fillId)!.color, '#ff0000', 'recolor is one undo step');
  m.redo();

  // rect with an empty interior → shape fill, then recolor the shape
  plan = planFill(m.list(), 600, 200);
  assert.deepEqual(plan, { kind: 'shape-fill', id: rect.id });
  applyFillPlan(m, plan as never, '#0000ff');
  assert.equal((m.get(rect.id) as { fill?: string }).fill, '#0000ff');
  plan = planFill(m.list(), 600, 200);
  assert.deepEqual(plan, { kind: 'recolor-shape', id: rect.id });
  applyFillPlan(m, plan as never, '#123456');
  assert.equal((m.get(rect.id) as { fill?: string }).fill, '#123456');
  m.undo();
  m.undo();
  assert.equal((m.get(rect.id) as { fill?: string }).fill, undefined, 'shape fill undone');
  // the fill moves with the shape
  m.redo();
  m.update({ [rect.id]: translatePatch(m.get(rect.id)!, 50, 0) });
  assert.equal(planFill(m.list(), 720, 200).kind, 'recolor-shape');

  // ellipse with ink inside → a computed fill object instead
  assert.equal(planFill(m.list(), 900, 150).kind, 'compute');

  // ink drawn over an existing fill → new fill rather than recolor
  m.add({ type: 'stroke', color: '#000', width: 4, points: [100, 200, 300, 200] });
  assert.equal(planFill(m.list(), 200, 150).kind, 'compute');
});

test('undo/redo of a fill is one step; JSON round trip and SVG include fills', () => {
  const m = new InkModel();
  const e = new FillEngine(W, H);
  m.add({ type: 'stroke', color: '#000', width: 4, points: densePoly([100, 100, 300, 100, 300, 300, 100, 300]) });
  const r = m.add({ type: 'rect', color: '#000', width: 4, x1: 500, y1: 100, x2: 700, y2: 300 });
  m.update({ [r.id]: { fill: '#00f' } as Partial<InkObject> });
  e.setObjects(m.list());
  const out = addFillObject(m, e.fill(200, 200, 6), '#f00');
  const id = (out as { id: string }).id;
  assert.equal(m.size, 3);
  m.undo();
  assert.equal(m.has(id), false);
  m.redo();
  assert.equal(m.has(id), true);
  const f = m.get(id) as FillObject;
  assert.ok(f.rings[0]!.every((v) => v * 8 === Math.round(v * 8)), 'quantised to 1/8 unit');

  const json = JSON.parse(JSON.stringify(m.toJSON(W, H)));
  const m2 = new InkModel();
  assert.equal(m2.load(json), 3);
  assert.deepEqual(m2.toJSON(W, H), m.toJSON(W, H));
  assert.equal((m2.get(r.id) as { fill?: string }).fill, '#00f');

  const svg = documentToSVG(m.toJSON(W, H), '#fff');
  const iFill = svg.indexOf('fill-rule="evenodd"'), iStroke = svg.indexOf('stroke-linecap="round"');
  assert.ok(iFill > 0 && iStroke > iFill, 'fill path present and beneath the ink');
  assert.match(svg, /<rect [^>]*fill="#00f" stroke="none"/);
});

test('geometry for fills: hit, lasso (fully inside), move; never hit as ink', () => {
  const sq = square(100, 100, 300, 300);
  const e = engineFor([sq]);
  const f = { ...asFill(e.fill(200, 200, 6).rings), id: 'x' };
  assert.ok(hitFill(f, 200, 200));
  assert.equal(hitTest(f, 200, 200, 5, 'area'), false, 'fills are not ink');
  assert.ok(inLasso(f, [90, 90, 310, 90, 310, 310, 90, 310]));
  assert.ok(!inLasso(f, [90, 90, 250, 90, 250, 310, 90, 310]), 'partly inside → not selected');
  const moved = { ...f, ...translatePatch(f, 1000, 0) } as FillObject;
  assert.ok(hitFill(moved, 1200, 200) && !hitFill(moved, 200, 200));
});

// ---------------------------------------------------------------- two clients over the server

let srv: InkServer;
const open: TestClient[] = [];
before(async () => {
  srv = await createInkServer({ port: 0, host: '127.0.0.1', storage: new MemoryStorage(), saveDebounceMs: 20, roomIdleMs: 50, log: () => {} });
});
after(async () => {
  for (const c of open) c.close();
  await srv.close();
});

test('two clients: a fill syncs, recolor converges, undo is per user', async () => {
  const A = makeClient(srv.port, 'fill-sync', 'A');
  const B = makeClient(srv.port, 'fill-sync', 'B');
  open.push(A, B);
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  A.model.load(fillPresetDocument());
  await waitFor(() => B.model.size === A.model.size);
  const e = new FillEngine(W, H);
  e.setObjects(A.model.list());
  const out = addFillObject(A.model, e.fill(510, 260, FILL_GAP_UNITS.medium), '#30a46c');
  const id = (out as { id: string }).id;
  await waitFor(() => B.model.has(id), 3000, 'fill on B');
  assert.deepEqual((B.model.get(id) as FillObject).rings, (A.model.get(id) as FillObject).rings);
  // B recolors A's fill and fills the rect; A concurrently fills the grid
  const plan = planFill(B.model.list(), 510, 260);
  assert.equal(plan.kind, 'recolor-fill');
  applyFillPlan(B.model, plan as never, '#e5484d');
  applyFillPlan(B.model, planFill(B.model.list(), 520, 660) as never, '#f5b400');
  addFillObject(A.model, e.fill(195, 665, 6), '#0090ff');
  await waitFor(() => snapshot(A.model) === snapshot(B.model), 3000, 'convergence');
  assert.equal(A.model.get(id)!.color, '#e5484d');
  assert.equal((A.model.get('p-rect') as { fill?: string }).fill, '#f5b400');
  // B's undo only reverts B's shape fill
  B.model.undo();
  await waitFor(() => (A.model.get('p-rect') as { fill?: string }).fill === undefined);
  assert.equal(A.model.get(id)!.color, '#e5484d');
  assert.equal(A.model.list().filter((o) => o.type === 'fill').length, 2);
});
