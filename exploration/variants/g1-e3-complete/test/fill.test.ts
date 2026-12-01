import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { FillEngine, GAP_EPS, pointInRings, ringsBounds, tuck, type FillResult, type FillTarget } from '../src/core/fill.js';
import { fillTap } from '../src/core/fill-tool.js';
import { InkModel, sanitizeObject } from '../src/core/model.js';
import { inLasso, translatePatch } from '../src/core/geometry.js';
import { documentToSVG } from '../src/core/render.js';
import type { InkObject } from '../src/core/types.js';
import { createInkServer, type InkServer } from '../src/server/server.js';
import { MemoryStorage } from '../src/server/storage.js';
import { fillPreset, FILL_PRESET_TAPS } from '../demo/fill-preset.js';
import { makeClient, snapshot, waitFor, type TestClient } from './helpers.js';

const W = 1600, H = 1000;
let zc = 0;

function square(id: string, x0: number, y0: number, s: number, width = 4): InkObject {
  const c = [x0, y0, x0 + s, y0, x0 + s, y0 + s, x0, y0 + s, x0, y0];
  const pts: number[] = [];
  for (let k = 0; k < 4; k++)
    for (let i = 0; i < s / 10; i++) pts.push(c[k * 2]! + ((c[k * 2 + 2]! - c[k * 2]!) * i * 10) / s, c[k * 2 + 1]! + ((c[k * 2 + 3]! - c[k * 2 + 1]!) * i * 10) / s);
  pts.push(x0, y0, x0 + 10, y0);
  return { id, type: 'stroke', author: 't', color: '#000', z: ++zc, width, points: pts };
}

/** Circle stroke; `gap` = angular gap in centre-line units (0 = closed with overlap). */
function circle(id: string, cx: number, cy: number, r: number, width = 4, gap = 0): InkObject {
  const half = gap ? Math.asin(gap / 2 / r) : -0.15;
  const a0 = -Math.PI / 2 + half, a1 = (3 * Math.PI) / 2 - half;
  const n = Math.ceil(((a1 - a0) * r) / 6);
  const pts: number[] = [];
  for (let i = 0; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    pts.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
  }
  return { id, type: 'stroke', author: 't', color: '#000', z: ++zc, width, points: pts };
}

const line = (id: string, x1: number, y1: number, x2: number, y2: number, width = 4): InkObject => ({ id, type: 'line', author: 't', color: '#000', z: ++zc, width, x1, y1, x2, y2 });

function engineFor(objs: InkObject[]) {
  const e = new FillEngine();
  e.setAll(objs);
  return (x: number, y: number, t: FillTarget | null = null) => e.compute(x, y, W, H, t);
}

const inFill = (r: FillResult, x: number, y: number) => pointInRings(r.rings, x, y);

test('closed square: the fill is inside only, tucked under the ink (no halo)', () => {
  for (const w of [4, 1, 20]) {
    const fill = engineFor([square('sq', 100, 100, 200, w)]);
    const r = fill(200, 200);
    assert.equal(r.onInk, false);
    assert.equal(r.touchedEdge, false);
    assert.equal(r.rings.length, 1, 'one ring, no holes');
    const inner = 200 - w - 2 * GAP_EPS;
    assert.ok(Math.abs(r.rawArea - inner * inner) / (inner * inner) < 0.01, `free area ≈ interior (w=${w}): ${r.rawArea} vs ${inner * inner}`);
    assert.ok(!inFill(r, 50, 50) && !inFill(r, 350, 200), 'nothing outside the square');
    // Tuck: the fill reaches into the ink by more than half the width, but never past its far edge.
    const innerEdge = 100 + w / 2;
    assert.ok(inFill(r, innerEdge - 0.45 * w, 200), `fill extends under the ink (w=${w})`);
    assert.ok(!inFill(r, 100 - w / 2 - 0.05, 200), `fill stays under the ink (w=${w})`);
    const b = ringsBounds(r.rings);
    assert.ok(b.x >= 100 - w / 2 && b.x <= innerEdge - 0.5 * w + 0.2, `left bound ${b.x} within the ink`);
    assert.ok(Math.abs(tuck(w) - (0.6 * w + GAP_EPS)) < 1e-9);
  }
});

