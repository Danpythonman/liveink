/** Variant E2: erase marks (pixel eraser) and the page background colour. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { InkModel, sanitizeObject, type NewInkObject } from '../src/core/model.js';
import { FillEngine } from '../src/core/fill.js';
import { performFill } from '../src/core/fill-tool.js';
import { MaskIndex, orphanMarks, planMove } from '../src/core/erase.js';
import { inLasso, translatePatch } from '../src/core/geometry.js';
import { documentToSVG } from '../src/core/render.js';
import type { EraseObject, FillObject, InkObject } from '../src/core/types.js';
import { createInkServer, type InkServer } from '../src/server/server.js';
import { MemoryStorage } from '../src/server/storage.js';
import { makeClient, snapshot, waitFor, type TestClient } from './helpers.js';

const W = 1600, H = 1000;
const fillAt = (m: InkModel, x: number, y: number, color = '#ff0000', engine = new FillEngine()) => performFill(m, engine, { x, y, color, pageW: W, pageH: H });

const hline = (x0: number, x1: number, y: number, width = 6, color = '#000'): NewInkObject => {
  const pts: number[] = [];
  for (let x = x0; x <= x1; x += 10) pts.push(x, y);
  return { type: 'stroke', color, width, points: pts } as NewInkObject;
};
const erase = (pts: number[], width = 20): NewInkObject => ({ type: 'erase', color: '#000000', width, points: pts }) as NewInkObject;

function square(x0: number, y0: number, s: number, width = 4): NewInkObject {
  const c = [x0, y0, x0 + s, y0, x0 + s, y0 + s, x0, y0 + s, x0, y0];
  const pts: number[] = [];
  for (let k = 0; k < 4; k++) for (let i = 0; i < 20; i++) pts.push(c[k * 2]! + ((c[k * 2 + 2]! - c[k * 2]!) * i) / 20, c[k * 2 + 1]! + ((c[k * 2 + 3]! - c[k * 2 + 1]!) * i) / 20);
  pts.push(x0, y0, x0 + 5, y0);
  return { type: 'stroke', color: '#000', width, points: pts } as NewInkObject;
}

/** Densify a polyline (points every 5 units) so the smoothed eraser path follows its corners. */
function dense(c: number[]): number[] {
  const out: number[] = [];
  for (let k = 0; k + 3 < c.length; k += 2) {
    const n = Math.ceil(Math.hypot(c[k + 2]! - c[k]!, c[k + 3]! - c[k + 1]!) / 5);
    for (let i = 0; i < n; i++) out.push(c[k]! + ((c[k + 2]! - c[k]!) * i) / n, c[k + 1]! + ((c[k + 3]! - c[k + 1]!) * i) / n);
  }
  out.push(c[c.length - 2]!, c[c.length - 1]!);
  return out;
}

/** The SVG's ink layer markup. */
const inkLayer = (svg: string) => svg.slice(svg.indexOf('<g class="ink">'));

/** Apply a move the way the component does (one undo step). */
function move(m: InkModel, ids: string[], dx: number, dy: number) {
  const plan = planMove(m.list(), ids, dx, dy, m.nextZ());
  const patches = new Map<string, Record<string, unknown>>();
  for (const id of ids) patches.set(id, { ...translatePatch(m.get(id)!, dx, dy), ...plan.patches.get(id) });
  m.action(() => {
    m.update(patches, true);
    if (plan.removeIds.length) m.remove(plan.removeIds, true);
  });
  return plan;
}

