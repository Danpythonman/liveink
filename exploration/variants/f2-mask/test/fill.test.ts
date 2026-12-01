/** Paint bucket (variant F2, raster mask) — synthetic documents, FILL-SPEC §3. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { InkModel } from '../src/core/model.js';
import { applyFill, computeFillRegion, rasterizeInk } from '../src/core/fill.js';
import { decodeMaskBytes, decodedMask, encodeMask, maskHit, rleDecode, rleEncode } from '../src/core/mask.js';
import { documentToSVG } from '../src/core/render.js';
import { hitTest, inLasso, translatePatch } from '../src/core/geometry.js';
import { createInkServer, type InkServer } from '../src/server/server.js';
import { MemoryStorage } from '../src/server/storage.js';
import { FILL_TEST_TAPS, fillTestDocument } from '../demo/fill-preset.js';
import { makeClient, snapshot, waitFor, type TestClient } from './helpers.js';
import type { FillObject, InkObject, ShapeObject } from '../src/core/types.js';

const W = 1600, H = 1000;

/** Closed polyline stroke through the given corners (densified like a real pen stroke). */
function poly(pts: number[], width = 4, close = true): Omit<Extract<InkObject, { type: 'stroke' }>, 'id' | 'author' | 'z'> {
  const p = close ? [...pts, pts[0]!, pts[1]!] : pts;
  const out: number[] = [p[0]!, p[1]!];
  for (let i = 0; i + 3 < p.length; i += 2) {
    const n = Math.max(1, Math.ceil(Math.hypot(p[i + 2]! - p[i]!, p[i + 3]! - p[i + 1]!) / 8));
    for (let k = 1; k <= n; k++) out.push(p[i]! + ((p[i + 2]! - p[i]!) * k) / n, p[i + 1]! + ((p[i + 3]! - p[i + 1]!) * k) / n);
  }
  return { type: 'stroke', color: '#000', width, points: out };
}
function circle(cx: number, cy: number, r: number, width = 4) {
  const pts: number[] = [];
  for (let i = 0; i <= 96; i++) pts.push(cx + r * Math.cos((i / 96) * 2 * Math.PI), cy + r * Math.sin((i / 96) * 2 * Math.PI));
  return { type: 'stroke' as const, color: '#000', width, points: [...pts, pts[2]!, pts[3]!] };
}
const fills = (m: InkModel) => m.list().filter((o): o is FillObject => o.type === 'fill');
const area = (f: FillObject) => decodedMask(f)!.count / (f.res * f.res);

test('mask codec: RLE round-trip, deflate, corrupt data rejected', () => {
  const w = 37, h = 11;
  const bits = new Uint8Array(w * h);
  for (let i = 0; i < bits.length; i++) bits[i] = (i * 7) % 5 < 2 || (i > 100 && i < 300) ? 1 : 0;
  const rle = rleEncode(bits, w, 0, 0, w, h);
  assert.deepEqual(rleDecode(rle, w, h), bits);
  const { mask } = encodeMask(bits, w, 0, 0, w, h);
  assert.deepEqual(decodeMaskBytes(mask, w, h), bits);
  assert.throws(() => rleDecode(rle.subarray(0, rle.length - 3), w, h));
  assert.throws(() => decodeMaskBytes(new Uint8Array([1, 2, 3, 4]), w, h));
});

test('closed square: fill is inside only and tucks under the ink', () => {
  const m = new InkModel();
  m.add(poly([100, 100, 300, 100, 300, 300, 100, 300]));
  const r = applyFill(m, W, H, 200, 200, '#f00');
  assert.equal(r.stats.outcome, 'filled');
  assert.equal(r.stats.touchesEdge, false);
  const [f] = fills(m);
  assert.ok(f);
  assert.ok(maskHit(f, 200, 200) && maskHit(f, 105, 105) && maskHit(f, 295, 200));
  assert.ok(maskHit(f, 100.2, 200), 'dilated under the stroke (to about its centre line)');
  assert.ok(!maskHit(f, 103, 50) && !maskHit(f, 50, 200) && !maskHit(f, 303, 200), 'nothing outside the square');
  // Inner area of a 200×200 square with 4-wide stroke ≈ 196² (+ ≤2 px dilation per side).
  const a = area(f);
  assert.ok(a > 196 * 196 && a < 201 * 201, `area ${a}`);
  assert.ok(r.stats.bytes > 0 && r.stats.bytes < 600, `stored ${r.stats.bytes} bytes`);
});

