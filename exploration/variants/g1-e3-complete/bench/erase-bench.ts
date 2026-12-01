/**
 * Pixel-eraser benchmark (Node): `npm run bench:erase`.
 * The demo's "Load 3000 strokes" document (3000 random 30-point strokes, width 4) and three
 * gestures sampled like a 240 Hz pointer stream: a short 200-unit swipe, an 1100-unit L-swipe
 * and a page-wide zig-zag. Reports planning and commit (Yjs transaction) time and the stored
 * size of what was removed vs. written (JSON bytes), plus a thick-stroke case.
 */
import { planErase } from '../src/core/erase.js';
import { InkModel } from '../src/core/model.js';
import type { InkObject } from '../src/core/types.js';

function stressDoc(n: number): InkObject[] {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const colors = ['#1f2328', '#e5484d', '#0090ff', '#30a46c', '#8e4ec6'];
  const objects: InkObject[] = [];
  for (let i = 0; i < n; i++) {
    let x = 40 + rnd() * 1520, y = 40 + rnd() * 920, a = rnd() * Math.PI * 2;
    const points: number[] = [];
    for (let k = 0; k < 30; k++) {
      points.push(Math.round(x * 100) / 100, Math.round(y * 100) / 100);
      a += (rnd() - 0.5) * 0.9;
      x = Math.min(1590, Math.max(10, x + Math.cos(a) * 6));
      y = Math.min(990, Math.max(10, y + Math.sin(a) * 6));
    }
    objects.push({ id: 's' + i.toString(36).padStart(5, '0'), type: 'stroke', author: 'stress', color: colors[i % colors.length]!, z: i + 1, width: 4, points });
  }
  return objects;
}

/** Sample a polyline every `step` units (like pointer samples). */
function sample(corners: number[], step = 1.5): number[] {
  const out: number[] = [corners[0]!, corners[1]!];
  for (let i = 2; i + 1 < corners.length; i += 2) {
    const ax = corners[i - 2]!, ay = corners[i - 1]!, bx = corners[i]!, by = corners[i + 1]!;
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
    for (let k = 1; k <= n; k++) out.push(ax + ((bx - ax) * k) / n + Math.sin(k * 0.7) * 0.3, ay + ((by - ay) * k) / n + Math.cos(k * 0.5) * 0.3);
  }
  return out;
}

const zig: number[] = [];
for (let i = 0; i <= 12; i++) zig.push(i % 2 ? 1560 : 40, 40 + i * 76);

const gestures: Array<[string, number[], number]> = [
  ['short 200-unit swipe', sample([700, 400, 900, 450]), 10],
  ['1100-unit L-swipe', sample([200, 200, 1000, 200, 1000, 500]), 10],
  ['page-wide zig-zag', sample(zig), 10],
];

const bytes = (objs: readonly InkObject[]) => objs.reduce((s, o) => s + JSON.stringify(o).length, 0);

for (const [name, path, r] of gestures) {
  const runs: number[] = [], plans: number[] = [];
  let line = '';
  for (let rep = 0; rep < 4; rep++) {
    const m = new InkModel({ author: 'b' });
    m.load({ objects: stressDoc(3000) });
    const before = new Map(m.list().map((o) => [o.id, o]));
    const t0 = performance.now();
    const plan = planErase(m.list(), path, r);
    const t1 = performance.now();
    m.commitEdits(plan);
    const t2 = performance.now();
    plans.push(t1 - t0);
    runs.push(t2 - t0);
    if (rep === 0) {
      const removed = plan.remove.map((id) => before.get(id)!).filter((o) => o.type === 'stroke');
      const added = plan.add.filter((o) => o.type === 'inkshape');
      const pts = removed.reduce((s, o) => s + (o.type === 'stroke' ? o.points.length / 2 : 0), 0);
      line = `${plan.stats.strokesCut} strokes cut → ${added.length} inkshapes (${plan.stats.outlineVertices} ring vertices; originals had ${pts} points); JSON ${bytes(removed)} B → ${bytes(added)} B (×${(bytes(added) / Math.max(1, bytes(removed))).toFixed(2)})`;
    }
  }
  const med = (a: number[]) => a.slice().sort((x, y) => x - y)[a.length >> 1]!;
  console.log(`${name.padEnd(22)} plan ${med(plans).toFixed(1)} ms, plan+commit ${med(runs).toFixed(1)} ms — ${line}`);
}

// Per-cut size for typical single strokes (thin handwriting-like and thick).
for (const w of [2, 4, 12, 30]) {
  const pts: number[] = [];
  for (let k = 0; k < 40; k++) pts.push(100 + k * 6, 300 + 20 * Math.sin(k / 5));
  const s: InkObject = { id: 's', type: 'stroke', author: 'a', color: '#000', z: 1, width: w, points: pts.map((v) => Math.round(v * 100) / 100) };
  const plan = planErase([s], [220, 250, 222, 350], 10);
  const added = plan.add;
  console.log(`one 40-point stroke, w=${w}: ${JSON.stringify(s).length} B → ${added.length} piece(s), ${bytes(added)} B, ${plan.stats.outlineVertices} vertices, ${plan.stats.ms.toFixed(2)} ms`);
}
