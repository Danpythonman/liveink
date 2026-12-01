import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { InkModel } from '../src/core/model.ts';
import { strokePath } from '../src/core/geometry.ts';

/** Connect two docs directly (in-memory), relaying non-echo updates. */
function link(a: InkModel, b: InkModel) {
  a.doc.on('update', (u: Uint8Array, origin: unknown) => origin !== 'remote' && Y.applyUpdate(b.doc, u, 'remote'));
  b.doc.on('update', (u: Uint8Array, origin: unknown) => origin !== 'remote' && Y.applyUpdate(a.doc, u, 'remote'));
}

test('create / read / move / remove objects', () => {
  const m = new InkModel({ author: 'alice' });
  m.beginAction();
  const id = m.create({ type: 'stroke', color: '#ff0000', width: 4, points: [10, 10, 20, 20.25] });
  m.appendPoints(id, [30, 30]);
  m.endAction();
  const o = m.get(id);
  assert.ok(o && o.type === 'stroke');
  assert.deepEqual(o.points, [10, 10, 20, 20.3, 30, 30]); // stored in tenths
  assert.equal(o.author, 'alice');

  const r = m.create({ type: 'rect', color: '#000', width: 2, x: 100, y: 100, w: 50, h: 40 });
  m.setOffsets(new Map([[r, { dx: 10, dy: -5 }]]));
  const moved = m.get(r);
  assert.ok(moved && moved.type === 'rect');
  assert.equal(moved.x, 110);
  assert.equal(moved.y, 95);

  m.remove([id]);
  assert.equal(m.size, 1);
  assert.equal(m.get(id), null);
});

test('hit testing, eraser segments and lasso', () => {
  const m = new InkModel();
  const s = m.create({ type: 'stroke', color: '#000', width: 4, points: [0, 0, 100, 0] });
  const e = m.create({ type: 'ellipse', color: '#000', width: 2, x: 200, y: 200, w: 100, h: 50 });
  const t = m.create({ type: 'text', color: '#000', width: 2, x: 400, y: 400, text: 'hello', fontSize: 20 });
  assert.equal(m.hitTest(50, 1, 2), s);
  assert.equal(m.hitTest(50, 20, 2), null);
  assert.equal(m.hitTest(250, 200, 2), e); // top of ellipse outline
  assert.equal(m.hitTest(250, 225, 2), null); // centre of an unfilled ellipse is not a hit
  assert.equal(m.hitTest(410, 410, 1), t);
  assert.deepEqual(m.hitSegment(50, -50, 50, 50, 3), [s]);
  // move the stroke and hit it in its new place
  m.setOffsets(new Map([[s, { dx: 0, dy: 100 }]]));
  assert.equal(m.hitTest(50, 1, 2), null);
  assert.equal(m.hitTest(50, 100, 2), s);
  const lasso = m.lasso([190, 190, 310, 190, 310, 260, 190, 260]);
  assert.deepEqual(lasso, [e]);
});

test('JSON round-trip (save/load) and sanitizing', () => {
  const m = new InkModel({ author: 'a' });
  m.create({ type: 'stroke', color: '#123456', width: 3, points: [1, 2, 3, 4] });
  m.create({ type: 'line', color: 'red', width: 5, x1: 0, y1: 0, x2: 10, y2: 10 });
  m.create({ type: 'text', color: 'rgb(1,2,3)', width: 2, x: 5, y: 5, text: 'a\nb', fontSize: 24 });
  const doc = m.toJSON(1600, 1000);
  assert.equal(doc.format, 'ink-canvas');
  const m2 = new InkModel({ author: 'b' });
  m2.loadJSON(JSON.parse(JSON.stringify(doc)));
  assert.deepEqual(m2.toJSON(1600, 1000), doc);

  const n = m2.loadJSON({ objects: [{ type: 'stroke', points: [1, 'x', 2] }, { type: 'nope' }, { type: 'rect', x: 1, y: 1, w: -5, h: 2, color: '"><script>' }] });
  assert.equal(n, 2);
  const objs = m2.list();
  assert.equal(objs[1].color, '#1f2328'); // unsafe color replaced
  assert.throws(() => m2.loadJSON({} as never));
});

test('per-client undo only reverts own actions', () => {
  const a = new InkModel({ author: 'a' });
  const b = new InkModel({ author: 'b' });
  link(a, b);
  a.action(() => a.create({ type: 'rect', color: '#000', width: 2, x: 0, y: 0, w: 10, h: 10 }));
  b.action(() => b.create({ type: 'rect', color: '#000', width: 2, x: 20, y: 0, w: 10, h: 10 }));
  a.action(() => a.create({ type: 'rect', color: '#000', width: 2, x: 40, y: 0, w: 10, h: 10 }));
  assert.equal(a.size, 3);
  a.undo();
  assert.deepEqual(a.list().map((o) => o.author), ['a', 'b']);
  a.undo();
  assert.deepEqual(a.list().map((o) => o.author), ['b']);
  assert.equal(a.canUndo(), false); // b's object is not on a's stack
  assert.deepEqual(b.list().map((o) => o.author), ['b']);
  a.redo();
  assert.deepEqual(b.list().map((o) => o.author).sort(), ['a', 'b']);
});

test('a slow stroke (many appends) is a single undo step; clear is undoable', () => {
  const m = new InkModel();
  m.beginAction();
  const id = m.create({ type: 'stroke', color: '#000', width: 2, points: [0, 0] });
  for (let i = 1; i < 50; i++) m.appendPoints(id, [i, i]);
  m.endAction();
  m.action(() => m.create({ type: 'line', color: '#000', width: 2, x1: 0, y1: 0, x2: 1, y2: 1 }));
  m.clear();
  assert.equal(m.size, 0);
  m.undo(); // undo clear
  assert.equal(m.size, 2);
  m.undo(); // undo line
  assert.equal(m.size, 1);
  const s = m.get(id);
  assert.ok(s && s.type === 'stroke' && s.points.length === 100);
  m.undo(); // whole stroke at once
  assert.equal(m.size, 0);
});

test('undo of clear restores only what this client cleared, not concurrent remote adds', () => {
  const a = new InkModel({ author: 'a' });
  const b = new InkModel({ author: 'b' });
  link(a, b);
  a.action(() => a.create({ type: 'rect', color: '#000', width: 2, x: 0, y: 0, w: 1, h: 1 }));
  b.action(() => b.create({ type: 'rect', color: '#000', width: 2, x: 5, y: 0, w: 1, h: 1 }));
  b.clear();
  a.action(() => a.create({ type: 'line', color: '#000', width: 2, x1: 0, y1: 0, x2: 1, y2: 1 }));
  b.undo(); // b undoes its clear
  assert.equal(a.size, 3);
  assert.equal(b.size, 3);
});

test('strokePath produces a smooth path', () => {
  assert.equal(strokePath([]), '');
  assert.match(strokePath([1, 1]), /^M1 1l0.01 0$/);
  assert.match(strokePath([0, 0, 10, 0, 20, 10, 30, 10]), /^M0 0L5 0Q10 0 15 5Q20 10 25 10L30 10$/);
});