test('nested rings: the band between two circles, not the centre or outside', () => {
  const m = new InkModel();
  m.add(circle(500, 500, 200));
  m.add(circle(500, 500, 100));
  assert.equal(applyFill(m, W, H, 500, 350, '#0f0').stats.outcome, 'filled');
  const [ring] = fills(m);
  assert.ok(maskHit(ring!, 500, 350) && maskHit(ring!, 650, 500));
  assert.ok(!maskHit(ring!, 500, 500), 'centre is a hole');
  assert.ok(!maskHit(ring!, 500, 250), 'outside the outer circle');
  assert.equal(applyFill(m, W, H, 500, 500, '#00f').stats.outcome, 'filled');
  assert.equal(fills(m).length, 2);
  assert.ok(!maskHit(fills(m)[1]!, 500, 350), 'centre fill does not cover the band');
});

test('open area: fill reaches the page edge and has holes', () => {
  const m = new InkModel();
  m.add(poly([100, 100, 300, 100, 300, 300, 100, 300]));
  m.add(circle(800, 500, 80));
  const r = applyFill(m, W, H, 1000, 900, '#888');
  assert.equal(r.stats.outcome, 'background');
  assert.equal(r.stats.touchesEdge, true);
  const [f] = fills(m);
  assert.equal(f!.mw, W);
  assert.equal(f!.mh, H);
  assert.ok(maskHit(f!, 0.5, 0.5) && maskHit(f!, 1599.5, 999.5) && maskHit(f!, 50, 200));
  assert.ok(!maskHit(f!, 200, 200), 'square interior is a hole');
  assert.ok(!maskHit(f!, 800, 500), 'circle interior is a hole');
  assert.ok(r.stats.bytes < 8000, `background mask stored in ${r.stats.bytes} bytes`);
});

test('stroke grid: each cell is its own region', () => {
  const m = new InkModel();
  m.add(poly([100, 100, 400, 100, 400, 400, 100, 400]));
  for (const k of [200, 300]) {
    m.add(poly([k, 90, k, 410], 4, false));
    m.add(poly([90, k, 410, k], 4, false));
  }
  for (const cy of [150, 250, 350]) for (const cx of [150, 250, 350]) assert.equal(applyFill(m, W, H, cx, cy, '#f0f').stats.outcome, 'filled');
  const fs = fills(m);
  assert.equal(fs.length, 9);
  for (const f of fs) {
    const a = area(f);
    assert.ok(a > 92 * 92 && a < 101 * 101, `cell area ${a}`);
  }
  assert.ok(maskHit(fs[4]!, 250, 250) && !maskHit(fs[4]!, 150, 150));
});

test('gap case (F2: no gap closing): a 4-unit gap leaks into the background', () => {
  const m = new InkModel();
  const doc = fillTestDocument();
  m.load({ ...doc, objects: doc.objects.filter((o) => o.id.includes('-gap-')) });
  const r = applyFill(m, W, H, 560, 250, '#f00');
  assert.equal(r.stats.outcome, 'background', 'documented behaviour: the region leaks through the gap');
  const [f] = fills(m);
  assert.ok(maskHit(f!, 560, 250) && maskHit(f!, 10, 10));
  // Any visible gap of about one mask pixel (1 unit at res 1) or more leaks; ends whose caps
  // touch or overlap are sealed.
  const m2 = new InkModel();
  m2.add({ type: 'stroke', color: '#000', width: 4, points: [100, 100, 300, 100, 300, 300, 100, 300, 100, 103.5] });
  assert.equal(applyFill(m2, W, H, 200, 200, '#f00').stats.outcome, 'filled', 'touching caps are sealed');
  const m3 = new InkModel();
  m3.add({ type: 'stroke', color: '#000', width: 4, points: [100, 100, 300, 100, 300, 300, 100, 300, 100, 106] });
  assert.equal(applyFill(m3, W, H, 200, 200, '#f00').stats.outcome, 'background', 'a 2-unit gap leaks');
});

