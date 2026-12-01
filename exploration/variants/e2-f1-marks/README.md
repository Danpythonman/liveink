# Ink Canvas — Variant E2: F1 + "erase marks" pixel eraser + page background

A copy of variant F1 (`f1-trace`: C's layered canvas + Yjs + low-latency input, plus the
raster → vector-trace paint bucket with the SPEC §13 fill-on-fill fix) that adds SPEC §14 and §15:

* a **two-mode eraser** — `pixel` (default) and `object` — whose pixel mode stores each gesture as
  an **erase mark** (`type: 'erase'`, path + width) that masks the ink and fills painted before it;
* a synced, undoable **page background colour** that is never erasable.

The [Pixel eraser](#pixel-eraser-erase-marks) and [Page background](#page-background) sections
describe the new parts; everything below them is F1's documentation, updated where it changed.

`<ink-canvas>` Web Component (TypeScript, no framework), a Yjs CRDT sync layer with its own small
WebSocket protocol, a Node reference server, and a demo page. Ports **8412** (http) and
**9412** (https).

| Aspect | Choice in this variant |
|---|---|
| Rendering | Stacked Canvas 2D layers over a CSS page background: **fills** and **static** (committed fills / committed ink; redrawn only on document change, with an append-only fast path and dirty-rect partial repaints) and **live** (in-progress stroke + predicted tail, shape preview, selection, lasso, remote live strokes, remote cursors) using `getContext('2d', { desynchronized: true })` where supported. HiDPI-aware. A DOM `<textarea>` overlay is used only while editing text. |
| Sync | **Yjs** CRDT, custom provider + server; framing documented in [PROTOCOL.md](PROTOCOL.md). Presence via y-protocols awareness, live strokes via an ephemeral relay channel. |
| Undo | Per-client `Y.UndoManager` that tracks only this client's transaction origin, so undo never reverts other users' work. |
| Palm rejection | **Sticky** pen mode (first pen event of any kind, including hover, switches to pen mode; touch then ignored) + `input-mode` override. |
| Latency work | `getCoalescedEvents()` (all points), `getPredictedEvents()` (drawn as a tail on the live layer, never committed), rAF-batched rendering, `pointerrawupdate` when available, desynchronized live context. Input-to-paint and frame stats are shown in the debug panel. |

## Run

```bash
npm install
npm run build     # type-checks (tsc) and bundles with esbuild into dist/
npm start         # http + ws on 0.0.0.0:8412, prints LAN URLs
npm test          # node:test — model, input policy, server/protocol, 2-client convergence, fill, erase/background
```

Open `http://<LAN-IP>:8412/?room=anything` on the tablet and the PC (the startup log and the
page header both show the LAN link). Add `&debug` to open the debug panel straight away.

Environment variables: `PORT` (8412), `HOST` (0.0.0.0), `STORAGE=memory` (default: files in
`./data/`), `DATA_DIR`, `HTTPS=1` / `HTTPS_PORT` (9412) / `HTTPS_KEY` / `HTTPS_CERT`.
Local-only: `HOST=127.0.0.1 PORT=8412 npm start`.

### Optional HTTPS, recommended for evaluating pen latency on the tablet

Chrome (and Firefox) only expose `getCoalescedEvents()` and `pointerrawupdate` in **secure
contexts**. This was verified in headless Chromium: over `http://192.168.2.25:…` coalesced events
are unavailable; over https they are available. Plain http still works for everything the spec
requires, but you get one point per frame instead of the full 120–240 Hz pen stream.

```bash
npm run start:https   # http on 8412 AND https/wss on 9412 (same rooms)
```

On the first run this generates a self-signed certificate with `openssl` into `data/tls/`,
covering localhost and the current LAN IPs. Open `https://<LAN-IP>:9412/?room=x` on the tablet
and accept the certificate warning once. Clients on http and https can share a room.

## Using the component

```html
<script type="module" src="/ink-canvas.js"></script>
<ink-canvas width="1600" height="1000" toolbar input-mode="auto"></ink-canvas>
<script type="module">
  import { WebSocketTransport } from '/ink-canvas.js';
  const ink = document.querySelector('ink-canvas');
  await ink.connect(new WebSocketTransport('ws://host:8412/ws'), { room: 'my-room', user: { name: 'Ana' } });
</script>
```

The shared API from SPEC §6 is implemented as specified (`tool`, `color`, `strokeWidth`,
`readonly`, `inputMode`, `penDetected`, `undo/redo/clear/canUndo/canRedo/deleteSelection`,
`toJSON/loadJSON/exportSVG/exportPNG`, `connect/disconnect`, and the events `ink-change`,
`ink-tool-change`, `ink-pen-detected`, `ink-history-change`, `ink-connection`, `ink-peers`).

Things this variant adds:

* attributes `tool`, `color`, `stroke-width`, `background`, `eraser-mode`, `eraser-size`; property `fontSize`
* **eraser (E2):** `eraserMode: 'pixel' | 'object'` (attribute `eraser-mode`, default `pixel`),
  `eraserSize` (diameter in logical units, default 20, attribute `eraser-size`); `ink-tool-change`
  carries `{ tool, eraserMode }`. `getStats().eraseMarks` and `getStats().liveEraseMs`.
* **background (E2):** `background` property/attribute, `setBackground(color)`, event
  `ink-background-change` `{ background, origin: 'local' | 'remote' }`; `exportPNG({ background: 'transparent' })`
  and `exportSVG({ background: 'transparent' })` omit it.
* events `ink-selection-change` `{ids}`, `ink-error` `{code,message,fatal}`, and `ink-pointer`
  (per pointer event, only while `pointerDebug = true`)
* `connect()` also accepts a ws URL string; it resolves after the first full sync and rejects on a fatal protocol error
* `getStats()`, `resetStats()`, `resetPenDetection()`, `predict`, `coalesce`, `lowLatency`, `rawUpdate`
  (latency experiments), `connectionStatus`, `peerList`, `selectedIds`, `objectCount`, `userInfo`, `transport`
* keyboard: Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl+Y, Delete/Backspace, Esc, Ctrl+A (select tool),
  tool keys P E L R O T V F (E again toggles the eraser mode); Shift constrains shapes (square, circle, 45° lines) and adds to the selection
* **fill (F1):** `tool = 'fill'`, the `ink-fill` event (detail = `FillInfo`: outcome, id, ms, bytes,
  rings, vertices, touchesEdge, per-step stats, `message` for popups, `mode` worker/main/none),
  `lastFill`, `fillResolution` (cells per unit), `fillOptions`, `setFillOptions({scale, epsilon,
  growUnits, maxCells})`, `fillInWorker` (default true). Exports `FillEngine`, `performFill`,
  `fillTestDocument` for headless use.
* CSS parts: `wrap`, `toolbar`, `page`, `live`

## Demo page

* Room comes from `?room=` (default `demo`). The header shows the plain share URL (it swaps
  `localhost` for the LAN IP), connection status (offline / connecting with retry countdown / syncing / live) and peer avatars plus a count.
* Built-in toolbar: 8 tools (incl. the paint bucket), 8 colours plus a custom colour, 4 widths, undo/redo, delete selection,
  clear (tap twice to confirm; also undoable). New in E2: the eraser button shows a `px` / `obj`
  badge and **tapping it again while it is active toggles the mode** (with a short popup); while
  the eraser is active the width buttons are replaced by **4 eraser sizes** (10/20/40/80); a
  **page button** opens a background-colour popover (8 swatches + custom).
* The Headless API tab adds an eraser-mode toggle and a page-colour picker, and logs
  `ink-background-change`. The debug panel shows the number of erase marks.
* **Load fill test** replaces the room's drawing with the fill preset and selects the bucket. The
  preset has a closed loop, a loop with a 4-unit gap, a ring, a box with a tic-tac-toe grid, a
  rect and an ellipse, width-1 and width-20 loops, and text. The load is one undo step.
* Fill popups reuse C's toast (the "Pen detected" popup): "Filled background", "Recolored fill",
  "Recolored shape", "Tap inside an area, not on a line".
* Controls: export JSON/SVG/PNG, import JSON, read-only toggle, input-mode selector, a "Pen
  mode" badge, **Simulate offline** (pauses the transport so you can test offline edits and resync).
* **Debug panel** (drag it by its header, minimise or close it): last 60 pointer events with
  `pointerType`, id, `pressure`, `width×height`, `buttons`, `isPrimary`, coalesced/predicted
  counts and **accepted/rejected + reason**; pointerdown accept/reject counts per pointer type;
  input→draw and ≈input→present latency (avg / p95), frame interval and fps, input events/s,
  coalesced events per pointermove, static/live render times, network RTT, feature badges
  (coalesced / predicted / desynchronized / pointerrawupdate), and toggles to switch each latency
  technique off so you can compare. The **Fill** section shows the last fill's outcome, the time
  from tap to stored object, the raster/flood/grow/trace split (or "cached"), the resolution
  (cells/unit and grid size), the ε and grow tolerances, the stored size (bytes, rings, vertices
  plus the raw marching-squares vertex count), whether the region touched the page edge, and
  whether it ran in the Worker or on the main thread.
* **Headless API** tab: a second `<ink-canvas>` without the built-in toolbar, driven by plain
  HTML buttons, with an event log. It joins the same room as a second client.

## Pixel eraser (erase marks)

Code: `src/core/erase.ts` (mask index, mask-aware hit tests, move planning), `src/core/render.ts`
(layered painting, SVG masks), `src/core/fill.ts` (raster subtraction), the component.

**Data.** Each pixel-erase gesture is stored at pen-up as one object
`{ type: 'erase', id, author, z, width, points, color }` — the centre-line (RDP-simplified, ε 0.2,
smoothed like a stroke) and the eraser diameter. That is one `model.add`, so **one per-user undo
step**, synced like any object. A gesture that touches nothing (only background) stores nothing.
Typical size: a 1-second rub ≈ 0.5–1.5 KB.

**Semantics.** An erase mark masks every fill and ink object with a **lower paint order** (z),
inside its swept area. Anything painted later — including ink drawn over the erased area — is
unaffected. The page background is not an object and is never masked. **Text is masked** like
everything else (partially erased letters), not deleted.

**Compositing (canvas).** The page is three stacked canvases over a CSS background:
`fills` (fill objects + shape interiors), `static` (strokes, outlines, text), `live` (unchanged
from C). Both committed layers are painted in ascending z; an erase mark is applied to **both**
at its z with `globalCompositeOperation = 'destination-out'` (skipped on a layer that is still
empty). So among fills newer fills stay on top, fills stay beneath all ink, and a mark removes
only what was painted before it on each layer. The background shows through because it is the
`.page` element's CSS background, beneath both canvases — it can't be erased by construction.

* **While erasing** nothing is redrawn: each frame cuts only the new piece of the eraser path
  into the committed layers (one short `destination-out` stroke per layer, and only on a layer
  that has content under that piece). Measured ≈ 0.05 ms/frame of JS on 3,000 strokes.
* **Pen-up** commits the mark; it is topmost, so the append path applies it again (no redraw).
* **Remote users** receive the gesture live over the existing ephemeral channel
  (`{k:'live', tool:'erase', width, pts, from}` at ~30 Hz) and cut it into their committed
  layers the same way; the committed mark replaces it. A cancelled remote erase (no commit,
  `live-end`, peer gone, 5 s timeout) repaints the affected area.
* **Dirty-rect repaints (new in E2).** Any non-append change (undo of an erase, delete, move,
  remote edit, recolor) now repaints only the union of the changed objects' old and new bounds:
  clip, clear, repaint the objects and marks overlapping it. Changes covering > 60 % of the page,
  layout/DPR changes and loads still repaint everything.
* **Exports.** PNG uses the same two-layer paint into offscreen canvases, then composites
  background (unless `background: 'transparent'`) + fills + ink. **SVG** reproduces erasing with
  `<mask>`: per layer, everything painted before a run of marks is wrapped in
  `<g mask="url(#…)">`, whose mask is a white page rect with the marks' paths stroked in black
  (round caps/joins, same smoothing); later content sits outside the group. Consecutive marks
  share one mask. The background rect is outside every group. 300 marks → 302 masks, nesting depth
  ≤ number of mark runs; Chromium rasterized a 3.4 MB SVG with 302 masks in ~90 ms.

**Hit-testing, selection, object eraser, bucket** all use `MaskIndex` (cached per document
version):
* `pointErased(o, x, y)` — is that point of `o` under a newer mark (or one of its bound masks)?
* `visibleHit()` — the geometric hit **plus** "some centre-line sample within reach of the
  pointer is not erased" (areas: fills, text, filled interiors test the point itself). So tapping
  an erased part selects nothing, and the object eraser only deletes objects whose *visible* part
  it touches. An unfilled rect/ellipse whose outline is fully erased can't be picked by its
  interior.
* `fullyErased(o)` — every sampled point erased; the lasso skips such objects, Ctrl+A skips marks.
* **Erase marks themselves are not selectable or lassoable** (they are invisible). They are
  removed by undo, by Clear, or automatically when they become **orphans**: deleting objects
  (selection delete, object eraser) or moving them away removes, in the same undo step, every
  mark that no longer overlaps any older object.
* **Bucket:** the fill raster is built in paint order and **each erase mark clears the cells
  under its swept area** (`ink = 0`) before later ink is stamped; bound masks are skipped when
  their object is stamped. So erasing a gap through a loop makes the flood leak, and ink drawn
  over the gap afterwards seals it again. Erase marks are part of the raster's cache key and of
  what is posted to the Worker. Point tests in the bucket logic are mask-aware: a tap in an
  erased hole of a fill doesn't recolor it (it traces a new region), a tap on an erased part of a
  stroke is not "on ink", and a rect/ellipse touched by a newer mark never takes the shape-fill
  shortcut (its outline may have a gap), so it is traced instead.

**Moving erased objects: marks are bound to what they erased.** The known weakness of erase marks
is that moving an object reveals what was erased (and could drag it under someone else's mark).
E2 avoids both:
* when objects are moved, each takes along the marks that currently mask it, copied into the
  object's own `erased` field (`[[width, x0, y0, …], …]`, translated with it, painted as a
  per-object mask through a scratch canvas, `<mask>` per object in SVG);
* if any newer global mark overlaps its **new** position, the object is lifted to the top of the
  paint order (new z), so marks it was never under don't cut into it (side effect: such a moved
  object now paints above ink drawn after it — documented trade-off);
