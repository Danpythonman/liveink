import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InputPolicy } from '../src/core/input-policy.js';

const ev = (pointerType: string, extra: Partial<{ pointerId: number; button: number; buttons: number; isPrimary: boolean }> = {}) => ({
  pointerId: extra.pointerId ?? (pointerType === 'pen' ? 2 : pointerType === 'mouse' ? 1 : 10),
  pointerType,
  button: extra.button ?? 0,
  buttons: extra.buttons ?? 1,
  isPrimary: extra.isPrimary ?? true,
});

test('auto: touch draws until a pen is seen, then never (sticky)', () => {
  let fired = 0;
  const p = new InputPolicy(() => fired++);
  assert.equal(p.decideDown(ev('touch')).accept, true);
  assert.equal(p.observe(ev('pen')), true, 'hover pen flips mode');
  assert.equal(p.observe(ev('pen')), false);
  assert.equal(fired, 1);
  const d = p.decideDown(ev('touch'));
  assert.equal(d.accept, false);
  assert.match(d.reason, /pen mode/);
  assert.equal(p.decideDown(ev('pen')).accept, true);
});

test('only one pointer at a time; extra touches rejected; pen preempts touch', () => {
  const p = new InputPolicy();
  const t1 = ev('touch', { pointerId: 11 });
  assert.equal(p.decideDown(t1).accept, true);
  p.begin(t1);
  assert.equal(p.decideDown(ev('touch', { pointerId: 12, isPrimary: false })).accept, false);
  const pen = p.decideDown(ev('pen'));
  assert.equal(pen.accept, true);
  assert.equal(pen.cancelActive, true);
  p.end();
  assert.equal(p.decideDown(ev('touch', { pointerId: 13, isPrimary: false })).accept, false, 'non-primary touch rejected');
});

test('input-mode overrides', () => {
  const p = new InputPolicy();
  p.observe(ev('pen'));
  p.mode = 'any';
  assert.equal(p.decideDown(ev('touch')).accept, true);
  p.mode = 'pen-only';
  p.reset();
  assert.equal(p.decideDown(ev('touch')).accept, false, 'pen-only rejects touch even before pen seen');
  assert.equal(p.decideDown(ev('mouse')).accept, true, 'mouse still works in pen-only');
});

test('pen with side button held still draws; mouse right button does not', () => {
  const p = new InputPolicy();
  assert.equal(p.decideDown(ev('pen', { button: 2, buttons: 3 })).accept, true);
  assert.equal(p.decideDown(ev('mouse', { button: 2, buttons: 2 })).accept, false);
});