test('recolor: tapping a fill recolors it; shapes get their own fill', () => {
  const m = new InkModel();
  m.add(poly([100, 100, 300, 100, 300, 300, 100, 300]));
  const rect = m.add({ type: 'rect', color: '#000', width: 2, x1: 500, y1: 100, x2: 700, y2: 300 }) as ShapeObject;
  const ell = m.add({ type: 'ellipse', color: '#000', width: 2, x1: 800, y1: 100, x2: 1000, y2: 300 }) as ShapeObject;
  const a = applyFill(m, W, H, 200, 200, '#f00');
  const b = applyFill(m, W, H, 210, 190, '#00f');
  assert.equal(b.stats.outcome, 'recolor-fill');
  assert.equal(b.id, a.id);
  assert.equal(fills(m).length, 1);
  assert.equal(m.get(a.id!)!.color, '#00f');
  assert.equal(applyFill(m, W, H, 210, 190, '#00f').stats.outcome, 'same-color');

  assert.equal(applyFill(m, W, H, 600, 200, '#0f0').stats.outcome, 'shape-fill');
  assert.equal((m.get(rect.id) as ShapeObject).fill, '#0f0');
  assert.equal(fills(m).length, 1, 'no fill object for an empty shape');
  assert.equal(applyFill(m, W, H, 650, 150, '#ff0').stats.outcome, 'recolor-shape');
  assert.equal((m.get(rect.id) as ShapeObject).fill, '#ff0');
  assert.equal(applyFill(m, W, H, 900, 200, '#0ff').stats.outcome, 'shape-fill');
  // The shape fill moves with the shape.
  m.update({ [rect.id]: translatePatch(m.get(rect.id)!, 300, 400) });
  assert.equal((m.get(rect.id) as ShapeObject).fill, '#ff0');
  // A rect with ink inside gets a fill object (region), not a shape fill.
  m.add({ type: 'rect', color: '#000', width: 2, x1: 100, y1: 500, x2: 400, y2: 800 });
  m.add(poly([150, 550, 250, 550, 250, 650, 150, 650]));
  assert.equal(applyFill(m, W, H, 350, 750, '#123456').stats.outcome, 'filled');
  assert.ok(!maskHit(fills(m).at(-1)!, 200, 600), 'inner loop is a hole');
  // Tapping on ink does nothing.
  assert.equal(applyFill(m, W, H, 100, 200, '#000').stats.outcome, 'on-ink');
  void ell;
});

test('undo/redo: each fill and recolor is one step', () => {
  const m = new InkModel();
  m.add(poly([100, 100, 300, 100, 300, 300, 100, 300]));
  const r = m.add({ type: 'rect', color: '#000', width: 2, x1: 500, y1: 100, x2: 700, y2: 300 });
  const a = applyFill(m, W, H, 200, 200, '#f00');
  applyFill(m, W, H, 200, 200, '#0f0');
  applyFill(m, W, H, 600, 200, '#00f');
  m.undo();
  assert.equal((m.get(r.id) as ShapeObject).fill, undefined, 'shape fill undone');
  m.undo();
  assert.equal(m.get(a.id!)!.color, '#f00', 'recolor undone');
  m.undo();
  assert.equal(m.has(a.id!), false, 'fill undone');
  m.redo();
  assert.equal(m.get(a.id!)!.color, '#f00');
  assert.ok(maskHit(m.get(a.id!) as FillObject, 200, 200), 'mask restored intact');
  m.redo();
  m.redo();
  assert.equal(m.get(a.id!)!.color, '#0f0');
  assert.equal((m.get(r.id) as ShapeObject).fill, '#00f');
});

test('fills are static, movable, selectable, lasso needs full bounds, eraser outline ignores them', () => {
  const m = new InkModel();
  const sq = m.add(poly([100, 100, 300, 100, 300, 300, 100, 300]));
  const { id } = applyFill(m, W, H, 200, 200, '#f00');
  const f = m.get(id!) as FillObject;
  m.remove([sq.id]);
  assert.ok(m.has(id!), 'removing the outline keeps the fill');
  assert.ok(hitTest(f, 200, 200, 0, 'area'));
  assert.ok(!hitTest(f, 200, 200, 10, 'outline'), 'eraser outline pass never hits fills');
  assert.ok(inLasso(f, [50, 50, 350, 50, 350, 350, 50, 350]));
  assert.ok(!inLasso(f, [150, 50, 350, 50, 350, 350, 150, 350]), 'partially enclosed fill is not lasso-selected');
  m.update({ [id!]: translatePatch(f, 500, 100) });
  const moved = m.get(id!) as FillObject;
  assert.ok(maskHit(moved, 700, 300) && !maskHit(moved, 200, 200));
  assert.equal(moved.mask, f.mask, 'moving does not touch the mask');
});

