/**
 * "Load fill test" preset: a 1600×1000 document that exercises the paint bucket.
 * Deterministic (seeded wobble), so tests and the demo see the same drawing.
 * `FILL_PRESET_PROBES` lists tap points with the expected outcome per tolerance.
 */
import type { FillGapTolerance, InkDocument, InkObject } from './types.js';

function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

/** A hand-drawn-looking loop around (cx, cy). `gapEdge` > 0 leaves an opening of that many units between the ink edges (at angle `gapAt`). */
export function wobblyLoop(cx: number, cy: number, r: number, width: number, opts: { seed?: number; wobble?: number; gapEdge?: number; gapAt?: number; overlap?: number } = {}): number[] {
  const rand = rng(opts.seed ?? 1);
  const wob = opts.wobble ?? 0.04;
  const k1 = rand() * 6, k2 = rand() * 6;
  const radius = (a: number) => r * (1 + wob * Math.sin(2 * a + k1) + wob * 0.6 * Math.sin(3 * a + k2));
  const pts: number[] = [];
  const at = opts.gapAt ?? -Math.PI / 2;
  let a0: number, a1: number;
  if (opts.gapEdge && opts.gapEdge > 0) {
    // chord between the two end centres = gapEdge + width (round caps)
    const half = Math.asin(Math.min(1, (opts.gapEdge + width) / 2 / radius(at)));
    a0 = at + half;
    a1 = at + Math.PI * 2 - half;
  } else {
    a0 = at;
    a1 = at + Math.PI * 2 + (opts.overlap ?? 0.12);
  }
  const n = Math.max(24, Math.ceil(((a1 - a0) * r) / 9));
  for (let i = 0; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    const rr = radius(a);
    pts.push(Math.round((cx + rr * Math.cos(a)) * 100) / 100, Math.round((cy + rr * Math.sin(a)) * 100) / 100);
  }
  return pts;
}

/** A slightly wavy straight stroke from (x0,y0) to (x1,y1). */
function wavyLine(x0: number, y0: number, x1: number, y1: number, seed: number, amp = 1.5): number[] {
  const rand = rng(seed);
  const len = Math.hypot(x1 - x0, y1 - y0);
  const n = Math.max(4, Math.ceil(len / 12));
  const nx = -(y1 - y0) / len, ny = (x1 - x0) / len;
  const ph = rand() * 6;
  const pts: number[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const o = amp * Math.sin(t * Math.PI * 2 + ph) * Math.sin(t * Math.PI);
    pts.push(Math.round((x0 + (x1 - x0) * t + nx * o) * 100) / 100, Math.round((y0 + (y1 - y0) * t + ny * o) * 100) / 100);
  }
  return pts;
}

const INK = '#1f2328';
type Draft = InkObject extends infer T ? (T extends InkObject ? Omit<T, 'author' | 'z'> : never) : never;

