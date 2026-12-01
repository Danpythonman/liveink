/**
 * "Load fill test" preset (FILL-SPEC §2). Pure data, also used by the Node tests.
 * Every item has a small grey number label (text) above it; `FILL_PRESET_TAPS` lists the tap
 * points used by the tests and the Playwright check.
 */
import type { InkDocument, InkObject } from '../src/core/types.js';

const INK = '#1f2328';
let z = 0;
const r2 = (v: number) => Math.round(v * 100) / 100;

/** Wobbly hand-drawn arc from angle a0 to a1 (radians) around (cx, cy). */
function handArc(id: string, cx: number, cy: number, r: number, a0: number, a1: number, width: number, wobble = 3): InkObject {
  const pts: number[] = [];
  const steps = Math.max(12, Math.ceil((Math.abs(a1 - a0) * r) / 7));
  for (let i = 0; i <= steps; i++) {
    const a = a0 + ((a1 - a0) * i) / steps;
    const rr = r + wobble * Math.sin(a * 3 + 0.7) + wobble * 0.5 * Math.sin(a * 7);
    pts.push(r2(cx + rr * Math.cos(a)), r2(cy + rr * Math.sin(a)));
  }
  return { id, type: 'stroke', author: 'preset', color: INK, z: ++z, width, points: pts };
}

/** Hand-drawn closed loop: goes a bit past 360° so the ends overlap. */
const handLoop = (id: string, cx: number, cy: number, r: number, width: number, wobble = 3) => handArc(id, cx, cy, r, -Math.PI / 2, (3 * Math.PI) / 2 + 0.25, width, wobble);

/** Slightly wavy straight stroke. */
function handLine(id: string, x1: number, y1: number, x2: number, y2: number, width: number): InkObject {
  const pts: number[] = [];
  const len = Math.hypot(x2 - x1, y2 - y1);
  const n = Math.max(4, Math.ceil(len / 10));
  const nx = -(y2 - y1) / len, ny = (x2 - x1) / len;
  for (let i = 0; i <= n; i++) {
    const t = i / n, off = 1.5 * Math.sin(t * Math.PI * 3);
    pts.push(r2(x1 + (x2 - x1) * t + nx * off), r2(y1 + (y2 - y1) * t + ny * off));
  }
  return { id, type: 'stroke', author: 'preset', color: INK, z: ++z, width, points: pts };
}

/** Square drawn as one stroke with points every 10 units (keeps the corners nearly sharp). */
function boxPoints(x0: number, y0: number, s: number): number[] {
  const c = [x0, y0, x0 + s, y0, x0 + s, y0 + s, x0, y0 + s, x0, y0];
  const pts: number[] = [];
  for (let k = 0; k < 4; k++) {
    const ax = c[k * 2]!, ay = c[k * 2 + 1]!, bx = c[k * 2 + 2]!, by = c[k * 2 + 3]!;
    for (let i = 0; i < s / 10; i++) pts.push(r2(ax + ((bx - ax) * i * 10) / s), r2(ay + ((by - ay) * i * 10) / s));
  }
  pts.push(x0, y0, x0 + 12, y0);
  return pts;
}

const label = (id: string, n: string, x: number, y: number): InkObject => ({ id, type: 'text', author: 'preset', color: '#8b8f98', z: ++z, x, y, text: n, fontSize: 22 });

/** Gap (logical units) between the visible ink ends of the nearly-closed loop. */
export const PRESET_GAP = 4;

export function fillPreset(): InkDocument {
  z = 0;
  const objs: InkObject[] = [];
  // 1. closed hand-drawn loop
  objs.push(label('l1', '1 closed loop', 90, 40), handLoop('loop', 200, 220, 110, 4));
  // 2. nearly-closed loop: centre-line gap = PRESET_GAP + width, so the ink ends are PRESET_GAP apart
  {
    const w = 4, r = 110, gap = PRESET_GAP + w;
    const half = Math.asin(gap / 2 / r); // half the angular gap
    objs.push(label('l2', '2 gap ≈4', 420, 40), handArc('gap-loop', 520, 220, r, -Math.PI / 2 + half, (3 * Math.PI) / 2 - half, w, 0));
  }
  // 3. nested ring: circle inside circle
  objs.push(label('l3', '3 ring', 760, 40), handLoop('ring-outer', 860, 220, 110, 4), handLoop('ring-inner', 860, 220, 50, 4, 2));
  // 4. tic-tac-toe grid inside a box (overlapping strokes → 9 cells)
  {
    const x0 = 1090, y0 = 110, s = 220, w = 4;
    objs.push(
      label('l4', '4 grid', 1090, 40),
      { id: 'grid-box', type: 'stroke', author: 'preset', color: INK, z: ++z, width: w, points: boxPoints(x0, y0, s) },
      handLine('grid-v1', x0 + s / 3, y0 - 12, x0 + s / 3, y0 + s + 12, w),
      handLine('grid-v2', x0 + (2 * s) / 3, y0 - 12, x0 + (2 * s) / 3, y0 + s + 12, w),
      handLine('grid-h1', x0 - 12, y0 + s / 3, x0 + s + 12, y0 + s / 3, w),
      handLine('grid-h2', x0 - 12, y0 + (2 * s) / 3, x0 + s + 12, y0 + (2 * s) / 3, w),
    );
  }
  // 5. rect and ellipse (shape tools)
  objs.push(
    label('l5', '5 rect + ellipse', 90, 410),
    { id: 'rect', type: 'rect', author: 'preset', color: INK, z: ++z, width: 4, x1: 100, y1: 450, x2: 340, y2: 640 },
    { id: 'ellipse', type: 'ellipse', author: 'preset', color: INK, z: ++z, width: 4, x1: 390, y1: 455, x2: 690, y2: 645 },
  );
  // 6. thin (width 1) and thick (width 20) closed loops
  objs.push(label('l6', '6 thin (1) + thick (20)', 760, 410), handLoop('thin', 860, 550, 90, 1), handLoop('thick', 1180, 550, 100, 20));
  // 7. text
  objs.push({ id: 'text', type: 'text', author: 'preset', color: INK, z: ++z, x: 90, y: 760, text: '7  Text is not a fill boundary: fills pass beneath it.\nPick the fill tool (bucket, F) and tap inside each item.', fontSize: 30 });
  return { format: 'ink-canvas', version: 1, width: 1600, height: 1000, objects: objs };
}

/** Tap points for each preset item (logical units) and what the fill should do there. */
export const FILL_PRESET_TAPS = {
  loop: { x: 200, y: 220 },
  gapLoop: { x: 520, y: 220 },
  ringCenter: { x: 860, y: 220 },
  ringAnnulus: { x: 860, y: 140 },
  gridCenter: { x: 1200, y: 220 },
  gridCorner: { x: 1126, y: 146 },
  rect: { x: 220, y: 545 },
  ellipse: { x: 540, y: 550 },
  thin: { x: 860, y: 550 },
  thick: { x: 1180, y: 550 },
  background: { x: 1450, y: 900 },
  onText: { x: 140, y: 775 },
} as const;