test('nested rings: centre disc, annulus with a hole, background with a hole', () => {
  const fill = engineFor([circle('outer', 500, 500, 200), circle('inner', 500, 500, 80)]);
  const disc = fill(500, 500);
  assert.equal(disc.touchedEdge, false);
  assert.equal(disc.rings.length, 1);
  assert.ok(!inFill(disc, 500, 360), 'disc does not include the annulus');

  const ann = fill(500, 360);
  assert.equal(ann.touchedEdge, false);
  assert.equal(ann.keptHoles, 1, 'annulus keeps the inner disc as a hole');
  assert.equal(ann.rings.length, 2);
  assert.ok(inFill(ann, 500, 360) && inFill(ann, 640, 500));
  assert.ok(!inFill(ann, 500, 500), 'hole where the inner disc is');
  assert.ok(!inFill(ann, 100, 100), 'nothing outside the outer circle');

  const bg = fill(20, 20);
  assert.equal(bg.touchedEdge, true, 'open area reaches the page edge');
  assert.equal(bg.keptHoles, 1, 'one hole: the enclosed ring');
  assert.ok(inFill(bg, 20, 20) && inFill(bg, 1500, 900));
  assert.ok(!inFill(bg, 500, 500) && !inFill(bg, 500, 360), 'does not paint over enclosed areas');
});

test('open area: reaches the edge, holes only where areas are enclosed; ink-only blobs are covered', () => {
  const fill = engineFor([square('sq', 100, 100, 200), line('scribble', 800, 500, 900, 520), circle('c', 1200, 300, 100)]);
  const r = fill(700, 800);
  assert.equal(r.touchedEdge, true);
  assert.equal(r.holes, 3, 'free component has three holes (square, scribble, circle)');
  assert.equal(r.keptHoles, 2, 'the isolated scribble is pure ink: its hole is dropped');
  assert.ok(inFill(r, 850, 510), 'fill continues beneath the isolated stroke');
  assert.ok(!inFill(r, 200, 200) && !inFill(r, 1200, 300), 'enclosed areas stay unfilled');
  assert.ok(inFill(r, 1, 1) && inFill(r, 1599, 999), 'reaches all corners');
});

test('stroke grid: overlapping strokes form 9 separate cells', () => {
  const x0 = 400, y0 = 200, s = 300;
  const objs = [square('box', x0, y0, s), line('v1', x0 + 100, y0 - 15, x0 + 100, y0 + s + 15), line('v2', x0 + 200, y0 - 15, x0 + 200, y0 + s + 15), line('h1', x0 - 15, y0 + 100, x0 + s + 15, y0 + 100), line('h2', x0 - 15, y0 + 200, x0 + s + 15, y0 + 200)];
  const fill = engineFor(objs);
  const centers: Array<[number, number]> = [];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) centers.push([x0 + 50 + i * 100, y0 + 50 + j * 100]);
  for (const [cx, cy] of centers) {
    const r = fill(cx, cy);
    assert.equal(r.touchedEdge, false);
    const cell = (100 - 4 - 2 * GAP_EPS) ** 2;
    assert.ok(Math.abs(r.rawArea - cell) / cell < 0.03, `cell area ${r.rawArea} ≈ ${cell}`);
    for (const [ox, oy] of centers) if (ox !== cx || oy !== cy) assert.ok(!inFill(r, ox, oy), 'cell does not leak into its neighbours');
  }
  // The outside of the box reaches the edge; the small stubs poking out are covered.
  const out = fill(100, 100);
  assert.equal(out.touchedEdge, true);
  assert.equal(out.keptHoles, 1);
});