test('an erase mark hides only content painted before it', () => {
  const m = new InkModel();
  const older = m.add(hline(100, 300, 100));
  const fill = m.add({ type: 'fill', color: '#0f0', rings: [[100, 200, 300, 200, 300, 300, 100, 300]] } as NewInkObject);
  const mark = m.add(erase([200, 50, 200, 350], 20));
  const newer = m.add(hline(100, 300, 100, 6, '#f00'));
  const newerFill = m.add({ type: 'fill', color: '#00f', rings: [[150, 220, 250, 220, 250, 280, 150, 280]] } as NewInkObject);
  const mi = MaskIndex.for(m.list());
  assert.equal(mi.marks.length, 1);
  assert.ok(mi.pointErased(older, 200, 100), 'older stroke is erased under the mark');
  assert.ok(!mi.pointErased(older, 150, 100), 'but not elsewhere');
  assert.ok(mi.pointErased(fill, 200, 250), 'older fill is erased too');
  assert.ok(!mi.pointErased(newer, 200, 100), 'newer stroke is not erased');
  assert.ok(!mi.pointErased(newerFill, 200, 250), 'newer fill is not erased');
  assert.ok(!mi.pointErased(mark, 200, 100));
  // SVG: older content is inside the mask group, newer content after it.
  const svg = documentToSVG(m.toJSON(W, H));
  const ink = inkLayer(svg);
  const g = ink.indexOf('<g mask=');
  assert.ok(g >= 0, 'ink layer has a masked group');
  const close = ink.indexOf('</g>', g);
  assert.ok(ink.indexOf('stroke="#000"') > g && ink.indexOf('stroke="#000"') < close, 'older stroke inside the masked group');
  assert.ok(ink.indexOf('stroke="#f00"') > close, 'newer stroke outside (after) the masked group');
  const fills = svg.slice(svg.indexOf('<g class="fills">'), svg.indexOf('<g class="ink">'));
  assert.ok(fills.indexOf('fill="#0f0"') > fills.indexOf('<g mask=') && fills.indexOf('fill="#00f"') > fills.indexOf('</g>'), 'fill layer masked the same way');
  assert.match(svg, /<mask id="[^"]+" maskUnits="userSpaceOnUse"[^>]*><rect [^>]*fill="#fff"\/><path d="M200 50[^"]*" fill="none" stroke="#000" stroke-width="20" stroke-linecap="round"/);
  assert.equal(void mark, undefined);
});

test('ink drawn after an erase is visible, hittable and closes the gap again for the bucket', () => {
  const m = new InkModel();
  m.add(square(100, 100, 200));
  m.add(erase([100, 180, 100, 220], 24)); // cut the left side
  const mi1 = MaskIndex.for(m.list());
  const sq = m.list()[0]!;
  assert.ok(!mi1.visibleHit(sq, 100, 200, 2), 'erased part of the loop is not hittable');
  assert.ok(mi1.visibleHit(sq, 100, 150, 2), 'the rest still is');
  assert.equal(fillAt(m, 200, 200).touchesEdge, true, 'leaks through the erased gap');
  m.undo();
  const patch = m.add({ type: 'stroke', color: '#00f', width: 6, points: [100, 160, 100, 200, 100, 240] } as NewInkObject);
  const mi2 = MaskIndex.for(m.list());
  assert.ok(mi2.visibleHit(patch, 100, 200, 2), 'new ink over the erased area is hittable');
  const r = fillAt(m, 200, 200);
  assert.equal(r.outcome, 'new');
  assert.equal(r.touchesEdge, false, 'new ink drawn over the gap seals the loop again');
});

test('erasing a gap through a closed loop makes the bucket leak', () => {
  const m = new InkModel();
  const engine = new FillEngine();
  m.add(square(400, 300, 200));
  const before = fillAt(m, 500, 400, '#f00', engine);
  assert.equal(before.outcome, 'new');
  assert.equal(before.touchesEdge, false, 'closed loop: inside only');
  m.undo();
  m.add(erase([600, 380, 600, 420], 16)); // gap in the right side
  const after = fillAt(m, 500, 400, '#f00', engine);
  assert.equal(after.outcome, 'new');
  assert.equal(after.touchesEdge, true, 'erased gap leaks to the page edge');
  assert.ok(!after.stats!.rasterCached, 'the erase mark invalidated the cached raster');
  // A rect whose outline was erased does not take the shape-fill shortcut, it leaks too.
  const m2 = new InkModel();
  m2.add({ type: 'rect', color: '#000', width: 4, x1: 100, y1: 100, x2: 300, y2: 300 } as NewInkObject);
  m2.add(erase([300, 190, 300, 210], 16));
  const r2 = fillAt(m2, 200, 200);
  assert.equal(r2.outcome, 'new');
  assert.equal(r2.touchesEdge, true);
  assert.ok(!(m2.list()[0] as { fill?: string }).fill, 'shape fill not set');
});

