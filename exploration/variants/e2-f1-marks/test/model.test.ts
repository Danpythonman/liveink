import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { InkModel, sanitizeObject } from '../src/core/model.js';
import { documentToSVG } from '../src/core/render.js';
import { hitTest, inLasso, simplify, translatePatch } from '../src/core/geometry.js';
import { stroke } from './helpers.js';

/** Wire two docs together directly (no server) to simulate peers. */
function link(a: Y.Doc, b: Y.Doc) {
  a.on('update', (u: Uint8Array, origin: unknown) => origin !== 'remote' && Y.applyUpdate(b, u, 'remote'));
  b.on('update', (u: Uint8Array, origin: unknown) => origin !== 'remote' && Y.applyUpdate(a, u, 'remote'));
}

test('add / update / remove / toJSON round-trip', () => {
  const m = new InkModel({ author: 'alice' });
  const s = m.add(stroke(10, 10));
  const r = m.add({ type: 'rect', color: '#f00', width: 2, x1: 0, y1: 0, x2: 100, y2: 50 });
  const t = m.add({ type: 'text', color: '#00f', x: 5, y: 5, text: 'hi\nthere', fontSize: 24 });
  assert.equal(m.size, 3);
  assert.deepEqual(m.list().map((o) => o.id), [s.id, r.id, t.id], 'paint order = creation order');
  assert.equal(m.get(s.id)!.author, 'alice');
  m.update({ [r.id]: { color: '#0f0' } });
  assert.equal(m.get(r.id)!.color, '#0f0');
  const json = m.toJSON(1600, 1000);
  assert.equal(json.format, 'ink-canvas');
  const m2 = new InkModel();
  assert.equal(m2.load(JSON.parse(JSON.stringify(json))), 3);
  assert.deepEqual(m2.toJSON(1600, 1000), json);
  m.remove([s.id]);
  assert.equal(m.size, 2);
});

test('loadJSON validates input and skips junk objects', () => {
  const m = new InkModel();
  const n = m.load({
    objects: [
      { id: 'a', type: 'stroke', points: [1, 2, 3, 4], color: '#000', width: 2, z: 1 },
      { id: 'b', type: 'stroke', points: ['x'], color: '#000' },
      { id: 'c', type: 'nope' },
      null,
      { id: 'a', type: 'line', x1: 0, y1: 0, x2: 1, y2: 1, z: 2 }, // duplicate id → re-id'd
    ],
  });
  assert.equal(n, 2);
  assert.throws(() => m.load({} as never), /objects/);
  assert.equal(sanitizeObject({ id: 'x', type: 'text', x: 1, y: 2, text: 5 }), null);
});

test('undo/redo groups one action per step; clear is undoable', () => {
  const m = new InkModel();
  const a = m.add(stroke(0, 0));
  m.add(stroke(50, 50));
  m.clear();
  assert.equal(m.size, 0);
  m.undo();
  assert.equal(m.size, 2, 'undo clear restores everything');
  assert.deepEqual(m.get(a.id), a, 'nested content restored');
  m.undo();
  assert.equal(m.size, 1);
  m.redo();
  assert.equal(m.size, 2);
  // continueAction merges eraser-style deletions into one step
  m.remove([a.id]);
  const b = m.list()[0]!.id;
  m.remove([b], true);
  assert.equal(m.size, 0);
  m.undo();
  assert.equal(m.size, 2, 'merged deletions undo together');
});

test('per-user undo only reverts own changes (two linked docs)', () => {
  const A = new InkModel({ author: 'A' });
  const B = new InkModel({ author: 'B' });
  link(A.doc, B.doc);
  const a1 = A.add(stroke(0, 0, '#a00'));
  const b1 = B.add(stroke(10, 10, '#00b'));
  const a2 = A.add(stroke(20, 20, '#a00'));
  assert.equal(B.size, 3);
  B.undo();
  assert.deepEqual(new Set(A.list().map((o) => o.id)), new Set([a1.id, a2.id]), 'B undo removed only B stroke');
  assert.equal(B.canUndo(), false);
  A.undo();
  assert.deepEqual(A.list().map((o) => o.id), [a1.id]);
  assert.deepEqual(B.list().map((o) => o.id), [a1.id]);
  B.redo();
  assert.ok(A.has(b1.id));
  // Clear by A, undone by A, restores B's objects too
  A.clear();
  assert.equal(B.size, 0);
  A.undo();
  assert.equal(B.size, 2);
});

test('concurrent move and recolor of the same object merge field-wise', () => {
  const A = new InkModel();
  const B = new InkModel();
  const s = A.add(stroke(0, 0));
  Y.applyUpdate(B.doc, Y.encodeStateAsUpdate(A.doc));
  A.update({ [s.id]: translatePatch(s, 100, 0) });
  B.update({ [s.id]: { color: '#ff0000' } });
  Y.applyUpdate(B.doc, Y.encodeStateAsUpdate(A.doc));
  Y.applyUpdate(A.doc, Y.encodeStateAsUpdate(B.doc));
  assert.equal(A.get(s.id)!.color, '#ff0000');
  assert.equal((A.get(s.id) as { points: number[] }).points[0], 100);
  assert.deepEqual(A.toJSON(1, 1), B.toJSON(1, 1));
});

test('change events report added/updated/removed and local flag', () => {
  const m = new InkModel();
  const events: Array<{ local: boolean; a: number; u: number; r: number }> = [];
  m.onChange((i) => events.push({ local: i.local, a: i.added.size, u: i.updated.size, r: i.removed.size }));
  const s = m.add(stroke(0, 0));
  m.update({ [s.id]: { color: '#111' } });
  m.undo();
  m.remove([s.id]);
  assert.deepEqual(events, [
    { local: true, a: 1, u: 0, r: 0 },
    { local: true, a: 0, u: 1, r: 0 },
    { local: true, a: 0, u: 1, r: 0 },
    { local: true, a: 0, u: 0, r: 1 },
  ]);
});

test('geometry: hit testing, lasso, simplify', () => {
  const r = { id: 'r', author: '', z: 0, color: '#000', type: 'rect' as const, width: 2, x1: 0, y1: 0, x2: 100, y2: 100 };
  assert.ok(hitTest(r, 0, 50, 2, 'outline'));
  assert.ok(!hitTest(r, 50, 50, 2, 'outline'), 'eraser does not hit rect interior');
  assert.ok(hitTest(r, 50, 50, 2, 'area'), 'select hits rect interior');
  assert.ok(inLasso(r, [-10, -10, 110, -10, 110, 110, -10, 110]));
  assert.ok(!inLasso(r, [200, 200, 300, 200, 300, 300]));
  const line = [0, 0, 1, 0.01, 2, 0, 3, 0.01, 4, 0];
  assert.deepEqual(simplify(line, 0.1), [0, 0, 4, 0]);
});

test('SVG export contains each object', () => {
  const m = new InkModel();
  m.add(stroke(0, 0));
  m.add({ type: 'ellipse', color: '#f00', width: 2, x1: 0, y1: 0, x2: 10, y2: 10 });
  m.add({ type: 'text', color: '#00f', x: 0, y: 0, text: 'a<b>&"', fontSize: 20 });
  const svg = documentToSVG(m.toJSON(1600, 1000), '#fff');
  assert.match(svg, /^<svg[^>]+viewBox="0 0 1600 1000"/);
  assert.match(svg, /<path d="M0 0/);
  assert.match(svg, /<ellipse /);
  assert.match(svg, /a&lt;b&gt;&amp;&quot;/);
});
