/**
 * "Load fill test" preset (FILL-SPEC §2), plus the probe points used by tests and the browser
 * check. Page 1600 × 1000. Deterministic (no randomness) so results are comparable.
 */
import type { InkDocument, InkObject } from './types.js';

/** Hand-drawn-looking circle/arc: radius wobbles a little, points every ~5 units. */
function wobblyArc(cx: number, cy: number, r: number, a0: number, a1: number, wobble = 3, seed = 1): number[] {
  const pts: number[] = [];
  const n = Math.max(8, Math.ceil((Math.abs(a1 - a0) * r) / 5));
  for (let i = 0; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    const rr = r + wobble * Math.sin(a * 3 + seed) + wobble * 0.5 * Math.sin(a * 7 + seed * 2);
    pts.push(Math.round((cx + rr * Math.cos(a)) * 100) / 100, Math.round((cy + rr * Math.sin(a)) * 100) / 100);
  }
  return pts;
}

/** Arc whose two end caps leave a straight-line gap of `gap` units between the stroke edges. */
function gappedArc(cx: number, cy: number, r: number, width: number, gap: number): number[] {
  const chord = gap + width; // cap centres = gap + 2 × (width / 2) apart
  const da = 2 * Math.asin(chord / (2 * r));
  const start = -Math.PI / 2 + da / 2;
  const pts: number[] = [];
  const n = Math.ceil(((2 * Math.PI - da) * r) / 5);
  for (let i = 0; i <= n; i++) {
    const a = start + ((2 * Math.PI - da) * i) / n;
    pts.push(Math.round((cx + r * Math.cos(a)) * 100) / 100, Math.round((cy + r * Math.sin(a)) * 100) / 100);
  }
  return pts;
}

const base = { author: 'preset', color: '#1f2328' };
let z = 0;
const obj = <T extends Omit<InkObject, 'author' | 'color' | 'z'>>(o: T, color = base.color) => ({ ...base, color, z: ++z, ...o }) as unknown as InkObject;

export const FILL_GAP_UNITS = 4;

export function fillTestDocument(): InkDocument {
  z = 0;
  const objects: InkObject[] = [
    // 1. closed hand-drawn loop (ends overlap by ~25°)
    obj({ id: 'p-loop', type: 'stroke', width: 4, points: wobblyArc(200, 230, 120, -Math.PI / 2, Math.PI * 1.5 + 0.45, 3, 1) }),
    // 2. nearly closed loop, ~4-unit gap at the top
    obj({ id: 'p-gap', type: 'stroke', width: 4, points: gappedArc(510, 230, 120, 4, FILL_GAP_UNITS) }),
    // 3. ring: hand-drawn circle inside a circle
    obj({ id: 'p-ring-out', type: 'stroke', width: 4, points: wobblyArc(830, 230, 125, 0, Math.PI * 2 + 0.4, 2.5, 2) }),
    obj({ id: 'p-ring-in', type: 'stroke', width: 4, points: wobblyArc(830, 230, 60, 0, Math.PI * 2 + 0.5, 2, 3) }),
    // 4. box with a tic-tac-toe grid of overlapping strokes (3 × 3 cells)
    obj({ id: 'p-box', type: 'rect', width: 4, x1: 1080, y1: 100, x2: 1380, y2: 370 }),
    obj({ id: 'p-g1', type: 'stroke', width: 4, points: [1180, 96, 1181, 180, 1179, 280, 1180, 374] }),
    obj({ id: 'p-g2', type: 'stroke', width: 4, points: [1280, 96, 1279, 190, 1281, 290, 1280, 374] }),
    obj({ id: 'p-g3', type: 'stroke', width: 4, points: [1076, 190, 1180, 191, 1280, 189, 1384, 190] }),
    obj({ id: 'p-g4', type: 'stroke', width: 4, points: [1076, 280, 1180, 279, 1280, 281, 1384, 280] }),
    // 5. a rect and an ellipse (empty: bucket sets their own `fill`)
    obj({ id: 'p-rect', type: 'rect', width: 4, x1: 110, y1: 480, x2: 400, y2: 700 }, '#0090ff'),
    obj({ id: 'p-ellipse', type: 'ellipse', width: 4, x1: 450, y1: 480, x2: 760, y2: 700 }, '#e5484d'),
    // 6. thin (width 1) and thick (width 20) closed loops
    obj({ id: 'p-thin', type: 'stroke', width: 1, points: wobblyArc(920, 590, 100, 0, Math.PI * 2 + 0.3, 3, 4) }),
    obj({ id: 'p-thick', type: 'stroke', width: 20, points: wobblyArc(1230, 590, 110, 0, Math.PI * 2 + 0.3, 3, 5) }),
    // 7. text (not a fill boundary in this variant: fills pass underneath)
    obj({ id: 'p-text', type: 'text', x: 110, y: 800, text: 'Fill test: tap each area with the bucket', fontSize: 36 }),
    obj({ id: 'p-text2', type: 'text', x: 1180, y: 570, text: 'Aa', fontSize: 36 }),
  ];
  return { format: 'ink-canvas', version: 1, width: 1600, height: 1000, objects };
}

/** Probe points: where to tap, and what should happen. */
export const FILL_PROBES = {
  loopInside: [200, 230],
  gapInside: [510, 230],
  ringBand: [830, 135], // between the two circles
  ringCenter: [830, 230],
  gridCells: [
    [1130, 145], [1230, 145], [1330, 145],
    [1130, 235], [1230, 235], [1330, 235],
    [1130, 325], [1230, 325], [1330, 325],
  ],
  rectInside: [255, 590],
  ellipseInside: [605, 590],
  thinInside: [920, 590],
  thickInside: [1230, 640],
  background: [40, 40],
} as const;