* global marks left with nothing older beneath are deleted;
* all of it is one `model.update` + `remove` transaction, i.e. **one undo step** that restores
  the object, its z and the marks exactly.
The drag preview renders the dragged objects once (with these masks) into a cache and blits it
offset each frame. Rationale: users expect a half-erased stroke to stay half-erased when moved;
binding keeps erase marks cheap in the common case (no per-object masks until something moves).

**Eraser modes and UI.** `eraserMode` `'pixel'` (default) or `'object'` (C/F1's behaviour:
touching an object deletes it; fills only when the gesture starts on a fill and not on ink),
switched by tapping the active eraser button (badge `px` / `obj`, popup), the property, or the
`eraser-mode` attribute. `eraserSize` (diameter, default 20) applies to both; the cursor ring shows
the size (solid ring = pixel, dashed = object).

**Measured** (headless Chromium on this Linux desktop, software rasterization, DPR 2, page
1600 × 1000, 3,000 random 30-point strokes + 20 fills):

| | 1× CPU | 4× CPU throttle |
|---|---|---|
| pixel-erase drag, JS cut per frame (300 marks in doc) | 0.05 ms (p95 0.2) | 0.16 ms (p95 0.6) |
| … frame interval / input→draw | 19.7 ms (p95 33) / 14.5 ms | 17.9 ms (p95 33) / 10.9 ms |
| pen stroke on the same doc (for comparison) | 17.2 ms / 15.0 ms | 17.2 ms / 16.1 ms |
| full repaint JS, 0 / 100 / 300 / 1,000 marks | 1.5 / 2.1 / 2.4 / 4.2 ms | 4.4 / 5.8 / 8.4 / 16.6 ms |
| full repaint frame interval, 0 / 100 / 300 marks | 149 / 170 / 213 ms | > 250 ms |
| undo/redo of a small erase (dirty rect) JS / frame | 0.28 ms / 32 ms | 1.2 ms / 33 ms |
| SVG export, 300 marks: build / browser rasterize | 49 ms / 92 ms | 242 / 423 ms |
| PNG export at 2× | 341 ms | 1.4 s |