test('one pixel-erase gesture = one erase object = one per-user undo step', () => {
  const m = new InkModel();
  const s = m.add(hline(100, 300, 100));
  const e = m.add(erase([150, 100, 200, 100, 250, 100]));
  assert.equal(m.size, 2);
  assert.equal(m.get(e.id)!.type, 'erase');
  m.undo();
  assert.equal(m.size, 1, 'undo removes the whole erase');
  assert.ok(m.has(s.id));
  assert.ok(m.canUndo());
  m.redo();
  assert.ok(m.has(e.id), 'redo brings it back');
  // Validation and round trip.
  assert.equal(sanitizeObject({ id: 'x', type: 'erase', width: 10, points: [1, 'a'] }), null);
  assert.equal(sanitizeObject({ id: 'x', type: 'erase', width: 10, points: [] }), null);
  const ok = sanitizeObject({ id: 'x', type: 'erase', width: 5000, points: [1, 2, 3] }) as EraseObject;
  assert.deepEqual(ok.points, [1, 2]);
  assert.equal(ok.width, 1000);
  const m2 = new InkModel();
  m2.load(JSON.parse(JSON.stringify(m.toJSON(W, H))));
  assert.deepEqual(m2.toJSON(W, H), m.toJSON(W, H));
});

test('hit-testing, selection, lasso and the bucket respect masks', () => {
  const m = new InkModel();
  const short = m.add(hline(500, 520, 500, 4)); // fully covered below
  const long = m.add(hline(100, 300, 100));
  const fill = m.add({ type: 'fill', color: '#0f0', rings: [[100, 600, 300, 600, 300, 800, 100, 800]] } as NewInkObject) as FillObject;
  const rect = m.add({ type: 'rect', color: '#000', width: 4, x1: 700, y1: 100, x2: 800, y2: 200 } as NewInkObject);
  m.add(erase([480, 500, 540, 500], 40));
  m.add(erase([200, 650, 200, 750], 40)); // hole in the fill
  m.add(erase(dense([700, 100, 700, 200, 800, 200, 800, 100, 700, 100]), 30)); // whole rect outline
  m.add(erase([200, 90, 200, 110], 10));
  const mi = MaskIndex.for(m.list());
  assert.ok(mi.fullyErased(short), 'short stroke fully erased');
  assert.ok(!mi.fullyErased(long));
  assert.ok(mi.fullyErased(rect), 'rect outline fully erased');
  assert.ok(!mi.fullyErased(fill));
  assert.ok(!mi.visibleHit(short, 510, 500, 4));
  assert.ok(!mi.visibleHit(long, 200, 100, 1), 'erased spot of the long stroke');
  assert.ok(mi.visibleHit(long, 150, 100, 1));
  assert.ok(!mi.visibleHit(fill, 200, 700, 1, 'area'), 'hole in the fill is not the fill');
  assert.ok(mi.visibleHit(fill, 120, 620, 1, 'area'));
  assert.ok(!mi.visibleHit(rect, 750, 150, 1, 'area'), 'interior of a fully erased rect is not selectable');
  const lasso = [0, 0, 1600, 0, 1600, 1000, 0, 1000];
  const picked = m.list().filter((o) => inLasso(o, lasso) && !mi.fullyErased(o)).map((o) => o.id);
  assert.deepEqual(new Set(picked), new Set([long.id, fill.id]), 'lasso skips fully erased objects and marks');
  // Bucket: a tap in the fill's erased hole does not recolor the fill (it makes a new fill on top).
  const r = fillAt(m, 200, 700, '#00f');
  assert.equal(r.outcome, 'new');
  assert.equal(m.get(fill.id)!.color, '#0f0');
  m.undo();
  // A tap on the erased spot of a stroke is not "on ink".
  assert.notEqual(fillAt(m, 200, 100, '#00f').outcome, 'on-ink');
});

test('the eraser never affects the page background', () => {
  const m = new InkModel();
  m.setBackground('#fdf6e3');
  m.add(hline(0, 1600, 500, 50));
  m.add(erase([0, 0, 1600, 1000, 0, 1000, 1600, 0], 1000)); // erase "everything"
  assert.equal(m.background, '#fdf6e3', 'background is not an object; erase marks never touch it');
  const svg = documentToSVG(m.toJSON(W, H));
  const bg = svg.indexOf('<rect width="100%" height="100%" fill="#fdf6e3"/>');
  assert.ok(bg > 0, 'background painted');
  assert.ok(bg < svg.indexOf('<g class="fills">'), 'beneath both layers');
  assert.ok(!svg.slice(0, bg).includes('<g mask='), 'not inside any masked group');
  m.clear();
  assert.equal(m.background, '#fdf6e3', 'clear keeps the background');
  assert.equal(MaskIndex.for(m.list()).marks.length, 0, 'clear removes erase marks');
});