test('gap case: a visible 4-unit gap leaks (expected for F3); sub-pixel gaps are sealed', () => {
  const w = 4;
  // Centre-line gap = visible gap + width.
  const leaky = engineFor([circle('g', 500, 500, 150, w, 4 + w)])(500, 500);
  assert.equal(leaky.touchedEdge, true, '4-unit gap: the fill flows out and fills the background');
  const small = engineFor([circle('g', 500, 500, 150, w, 1 + w)])(500, 500);
  assert.equal(small.touchedEdge, true, '1-unit gap still leaks');
  const tiny = engineFor([circle('g', 500, 500, 150, w, 0.4 + w)])(500, 500);
  assert.equal(tiny.touchedEdge, false, '0.4-unit gap (< 2·GAP_EPS) is sealed');
});

test('tap on ink or outside the page gives no region', () => {
  const fill = engineFor([square('sq', 100, 100, 200, 10)]);
  assert.equal(fill(100, 200).onInk, true);
  assert.equal(fill(-5, 10).onInk, true);
});

test('fill objects: sanitize, JSON round-trip, move, lasso, SVG order', () => {
  const m = new InkModel();
  m.add(square('sq', 100, 100, 200) as never);
  const r = engineFor(m.list() as InkObject[])(200, 200);
  const f = m.add({ type: 'fill', color: '#ff0000', rings: r.rings });
  assert.equal(m.get(f.id)!.type, 'fill');
  const m2 = new InkModel();
  m2.load(JSON.parse(JSON.stringify(m.toJSON(W, H))));
  assert.deepEqual(m2.toJSON(W, H), m.toJSON(W, H));
  assert.equal(sanitizeObject({ id: 'x', type: 'fill', rings: [[0, 0, 1]] }), null, 'degenerate rings rejected');
  assert.equal(sanitizeObject({ id: 'x', type: 'fill', rings: [[0, 0, 1, 'a', 2, 2]] }), null);
  const moved = translatePatch(m.get(f.id)!, 10, -5) as { rings: number[][] };
  assert.equal(moved.rings[0]![0], (m.get(f.id) as { rings: number[][] }).rings[0]![0]! + 10);
  assert.ok(inLasso(m.get(f.id)!, [90, 90, 320, 90, 320, 320, 90, 320]), 'lasso around the bounds selects the fill');
  assert.ok(!inLasso(m.get(f.id)!, [150, 90, 320, 90, 320, 320, 150, 320]), 'partly outside: not selected');
  const svg = documentToSVG(m.toJSON(W, H), '#fff');
  assert.match(svg, /<g class="fills"><path d="M[^"]+Z" fill="#ff0000" fill-rule="evenodd"\/><\/g><path d="M/, 'fills are emitted before the ink');
  // Shape fill in SVG
  const m3 = new InkModel();
  m3.add({ type: 'rect', color: '#000', width: 2, x1: 0, y1: 0, x2: 50, y2: 50, fill: '#00ff00' } as never);
  assert.match(documentToSVG(m3.toJSON(W, H)), /<g class="fills"><rect [^>]*fill="#00ff00"\/><\/g><rect [^>]*fill="none"/);
});