The frame-interval numbers for full repaints are dominated by **software** rasterization of
3,000 strokes on 2 × 2400 × 1500 px canvases in headless Chromium (the 0-mark baseline is the same
cost F1 has); each mark adds ~0.2 ms of raster there. Full repaints only happen on load, layout
/DPR change, Clear and edits covering most of the page. While erasing there are no repaints. The
erase-drag p95 of 33 ms (vs. 17 ms for the pen) is the headless compositor re-uploading the two
committed canvases every frame; on a GPU-backed canvas (Chrome on Android) that cost should
mostly disappear, but this is **not measured on the Samsung tablet**.

## Page background

* Stored in the Yjs doc as `meta.background` (a separate `Y.Map`, also tracked by the per-user
  UndoManager): document-level, synced, **one undo step per change**, undone only by the user who
  set it. Absent = white (`#ffffff`).
* API: `setBackground(color)`, the `background` property (get = effective colour, set = setBackground),
  the `ink-background-change` event, and a toolbar popover. The **`background` attribute** present
  when the element is created is the *default* used while the document has no stored colour (like
  `width`/`height`, it is per element and not synced); changing the attribute later calls
  `setBackground()`.
* Rendering: the `.page` element's CSS background, beneath both canvas layers, so no eraser mode
  can touch it and pixel-erased areas show it.
