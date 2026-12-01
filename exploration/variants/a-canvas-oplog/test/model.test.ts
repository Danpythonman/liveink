import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyOp, sanitizeDocument, sanitizeOp, translateObject, type InkObject, type StrokeObj } from '../src/shared/model.ts';
import { InkStore } from '../src/client/store.ts';
import { InputPolicy } from '../src/client/input.ts';

const stroke = (id: string, author = 'u', z = 1): StrokeObj => ({ id, author, z, color: '#000', type: 'stroke', width: 4, points: [0, 0, 10, 10] });

test('applyOp: deletes then puts, upsert by id', () => {
  const m = new Map<string, InkObject>();
  applyOp(m, { put: [stroke('a'), stroke('b')] });
  applyOp(m, { del: ['a'], put: [{ ...stroke('b'), color: 'red' }] });
  assert.deepEqual([...m.keys()], ['b']);
  assert.equal(m.get('b')!.color, 'red');
});

test('sanitizeOp rejects malformed objects and strips unknown fields', () => {
  assert.equal(sanitizeOp({ put: [{ id: 'x', type: 'stroke' }] }), null);
  assert.equal(sanitizeOp({ put: [{ ...stroke('x'), points: [1, 2, 3] }] }), null); // odd length
  assert.equal(sanitizeOp({ put: [{ ...stroke('x'), points: [NaN, 1] }] }), null);
  assert.equal(sanitizeOp({ del: [42] }), null);
  assert.equal(sanitizeOp('nope'), null);
  const ok = sanitizeOp({ put: [{ ...stroke('x'), evil: 1 }] })!;
  assert.equal((ok.put![0] as unknown as Record<string, unknown>).evil, undefined);
});

test('sanitizeDocument keeps valid objects only', () => {
  const d = sanitizeDocument({ width: 800, height: 600, objects: [stroke('a'), { bogus: true }] })!;
  assert.equal(d.width, 800);
  assert.equal(d.objects.length, 1);
});

test('translateObject moves all geometry', () => {
  const s = translateObject(stroke('a'), 5, -5) as StrokeObj;
  assert.deepEqual(s.points, [5, -5, 15, 5]);
});

test('standalone store: z-order, undo/redo, grouped undo, clear undo', () => {
  const s = new InkStore('c1');
  s.applyLocal({ put: [stroke('b', 'c1', 2)] });
  s.applyLocal({ put: [stroke('a', 'c1', 1)] });
  assert.deepEqual(s.list().map((o) => o.id), ['a', 'b']);
  assert.equal(s.nextZ(), 3);

  s.history.undo();
  assert.deepEqual(s.list().map((o) => o.id), ['b']);
  s.history.redo();
  assert.deepEqual(s.list().map((o) => o.id), ['a', 'b']);

  // Eraser gesture = one undo step.
  s.history.beginGroup();
  s.applyLocal({ del: ['a'] });
  s.applyLocal({ del: ['b'] });
  s.history.endGroup();
  assert.equal(s.list().length, 0);
  s.history.undo();
  assert.deepEqual(s.list().map((o) => o.id), ['a', 'b'], 'z-order preserved after undoing delete');

  // Move then undo restores old geometry.
  s.applyLocal({ put: [translateObject(s.get('a')!, 100, 0)] });
  s.history.undo();
  assert.deepEqual((s.get('a') as StrokeObj).points, [0, 0, 10, 10]);

  s.replaceAll([stroke('z')]);
  assert.deepEqual(s.list().map((o) => o.id), ['z']);
  s.history.undo();
  assert.deepEqual(s.list().map((o) => o.id), ['a', 'b']);
  assert.equal(s.history.canRedo(), true);
});

test('input policy (sticky pen mode)', () => {
  const p = new InputPolicy();
  const ev = (pointerId: number, pointerType: string, button = 0) => ({ pointerId, pointerType, button });

  // Before any pen: one finger draws, a second simultaneous finger is ignored.
  assert.equal(p.down(ev(1, 'touch')).accept, true);
  assert.equal(p.down(ev(2, 'touch')).accept, false);
  assert.equal(p.isActive(ev(2, 'touch')).accept, false);
  // Pen arrives while a touch (palm) is drawing: pen takes over, touch discarded.
  const d = p.down(ev(3, 'pen'));
  assert.equal(d.accept, true);
  assert.equal(d.cancelActive, true);
  assert.equal(p.penDetected, true);
  p.end(ev(3, 'pen'));
  // Sticky: touch is now ignored for the rest of the session.
  assert.match(p.down(ev(4, 'touch')).reason, /pen mode/);
  // Pen with side button (buttons/button other than primary) still draws.
  assert.equal(p.down(ev(5, 'pen', 2)).accept, true);
  p.end(ev(5, 'pen'));
  // Overrides.
  p.mode = 'any';
  assert.equal(p.down(ev(6, 'touch')).accept, true);
  p.end(ev(6, 'touch'));
  p.mode = 'pen-only';
  const q = new InputPolicy();
  q.mode = 'pen-only';
  assert.equal(q.down(ev(1, 'touch')).accept, false);
  assert.equal(q.down(ev(2, 'mouse', 2)).accept, false);
  assert.equal(q.down(ev(3, 'mouse')).accept, true);
});

test('hover pen event alone flips pen mode', () => {
  const p = new InputPolicy();
  assert.equal(p.observe({ pointerId: 1, pointerType: 'pen', button: -1 }), true);
  assert.equal(p.observe({ pointerId: 1, pointerType: 'pen', button: -1 }), false);
  assert.equal(p.down({ pointerId: 2, pointerType: 'touch', button: 0 }).accept, false);
});
