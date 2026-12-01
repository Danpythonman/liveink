/**
 * Fill engine benchmark (Node): `npm run bench`.
 * Synthetic page 1600×1000 with N random scribble strokes (30 points, width 4) avoiding a reserved
 * corner, where a closed loop and a 3×3 grid in a box are placed. Measures: enclosed loop, grid
 * cell, and an open "background" tap, cold (outlines not yet built) and warm (cached).
 */
import { FillEngine } from '../src/core/fill.js';
import type { InkObject } from '../src/core/types.js';

let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

function scribble(i: number): InkObject {
  let x = 0, y = 0;
  do {
    x = rnd() * 1600;
    y = rnd() * 1000;
  } while (x < 420 && y < 320);
  const pts: number[] = [];
  let a = rnd() * Math.PI * 2;
  for (let k = 0; k < 30; k++) {
    pts.push(Math.round(x * 100) / 100, Math.round(y * 100) / 100);
    a += (rnd() - 0.5) * 0.8;
    x += Math.cos(a) * 6;
    y += Math.sin(a) * 6;
    if (x < 420 && y < 320) x += 10;
  }
  return { id: 's' + i, type: 'stroke', author: 'b', color: '#000', z: i + 10, width: 4, points: pts };
}

function loop(id: string, cx: number, cy: number, r: number, w: number): InkObject {
  const pts: number[] = [];
  for (let k = 0; k <= 40; k++) {
    const a = (k / 40) * Math.PI * 2 + 0.2;
    pts.push(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
  }
  pts.push(pts[2]!, pts[3]!);
  return { id, type: 'stroke', author: 'a', color: '#000', z: 1, width: w, points: pts };
}

const fixed: InkObject[] = [
  loop('loop', 100, 100, 60, 4),
  { id: 'box', type: 'rect', author: 'a', color: '#000', z: 2, width: 4, x1: 200, y1: 40, x2: 380, y2: 220 },
  { id: 'g1', type: 'line', author: 'a', color: '#000', z: 3, width: 4, x1: 260, y1: 30, x2: 260, y2: 230 },
  { id: 'g2', type: 'line', author: 'a', color: '#000', z: 3, width: 4, x1: 320, y1: 30, x2: 320, y2: 230 },
  { id: 'g3', type: 'line', author: 'a', color: '#000', z: 3, width: 4, x1: 190, y1: 100, x2: 390, y2: 100 },
  { id: 'g4', type: 'line', author: 'a', color: '#000', z: 3, width: 4, x1: 190, y1: 160, x2: 390, y2: 160 },
];

/** Handwriting-like strokes: rows of small letter loops (12–20 points, width 2–3), little overlap. */
function letter(i: number): InkObject {
  const perRow = 60, row = Math.floor(i / perRow), col = i % perRow;
  const x0 = 440 + col * 19, y0 = 340 + (row % 30) * 21 + (row >= 30 ? 7 : 0);
  const pts: number[] = [];
  const n = 12 + Math.floor(rnd() * 8);
  for (let k = 0; k < n; k++) {
    const a = (k / n) * Math.PI * 2.4;
    pts.push(Math.round((x0 + 6 * Math.cos(a) + k * 0.6) * 100) / 100, Math.round((y0 + 7 * Math.sin(a)) * 100) / 100);
  }
  return { id: 'h' + i, type: 'stroke', author: 'b', color: '#000', z: i + 10, width: 2 + (i % 2), points: pts };
}

const fmt = (n: number) => n.toFixed(1).padStart(7);
const median = (f: () => number) => {
  const r = [f(), f(), f()].sort((a, b) => a - b);
  return r[1]!;
};
console.log('layout      | strokes | case        | cold ms | warm ms (outlines) | warm ms (+tiles) | windows | objs | in verts (tiles) | out verts | rings | stored bytes | edge');
for (const layout of ['scribble', 'handwriting'] as const) {
  for (const n of [0, 100, 1000, 3000, 5000]) {
    if (layout === 'handwriting' && (n === 0 || n > 3000)) continue;
    seed = 777;
    const objs = [...fixed, ...Array.from({ length: n }, (_, i) => (layout === 'scribble' ? scribble(i) : letter(i)))];
    const cases: Array<[string, number, number]> = [
      ['loop', 100, 100],
      ['grid cell', 290, 130],
      ['open/bg', 410, 10],
    ];
    for (const [name, x, y] of cases) {
      const e = new FillEngine();
      e.setAll(objs);
      const cold = e.compute(x, y, 1600, 1000);
      e.useTiles = false;
      const warmOutlines = median(() => e.compute(x, y, 1600, 1000).stats.ms);
      e.useTiles = true;
      while (!e.warm(1e9));
      const warmTiles = median(() => e.compute(x, y, 1600, 1000).stats.ms);
      const w = e.compute(x, y, 1600, 1000);
      const bytes = JSON.stringify(w.rings).length;
      console.log(
        `${layout.padEnd(11)} | ${String(n).padStart(7)} | ${name.padEnd(11)} | ${fmt(cold.stats.ms)} | ${fmt(warmOutlines).padStart(18)} | ${fmt(warmTiles).padStart(16)} | ${String(w.stats.windows).padStart(7)} | ${String(w.stats.objectsConsidered).padStart(4)} | ${String(w.stats.inputVertices).padStart(16)} | ${String(w.vertices).padStart(9)} | ${String(w.rings.length).padStart(5)} | ${String(bytes).padStart(12)} | ${w.touchedEdge}${w.onInk ? ' ON INK' : ''}`,
      );
    }
    if (n >= 1000) {
      const e = new FillEngine();
      e.setAll(objs);
      const t0 = performance.now();
      e.useTiles = false;
      while (!e.warm(1e9));
      const t1 = performance.now();
      e.useTiles = true;
      while (!e.warm(1e9));
      console.log(`            |         | idle warm-up: outlines ${(t1 - t0).toFixed(0)} ms, merged tiles ${(performance.now() - t1).toFixed(0)} ms`);
    }
  }
}