* The bucket's open-area fill still creates a normal fill object (FILL-SPEC §1); it never changes
  the background.
* Exports paint it (PNG fill, SVG `<rect>` outside all masks) unless `{ background: 'transparent' }`
  is passed. JSON: `toJSON().background` (only when set); `loadJSON()` restores it, and a document
  without `background` resets to the default — in the same undo step as the load.
* **Clear** removes all objects (including erase marks) but keeps the background.

## Paint bucket (F1: raster → vector trace)

Code: `src/core/fill.ts` (engine, DOM-free), `src/core/fill-tool.ts` (recolor / shape / new
logic), `src/core/fill-worker.ts` (Web Worker entry), `src/core/fill-preset.ts` (demo preset +
probe points).

**Pipeline**, all in pure TypeScript, so it runs in Node tests and in a Worker:

1. **Rasterize the boundary ink** onto a grid at **2 cells per logical unit** (3200 × 2000 for the
   default page). The grid is capped at 6.5 M cells, so larger pages get a lower resolution.
   * What counts as a boundary: strokes (their rendered midpoint-Bézier centre-line, flattened),
     line/rect/ellipse outlines at their real width, and the page edges.
   * **Text is not a boundary**: fills go under text, and text is painted on top.
   * Each segment is stamped as a capsule of radius `max(width/2, 0.75 cell)`. The minimum radius
     keeps hairlines watertight, so a 4-connected flood can't slip through diagonal pixel steps.
   * Each ink cell also stores its distance to the nearest centre-line, in 1/8-cell steps.
   * The raster is **cached** until the ink geometry changes. Fills, recolors and shape-fill
     changes don't invalidate it.
