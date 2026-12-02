/** Two-client sync of bucket fills, pixel erases and the page background through the server. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { FillEngine, fillTap, planErase, pointInRings, InkModel, type FillTarget, type FillObject, type InkObject } from '@liveink/canvas/core';
import { createInkServer, type InkServer } from '../src/server.js';
import { MemoryStorage } from '../src/storage.js';
import { makeClient, snapshot, waitFor, type TestClient } from './helpers.js';

const W = 1600, H = 1000;
let zc = 0;
/** A closed square stroke (sampled every 10 units, overlapping its start). */
function square(id: string, x0: number, y0: number, s: number, width = 4): InkObject {
  const c = [x0, y0, x0 + s, y0, x0 + s, y0 + s, x0, y0 + s, x0, y0];
  const pts: number[] = [];
  for (let k = 0; k < 4; k++)
    for (let i = 0; i < s / 10; i++) pts.push(c[k * 2]! + ((c[k * 2 + 2]! - c[k * 2]!) * i * 10) / s, c[k * 2 + 1]! + ((c[k * 2 + 3]! - c[k * 2 + 1]!) * i * 10) / s);
  pts.push(x0, y0, x0 + 10, y0);
  return { id, type: 'stroke', author: 't', color: '#000', z: ++zc, width, points: pts };
}
/** A wavy horizontal stroke. */
function wavy(x0: number, y: number, len: number, step = 8): number[] {
  const pts: number[] = [];
  for (let x = x0; x <= x0 + len; x += step) pts.push(x, y + 12 * Math.sin((x - x0) / 40));
  return pts;
}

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

test('two clients: a fill syncs and converges, concurrent recolors converge', async () => {
  const A = makeClient(srv.port, 'fill-sync', 'A');
  const B = makeClient(srv.port, 'fill-sync', 'B');
  open.push(A, B);
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  A.model.add(square('sq', 100, 100, 200) as never);
  const rect = A.model.add({ type: 'rect', color: '#000', width: 4, x1: 600, y1: 100, x2: 900, y2: 300 });
  await waitFor(() => B.model.size === 2);
  const engine = (m: InkModel) => (x: number, y: number, t: FillTarget | null) => {
    const e = new FillEngine();
    e.setAll(m.list());
    return e.compute(x, y, W, H, t);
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

test('drawing history: both clients record into one shared history that replays to the page', async () => {
  const { HistoryReplay } = await import('@liveink/canvas/core');
  const A = client('history-1', 'A');
  const B = client('history-1', 'B');
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  A.model.withHistory({ a: 'stroke', pt: { s1: [0, 50, 100] } }, () => A.model.add({ id: 's1', type: 'stroke', color: '#000', width: 4, points: [10, 10, 50, 20, 90, 10] }));
  await waitFor(() => B.model.has('s1'), 3000, 'stroke reaches B');
  B.model.add({ type: 'rect', color: '#f00', width: 2, x1: 100, y1: 100, x2: 300, y2: 200 });
  await waitFor(() => A.model.size === 2, 3000, 'rect reaches A');
  A.model.undo();
  await waitFor(() => B.model.size === 1 && B.model.history().length === 3, 3000, 'undo reaches B');
  const h = A.model.history();
  assert.deepEqual(h.map((e) => `${e.u}:${e.a}`), ['A:stroke', 'B:edit', 'A:undo']);
  assert.equal(JSON.stringify(B.model.history()), JSON.stringify(h));
  const r = new HistoryReplay(h);
  const f = r.frameAt(r.duration);
  assert.deepEqual(f.objects.map((o) => o.id), B.model.list().map((o) => o.id));
});