test('moving an erased object takes its erasing along; orphaned marks are removed; one undo step', () => {
  const m = new InkModel();
  const a = m.add(hline(100, 300, 100));
  const other = m.add(hline(100, 300, 400));
  const mark = m.add(erase([200, 80, 200, 120], 20));
  const later = m.add(erase([150, 380, 150, 420], 20)); // erases `other`, not `a`
  const plan = move(m, [a.id], 0, 500);
  assert.deepEqual(plan.removeIds, [mark.id], 'the mark that only erased `a` is now an orphan');
  assert.ok(!m.has(mark.id));
  assert.ok(m.has(later.id));
  const moved = m.get(a.id)!;
  assert.ok(moved.type === 'stroke' && moved.erased && moved.erased.length === 1, 'a carries the mask');
  const mi = MaskIndex.for(m.list());
  assert.ok(mi.pointErased(moved, 200, 600), 'still erased at the same spot of the object');
  assert.ok(!mi.pointErased(moved, 150, 600));
  assert.ok(!mi.pointErased(m.get(other.id)!, 200, 400), 'nothing new erased at the old place');
  assert.match(documentToSVG(m.toJSON(W, H)), /<g mask="url\(#ink-m\d+\)"><path d="M100 600/, 'own mask in the SVG');
  // Moving onto an area erased by a newer mark lifts the object above it, so it isn't cut there.
  move(m, [a.id], 0, -200); // now at y=400, across `later`
  const mi2 = MaskIndex.for(m.list());
  const a2 = m.get(a.id)!;
  assert.ok(!mi2.pointErased(a2, 150, 400), 'not cut by a mark it was never under');
  assert.ok(mi2.pointErased(a2, 200, 400), 'its own erased spot stays erased');
  assert.ok(mi2.pointErased(m.get(other.id)!, 150, 400), 'the mark still erases what it erased');
  m.undo();
  m.undo();
  assert.ok(m.has(mark.id), 'undo restores the mark');
  assert.deepEqual(m.get(a.id), a, 'and the object exactly');
  // orphanMarks on delete
  assert.deepEqual(orphanMarks(m.list(), new Set([a.id])), [mark.id]);
});

test('sanitize: bound masks (erased) are validated and survive JSON', () => {
  const o = sanitizeObject({ id: 's', type: 'stroke', width: 4, points: [0, 0, 10, 10], erased: [[10, 1, 2, 3, 4], ['x'], [5], [3000, 1, 1]] }) as InkObject;
  assert.ok(o.type === 'stroke');
  assert.deepEqual(o.erased, [[10, 1, 2, 3, 4], [1000, 1, 1]]);
  const none = sanitizeObject({ id: 's', type: 'stroke', width: 4, points: [0, 0], erased: 'nope' }) as InkObject;
  assert.ok(none.type === 'stroke' && none.erased === undefined);
});

test('background: default, set, per-user undo, JSON round trip, SVG export', () => {
  const m = new InkModel();
  assert.equal(m.background, '#ffffff');
  assert.equal(m.storedBackground, null);
  assert.match(documentToSVG(m.toJSON(W, H)), /fill="#ffffff"/, 'default white is exported');
  const seen: string[] = [];
  m.onBackground((bg) => seen.push(bg));
  assert.ok(m.setBackground('#e7f5ff'));
  assert.ok(!m.setBackground('#e7f5ff'), 'unchanged → no-op');
  assert.ok(!m.setBackground('<script>'), 'invalid rejected');
  assert.equal(m.background, '#e7f5ff');
  const json = m.toJSON(W, H);
  assert.equal(json.background, '#e7f5ff');
  assert.match(documentToSVG(json), /<rect width="100%" height="100%" fill="#e7f5ff"\/>/);
  assert.ok(!documentToSVG(json, 'transparent').includes('height="100%" fill='), 'transparent export omits the background');
  m.undo();
  assert.equal(m.background, '#ffffff', 'undo restores the default');
  m.redo();
  const m2 = new InkModel();
  m2.load(JSON.parse(JSON.stringify(m.toJSON(W, H))));
  assert.equal(m2.background, '#e7f5ff', 'JSON round trip');
  m2.load({ objects: [] });
  assert.equal(m2.background, '#ffffff', 'loading a document without background resets it');
  m2.undo();
  assert.equal(m2.background, '#e7f5ff', 'load is one undo step incl. background');
  assert.deepEqual(seen, ['#e7f5ff', '#ffffff', '#e7f5ff']);
});

// ---------------------------------------------------------------- over the real server

let srv: InkServer;
const open: TestClient[] = [];
const client = (room: string, name: string) => {
  const c = makeClient(srv.port, room, name);
  open.push(c);
  return c;
};
before(async () => {
  srv = await createInkServer({ port: 0, host: '127.0.0.1', storage: new MemoryStorage(), saveDebounceMs: 20, roomIdleMs: 50, log: () => {} });
});
after(async () => {
  for (const c of open) c.close();
  await srv.close();
});

test('two clients converge after concurrent erase + draw; live erase relays; undo is per user', async () => {
  const A = client('erase-converge', 'A');
  const B = client('erase-converge', 'B');
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  const base = A.model.add(hline(100, 500, 300, 8));
  await waitFor(() => B.model.has(base.id));
  // Live erase (ephemeral) reaches B while the gesture runs.
  A.provider.sendEphemeral({ k: 'live', c: A.model.doc.clientID, id: 'e1', tool: 'erase', color: '#000000', width: 30, pts: [200, 300, 210, 300], from: 0 });
  await waitFor(() => B.ephemeral.some((e) => e.k === 'live' && (e as { tool: string }).tool === 'erase'));
  // Concurrent: A commits its erase, B draws over the same spot, without waiting.
  const e = A.model.add({ id: 'e1', ...erase([200, 300, 250, 300, 300, 300], 30) } as NewInkObject);
  const b = B.model.add(hline(150, 350, 300, 8, '#00f'));
  for (let i = 0; i < 5; i++) {
    A.model.add(erase([400 + i * 10, 290, 400 + i * 10, 310], 10));
    B.model.add(hline(100, 500, 320 + i * 10, 2, '#0a0'));
  }
  await waitFor(() => A.model.size === 13 && B.model.size === 13 && snapshot(A.model) === snapshot(B.model), 3000, 'convergence');
  assert.deepEqual(A.model.list().map((o) => o.id), B.model.list().map((o) => o.id), 'same paint order on both');
  assert.equal(documentToSVG(A.model.toJSON(W, H)), documentToSVG(B.model.toJSON(W, H)), 'identical rendering');
  // Masks are evaluated identically on both peers.
  const vis = (m: InkModel) => {
    const mi = MaskIndex.for(m.list());
    return [mi.pointErased(m.get(base.id)!, 250, 300), mi.pointErased(m.get(b.id)!, 250, 300)];
  };
  assert.deepEqual(vis(A.model), vis(B.model));
  assert.equal(vis(A.model)[0], true, 'base stroke erased on both');
  // B's undo never removes A's erase.
  B.model.undo();
  await waitFor(() => A.model.size === 12);
  assert.ok(A.model.has(e.id) && B.model.has(e.id));
  // A's undo removes its last erase mark on both peers.
  A.model.undo();
  await waitFor(() => B.model.size === 11 && snapshot(A.model) === snapshot(B.model));
});

test('background colour syncs between clients and is undone per user', async () => {
  const A = client('bg-sync', 'A');
  const B = client('bg-sync', 'B');
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  const seen: Array<[string, boolean]> = [];
  B.model.onBackground((bg, local) => seen.push([bg, local]));
  A.model.setBackground('#12372a');
  await waitFor(() => B.model.background === '#12372a');
  assert.deepEqual(seen, [['#12372a', false]], 'B is notified (remote)');
  assert.equal(B.model.canUndo(), false, "A's background change is not on B's undo stack");
  B.model.add(hline(0, 100, 50));
  B.model.undo();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(A.model.background, '#12372a', "B's undo leaves A's background alone");
  A.model.undo();
  await waitFor(() => B.model.background === '#ffffff');
  // A late joiner gets the stored background.
  A.model.redo();
  const C = client('bg-sync', 'C');
  await C.provider.whenSynced();
  await waitFor(() => C.model.background === '#12372a');
  assert.match(documentToSVG(C.model.toJSON(W, H)), /fill="#12372a"/);
});
