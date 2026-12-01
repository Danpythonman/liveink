/**
 * "Load fill test" preset (FILL-SPEC §2): a deterministic 1600×1000 drawing exercising the
 * paint bucket. Also used by the Node tests and the browser smoke test.
 */
import type { InkDocument, InkObject } from '../src/core/types.js';

const INK = '#1f2328';

/** Hand-drawn-looking loop: wobbly circle sampled every ~4 units from angle a0 over `sweep` radians. */
function loop(cx: number, cy: number, R: number, sweep = Math.PI * 2 + 0.12, a0 = -Math.PI / 2, seed = 0): number[] {
  const pts: number[] = [];
  const n = Math.max(24, Math.ceil((R * sweep) / 4));
  for (let i = 0; i <= n; i++) {
    const a = a0 + (sweep * i) / n;
    const r = R * (1 + 0.035 * Math.sin(3 * a + seed) + 0.02 * Math.sin(5 * a + 1 + seed));
    pts.push(Math.round((cx + r * Math.cos(a)) * 100) / 100, Math.round((cy + r * Math.sin(a)) * 100) / 100);
  }
  return pts;
}

/** Loop with a gap whose *visible* width (between the round caps) is `gap` units. */
function gapLoop(cx: number, cy: number, R: number, width: number, gap: number): number[] {
  // Centre-line chord between the two ends = gap + width (each cap adds width/2).
  const chord = gap + width;
  const gapAngle = 2 * Math.asin(chord / (2 * R));
  return loop(cx, cy, R, Math.PI * 2 - gapAngle, -Math.PI / 2 + gapAngle / 2, 0);
}

/** Densify a polyline so the renderer's midpoint smoothing only rounds corners slightly. */
function dense(p: number[], step = 10): number[] {
  const out: number[] = [p[0]!, p[1]!];
  for (let i = 0; i + 3 < p.length; i += 2) {
    const ax = p[i]!, ay = p[i + 1]!, bx = p[i + 2]!, by = p[i + 3]!;
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
    for (let k = 1; k <= n; k++) out.push(Math.round((ax + ((bx - ax) * k) / n) * 100) / 100, Math.round((ay + ((by - ay) * k) / n) * 100) / 100);
  }
  return out;
}

let seq = 0;
const id = (s: string) => `preset-${s}-${++seq}`;

export function fillTestDocument(): InkDocument {
  seq = 0;
  const objects: InkObject[] = [];
  let z = 1;
  const stroke = (points: number[], width = 4, name = 's') => objects.push({ id: id(name), type: 'stroke', author: 'preset', color: INK, z: z++, width, points });
  const label = (x: number, y: number, text: string, fontSize = 22) => objects.push({ id: id('t'), type: 'text', author: 'preset', color: '#6b7280', z: z++, x, y, text, fontSize });

  // 1. closed hand-drawn loop
  stroke(loop(210, 250, 130), 4, 'closed');
  label(80, 80, '1 closed loop');
  // 2. nearly-closed loop with a ~4-unit gap at the top
  stroke(gapLoop(560, 250, 130, 4, 4), 4, 'gap');
  label(430, 80, '2 gap ≈4');
  // 3. ring: circle inside circle (ellipse shapes)
  objects.push({ id: id('ring-outer'), type: 'ellipse', author: 'preset', color: INK, z: z++, width: 4, x1: 770, y1: 110, x2: 1050, y2: 390 });
  objects.push({ id: id('ring-inner'), type: 'ellipse', author: 'preset', color: INK, z: z++, width: 4, x1: 840, y1: 180, x2: 980, y2: 320 });
  label(770, 80, '3 ring');
  // 4. tic-tac-toe grid inside a box (overlapping strokes)
  const bx0 = 1130, by0 = 110, bx1 = 1450, by1 = 400;
  stroke(dense([bx0, by0, bx1, by0 + 2, bx1 - 1, by1, bx0 + 2, by1 - 1, bx0, by0 - 6]), 4, 'box');
  const cw = (bx1 - bx0) / 3, ch = (by1 - by0) / 3;
  stroke([bx0 + cw, by0 - 14, bx0 + cw + 3, by1 + 14], 4, 'v1');
  stroke([bx0 + 2 * cw, by0 - 14, bx0 + 2 * cw - 2, by1 + 14], 4, 'v2');
  stroke([bx0 - 14, by0 + ch, bx1 + 14, by0 + ch + 3], 4, 'h1');
  stroke([bx0 - 14, by0 + 2 * ch, bx1 + 14, by0 + 2 * ch - 2], 4, 'h2');
  label(1130, 60, '4 grid');
  // 5. a rect and an ellipse (shapes)
  objects.push({ id: id('rect'), type: 'rect', author: 'preset', color: INK, z: z++, width: 4, x1: 90, y1: 560, x2: 390, y2: 820 });
  objects.push({ id: id('ellipse'), type: 'ellipse', author: 'preset', color: INK, z: z++, width: 4, x1: 450, y1: 570, x2: 770, y2: 810 });
  label(90, 520, '5 rect + ellipse');
  // 6. thin (width 1) and thick (width 20) closed loops
  stroke(loop(940, 690, 115, Math.PI * 2 + 0.1, -Math.PI / 2, 2), 1, 'thin');
  stroke(loop(1270, 690, 125, Math.PI * 2 + 0.1, -Math.PI / 2, 4), 20, 'thick');
  label(830, 520, '6 thin (1) + thick (20)');
  // 7. text
  label(90, 900, '7 Text is not a fill boundary: the background fill runs under it.', 30);
  return { format: 'ink-canvas', version: 1, width: 1600, height: 1000, objects };
}

/** Tap points with the expected outcome in this variant (F2: small gaps leak). */
export const FILL_TEST_TAPS: Array<{ name: string; x: number; y: number; expect: string }> = [
  { name: '1 closed loop', x: 210, y: 250, expect: 'filled' },
  { name: '2 gap loop (leaks)', x: 560, y: 250, expect: 'background' },
  { name: '3 ring band', x: 1015, y: 250, expect: 'filled' },
  { name: '3 ring centre', x: 910, y: 250, expect: 'shape-fill' },
  ...[0, 1, 2].flatMap((r) =>
    [0, 1, 2].map((c) => ({ name: `4 grid cell ${r},${c}`, x: 1130 + (320 / 3) * (c + 0.5), y: 110 + (290 / 3) * (r + 0.5), expect: 'filled' })),
  ),
  { name: '5 rect', x: 240, y: 690, expect: 'shape-fill' },
  { name: '5 ellipse', x: 610, y: 690, expect: 'shape-fill' },
  { name: '6 thin loop', x: 940, y: 690, expect: 'filled' },
  { name: '6 thick loop', x: 1270, y: 690, expect: 'filled' },
];
