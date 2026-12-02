/**
 * G1 §19: the pixel-erase apply is time-sliced (InkModel.commitEditsChunked) yet stays ONE undo
 * step, and any other local edit / undo / redo during it applies the rest first. Planning in the
 * worker uses planErase() unchanged; the browser checks (no long tasks on a page-wide wipe of
 * 3 000 strokes, worker result == synchronous result, drawing during a pending cut) are in the
 * README.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InkModel } from '../src/core/model.js';
import { planErase } from '../src/core/erase.js';
import type { InkObject } from '../src/core/types.js';

function page(n: number) {
  const m = new InkModel({ author: 'a' });
  const objs: InkObject[] = [];
  for (let i = 0; i < n; i++) objs.push({ id: 's' + i, type: 'stroke', author: 'a', color: '#000', z: i + 1, width: 4, points: [10 + (i % 50) * 30, 10 + Math.floor(i / 50) * 20, 30 + (i % 50) * 30, 15 + Math.floor(i / 50) * 20] });
  m.load({ objects: objs });
  return m;
}
const wipe = (m: InkModel) => planErase(m.list(), [0, 0, 1600, 1000, 0, 1000, 1600, 0], 10);
const tick = () => new Promise<void>((r) => setImmediate(r));

test('chunked commit equals commitEdits and is one undo step', async () => {
  const a = page(400), b = page(400);
  const pa = wipe(a), pb = wipe(b);
  assert.ok(pa.remove.length > 20);
  // Same ids so the documents can be compared.
  a.commitEdits({ remove: pa.remove, add: pa.add, update: pa.update });
  const st = await b.commitEditsChunked({ remove: pa.remove, add: pa.add, update: pa.update }, 0.05, tick);
  assert.ok(st.chunks > 1, `split into ${st.chunks} chunks`);
  assert.equal(JSON.stringify(b.toJSON(1600, 1000)), JSON.stringify(a.toJSON(1600, 1000)));
  b.undo();
  assert.equal(b.size, 400, 'one undo restores the page');
  b.undo(); // the next step back is the page load itself
  assert.equal(b.size, 0, 'the erase was exactly one step');
  void pb;
});

/** A yield the test releases by hand, so "mid-commit" never depends on timing. */
function gate() {
  let open: () => void = () => {};
  let waiting = 0;
  const fn = () => new Promise<void>((r) => { waiting++; open = r; });
  return { fn, release: () => open(), get waiting() { return waiting; } };
}

test('an edit during a chunked commit flushes it first: two separate undo steps', async () => {
  const m = page(400);
  const before = JSON.stringify(m.toJSON(1600, 1000));
  const plan = wipe(m);
  const g = gate();
  // Budget 0: the first chunk stops after 15 ops, then waits at the gate.
  const done = m.commitEditsChunked({ remove: plan.remove, add: plan.add, update: plan.update }, 0, g.fn);
  assert.equal(g.waiting, 1, 'paused after the first chunk');
  const mid = m.size;
  const s = m.add({ type: 'stroke', color: '#f00', width: 4, points: [1, 1, 2, 2] }); // flushes the rest
  g.release();
  await done;
  const afterErase = m.size - 1;
  assert.notEqual(mid, afterErase, 'the edit landed mid-commit');
  assert.equal(afterErase, 400 - plan.remove.length + plan.add.length, 'the erase completed');
  m.undo(); // the stroke
  assert.ok(!m.has(s.id));
  assert.equal(m.size, afterErase, 'the erase is still applied');
  m.undo(); // the whole erase
  assert.equal(JSON.stringify(m.toJSON(1600, 1000)), before);
});

test('undo during a chunked commit undoes the whole erase', async () => {
  const m = page(400);
  const before = JSON.stringify(m.toJSON(1600, 1000));
  const plan = wipe(m);
  const g = gate();
  const done = m.commitEditsChunked({ remove: plan.remove, add: plan.add, update: plan.update }, 0, g.fn);
  assert.equal(g.waiting, 1);
  assert.notEqual(JSON.stringify(m.toJSON(1600, 1000)), before, 'partly applied');
  m.undo();
  g.release();
  await done;
  assert.equal(JSON.stringify(m.toJSON(1600, 1000)), before);
  m.redo();
  assert.equal(m.size, 400 - plan.remove.length + plan.add.length);
});