2. **Scanline flood fill** (4-connected) from the tap. If the tap lands on the thickened raster
   ink but not on visible ink, it is nudged to the nearest free cell.
3. **Halo removal, "tuck under ink":**
   * The region grows into the adjacent ink for up to **2 units**, and only while the distance to
     a centre-line strictly decreases. So it reaches under thick ink by 2 units and stops at the
     centre-line of thin ink, never crossing into the neighbouring region.
   * Any leftover pinholes made only of ink cells are covered.
4. **Contour tracing** by crack-following with edge-midpoint vertices. This is binary marching
   squares. Saddles are split, matching the 4-connected flood. Outer contour and holes come out
   as separate rings, and vertices on the page border snap exactly to the page edge.
5. **Douglas–Peucker** per closed ring, **ε = 0.5 units**. There is no extra smoothing, because
   the boundary always sits under ink and is never visible.
6. **Storage**: a `fill` object `{type:'fill', color, rings: number[][]}`, painted with the
   **even-odd** fill rule (see PROTOCOL.md). Typical sizes:
   * a grid cell: ~210 B, 9 vertices
   * the closed loop: 726 B, 54 vertices
   * the ring (outer + hole): 1.1 KB, 87 vertices
   * the whole-page background with 7 holes: 3.7 KB, ~290 vertices

**Behaviour**

* **Tap** (down + up within 10 CSS px) with pen, mouse or finger, using the normal palm rules.
* **Recolor:**
  * The topmost fill or filled rect/ellipse under the point is recolored.
  * Tapping inside an **unfilled rect/ellipse with no other ink inside** sets the shape's own
    `fill`. That fill moves with the shape.
  * Otherwise a new fill object is traced.
  * A tap on visible ink does nothing (popup).
* **Z-order:** fills and shape interiors are painted on their own layer (`canvas.fills`), ink on
  the layer above, each in z order, so newer fills sit on top of older ones and all fills are
  beneath all ink (PNG/SVG export use the same two layers). In E2 a new fill on top is painted
  incrementally too (append path); it no longer forces a full redraw.