test('recolor of a fill (fast path and after newer ink) and of a shape', () => {
  const m = new InkModel();
  const e = new FillEngine();
  m.onChange((i) => {
    for (const id of i.removed) e.remove(id);
    for (const id of [...i.added, ...i.updated]) {
      const o = m.get(id);
      if (o) e.upsert(o);
    }
  });
  const compute = (x: number, y: number, t: FillTarget | null = null) => e.compute(x, y, W, H, t);
  m.add(square('sq', 100, 100, 200) as never);
  const a = fillTap(m, compute, 200, 200, '#ff0000');
  assert.equal(a.decision.kind, 'new');
  const n = m.size;
  const b = fillTap(m, compute, 150, 250, '#0000ff');
  assert.equal(b.decision.kind, 'recolor');
  assert.equal(b.id, a.id);
  assert.equal(b.result, null, 'fast path: no geometry needed');
  assert.equal(m.get(a.id!)!.color, '#0000ff');
  assert.equal(m.size, n, 'recolor does not add objects');
  // Newer ink that overlaps the fill's bounds but does not split it → geometry runs, still a recolor.
  m.add({ type: 'line', color: '#000', width: 4, x1: 280, y1: 150, x2: 330, y2: 150 });
  const d = fillTap(m, compute, 200, 250, '#ffff00');
  assert.equal(d.decision.kind, 'recolor');
  assert.notEqual(d.result, null, 'geometry was needed');
  assert.equal(d.id, a.id);
  // Newer ink splits the fill: tapping one half creates a new fill on top instead of recoloring.
  m.add({ type: 'line', color: '#000', width: 4, x1: 90, y1: 200, x2: 310, y2: 200 });
  const c = fillTap(m, compute, 200, 150, '#00ff00');
  assert.equal(c.decision.kind, 'new');
  assert.notEqual(c.id, a.id);
  assert.equal(m.get(a.id!)!.color, '#ffff00');

  // Shapes: an empty rect gets its fill property; a second tap recolors it.
  const rect = m.add({ type: 'rect', color: '#000', width: 4, x1: 600, y1: 100, x2: 900, y2: 300 });
  const s1 = fillTap(m, compute, 750, 200, '#123456');
  assert.equal(s1.decision.kind, 'shape');
  assert.equal((m.get(rect.id) as { fill?: string }).fill, '#123456');
  const s2 = fillTap(m, compute, 700, 150, '#654321');
  assert.equal(s2.decision.kind, 'recolor');
  assert.equal((m.get(rect.id) as { fill?: string }).fill, '#654321');
  // An ellipse with a stroke inside gets a fill object instead.
  const ell = m.add({ type: 'ellipse', color: '#000', width: 4, x1: 1000, y1: 100, x2: 1400, y2: 400 });
  m.add({ type: 'line', color: '#000', width: 4, x1: 1150, y1: 250, x2: 1250, y2: 250 });
  const s3 = fillTap(m, compute, 1100, 250, '#abcdef');
  assert.equal(s3.decision.kind, 'new');
  assert.equal((m.get(ell.id) as { fill?: string }).fill, undefined);
});

test('undo/redo: each fill and each recolor is one step', () => {
  const m = new InkModel();
  m.add(square('sq', 100, 100, 200) as never);
  const e = new FillEngine();
  const compute = (x: number, y: number, t: FillTarget | null = null) => {
    e.setAll(m.list());
    return e.compute(x, y, W, H, t);
  };
  const a = fillTap(m, compute, 200, 200, '#ff0000');
  assert.ok(m.has(a.id!));
  fillTap(m, compute, 200, 200, '#0000ff');
  assert.equal(m.get(a.id!)!.color, '#0000ff');
  m.undo();
  assert.equal(m.get(a.id!)!.color, '#ff0000', 'undo reverts only the recolor');
  m.undo();
  assert.equal(m.has(a.id!), false, 'second undo removes the fill');
  assert.equal(m.size, 1);
  m.redo();
  assert.equal(m.get(a.id!)!.color, '#ff0000');
  m.redo();
  assert.equal(m.get(a.id!)!.color, '#0000ff');
  // Shape fill property is undoable too.
  const rect = m.add({ type: 'rect', color: '#000', width: 4, x1: 600, y1: 100, x2: 900, y2: 300 });
  fillTap(m, compute, 750, 200, '#00ff00');
  assert.equal((m.get(rect.id) as { fill?: string }).fill, '#00ff00');
  m.undo();
  assert.equal((m.get(rect.id) as { fill?: string }).fill, undefined);
  assert.ok(m.has(rect.id));
});

