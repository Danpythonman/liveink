import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Doc, invert, validateDocument, validateOp } from '../src/core/doc.js';
import { documentToSvg } from '../src/core/svg.js';
import { hitTest, inLasso } from '../src/core/geom.js';
import type { InkObject, Op } from '../src/core/types.js';

const stroke = (id: string, x = 0): InkObject => ({ id, author: 'u', color: '#000', type: 'stroke', width: 4, points: [x, 0, x + 10, 10] });
const rect = (id: string): InkObject => ({ id, author: 'u', color: 'red', type: 'rect', width: 2, x1: 0, y1: 0, x2: 50, y2: 30 });
const text = (id: string): InkObject => ({ id, author: 'u', color: 'blue', type: 'text', x: 10, y: 50, size: 20, text: 'hi <b>' });

function applyAndUndo(doc: Doc, op: Op) {
  const before = JSON.stringify(doc.objects);
  const inv = invert(op, doc);
  doc.apply(op);
  assert.ok(inv, `op ${op.type} should be invertible`);
  doc.apply(inv!);
  assert.equal(JSON.stringify(doc.objects), before, `undo of ${op.type} restores state`);
}

test('ops apply and invert round-trip', () => {
  const d = Doc.from([stroke('a'), rect('b'), text('c')]);
  applyAndUndo(d, { type: 'add', objects: [stroke('d', 5)] });
  applyAndUndo(d, { type: 'remove', ids: ['b'] });
  applyAndUndo(d, { type: 'remove', ids: ['a', 'c'] });
  applyAndUndo(d, { type: 'move', ids: ['a', 'b', 'c'], dx: 3.5, dy: -2 });
  applyAndUndo(d, { type: 'update', id: 'c', props: { text: 'changed', color: 'green' } });
  applyAndUndo(d, { type: 'clear' });
  applyAndUndo(d, { type: 'load', objects: [rect('z')] });
});

test('ops on missing targets are no-ops; duplicate adds ignored', () => {
  const d = Doc.from([stroke('a')]);
  d.apply({ type: 'remove', ids: ['nope'] });
  d.apply({ type: 'move', ids: ['nope'], dx: 1, dy: 1 });
  d.apply({ type: 'add', objects: [stroke('a', 99)] });
  assert.equal(d.size, 1);
  assert.deepEqual((d.get('a') as { points: number[] }).points, [0, 0, 10, 10]);
  assert.equal(invert({ type: 'remove', ids: ['nope'] }, d), null);
  assert.equal(invert({ type: 'add', objects: [stroke('a')] }, d), null);
});

test('undo of remove restores z-order', () => {
  const d = Doc.from([stroke('a'), stroke('b'), stroke('c'), stroke('d')]);
  const op: Op = { type: 'remove', ids: ['b', 'd'] };
  const inv = invert(op, d)!;
  d.apply(op);
  d.apply(inv);
  assert.deepEqual(d.objects.map((o) => o.id), ['a', 'b', 'c', 'd']);
});

test('validation rejects malformed input', () => {
  assert.equal(validateOp(null), null);
  assert.equal(validateOp({ type: 'add', objects: [] }), null);
  assert.equal(validateOp({ type: 'add', objects: [{ id: 'x', type: 'stroke', color: '#000', author: 'u', width: 2, points: [1, 2, 3] }] }), null);
  assert.equal(validateOp({ type: 'add', objects: [{ id: 'x', type: 'stroke', color: '#000', author: 'u', width: 2, points: [1, 'a'] }] }), null);
  assert.equal(validateOp({ type: 'move', ids: ['a'], dx: Infinity, dy: 0 }), null);
  assert.equal(validateOp({ type: 'explode' }), null);
  assert.equal(validateOp({ type: 'remove', ids: [{}] }), null);
  const ok = validateOp({ type: 'add', objects: [{ ...stroke('x'), extra: 'dropped' }] });
  assert.ok(ok);
  assert.equal('extra' in (ok as { objects: object[] }).objects[0], false);
});

test('JSON document round-trip and SVG export', () => {
  const objs = [stroke('a'), rect('b'), text('c')];
  const docJson = JSON.parse(JSON.stringify({ format: 'ink-canvas', version: 1, width: 800, height: 600, objects: objs }));
  const v = validateDocument(docJson);
  assert.deepEqual(v.objects, objs);
  assert.throws(() => validateDocument({ objects: 'no' }));
  const svg = documentToSvg(objs, 800, 600, '#fff');
  assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="800" height="600"/);
  assert.match(svg, /<path [^>]*stroke-width="4"/);
  assert.match(svg, /<rect [^>]*width="50"/);
  assert.match(svg, /hi &lt;b&gt;<\/text>/);
});

test('geometry: hit-test and lasso', () => {
  const s = stroke('a');
  assert.ok(hitTest(s, 5, 5, 1));
  assert.ok(!hitTest(s, 50, 5, 1));
  const r = rect('b');
  assert.ok(hitTest(r, 25, 0, 1)); // on the outline
  assert.ok(!hitTest(r, 25, 15, 1)); // rects are outlines, not filled
  assert.ok(inLasso(s, [-5, -5, 20, -5, 20, 20, -5, 20]));
  assert.ok(!inLasso(s, [100, 100, 200, 100, 200, 200]));
});
