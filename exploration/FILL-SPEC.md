# Paint Bucket (Fill) — Shared Specification

Round 2. After hands-on testing of variants A–D, **C (`variants/c-canvas-crdt-fast`)** was chosen as the
base. Each fill variant is a **copy of C** that adds a paint-bucket tool. All variants use the
same behavior rules; they differ **only in the fill algorithm and how a fill is stored**.

Everything in [SPEC.md](SPEC.md) and everything C already does (low-latency input, sticky pen
mode + "switched to pen" popup, Yjs sync, debug panel, https mode, etc.) must keep working.
Don't refactor C beyond what the fill needs.

## 1. Behavior (all variants)

- **New tool `fill`** (paint-bucket icon) in the built-in toolbar and in the API's `tool`
  union. Uses the current `color`. Triggered by a **tap** (pointer down + up with little
  movement) with any accepted input (pen, mouse, finger per palm rules).
- **Region:** the connected area containing the tap point, bounded by visible ink: strokes,
  line/rect/ellipse outlines (at their actual stroke width), and the page edges. Text may count
  as a boundary or not. Document which.
- **Open areas fill like MS Paint:** a region that reaches the page edge is filled like any
  other region. It's the connected open area with holes where enclosed areas are. It does not
  paint over enclosed areas.
- **No halo:** the fill must tuck under the boundary ink, so no white or anti-aliased seam is
  visible between fill and stroke at any zoom or DPR. For example, extend the region about half
  the boundary stroke width under the ink.
- **Recolor:** tapping on an existing fill object recolors it (topmost fill under the point).
  Tapping inside an **unfilled rect/ellipse whose interior contains no other ink** sets that
  shape's `fill` property, so the fill moves with the shape. Tapping a filled shape's interior
  recolors it. Otherwise a new fill object is created.
- **Fills are static:** once created, a fill is its own object. Moving or erasing the strokes
  that outlined it does not change it.
- **Z-order:** fills render **beneath all ink** (strokes, shapes' outlines, text). Among fills,
  newer fills are on top. A shape's own `fill` renders with that shape under the ink layer
  order as appropriate.
- **Editing fills:**
  - **Select:** tapping a fill (where there's no ink) selects it. Lasso includes fills whose
    bounds are fully inside the lasso. Selected fills can be moved and deleted.
  - **Eraser:** deletes a fill only when the eraser gesture **starts on a fill and not on ink**,
    so erasing strokes doesn't wipe the fills underneath.
- **Sync & undo:** a fill syncs to all peers through Yjs like any object, and each fill or
  recolor is **one per-user undo step**.
- **Export:** JSON round-trip, SVG and PNG all include fills.
- **Performance:**
  - **Target:** ≤150 ms from tap to fill visible for a typical drawing on a mid-range tablet,
    and ≤20 ms extra per frame to render a document with 50 fills.
  - **If slower:** show a subtle "filling…" indicator. Never freeze input for more than about
    300 ms. A Web Worker is allowed.
- **Feedback:** brief popup (reuse C's pen-mode popup style) for notable outcomes, e.g.
  "Filled background" when the region touched the page edge.

## 2. Demo additions

- A **"Load fill test" button** loads a preset drawing into the current room (via `loadJSON`).
  It must contain:
  1. a closed hand-drawn loop
  2. a nearly-closed loop with a ~4-unit gap
  3. nested shapes (a ring: circle inside circle)
  4. overlapping strokes that form several small cells (like a tic-tac-toe grid inside a box)
  5. a rect and an ellipse
  6. a thin (width 1) closed loop and a thick (width 20) closed loop
  7. text
- **Debug panel "Fill" section:** last fill's time (ms), the algorithm's internal resolution
  or tolerance, the stored size (bytes, vertex/point count), and whether the region touched the
  edge.

## 3. Tests

Add to `npm test`. Use synthetic documents:
- a closed square: the fill is inside only
- nested rings
- an open area: the fill reaches the edge and has holes
- a stroke-grid with cells
- the gap case: document the expected behavior for this variant
- recolor of a fill and of a shape
- undo/redo of a fill
- two clients: the fill syncs and converges

The fill algorithm must run headless in Node for tests. If it needs a canvas, implement
rasterization in pure TypeScript, or abstract it so tests can run without the DOM.

## 4. Variant matrix

| Variant | Folder | HTTP / HTTPS ports | Fill approach |
|---|---|---|---|
| F1 | `variants/f1-trace` | 8201 / 9201 | **Raster → vector trace** |
| F2 | `variants/f2-mask` | 8202 / 9202 | **Raster mask** |
| F3 | `variants/f3-geometry` | 8203 / 9203 | **Pure geometry** |
| F4 | `variants/f4-gapclose` | 8204 / 9204 | **Gap-closing trace** |

### F1 — Raster → vector trace

1. Rasterize boundary ink (offscreen, at a documented resolution, e.g. 1–2 px per logical unit).
2. Scanline flood fill from the tap.
3. Trace the filled region's contours, including holes, with marching squares.
4. Simplify (e.g. Douglas–Peucker) and optionally smooth.
5. Store as a vector path with holes (fill-rule documented). Expand under ink to avoid halos.
6. Small gaps leak: that's expected for this variant.

### F2 — Raster mask

1. Flood fill on a rasterized copy of the ink at a fixed resolution.
2. Store the result as a **bitmap mask** cropped to its bounding box, compressed (RLE or
   PNG/deflate) as a binary Yjs value.
3. Render it as a tinted image. Dilate by a pixel or two under the ink.
4. Report the stored bytes.
5. Expect pixel-faithful edges that may look soft in large exports. That's the trade-off being
   evaluated.

### F3 — Pure geometry

1. Turn each ink object into its outline polygon(s): strokes offset by width/2 with round caps
   and joins, shape outlines as rings.
2. Compute `free = pageRect − union(ink)` with a polygon-clipping library (e.g.
   `polygon-clipping` or `clipper2`/`clipper-lib`; small dependency OK).
3. Pick the free component containing the tap point. That component, with its holes, is the
   region. Inflate it slightly under the ink.
4. Store as vector polygons.
5. Must handle thousands of strokes acceptably. Cache outlines per object, and consider
   computing only within the expanding neighborhood if possible. Document the performance
   measured.
6. Tiny gaps leak: expected.

### F4 — Gap-closing trace

Same pipeline as F1, plus **gap closing**:
1. Flood-fill against ink **dilated by a gap radius `g`**, so small openings are sealed.
2. **Grow the result back by `g`**, constrained by the original (undilated) ink, so the fill
   still reaches the real strokes and corners aren't rounded off.
3. Add a **"Gap" tolerance control** next to the fill tool in the toolbar, with values
   **off/small/medium/large**. Choose good defaults in logical units and expose a
   `fillGapTolerance` property.
4. In the preset's nearly-closed loop, the default setting should fill the inside without
   leaking.

## 5. Rules for implementers

- Work only in your own folder. Don't read or modify the other variants, except C's files
  that were already copied into your folder.
- Update the default ports in `src/server/main.ts`, README and package name.
- Update `README.md` (fill design, resolution and tolerances, measured timings, limitations)
  and `PROTOCOL.md` (the new object type or fields).
- Keep all of C's existing tests passing.