test('JSON round-trip (base64 mask) and SVG export include fills', () => {
  const m = new InkModel();
  m.add(poly([100, 100, 300, 100, 300, 300, 100, 300]));
  m.add({ type: 'ellipse', color: '#000', width: 2, x1: 500, y1: 100, x2: 700, y2: 300 });
  applyFill(m, W, H, 200, 200, '#f00');
  applyFill(m, W, H, 600, 200, '#00f');
  const json = JSON.parse(JSON.stringify(m.toJSON(W, H)));
  const fj = json.objects.find((o: { type: string }) => o.type === 'fill');
  assert.equal(typeof fj.mask, 'string');
  const m2 = new InkModel();
  m2.load(json);
  assert.deepEqual(m2.toJSON(W, H), json);
  assert.ok(maskHit(fills(m2)[0]!, 200, 200));
  const svg = documentToSVG(json, '#fff');
  assert.match(svg, /<mask id="f-[^"]+" maskUnits="userSpaceOnUse"/);
  assert.match(svg, /xlink:href="data:image\/png;base64,iVBORw0KGgo/);
  assert.match(svg, /<ellipse [^>]*fill="#00f"\/>/);
  assert.ok(svg.indexOf('<mask') < svg.indexOf('<path'), 'fills are painted beneath ink');
});

test('preset: every region behaves as documented', () => {
  const m = new InkModel();
  m.load(fillTestDocument());
  for (const t of FILL_TEST_TAPS) assert.equal(applyFill(m, W, H, t.x, t.y, '#e5484d').stats.outcome, t.expect, t.name);
  // Every interior fill stays inside its loop: the closed loop's fill does not reach the page edge.
  const r = rasterizeInk(m.list(), W, H);
  assert.equal(r.W, 1600);
  const closed = computeFillRegion(m.list(), W, H, 210, 250);
  assert.equal(closed?.stats.touchesEdge, false);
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

test('two clients: a fill syncs as binary and converges; concurrent recolors converge', async () => {
  const A = makeClient(srv.port, 'fill-sync', 'A');
  const B = makeClient(srv.port, 'fill-sync', 'B');
  open.push(A, B);
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  A.model.add(poly([100, 100, 300, 100, 300, 300, 100, 300]));
  const { id } = applyFill(A.model, W, H, 200, 200, '#f00');
  await waitFor(() => B.model.has(id!), 3000, 'fill on B');
  const fb = B.model.get(id!) as FillObject;
  assert.ok(fb.mask instanceof Uint8Array, 'mask arrives as a binary Yjs value');
  assert.ok(maskHit(fb, 200, 200) && !maskHit(fb, 50, 50));
  // The Yjs value really is binary (ContentBinary), not a JSON array.
  const ym = B.model.objectsMap.get(id!) as Y.Map<unknown>;
  assert.ok(ym.get('mask') instanceof Uint8Array);
  // Concurrent: A recolors, B fills the background.
  applyFill(A.model, W, H, 200, 200, '#0f0');
  applyFill(B.model, W, H, 800, 800, '#00f');
  await waitFor(() => A.model.size === 3 && B.model.size === 3 && snapshot(A.model) === snapshot(B.model), 3000, 'convergence');
  assert.equal(B.model.get(id!)!.color, '#0f0');
  // B's undo only removes B's background fill.
  B.model.undo();
  await waitFor(() => A.model.size === 2, 3000, 'undo propagates');
  assert.ok(A.model.has(id!));
});

test('fill on top of a fill: ink drawn over a filled background subdivides it (SPEC §13)', () => {
  const m = new InkModel();
  const bg = applyFill(m, W, H, 800, 500, '#0f0');
  assert.equal(bg.stats.outcome, 'background');

  // A closed stroke drawn on the filled background, then the bucket inside it → a new fill.
  m.add(poly([300, 300, 500, 300, 500, 500, 300, 500]));
  const inner = applyFill(m, W, H, 400, 400, '#f00');
  assert.equal(inner.stats.outcome, 'filled', 'creates a new fill instead of recoloring the background');
  assert.notEqual(inner.id, bg.id);
  assert.equal(m.get(bg.id!)!.color, '#0f0', 'background keeps its color');
  assert.equal(fills(m).length, 2);

  // A rect drawn on the background → the bucket sets the shape's own fill.
  const rect = m.add({ type: 'rect', color: '#000', width: 4, x1: 900, y1: 300, x2: 1100, y2: 500 }) as ShapeObject;
  assert.equal(applyFill(m, W, H, 1000, 400, '#00f').stats.outcome, 'shape-fill');
  assert.equal((m.get(rect.id) as ShapeObject).fill, '#00f');
  assert.equal(m.get(bg.id!)!.color, '#0f0');

  // An open scribble on the background doesn't subdivide it → tapping the background recolors it.
  m.add(poly([1300, 800, 1350, 820, 1400, 800], 4, false));
  const re = applyFill(m, W, H, 100, 900, '#ff0');
  assert.equal(re.stats.outcome, 'recolor-fill');
  assert.equal(re.id, bg.id);
  assert.equal(fills(m).length, 2, 'no duplicate stacked fill');
});
