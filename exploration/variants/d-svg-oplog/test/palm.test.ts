import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PalmFilter, type PointerInfo } from '../src/core/palm.js';

let t = 0;
const ev = (p: Partial<PointerInfo>): PointerInfo => ({
  pointerId: 1, pointerType: 'touch', button: 0, buttons: 1, isPrimary: true, width: 20, height: 20, timeStamp: (t += 10), ...p,
});

test('fingers draw until a pen is seen, then touch is ignored (auto)', () => {
  const f = new PalmFilter();
  assert.equal(f.down(ev({})).accept, true);
  f.up(ev({}));
  const pd = f.down(ev({ pointerType: 'pen', pointerId: 5, width: 1, height: 1 }));
  assert.equal(pd.accept, true);
  assert.equal(pd.penDetectedNow, true);
  f.up(ev({ pointerType: 'pen', pointerId: 5 }));
  t += 10_000;
  const d = f.down(ev({ pointerId: 2 }));
  assert.equal(d.accept, false);
  assert.match(d.reason, /pen mode/);
});

test('pen hover enables pen mode and blocks touch while near', () => {
  const f = new PalmFilter();
  const h = f.hover(ev({ pointerType: 'pen', pointerId: 5, buttons: 0 }));
  assert.equal(h.penDetectedNow, true);
  const d = f.down(ev({ pointerId: 2 }));
  assert.equal(d.accept, false);
  assert.match(d.reason, /pen near/);
});

test('input-mode overrides', () => {
  const f = new PalmFilter();
  f.down(ev({ pointerType: 'pen', pointerId: 5 }));
  f.up(ev({ pointerType: 'pen', pointerId: 5 }));
  t += 10_000;
  f.mode = 'any';
  assert.equal(f.down(ev({ pointerId: 3 })).accept, true);
  f.up(ev({ pointerId: 3 }));
  f.mode = 'pen-only';
  f.resetPenDetection();
  assert.equal(f.down(ev({ pointerId: 4 })).accept, false);
  assert.equal(f.down(ev({ pointerType: 'pen', pointerId: 5, buttons: 2, button: 2 })).accept, true, 'pen with barrel button still draws');
});

test('large contacts are rejected; 0/1 sizes treated as unreported', () => {
  const f = new PalmFilter();
  const d = f.down(ev({ width: 80, height: 60 }));
  assert.equal(d.accept, false);
  assert.match(d.reason, /too large/);
  f.up(ev({}));
  const u = f.down(ev({ pointerId: 2, width: 1, height: 1 }));
  assert.equal(u.accept, true);
  assert.match(u.reason, /not reported/);
});

test('second contact: ignored, and cancels a just-started stroke when large', () => {
  const f = new PalmFilter();
  assert.equal(f.down(ev({ pointerId: 1 })).accept, true);
  const second = f.down(ev({ pointerId: 2, isPrimary: false, width: 90, height: 90 }));
  assert.equal(second.accept, false);
  assert.ok(second.cancelActive);
  f.up(ev({ pointerId: 1 }));
  f.up(ev({ pointerId: 2 }));
  // a late small second finger does not cancel
  assert.equal(f.down(ev({ pointerId: 3 })).accept, true);
  t += 1000;
  const late = f.down(ev({ pointerId: 4, isPrimary: false }));
  assert.equal(late.accept, false);
  assert.equal(late.cancelActive, undefined);
});

test('contact growing past the threshold cancels the stroke', () => {
  const f = new PalmFilter();
  assert.equal(f.down(ev({ pointerId: 1 })).accept, true);
  const m = f.move(ev({ pointerId: 1, width: 70, height: 70 }));
  assert.ok(m.cancelActive);
});
