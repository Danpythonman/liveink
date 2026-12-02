/** SPEC §21: drawing history recording, replay and compaction. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { InkModel } from '../src/core/model.js';
import { planErase } from '../src/core/erase.js';
import { FillEngine, type FillTarget } from '../src/core/fill.js';
import { fillTap } from '../src/core/fill-tool.js';
import { HistoryReplay, normalizeHistory, type HistoryEntry } from '../src/core/history.js';
import { stroke } from './helpers.js';

const W = 1600, H = 1000;

/** The page as the model has it, and as a full replay of its history ends. */
function modelPage(m: InkModel) {
  return JSON.stringify({ objects: m.list(), bg: m.backgroundRaw });
}
function replayPage(entries: readonly unknown[]) {
  const r = new HistoryReplay(entries);
  const f = r.frameAt(r.duration);
  return JSON.stringify({ objects: f.objects, bg: f.background });
}

function link(a: Y.Doc, b: Y.Doc) {
  a.on('update', (u: Uint8Array, origin: unknown) => origin !== 'remote' && Y.applyUpdate(b, u, 'remote'));
  b.on('update', (u: Uint8Array, origin: unknown) => origin !== 'remote' && Y.applyUpdate(a, u, 'remote'));
}

function erase(m: InkModel, path: number[], r: number) {
  const p = planErase(m.list(), path, r);
  m.commitEdits({ remove: p.remove, add: p.add, update: p.update });
}

test('a scripted session replays to exactly the final document', () => {
  const m = new InkModel({ author: 'alice' });
  const s = m.withHistory({ a: 'stroke', pt: {} }, () => m.add({ type: 'stroke', color: '#000', width: 6, points: [100, 100, 300, 100, 300, 300, 100, 300, 100, 100] }));
  erase(m, [300, 180, 300, 220], 10);
  const e = new FillEngine();
  e.setAll(m.list());
  fillTap(m, (x: number, y: number, t: FillTarget | null) => e.compute(x, y, W, H, t), 800, 800, '#0af');
  const r = m.withHistory({ a: 'shape' }, () => m.add({ type: 'rect', color: '#f00', width: 3, x1: 500, y1: 500, x2: 700, y2: 600 }));
  m.withHistory({ a: 'move' }, () => m.update({ [r.id]: { x1: 510, x2: 710 } }));
  m.setBackground('#ffeecc');
  m.undo();
  m.redo();
  assert.equal(modelPage(m), replayPage(m.history()));
  const actions = m.history().map((h) => h.a);
  assert.deepEqual(actions, ['stroke', 'erase', 'fill', 'shape', 'move', 'background', 'undo', 'redo']);
  assert.ok(!m.has(s.id), 'the erase cut the stroke into pieces');
  m.clear();
  assert.equal(m.history().at(-1)!.a, 'clear');
  assert.equal(modelPage(m), replayPage(m.history()));
  // Every intermediate frame is a valid picture and times only move forward.
  const rp = new HistoryReplay(m.history());
  for (let i = 1; i < rp.ends.length; i++) assert.ok(rp.ends[i]! >= rp.ends[i - 1]!);
});

test('undo is recorded as its own step, not hidden', () => {
  const m = new InkModel({ author: 'a' });
  m.add(stroke(10, 10));
  m.add(stroke(50, 50));
  m.undo();
  const h = m.history().map((e, i) => ({ ...e, t: 1000 + i * 100 }));
  assert.equal(h.length, 3);
  assert.equal(h[2]!.a, 'undo');
  assert.equal(h[2]!.del?.length, 1);
  const r = new HistoryReplay(h);
  assert.equal(r.frameAt(r.ends[1]!).objects.length, 2, 'both strokes were on the page before the undo');
  assert.equal(r.frameAt(r.duration).objects.length, 1);
});