test('preset: every item fills as specified', () => {
  const doc = fillPreset();
  const run = (p: { x: number; y: number }) => {
    const m = new InkModel();
    m.load(doc);
    const e = new FillEngine();
    e.setAll(m.list());
    const res = fillTap(m, (x, y, t) => e.compute(x, y, W, H, t), p.x, p.y, '#e5484d');
    return { ...res, r: res.result!, m };
  };
  const T = FILL_PRESET_TAPS;
  for (const k of ['loop', 'ringCenter', 'ringAnnulus', 'gridCenter', 'gridCorner', 'thin', 'thick'] as const) {
    const { decision, r } = run(T[k]);
    assert.equal(decision.kind, 'new', k);
    assert.equal(r.touchedEdge, false, `${k} is enclosed`);
  }
  assert.equal(run(T.ringAnnulus).r.keptHoles, 1, 'ring annulus has the inner disc as a hole');
  assert.equal(run(T.ringAnnulus).r.rings.length, 2, 'annulus: outer ring + hole, no slivers');
  for (const k of ['loop', 'ringCenter', 'gridCenter', 'thin', 'thick'] as const) assert.equal(run(T[k]).r.rings.length, 1, `${k}: a single ring (no seam slivers)`);
  // A tap on visible ink is never a fill, even where fills are tucked beneath it.
  {
    const m = new InkModel();
    m.load(doc);
    const e = new FillEngine();
    e.setAll(m.list());
    const compute = (x: number, y: number, t: FillTarget | null = null) => e.compute(x, y, W, H, t);
    fillTap(m, compute, T.thick.x, T.thick.y, '#111111');
    fillTap(m, compute, T.background.x, T.background.y, '#222222');
    const n = m.size;
    const t = fillTap(m, compute, 1280, 550, '#333333');
    assert.equal(t.decision.kind, 'recolor-ink', 'centre-line of the thick loop (SPEC §17)');
    assert.equal(m.size, n, 'no new object');
    assert.deepEqual(m.list().filter((o) => o.color === '#333333').map((o) => o.id), [t.id], 'only the loop is recolored');
    assert.notEqual(m.get(t.id!)!.type, 'fill');
  }
  assert.equal(run(T.rect).decision.kind, 'shape');
  assert.equal(run(T.ellipse).decision.kind, 'shape');
  const gap = run(T.gapLoop);
  assert.equal(gap.r.touchedEdge, true, 'the ~4-unit gap leaks into the background (F3 behaviour)');
  const bg = run(T.background);
  assert.equal(bg.r.touchedEdge, true);
  assert.equal(bg.r.keptHoles, 7, 'background has a hole for each of the 7 enclosing items');
  assert.ok(pointInRings(bg.r.rings, T.onText.x, T.onText.y), 'text is not a boundary: the fill passes beneath it');
  for (const k of ['loop', 'ringCenter', 'ringAnnulus', 'gridCenter', 'rect', 'ellipse', 'thin', 'thick'] as const) assert.ok(!pointInRings(bg.r.rings, T[k].x, T[k].y), `background does not cover ${k}`);
});

// ------------------------------------------------------------------ two clients via the server

let srv: InkServer;
const open: TestClient[] = [];
before(async () => {
  srv = await createInkServer({ port: 0, host: '127.0.0.1', storage: new MemoryStorage(), saveDebounceMs: 20, roomIdleMs: 50, log: () => {} });
});
after(async () => {
  for (const c of open) c.close();
  await srv.close();
});