* **Fills are static:** moving or erasing their outline doesn't change them.
* **Editing:**
  * Select: a tap on a fill (where there's no ink) selects it. A lasso picks fills whose bounds
    are fully inside it. Fills can be moved and deleted.
  * Object eraser: it deletes the topmost fill, or clears a shape's fill, **only when the gesture
    starts on a fill and not on ink**. Erasing strokes never deletes fills. The pixel eraser
    erases fills like everything else.
* **Undo:** each fill or recolor is one `model.add`/`model.update`, i.e. one per-user undo step.
* **Off the main thread:**
  * The trace runs in a module **Web Worker** (`ink-fill-worker.js`), so a large fill never
    blocks pen input. If the Worker can't load, it falls back to the main thread.
  * The ink is posted to the Worker only when its geometry changed.
  * A "filling…" pill appears if a fill takes more than 120 ms.

**The gap case.** F1 has no gap closing (that's F4). The preset's nearly-closed loop has a
4-unit gap, which is 8 grid cells at this resolution, so the flood **leaks**: tapping inside it
fills the whole background, with holes for the enclosed areas, and shows "Filled background". A
gap narrower than about 1.5 cells (about 0.75 units) between stroke edges is sealed by the
minimum raster radius.

**Measured timings**

Headless Chrome 158 on this Linux desktop, preset page 1600 × 1000, grid 3200 × 2000.
"Visible" means pointerup → the second animation frame after the fill was stored, an upper
bound. CDP CPU throttling slows only the page thread, not Workers, so the "4× main thread" row
traces on the main thread and is the honest proxy for a mid-range tablet.

| fill | desktop, Worker: stored / visible | 4× throttle, main thread: stored / visible |
|---|---|---|
| first fill of a drawing (closed loop, incl. 13–51 ms raster) | 42 / 67 ms | 98 / 189 ms |
| ring band (outer + hole) | 17 / 55 ms | 41 / 72 ms |
| grid cell | 12 / 48 ms | 3 / 33 ms |
| thick loop | 26 / 45 ms | 8 / 37 ms |
| whole background (gap leak) | 68 / 99 ms | **223 / 260 ms** |
| rect / ellipse shape fill, recolor | < 1 / 30–35 ms | 2–4 / 43–47 ms |

* Node, engine only: a background fill takes ~55 ms (flood 17, grow 12, trace 23). Small
  regions take 1–3 ms once the raster is cached.
* With the Worker, small fills pay about one frame of message latency (~10–15 ms).
* **Rendering 50 fills** (2,095 vertices) with the preset ink, full static redraw:
  * JS draw time: 0.2 ms (desktop) and 0.4 ms (4× throttle).
  * Frame interval during back-to-back full redraws at 4× throttle and DPR 2: 27 → 45 ms, i.e.
    +18 ms per redraw. This is headless software rasterization; real GPU raster should be cheaper.
  * Full redraws only happen when the document changes, not while drawing.

**No halo, verified.** A headless pixel check walks 180 rays outward from the inside of each
preset region across its boundary ink, at DPR 1, at DPR 2 and at 2.15× zoom. It found **0 halo
pixels** for the loop, ring (both sides), thin and thick loops, rect, ellipse and a grid cell.
Geometrically, every boundary vertex of every preset fill lies under the painted ink: ≥ 1 unit
inside width-4 ink, and for the width-1 loop at most 0.46 units past its centre-line, i.e. still
within its 0.5 half-width.

## Design notes

* **Rendering.** The fills and static layers hold committed content. When the change is "new
  objects on top" (the usual case: your stroke, fill or erase mark, or a remote one, is committed),
  only those objects are drawn onto them. Anything else (delete, move, undo, remote edit) repaints
  the dirty rectangle (E2), or everything when it covers most of the page. A full redraw uses cached `Path2D`s; 3,000 strokes of 30 points each took about 9 ms in
  headless Chromium. The live layer is cleared and redrawn on each rAF in which something
  changed. Objects being dragged are hidden from the static layer and drawn on the live layer
  for the duration of the drag. Backing stores are capped at 16 M pixels per canvas, which stays
  under iOS Safari's canvas limit. The devicePixelRatio is watched through `matchMedia`, so
  moving the window to another monitor re-renders at the new density.
* **Strokes** are stored as raw logical points, simplified with RDP (ε = 0.2 units) when
  committed, and rendered as midpoint quadratic Béziers with round caps and joins at constant
  width. SVG export uses the same path construction.
* **Input pipeline.** On `pointerdown` the policy decides whether to accept the pointer. Moves
  feed every coalesced sample (deduplicated by timestamp when `pointerrawupdate` already
  delivered them), dropping samples closer than 0.35 units. The predicted samples replace the
  tail on each move and are only ever drawn on the live layer. Drawing happens once per rAF.
  Remote peers receive appended points about 30 times per second over the ephemeral channel.
  Text placement opens the editor synchronously in the `pointerup` handler, because iOS only
  shows the keyboard when focus happens inside a user gesture.
* **Palm rejection (sticky).** In `auto` mode the first `pen` pointer event of any kind
  (hover included, so the S Pen hovering above the screen is enough) enables pen mode for the
  page session (kept in `sessionStorage`). After that, touch pointers are rejected with the
  reason shown in the debug panel. If a palm touch is drawing when the pen arrives, that touch
  stroke is cancelled and the pen takes over. Only one pointer draws at a time, and
  non-primary touches are always rejected. A `pointercancel` on a touch discards that stroke;
  on a pen it keeps it. Pens draw regardless of `buttons`, so holding the S Pen button still
  draws. For the mouse only the primary button draws. `pen-only` rejects touch but still allows
  the mouse.
* **Undo granularity.** Every user action is one undo step. That includes a whole eraser drag (both modes),
  a move of a multi-selection, a clear, and an import. The grouping is explicit (`stopCapturing()`
  is called per action) rather than time-based.
* **Rooms.** Calling `connect()` again with the *same* room keeps the local document and
  merges it. Switching to a *different* room starts from an empty document, so one room's
  drawing never leaks into another. If you draw before ever connecting, that drawing is merged
  into the first room you join.
* **Server hardening.** It enforces a 16 MiB frame cap, a 64 KiB JSON cap, validation of
  HELLO, room and version, and a limit of 600 frames/s per connection. Every apply is wrapped in
  try/catch. Frames received while a room loads are queued with a bound. Storage writes are
  atomic, and files are named by slug plus hash so room ids can't escape `data/`.

## Testing done

* `npm test`: **47 tests, all passing**: F1's 36 (C's 21 + 15 fill tests) plus 11 in
  `test/erase.test.ts`:
  * an erase mark hides only older content (strokes and fills; newer stroke/fill untouched; SVG
    group structure and mask markup)
  * ink drawn after an erase is visible and hittable, and re-seals an erased gap for the bucket
  * erasing a gap through a closed loop makes the bucket leak (and an erased rect outline skips
    the shape-fill shortcut and leaks); the mark invalidates the cached raster
  * one erase = one object = one undo step; validation and JSON round trip
  * hit-testing respects masks: erased spots, fill holes, fully erased stroke/rect, lasso, bucket
    taps on erased fill/ink
  * the eraser never affects the background (whole-page mark; SVG background outside masks;
    Clear keeps the background)
  * moving an erased object carries its masks, removes orphaned marks, lifts it above marks at the
    new place; undo restores everything
  * bound-mask (`erased`) validation
  * background: default, set, invalid values, per-user undo, JSON round trip, load resets, SVG,
    transparent export
  * two clients over the real server: concurrent erase + draw converge (same paint order,
    identical SVG, same mask evaluation), live erase relayed, per-user undo
  * background syncs between clients, is undone per user, and reaches a late joiner

  F1's fill tests cover:
  * a closed square: the fill is inside only, its vertices are under ink, and its area lies
    between the inner edge and the centre-line
  * nested rings (band with a hole, separate centre)
  * an open area: it reaches the page edges exactly, with holes, and leaves an open stroke unholed
  * a 3 × 3 stroke grid
  * every preset item, including the documented gap leak and text not being a boundary
  * thin/thick loops: no halo and no overshoot
  * recolor of a fill and of a shape, with undo order
  * rect-with-ink-inside, and taps on ink
  * undo/redo of a fill
  * fills being static, JSON round-trip, SVG order and fill-rule, lasso by bounds
  * sanitising malformed fills
  * raster caching
  * two clients over the real server: sync, concurrent fill + recolor + shape fill converge, and
    per-user undo

  C's original tests cover:
  * the model: round-trip, validation, undo grouping, undo of a clear, per-user undo, field-wise merge, change events
  * geometry and SVG export
  * the palm-rejection policy
  * a real server with headless Yjs clients: concurrent edits converge, including a delete/update race and conflicting field edits; per-user undo over the network; offline edits on both sides merged after reconnect; server-initiated drop and automatic reconnect; awareness and ephemeral relay; persistence across a server restart with FileStorage; room isolation and reload; malformed and garbage frames; a raw client that follows PROTOCOL.md by hand
* **E2, not part of `npm test`:** a Playwright script (kept outside the project) drives the built
  demo with real mouse input on two pages in two browser instances: **60/60 checks pass in
  Chromium, Firefox and WebKit**, no console errors. It checks pixel-erasing across a stroke, a
  fill, a filled rect (outline + interior) and text; the second page seeing the erase **while the
  first page's button is still down**; one erase object per gesture; taps on erased parts not
  selecting; new ink over an erased area visible on both pages; undo/redo; the background popover
  (sync, remote event, erased areas showing the new colour); SVG export rendered back to pixels
  and PNG export (erased = background, transparent export = alpha 0); per-user undo of the
  background; the eraser-button mode toggle, popup and size buttons; the object eraser ignoring
  erased parts; moving a half-erased stroke (gap kept while dragging and after, on both pages);
  the bucket filling a closed loop, then leaking after a gap is pixel-erased (Worker path); and
  identical JSON on both pages at the end.
* Not part of `npm test` (from C): a Playwright smoke test that was run against the built demo in
  headless Chromium, WebKit and Firefox. It checked:
  * drawing, shapes, text placement, re-editing text with a double-click, moving and deleting a selection, lasso, undo/redo
  * sync and per-user undo between two pages
  * synthetic touch → pen palm-rejection sequences, the S Pen button, `input-mode`
  * readonly mode, PNG/SVG/JSON export, the debug panel, the headless tab
  * remote live strokes mid-gesture, and the "simulate offline" round trip

  There were no console errors in any of the three engines.

* Fill, not part of `npm test`: a Playwright script (kept outside the project) drives the built
  demo in headless Chrome with real mouse taps on the preset. It ran at DPR 1, at DPR 2, at
  2.15× zoom and at 4× CPU throttle, with the Worker and on the main thread, and all 46 checks
  passed in every configuration except one, explained under limitations (the width-1 line at
  DPR 1). It checked:
  * each region's on-screen colour, ink above fills, and the "Filled background" popup
  * the halo/overshoot ray scans
  * recolor of a fill and of a shape, then undo/redo
  * that a second page converges to an identical document and renders the fills
  * SVG export (rendered back to pixels, ring hole included) and PNG export
  * select-tap on a fill
  * an eraser drag over strokes keeping the fills, and an eraser tap deleting one fill
  * the 50-fill render benchmark
  * no console errors

## Known limitations / untested on real hardware

* **E2 (erase marks) limitations:**
  * **Not tested on the Samsung tablet.** Erasing costs ~0.05 ms of JS per frame, but every frame
    modifies the two committed canvases; in headless software compositing that showed as a p95
    frame interval of 33 ms (vs 17 ms for the pen). Should be cheap with GPU canvases; unverified.
  * **Erased content still exists** in the document (and in JSON/SVG). Masks only hide it.
  * **Moving an erased object that overlaps a newer mark at its destination lifts it to the top**
    of the paint order, so it may now cover ink that used to be above it.
  * **Concurrency:** if one user moves an object while another erases over it, the mark's z may
    end up below the lifted object, so the object isn't erased there. Both peers converge to the
    same result.
  * **Full repaints scale with marks** (~0.004 ms JS and ~0.2 ms of software raster per mark at
    DPR 2). Thousands of marks make load/resize repaints slower; dirty-rect repaints keep normal
    edits local. There is no compaction of old marks (only orphan removal).
  * **SVG nesting:** one `<g mask>` level per run of marks per layer. Fine in browsers for
    hundreds of marks; very old or simple SVG renderers may not support masks.
  * **A remote stroke committed during your erase gesture** shows over your in-progress erase until
    pen-up, then gets erased (the mark's z is assigned at commit). Final state is consistent.
  * **Bucket taps inside an erased hole of a fill** trace a new region on top instead of
    recoloring the fill (the fill isn't visible there).
  * Mask-aware hit tests treat a centre-line point as erased when it lies inside the eraser path;
    a stroke wider than the eraser can keep thin visible edges that are not hittable.

* **Fill (F1) limitations:**
  * **Small gaps leak.** That's expected for this variant: there is no gap closing.
  * **Background fills on a tablet are probably slower than the 150 ms target.** The 4×
    throttled main-thread run took ~220–260 ms. The Worker keeps input responsive and the
    "filling…" pill appears, but it hasn't been measured on the real Samsung tablet.
  * **Width-1 lines at DPR 1 / small zoom.** There, a 1-unit line is under one device pixel. The
    fill reaches up to its centre-line, so anti-aliasing lets a faint tint of the fill show on
    the far side of the line: 19 of 110 rays, max RGB distance 57. There is no halo. At DPR 2
    and when zoomed in this goes away, and the tablet's DPR is above 2.
  * **Text is not a boundary.**
  * **While a fill is being dragged** with the select tool it is drawn on the live layer, i.e.
    above the ink, until it is dropped.
  * **Fills don't follow later edits** to the outline. That's by design: fills are static.
  * **Concurrent fills race.** Two users filling the same area at the same moment each get their
    own fill object. Both are kept, and the newer z is on top.
  * **The Worker and the main-thread fallback** were exercised in headless Chrome only. Module
    workers need Safari ≥ 15 or Chrome ≥ 80; otherwise the fill falls back to the main thread.

* **Not tested on a real Samsung S Pen or Apple Pencil.** Pen behaviour was checked only with
  synthetic `PointerEvent`s and desktop mouse input. The debug panel exists so you can verify
  it on the device.
* **Over plain `http://192.168.x.x`, Chrome disables `getCoalescedEvents()` and
  `pointerrawupdate`.** Both are secure-context-only, so the badges read "needs https" and you
  get one point per frame. Use `npm run start:https` to evaluate the latency work.
  `getPredictedEvents` and the desynchronized canvas did report as available over http in
  headless Chromium. The demo's Copy button falls back to selecting the text on http.
* **iPad / Safari, handled from documentation only.** No `desynchronized` context. No
  `getPredictedEvents` in Safari, so no predicted tail; `getCoalescedEvents` only in newer
  versions. All of these are feature-detected and fall back gracefully. Other Safari handling:
  * Touch defaults are prevented on the canvas so Scribble, the magnifier and the callout don't trigger.
  * `gesturestart` is prevented.
  * The text editor renders at 16 px or larger, scaled down with a transform, to avoid iOS's zoom-on-focus.
  * Keyboard focus for text is requested inside `pointerup`. It is untested whether iPadOS
    accepts focus from `pointerup` (rather than `touchend`) in every case.
  * The WebKit test engine reported `desynchronized: true` from `getContextAttributes()`, which
    may just echo the request. The feature badge shows whatever the browser reports.
* **Feature badges in headless or desktop browsers** may show getPredictedEvents and
  desynchronized as available even when they have no effect for mouse input.
* **Latency figures are measured in JavaScript.** "input → draw" runs from the earliest
  unpainted event timestamp to the end of the live-layer draw. "input → present" runs to the
  *next* animation frame, which is an upper-bound estimate. Neither sees compositor or display
  latency.
* **No local persistence.** If the tab is closed while offline, the offline edits are lost.
  Reconnecting within the page lifetime keeps them. IndexedDB persistence (y-indexeddb) would fix this.
* **Moves are visible to others only on release.** Remote peers see in-progress strokes and
  shapes live, but a selection drag appears on their screens only when it is dropped.
* **Undo stacks are per tab.** Undo is per client (per tab), not per `user.id`. Two tabs of the
  same user have separate undo stacks.
* **Text metrics depend on fonts.** Text uses the system UI font stack, so line widths can
  differ slightly between devices. Positions are identical.
* **No auth and no per-room size quotas.** This matches the spec's open-access requirement. A
  hostile client can still grow a room's document until the frame-size and rate limits stop it.
* **The server's Yjs doc keeps all history.** Tombstones accumulate in each room's history;
  that is fine for demo-sized rooms.

## Layout

```
src/core/        DOM-free: types, model (Yjs), protocol framing, provider, transport, geometry, render, input policy,
                 fill (engine), fill-tool (bucket logic), fill-worker (Worker entry), fill-preset (demo preset),
                 erase (mask index, mask-aware hit tests, orphan marks, move planning)
src/component/   <ink-canvas> element, toolbar, styles
src/server/      server.ts (http+ws), storage.ts (RoomStorage, FileStorage, MemoryStorage), main.ts (CLI)
src/index.ts     library entry (registers <ink-canvas>)
demo/            index.html, demo.css, demo.ts
test/            node:test suites (tsx)
build.mjs        esbuild bundling → dist/public/{ink-canvas.js,ink-fill-worker.js,demo.js,…}, dist/server.js
```