test('a pen stroke replays progressively at its drawing speed', () => {
  const m = new InkModel({ author: 'a' });
  const pts = [0, 0, 10, 0, 20, 0, 30, 0, 40, 0];
  const o = m.withHistory({ a: 'stroke', pt: { s1: [0, 100, 200, 300, 400] } }, () => m.add({ id: 's1', type: 'stroke', color: '#000', width: 2, points: pts }));
  assert.equal(o.id, 's1');
  const h = m.history();
  assert.deepEqual(h[0]!.pt, { s1: [0, 100, 200, 300, 400] });
  const r = new HistoryReplay(h);
  assert.equal(r.duration, 400);
  const mid = r.frameAt(250).objects;
  assert.equal(mid.length, 1);
  assert.deepEqual((mid[0] as { points: number[] }).points, [0, 0, 10, 0, 20, 0], 'three points drawn by 250 ms');
  assert.notEqual(r.frameAt(250).key, r.frameAt(50).key);
  assert.equal((r.frameAt(400).objects[0] as { points: number[] }).points.length, 10);
  const fast = new HistoryReplay(h, { speed: 4 });
  assert.equal(fast.duration, 100);
});

test('long idle gaps are capped by maxPause; short ones are kept', () => {
  const e = (t: number, id: string): HistoryEntry => ({ t, u: 'a', a: 'stroke', add: [{ id, type: 'stroke', author: 'a', color: '#000', z: 1, width: 2, points: [0, 0, 1, 1] }] });
  const h = [e(1_000, 'a'), e(1_300, 'b'), e(601_300, 'c')];
  const r = new HistoryReplay(h, { maxPause: 1000 });
  assert.deepEqual(r.ends, [0, 300, 1300]);
  const slow = new HistoryReplay(h, { maxPause: Infinity });
  assert.equal(slow.duration, 600_300);
});

test('peers: steps interleave in array order, each client records only its own', () => {
  const da = new Y.Doc(), db = new Y.Doc();
  link(da, db);
  const a = new InkModel({ doc: da, author: 'alice' });
  const b = new InkModel({ doc: db, author: 'bob' });
  a.add(stroke(10, 10));
  b.add(stroke(20, 20, '#f00'));
  a.add(stroke(30, 30));
  b.undo();
  const h = a.history();
  assert.deepEqual(h.map((x) => `${x.u}:${x.a}`), ['alice:edit', 'bob:edit', 'alice:edit', 'bob:undo']);
  assert.deepEqual(JSON.stringify(b.history()), JSON.stringify(h));
  assert.equal(modelPage(a), replayPage(h));
  assert.equal(modelPage(b), replayPage(h));
});

test('a client whose clock is behind adopts the peer clock; times never go backwards', () => {
  const da = new Y.Doc(), db = new Y.Doc();
  link(da, db);
  const a = new InkModel({ doc: da, author: 'a' });
  const b = new InkModel({ doc: db, author: 'b' });
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 60_000; // a's clock runs a minute ahead
    a.add(stroke(1, 1));
    Date.now = realNow;
    b.add(stroke(2, 2));
    const [ea, eb] = b.history();
    assert.ok(eb!.t >= ea!.t, 'monotonic');
    assert.ok(eb!.t - ea!.t < 5_000, 'b adopted a\'s clock instead of stalling for a minute');
  } finally {
    Date.now = realNow;
  }
});

test('content that predates recording becomes a base entry', () => {
  const d = new Y.Doc();
  const old = new InkModel({ doc: d, author: 'old', recordHistory: false });
  old.add(stroke(10, 10));
  old.setBackground('#eeeeee');
  assert.equal(old.history().length, 0);
  const m = new InkModel({ doc: d, author: 'new' });
  m.add(stroke(40, 40));
  const h = m.history();
  assert.deepEqual(h.map((x) => x.a), ['base', 'edit']);
  assert.equal(h[0]!.add!.length, 1);
  assert.equal(h[0]!.bg, '#eeeeee');
  assert.equal(modelPage(m), replayPage(h));
});

test('history="off": nothing is recorded', () => {
  const m = new InkModel({ author: 'a', recordHistory: false });
  m.add(stroke(1, 1));
  m.clear();
  assert.equal(m.history().length, 0);
});