test('two clients: a fill syncs and converges, concurrent recolors converge', async () => {
  const A = makeClient(srv.port, 'fill-sync', 'A');
  const B = makeClient(srv.port, 'fill-sync', 'B');
  open.push(A, B);
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  A.model.add(square('sq', 100, 100, 200) as never);
  const rect = A.model.add({ type: 'rect', color: '#000', width: 4, x1: 600, y1: 100, x2: 900, y2: 300 });
  await waitFor(() => B.model.size === 2);
  const engine = (m: InkModel) => (x: number, y: number) => {
    const e = new FillEngine();
    e.setAll(m.list());
    return e.compute(x, y, W, H);
  };
  const f = fillTap(A.model, engine(A.model), 200, 200, '#ff0000');
  await waitFor(() => B.model.has(f.id!), 3000, 'fill on B');
  assert.deepEqual(B.model.get(f.id!), A.model.get(f.id!), 'identical fill object on both clients');
  // B fills the rect (shape property) while A recolors the fill.
  fillTap(B.model, engine(B.model), 750, 200, '#00ff00');
  fillTap(A.model, engine(A.model), 200, 200, '#0000ff');
  // Concurrent recolors of the same fill from both sides.
  A.model.update({ [f.id!]: { color: '#111111' } as never });
  B.model.update({ [f.id!]: { color: '#222222' } as never });
  await waitFor(() => snapshot(A.model) === snapshot(B.model) && (A.model.get(rect.id) as { fill?: string }).fill === '#00ff00', 3000, 'convergence');
  assert.ok(['#111111', '#222222'].includes(A.model.get(f.id!)!.color));
  // B's undo only reverts B's own step (its last recolor), never A's fill.
  B.model.undo();
  await waitFor(() => snapshot(A.model) === snapshot(B.model));
  assert.ok(A.model.has(f.id!));
});

test('merged-ink tile cache gives the same regions as raw outlines', () => {
  let seed = 99;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const objs: InkObject[] = [...fillPreset().objects];
  for (let i = 0; i < 300; i++) {
    let x = 700 + rnd() * 900, y = 650 + rnd() * 350, a = rnd() * 7;
    const pts: number[] = [];
    for (let k = 0; k < 25; k++) {
      pts.push(x, y);
      a += (rnd() - 0.5) * 0.9;
      x += Math.cos(a) * 6;
      y += Math.sin(a) * 6;
    }
    objs.push({ id: 'r' + i, type: 'stroke', author: 't', color: '#000', z: 100 + i, width: 2 + (i % 4), points: pts });
  }
  const raw = new FillEngine();
  raw.useTiles = false;
  raw.setAll(objs);
  const tiled = new FillEngine();
  tiled.setAll(objs);
  while (!tiled.warm(1e9));
  const taps: Array<[number, number]> = [...Object.values(FILL_PRESET_TAPS).map((p) => [p.x, p.y] as [number, number]), [1400, 300], [5, 995]];
  for (let i = 0; i < 25; i++) taps.push([700 + rnd() * 900, 650 + rnd() * 350]);
  for (const [x, y] of taps) {
    const a = raw.compute(x, y, W, H), b = tiled.compute(x, y, W, H);
    assert.ok(b.stats.tilesCached > 0 || b.stats.objectsConsidered === 0, `tiles used at ${x},${y}: ${JSON.stringify(b.stats)}`);
    assert.equal(b.onInk, a.onInk, `onInk at ${x},${y}`);
    assert.equal(b.touchedEdge, a.touchedEdge, `edge at ${x},${y}`);
    assert.equal(b.keptHoles, a.keptHoles, `holes at ${x},${y}`);
    assert.ok(Math.abs(b.rawArea - a.rawArea) <= 0.002 * a.rawArea + 1, `area at ${x},${y}: ${b.rawArea} vs ${a.rawArea}`);
  }
  // Edits invalidate only their tiles; results stay correct after an upsert and a removal.
  tiled.upsert({ id: 'cut', type: 'line', author: 't', color: '#000', z: 999, width: 4, x1: 90, y1: 220, x2: 310, y2: 220 });
  tiled.warm(1e9);
  const half = tiled.compute(200, 180, W, H);
  assert.ok(half.rawArea < 0.6 * raw.compute(200, 180, W, H).rawArea, 'new line splits the loop');
  tiled.remove('cut');
  assert.ok(Math.abs(tiled.compute(200, 180, W, H).rawArea - raw.compute(200, 180, W, H).rawArea) < 2);
});