export function fillPresetDocument(): InkDocument {
  const objects: InkObject[] = [];
  let z = 1;
  const add = (o: Draft) => objects.push({ author: 'preset', z: z++, ...o } as InkObject);
  const label = (id: string, x: number, y: number, text: string) => add({ id, type: 'text', color: '#6b7280', x, y, text, fontSize: 20 });

  // 1. closed hand-drawn loop
  add({ id: 'p-closed', type: 'stroke', color: INK, width: 4, points: wobblyLoop(200, 250, 125, 4, { seed: 11 }) });
  label('t-closed', 110, 70, '1 closed loop');
  // 2. nearly closed loop: 4-unit opening between the ink edges (at the top)
  add({ id: 'p-gap4', type: 'stroke', color: INK, width: 4, points: wobblyLoop(510, 250, 125, 4, { seed: 12, gapEdge: 4 }) });
  label('t-gap4', 420, 70, '2 gap 4 units');
  // 2b. a wider 14-unit opening (sealed only by "large")
  add({ id: 'p-gap14', type: 'stroke', color: INK, width: 4, points: wobblyLoop(820, 250, 125, 4, { seed: 13, gapEdge: 14 }) });
  label('t-gap14', 720, 70, '2b gap 14 units');
  // 3. nested shapes: a ring between two hand-drawn circles (ring ≈ 50 units wide)
  add({ id: 'p-ring-out', type: 'stroke', color: INK, width: 4, points: wobblyLoop(1130, 250, 130, 4, { seed: 14, wobble: 0.02 }) });
  add({ id: 'p-ring-in', type: 'stroke', color: INK, width: 4, points: wobblyLoop(1130, 250, 78, 4, { seed: 15, wobble: 0.02 }) });
  label('t-ring', 1060, 70, '3 ring');
  // 4. tic-tac-toe grid inside a box, overlapping strokes (cells ≈ 66 units)
  const gx = 90, gy = 560, gs = 210, c = gs / 3;
  add({ id: 'p-box-t', type: 'stroke', color: INK, width: 4, points: wavyLine(gx - 6, gy, gx + gs + 6, gy, 21) });
  add({ id: 'p-box-r', type: 'stroke', color: INK, width: 4, points: wavyLine(gx + gs, gy - 6, gx + gs, gy + gs + 6, 22) });
  add({ id: 'p-box-b', type: 'stroke', color: INK, width: 4, points: wavyLine(gx + gs + 6, gy + gs, gx - 6, gy + gs, 23) });
  add({ id: 'p-box-l', type: 'stroke', color: INK, width: 4, points: wavyLine(gx, gy + gs + 6, gx, gy - 6, 24) });
  add({ id: 'p-grid-v1', type: 'stroke', color: INK, width: 4, points: wavyLine(gx + c, gy - 12, gx + c, gy + gs + 12, 25) });
  add({ id: 'p-grid-v2', type: 'stroke', color: INK, width: 4, points: wavyLine(gx + 2 * c, gy - 12, gx + 2 * c, gy + gs + 12, 26) });
  add({ id: 'p-grid-h1', type: 'stroke', color: INK, width: 4, points: wavyLine(gx - 12, gy + c, gx + gs + 12, gy + c, 27) });
  add({ id: 'p-grid-h2', type: 'stroke', color: INK, width: 4, points: wavyLine(gx - 12, gy + 2 * c, gx + gs + 12, gy + 2 * c, 28) });
  label('t-grid', 90, 510, '4 grid');
  // 5. a rect and an ellipse (shape tools)
  add({ id: 'p-rect', type: 'rect', color: '#0090ff', width: 4, x1: 400, y1: 560, x2: 640, y2: 760 });
  add({ id: 'p-ellipse', type: 'ellipse', color: '#e5484d', width: 4, x1: 700, y1: 560, x2: 940, y2: 760 });
  label('t-shapes', 400, 510, '5 rect + ellipse');
  // 6. thin (width 1) and thick (width 20) closed loops
  add({ id: 'p-thin', type: 'stroke', color: INK, width: 1, points: wobblyLoop(1100, 660, 100, 1, { seed: 16 }) });
  add({ id: 'p-thick', type: 'stroke', color: INK, width: 20, points: wobblyLoop(1400, 660, 110, 20, { seed: 17 }) });
  label('t-thin', 1010, 510, '6 thin (1)');
  label('t-thick', 1320, 510, 'thick (20)');
  // 7. text (not a fill boundary: fills flow under it)
  add({ id: 'p-text', type: 'text', color: '#8e4ec6', x: 1355, y: 645, text: 'text', fontSize: 30 });
  label('t-hint', 400, 880, 'Fill tool: tap inside a region. Gap control (off/S/M/L) sits next to the bucket.');
  return { format: 'ink-canvas', version: 1, width: 1600, height: 1000, objects };
}

export interface PresetProbe {
  name: string;
  x: number;
  y: number;
  /** A point that must NOT be in the fill (e.g. just outside a gap). */
  outside?: [number, number];
  /** Expected: does the region leak to the page edge, per tolerance? */
  leaks: Record<FillGapTolerance, boolean>;
  /** Expected action of the fill tool on a fresh preset. */
  action?: 'compute' | 'shape-fill';
}

const never = { off: false, small: false, medium: false, large: false };
export const FILL_PRESET_PROBES: PresetProbe[] = [
  { name: 'closed loop', x: 200, y: 260, outside: [200, 100], leaks: never },
  { name: 'gap 4', x: 510, y: 260, outside: [510, 112], leaks: { off: true, small: false, medium: false, large: false } },
  { name: 'gap 14', x: 820, y: 260, outside: [820, 112], leaks: { off: true, small: true, medium: true, large: false } },
  { name: 'ring', x: 1130, y: 145, outside: [1130, 250], leaks: never },
  { name: 'ring centre', x: 1130, y: 250, outside: [1130, 145], leaks: never },
  { name: 'grid centre cell', x: 195, y: 665, outside: [125, 595], leaks: never },
  { name: 'grid corner cell', x: 122, y: 592, outside: [195, 665], leaks: never },
  { name: 'rect', x: 520, y: 660, leaks: never, action: 'shape-fill' },
  { name: 'ellipse', x: 820, y: 660, leaks: never, action: 'shape-fill' },
  { name: 'thin loop', x: 1100, y: 660, outside: [1100, 540], leaks: never },
  { name: 'thick loop', x: 1400, y: 700, outside: [1400, 520], leaks: never },
  { name: 'background', x: 1550, y: 950, outside: [200, 260], leaks: { off: true, small: true, medium: true, large: true } },
];