test('compaction folds old steps into a base and keeps the final state', () => {
  const m = new InkModel({ author: 'a', historyLimit: 6_000 });
  const ids: string[] = [];
  for (let i = 0; i < 60; i++) {
    ids.push(m.add(stroke(i * 10, i * 5)).id);
    if (i % 7 === 6) m.remove([ids[i - 3]!]);
    if (i % 11 === 10) m.update({ [ids[i]!]: { color: '#0a0' } });
  }
  const h = m.history();
  assert.equal(h[0]!.a, 'base');
  assert.ok((h[0]!.n ?? 0) > 10, `folded ${h[0]!.n}`);
  const steps = h.slice(1).reduce((n, e) => n + JSON.stringify(e).length, 0);
  assert.ok(steps <= 6_000, `steps ${steps}`);
  assert.equal(modelPage(m), replayPage(h));
});

test('only the leading base counts; the one that folded the most wins', () => {
  const obj = (id: string) => ({ id, type: 'stroke' as const, author: 'a', color: '#000', z: 1, width: 2, points: [0, 0, 1, 1] });
  const h: HistoryEntry[] = [
    { t: 1, u: '', a: 'base', add: [obj('x')], n: 3 },
    { t: 1, u: '', a: 'base', add: [obj('x'), obj('y')], n: 5 },
    { t: 2, u: 'a', a: 'edit', add: [obj('z')] },
    { t: 3, u: '', a: 'base', add: [], n: 9 },
  ];
  const n = normalizeHistory(h);
  assert.deepEqual(n.map((e) => e.a), ['base', 'edit']);
  assert.equal(n[0]!.n, 5);
  const r = new HistoryReplay(h);
  assert.deepEqual(r.frameAt(r.duration).objects.map((o) => o.id), ['x', 'y', 'z']);
});

test('chunked erase is one history step, even when another edit interrupts it', async () => {
  const m = new InkModel({ author: 'a' });
  for (let i = 0; i < 200; i++) m.add({ type: 'stroke', color: '#000', width: 4, points: [10 + (i % 20) * 60, 10 + Math.floor(i / 20) * 40, 50 + (i % 20) * 60, 20 + Math.floor(i / 20) * 40] });
  const before = m.history().length;
  const p = planErase(m.list(), [0, 0, 1600, 1000, 0, 1000, 1600, 0], 10);
  let release!: () => void;
  const gate = () => new Promise<void>((r) => (release = r));
  const run = m.commitEditsChunked({ remove: p.remove, add: p.add, update: p.update }, 0, gate);
  m.add(stroke(900, 900)); // interrupts: the rest of the erase is applied first
  release();
  await run;
  const h = m.history().slice(before);
  assert.deepEqual(h.map((x) => x.a), ['erase', 'edit']);
  assert.equal(h[0]!.del!.length, p.remove.length);
  assert.equal(modelPage(m), replayPage(m.history()));
});

test('replay sanitises untrusted entries', () => {
  const h = [
    { t: 1, u: 'x', a: 'edit', add: [{ id: 'ok', type: 'stroke', author: 'x', color: '#000', z: 1, width: 2, points: [0, 0, 5, 5] }, { id: 'bad', type: 'stroke', points: 'nope' }] },
    { t: 2, u: 'x', a: 'nonsense' },
    { t: 'later', a: 'edit' },
    null,
    { t: 3, u: 'x', a: 'edit', upd: { ok: { points: 42 } }, bg: '<script>' },
  ];
  const r = new HistoryReplay(h);
  const f = r.frameAt(r.duration);
  assert.deepEqual(f.objects.map((o) => o.id), ['ok']);
  assert.equal((f.objects[0] as { points: number[] }).points.length, 4, 'bad patch ignored');
  assert.equal(f.background, null);
});

test('seeking backwards replays from the start (no stale picture)', () => {
  const m = new InkModel({ author: 'a' });
  m.add(stroke(10, 10));
  m.add(stroke(50, 50));
  const h = m.history().map((e, i) => ({ ...e, t: 1000 + i * 500 }));
  const r = new HistoryReplay(h);
  assert.equal(r.frameAt(r.duration).objects.length, 2);
  assert.equal(r.frameAt(0).objects.length, 1);
  assert.equal(r.frameAt(r.duration).objects.length, 2);
});
