import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PalmGuard } from '../src/core/palm-guard.ts';

const ev = (type: string, pointerType: string, buttons = 1, button = 0) => ({ type, pointerType, pointerId: 1, buttons, button, isPrimary: true });

test('fingers draw until a pen is seen; then touch is ignored entirely', () => {
  const g = new PalmGuard({ graceMs: 500, retroMs: 300 });
  assert.equal(g.classifyDown(ev('pointerdown', 'touch'), 0).accept, true);
  assert.equal(g.provisionalMs('touch'), 300);
  assert.equal(g.observe(ev('pointerdown', 'pen'), 1000), true); // first pen
  assert.equal(g.observe(ev('pointermove', 'pen'), 1010), false);
  assert.equal(g.classifyDown(ev('pointerdown', 'touch'), 1020).accept, false); // pen down
  g.observe(ev('pointerup', 'pen', 0), 1100);
  assert.match(g.classifyDown(ev('pointerdown', 'touch'), 1200).reason, /hovering/);
  g.observe(ev('pointerleave', 'pen', 0), 1300);
  assert.match(g.classifyDown(ev('pointerdown', 'touch'), 1400).reason, /grace/);
  const late = g.classifyDown(ev('pointerdown', 'touch'), 10_000);
  assert.equal(late.accept, false);
  assert.match(late.reason, /pen mode/);
  assert.equal(g.provisionalMs('touch'), 0);
});

test('pen hover (buttons=0) alone detects the pen and blocks touch', () => {
  const g = new PalmGuard();
  assert.equal(g.observe(ev('pointerover', 'pen', 0), 0), true);
  assert.equal(g.penHovering, true);
  assert.equal(g.classifyDown(ev('pointerdown', 'touch'), 5).accept, false);
});

test('input-mode overrides', () => {
  const g = new PalmGuard();
  g.observe(ev('pointerdown', 'pen'), 0);
  g.mode = 'any';
  assert.equal(g.classifyDown(ev('pointerdown', 'touch'), 1).accept, true);
  g.mode = 'pen-only';
  g.reset();
  assert.equal(g.classifyDown(ev('pointerdown', 'touch'), 1).accept, false);
  assert.equal(g.classifyDown(ev('pointerdown', 'pen'), 1).accept, true);
  assert.equal(g.classifyDown(ev('pointerdown', 'mouse'), 1).accept, true);
});

test('pen with side button held still draws; non-primary mouse buttons do not', () => {
  const g = new PalmGuard();
  assert.equal(g.classifyDown(ev('pointerdown', 'pen', 3, 2), 0).accept, true);
  assert.equal(g.classifyDown(ev('pointerdown', 'pen', 32, 5), 0).accept, true);
  assert.equal(g.classifyDown(ev('pointerdown', 'mouse', 2, 2), 0).accept, false);
});

test('reset returns to finger drawing', () => {
  const g = new PalmGuard();
  g.observe(ev('pointerdown', 'pen'), 0);
  g.reset();
  assert.equal(g.classifyDown(ev('pointerdown', 'touch'), 10_000).accept, true);
});
