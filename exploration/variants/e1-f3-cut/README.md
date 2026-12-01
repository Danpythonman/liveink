# Ink Canvas — Variant E1: F3 + pixel eraser by cut geometry + page background

A copy of variant **F3** (variant C's `<ink-canvas>`: layered Canvas 2D, Yjs CRDT sync, low-latency
pen input, plus F3's pure-geometry paint bucket) that adds SPEC §14 and §15:

* **Eraser modes** — `pixel` (default) and `object`. The pixel eraser uses **cut geometry**:
  the swept area is really subtracted from the document (strokes are split into stroke pieces,
  fills get a hole cut with Clipper2, shapes are converted). See [Pixel eraser (E1)](#pixel-eraser-e1).
* **Page background colour** — document-level, synced, per-user undoable. See
  [Page background (E1)](#page-background-e1).

Ports **8411** (http) / **9411** (https). Everything F3 and C do is unchanged unless noted below.

| Aspect | Choice in this variant |
|---|---|
| Pixel eraser (E1) | Swept path cut out of the objects at pen-up (one Yjs transaction = one undo step); live preview by masking the ink/fill canvases incrementally, on every peer via an ephemeral `erase` message. |
| Background (E1) | `doc.getMap('page').background`, painted on the fill layer; never an object, so never erasable. |
| Fill (F3) | Fill regions = free space − ink outlines (Clipper2), computed in a Web Worker, stored as vector rings (even-odd), drawn on their own canvas layer beneath the ink. Details below. |
| Rendering | Stacked Canvas 2D layers: **fills** (background + fill regions; F3), **static** (committed ink, redrawn only on document change, with an append-only fast path) and **live** (in-progress stroke + predicted tail, shape preview, selection, lasso, remote live strokes, remote cursors) using `getContext('2d', { desynchronized: true })` where supported. HiDPI-aware. A DOM `<textarea>` overlay is used only while editing text. |
| Sync | **Yjs** CRDT, custom provider + server; framing documented in [PROTOCOL.md](PROTOCOL.md). Presence via y-protocols awareness, live strokes via an ephemeral relay channel. |
| Undo | Per-client `Y.UndoManager` that tracks only this client's transaction origin, so undo never reverts other users' work. |
| Palm rejection | **Sticky** pen mode (first pen event of any kind, including hover, switches to pen mode; touch then ignored) + `input-mode` override. |
| Latency work | `getCoalescedEvents()` (all points), `getPredictedEvents()` (drawn as a tail on the live layer, never committed), rAF-batched rendering, `pointerrawupdate` when available, desynchronized live context. Input-to-paint and frame stats are shown in the debug panel. |

## Run

```bash
npm install
npm run build     # type-checks (tsc) and bundles with esbuild into dist/
npm start         # http + ws on 0.0.0.0:8411, prints LAN URLs
npm test          # node:test — model, input policy, server/protocol, 2-client convergence, fill, E1 eraser + background
npm run bench     # fill engine timings at 0–5000 strokes (Node)
```

Open `http://<LAN-IP>:8411/?room=anything` on the tablet and the PC (the startup log and the
page header both show the LAN link). Add `&debug` to open the debug panel straight away.

Environment variables: `PORT` (8411), `HOST` (0.0.0.0), `STORAGE=memory` (default: files in
`./data/`), `DATA_DIR`, `HTTPS=1` / `HTTPS_PORT` (9411) / `HTTPS_KEY` / `HTTPS_CERT`.

### Optional HTTPS, recommended for evaluating pen latency on the tablet

Chrome (and Firefox) only expose `getCoalescedEvents()` and `pointerrawupdate` in **secure
contexts**. This was verified in headless Chromium: over `http://192.168.2.25:…` coalesced events
are unavailable; over https they are available. Plain http still works for everything the spec
requires, but you get one point per frame instead of the full 120–240 Hz pen stream.

```bash
npm run start:https   # http on 8411 AND https/wss on 9411 (same rooms)
```

On the first run this generates a self-signed certificate with `openssl` into `data/tls/`,
covering localhost and the current LAN IPs. Open `https://<LAN-IP>:9411/?room=x` on the tablet
and accept the certificate warning once. Clients on http and https can share a room.

## Using the component

```html
<script type="module" src="/ink-canvas.js"></script>
<ink-canvas width="1600" height="1000" toolbar input-mode="auto"></ink-canvas>
<script type="module">
  import { WebSocketTransport } from '/ink-canvas.js';
  const ink = document.querySelector('ink-canvas');
  await ink.connect(new WebSocketTransport('ws://host:8411/ws'), { room: 'my-room', user: { name: 'Ana' } });
</script>
```

The shared API from SPEC §6 is implemented as specified (`tool`, `color`, `strokeWidth`,
`readonly`, `inputMode`, `penDetected`, `undo/redo/clear/canUndo/canRedo/deleteSelection`,
`toJSON/loadJSON/exportSVG/exportPNG`, `connect/disconnect`, and the events `ink-change`,
`ink-tool-change`, `ink-pen-detected`, `ink-history-change`, `ink-connection`, `ink-peers`).

Things this variant adds:

* attributes `tool`, `color`, `stroke-width`, `background`, `eraser-mode`, `eraser-size`; property `fontSize`
* E1: `eraserMode`, `eraserSize`, `toggleEraserMode()`, `erasePath()`, `lastEraseInfo`, `background`, `setBackground()`;
  events `ink-erase`, `ink-eraser-change`, `ink-background-change`; exports `planErase`, `ERASE_PARAMS`
* demo: **Load 3000 strokes** button (eraser stress test) and a debug-panel **Pixel eraser** section
  (mode/size, preview mask cost per frame, last commit time, what was cut, background)
* events `ink-selection-change` `{ids}`, `ink-error` `{code,message,fatal}`, and `ink-pointer`
  (per pointer event, only while `pointerDebug = true`)
* `connect()` also accepts a ws URL string; it resolves after the first full sync and rejects on a fatal protocol error
* `getStats()`, `resetStats()`, `resetPenDetection()`, `predict`, `coalesce`, `lowLatency`, `rawUpdate`
  (latency experiments), `connectionStatus`, `peerList`, `selectedIds`, `objectCount`, `userInfo`, `transport`
* F3: tool `'fill'`; `fillAt(x, y)` (programmatic bucket tap → `Promise<FillInfo>`), `lastFillInfo`,
  `filling`, event `ink-fill` (`FillInfo`: outcome, ms, computeMs, rings, vertices, bytes, touchedEdge, …),
  `getStats().fill`; exports `FillEngine`, `FILL_PARAMS`
* keyboard: Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl+Y, Delete/Backspace, Esc, Ctrl+A (select tool),
  tool keys P E L R O T V F (E again toggles the eraser mode, [ ] eraser size); Shift constrains shapes (square, circle, 45° lines) and adds to the selection
* CSS parts: `wrap`, `toolbar`, `page`, `live`

## Demo page

* Room comes from `?room=` (default `demo`). The header shows the plain share URL (it swaps
  `localhost` for the LAN IP), connection status (offline / connecting with retry countdown / syncing / live) and peer avatars plus a count.
* **Load fill test** button: replaces the room's drawing with the fill preset (see below) and
  selects the fill tool. The debug panel has a **Fill** section (last fill's tap→visible time,
  engine time, outcome, touched edge, stored size in bytes, rings/vertices, windows/objects used,
  worker or main thread, and all tolerances).
* Built-in toolbar: 8 tools (incl. the bucket), 8 colours plus a custom colour, 4 widths, undo/redo, delete selection,
  clear (tap twice to confirm; also undoable).
* Controls: export JSON/SVG/PNG, import JSON, read-only toggle, input-mode selector, a "Pen
  mode" badge, **Simulate offline** (pauses the transport so you can test offline edits and resync).
* **Debug panel** (drag it by its header, minimise or close it): last 60 pointer events with
  `pointerType`, id, `pressure`, `width×height`, `buttons`, `isPrimary`, coalesced/predicted
  counts and **accepted/rejected + reason**; pointerdown accept/reject counts per pointer type;
  input→draw and ≈input→present latency (avg / p95), frame interval and fps, input events/s,
  coalesced events per pointermove, static/live render times, network RTT, feature badges
  (coalesced / predicted / desynchronized / pointerrawupdate), and toggles to switch each latency
  technique off so you can compare.
* **Headless API** tab: a second `<ink-canvas>` without the built-in toolbar, driven by plain
  HTML buttons, with an event log. It joins the same room as a second client.

## Paint bucket (F3)

Pick the bucket (toolbar, or key **F**) and tap. A tap is pointer down + up with less than 10 CSS px
of movement, from any input the palm rules accept (pen, mouse, or finger before a pen was seen).
The current colour is used. Feedback appears in a small popup inside the canvas, in the same
style as C's "pen detected" toast: "Filling…" (only if the fill takes longer than 120 ms),
"Filled background", "Tap inside an area, not on a line", "Area too small to fill".

### What a tap does

1. **Tap on visible ink** (a stroke or shape outline): nothing, plus a popup. Fills are tucked
   under ink, so a tap on ink never recolours the fill hidden beneath it.
2. **Tap on an existing fill**: the topmost fill under the point is recoloured. That is either a
   fill object or a filled rect/ellipse interior. If no ink newer than the fill overlaps its
   bounding box, this takes a fast path with no geometry (about 1 ms). Otherwise the region is
   computed first. If newer ink has split the old fill (the new region is under 90 % of its area),
   a new fill is created on top instead, so drawing a circle inside a filled area and tapping
   into the circle fills only the circle, as in MS Paint.
3. **Tap inside an unfilled rect/ellipse with no other ink inside it**: the shape gets a `fill`
   property, so the fill moves with the shape. The test is that the free region has no holes and
   its area equals the shape's interior area within 1 %.
4. **Otherwise**: a new `fill` object is created from the computed region. One `add` is one undo step.

Fills are static. Once created, a fill is its own object: moving or erasing the strokes around it
does not change it. **Text is not a boundary**: fills pass beneath text, which is painted on top.

**Z-order.** Fills, and the interiors of filled shapes, paint on a separate canvas layer beneath
all ink. Among fills, higher `z` (newer) is on top.

**Editing fills.**
* Select tool: a tap on a fill where there is no ink selects it. A drag that starts on an
  unselected fill starts a lasso; without this, a page-wide background fill would make lasso
  impossible. A drag on a selected fill moves it.
* Lasso: picks fills only when their bounds are fully inside the lasso.
* Delete: Delete/Backspace and the toolbar button work on selected fills.
* Eraser: deletes fills only if the gesture **starts on a fill and not on ink** (ink within the
  eraser radius counts as "on ink"). Such a gesture also clears the `fill` of filled shapes it
  crosses, and still erases ink. A gesture that starts on ink never deletes fills.

### Algorithm (`src/core/fill.ts`, DOM-free)

1. **Outlines.** Each stroke's centre-line is flattened exactly as it is rendered (midpoint
   quadratics, tolerance 0.08 units), simplified with RDP (0.12 units), and offset with
   Clipper2's `ClipperOffset` by `width/2 + GAP_EPS` (GAP_EPS = 0.35 units). Strokes and lines get
   round caps and miter joins (limit 2). Miter joins need about 30 % fewer vertices than round
   ones and are always at least as large. Rects and ellipses are offset on both sides of their
   path, so they become rings. GAP_EPS absorbs the approximation error, so the outline always
   contains the rendered ink. Outlines are cached per object.
2. **Window.** A window of 160 units half-size around the tap, clamped to the page, is computed as
   `free = window − ink`: one Clipper2 Difference, NonZero, on integer coordinates at **1/8 unit
   resolution**. Only ink whose bounding box meets the window takes part.
3. **Component.** The free polygon containing the tap is located, along with its direct holes.
   Clipper2's PolyTree does the same, but in this TS port its hole assignment is quadratic
   (+0.5 s with about 3000 holes), so the nesting is rebuilt with a bounding-box grid. If the
   component touches a window edge that is not a page edge, the window grows ×2.5, jumping
   straight to the whole page once it would cover more than half of it, and step 2 is repeated.
   Enclosed regions usually finish in the first window, so their cost does not depend on the
   size of the drawing.
4. **Holes.** Holes that are pure ink (an isolated stroke in an open area) are dropped: the fill
   continues under them, and erasing such a stroke later leaves no white sliver. Holes that
   enclose other free areas (a closed loop in the background, the inner disc of a ring) are kept.
5. **Tuck (no halo).** For each stroke width w among the outlines near the region boundary, the
   region is grown by **tuck(w) = 0.6·w + GAP_EPS** and intersected with the outlines of that
   width. The fill therefore reaches past the centre-line of every bounding stroke but never
   past its far edge (0.6·w < w). The region is also overlapped 0.25 units into the ink so
   rounding seams cannot leave hairline slits. Rings under 1 unit² are dropped.
6. **Output.** The union is clipped to the page, simplified (RDP 0.15 units), and stored as
   **flat rings in logical units with the even-odd fill rule**.

**Merged-ink tile cache.** The page is cut into 200-unit tiles. For each tile, the union of the
outlines touching it is cached, clipped to the tile, and rebuilt only when an object in that
tile changes. Clean tiles contribute merged paths; dirty tiles contribute raw outlines (NonZero
handles the overlap). For dense, overlapping ink this cuts background fills 4–8×. A test checks
that tiled and untiled results are identical. (`Clipper.rectClip` is avoided: in this port it
can return overlapping pieces, which broke the cache in an early version.)

**Gaps.** Pure geometry has no gap tolerance beyond GAP_EPS. Gaps narrower than about 0.7 units
(sub-pixel at normal zoom) are sealed. Anything visibly open leaks, so the preset's 4-unit gap
fills the background. This is the expected F3 behaviour.

**Worker.** The engine runs in a Web Worker, which keeps a mirror of the boundary objects through
incremental upsert/remove messages. When idle it pre-builds outlines and merged tiles in 10 ms
slices. The worker source is bundled into `ink-canvas.js` as a string and started from a Blob URL,
so the component stays one file. If workers are unavailable (for example a CSP blocks `blob:`),
the engine runs on the main thread.

**Rendering.** Fills have their own canvas (`canvas.fills`, which also paints the background)
beneath the now-transparent ink layer. Adding or recolouring a fill redraws only the fill layer,
and committing a stroke keeps C's append-only fast path. Without this, a fill on a 3000-stroke
page caused a 70 ms main-thread raster task. Fill paths are cached `Path2D`s filled with
`'evenodd'`. A filled shape paints its centre-line geometry, so its fill reaches w/2 under its own
outline. SVG export puts all fills in a `<g class="fills">` before the ink. PNG export paints the
fill layer first.

### Preset ("Load fill test")

`demo/fill-preset.ts`. Each item has a small grey number label. Measured behaviour:

| # | Item | Tap result |
|---|---|---|
| 1 | closed hand-drawn loop | interior filled, 1 ring / 85 vertices |
| 2 | nearly-closed loop, 4-unit gap between the ink ends | **leaks**: fills the whole background, with holes at the enclosed items 1, 3–6 ("Filled background") |
| 3 | ring (circle in circle) | centre → disc; between the circles → annulus with the centre as a hole (2 rings); outside → background with a hole |
| 4 | tic-tac-toe grid in a box | each of the 9 cells separately; the stubs poking out of the box are covered by a background fill |
| 5 | rect, ellipse | the shape's `fill` property is set (moves with the shape); a second tap recolours it |
| 6 | thin (w 1) and thick (w 20) loops | interiors filled, no halo (tuck 0.95 / 12.35 units) |
| 7 | text | not a boundary: the background fill passes beneath it |

### Measured performance

`npm run bench` (Node 24, desktop x86 dev machine). The page is 1600×1000 with N random
"scribble" strokes (30 points, width 4, heavy overlap) or "handwriting" (small letter loops in
dense rows). Times are ms per fill. "warm" means outlines are cached; "+tiles" means the
merged-ink cache is built, which is the normal state in the app because the worker builds it while idle.

| strokes | enclosed loop | grid cell | background (cold / warm / +tiles) | idle warm-up (outlines + tiles) |
|---|---|---|---|---|
| 0 | 1.3 | 0.3 | 3 / 1.7 / 1.6 | – |
| 100 scribble | 0.6–1.1 | 0.4–0.7 | 48 / 36 / **31** | – |
| 1000 scribble | 0.7–1.7 | 2–3 | 198 / 139 / **90** | 65 + 145 |
| 3000 scribble | 0.9–1.6 | 3.5–5 | 600 / 400 / **92** | 183 + 415 |
| 5000 scribble | 1.3–1.7 | 3.5–9 | 1101 / 770 / **102** | 329 + 828 |
| 1000 handwriting | 0.4–0.6 | 0.1–0.9 | 92 / 46 / **54** | 45 + 35 |
| 3000 handwriting | 0.5 | 0.2–1.0 | 437 / 281 / **265** | 120 + 130 |

In the browser (headless Chromium, same machine, DPR 2, engine in the worker), measured as
tap → fill on screen:

* **Preset items:** 17–33 ms on screen. The engine took 0.2–5 ms; the gap-leak background took 12.5 ms.
* **100 / 1000 / 3000 scribble strokes, enclosed loop:** 5 / 3 / 16 ms (engine 1–2 ms).
* **100 / 1000 / 3000 scribble strokes, background:** 53 / 100 / 112 ms (engine 40 / 86 / 95 ms).
* **Main thread during fills:** the longest rAF gap was 17 ms (one frame). Input is never blocked.
* **Render cost of fills:** a full static redraw with 51 fills plus 1000 strokes took +0.07 ms
  compared with no fills. A fill only redraws the fill layer.
* **Fast-path recolour:** about 1–3 ms.

**Stored size.** A typical enclosed fill is 0.2–1.9 KB of JSON (17–140 vertices). The preset's
background is 6.3 KB (476 vertices). A background with 3000 handwriting letters is about 60 KB.
Ink-only holes are dropped, so random scribbles add almost nothing.

Not measured on a real tablet. Assuming a mid-range tablet is 3–4× slower than this machine,
enclosed fills stay far below the 150 ms target. A background fill on a dense page with
1000–3000 strokes would take roughly 300–400 ms; it runs in the worker with the "Filling…"
popup, and input stays live.

## Pixel eraser (E1)

### Using it

* Pick the eraser (toolbar or **E**). **Tap the eraser button again** (or press **E** again) to
  switch **pixel ↔ object** mode; a popup says which mode is on and a small badge on the button
  shows it (three dots = pixel, square = object). While the eraser is active the stroke-width
  buttons are replaced by **eraser sizes** 10 / 20 / 40 / 80 (diameter, logical units; `[` and `]`
  step through them). The size applies to both modes (object mode used a fixed 20 before).
* API: `eraserMode: 'pixel' | 'object'` (attribute `eraser-mode`, default `pixel`), `eraserSize`
  (attribute `eraser-size`, default 20), `toggleEraserMode()`, `erasePath(points, size?)`
  (programmatic pixel erase = one gesture), `lastEraseInfo`, events `ink-eraser-change`
  `{mode,size}` and `ink-erase` (`EraseInfo`: commitMs, planMs, strokesCut, shapesCut, fillsCut,
  textsDeleted, removed/added/updated, …), `getStats().erase` / `.eraseMaskMs`.
* **Object mode** is exactly F3's eraser (touching an object deletes it; fills only if the
  gesture starts on a fill and not on ink).

### What a pixel-erase gesture does (`src/core/erase.ts`, DOM-free)

The gesture's centre-line P (simplified with RDP 0.15 units) is swept by a disc of radius
r = eraserSize/2. At pen-up `planErase()` computes the edits, and `InkModel.commitEdits()` applies
them in **one Yjs transaction = one per-user undo step**. Undo restores the original objects
exactly (same ids and fields); this is tested.

| Object | Result |
|---|---|
| **stroke** | Its *rendered* centre-line (the midpoint-quadratic curve) is flattened to a dense polyline (max deviation 0.08 units). Every part closer than **r + w/2** to P is removed, so none of the remaining ink overlaps the swept area: the pieces' round caps end on the eraser's edge. Each remaining run becomes a **new stroke object** (same colour, width, **z** and author, new id); the original is removed. Pieces are ordinary strokes: selectable, movable, fill boundaries. Strokes the eraser does not touch are not modified at all. |
| **line** | Same, pieces are exact 2-point strokes on the original line. |
| **rect / ellipse** | The outline is turned into a closed polyline (rect corners kept sharp, ellipse as a dense polygon ≤ 0.08 off) and cut like a stroke: the shape is replaced by **stroke pieces** (a closed outline cut once gives one open piece). If the shape was **filled**, its interior (centre-line geometry, as rendered) becomes a separate **`fill` object** (shape's `fill` colour, same z) with the swept area (radius r) cut out. If the eraser touched only the interior of a filled shape, the shape stays a shape: its `fill` is cleared and the paint becomes that fill object (so it no longer moves with the shape). An unfilled shape's interior is empty: erasing there does nothing. |
| **fill** | `rings − swept` with Clipper2 (`Difference`, even-odd, 1/8-unit grid, RDP 0.1), **updated in place** (same id, so a concurrent recolour merges). Removed when nothing is left. Erasing a line through a fill therefore reveals the page background, like a raster eraser. |
| **text** | **Deleted whole** when the swept area touches its box (text cannot be cut; a mask would leave half-glyphs that do not move with the text). |
| background | never touched (it is not an object). |

**Smoothing continuity at the cut ends.** The midpoint-quadratic scheme cannot express an exact
sub-curve that starts mid-segment while keeping the original control points (the scheme forces
each junction to be the midpoint of neighbouring control points). So a cut stroke is re-expressed
as its flattened rendered curve (vertices on the curve, ≤ 0.08 apart from it); the renderer's
smoothing over that dense polyline stays within **< 0.1 units** of the original curve everywhere
(tested), i.e. invisible, and the cut ends are exactly where the eraser edge is. Interior
corners turning > 25° (rect corners, duplicated control points) are emitted twice so the
renderer keeps them sharp. Cost: a cut stroke has about 1.5–3× the points of the original.
Re-cutting an already cut piece re-flattens it; each re-cut can shift it by ≤ 0.08 units.

**Bucket.** Pieces are normal boundary objects, so the fill engine (worker mirror) sees the gap:
an erased gap through a loop's outline makes the bucket leak (tested in Node and in the browser).
Pieces keep the original's z, so erasing never counts as "newer ink" for F3's recolour rule.

### Live preview (local and remote)

* **Local:** each frame, only the points added since the last frame are drawn as a round-capped
  path of width 2r: `destination-out` on the ink (static) canvas, and painted in the background
  colour on the fill canvas. Cost is independent of the document size (measured ≈ 0.04 ms/frame
  on 3000 strokes). If a layer is redrawn (a remote stroke arrives, background change …) the
  whole path is re-masked on it. At pen-up the cut is committed, the preview is dropped and the
  layers are redrawn from the new document in the next frame.
* **Remote:** while erasing, the client sends ephemeral `{k:'erase', id, r, pts, from}` (~30 Hz,
  keep-alive every 1 s while the pen rests); peers mask the same path on their layers and draw a
  faint ring at the tip. At pen-up the client sends the Yjs UPDATE with the cut and then
  `live-end`; the server relays in order, so peers drop the mask only once the cut is in their
  document (no flash). Previews expire after 5 s without messages or when the peer leaves.
* The preview masks the ink at radius r, the commit removes stroke ink to r + w/2 (no ink left
  inside the circle): at pen-up the cut ends of thick strokes change from the circle's concave
  edge to round caps. That small change (≤ w/2) is the only visible "pop".

### Measured performance (headless Chromium, desktop x86, DPR 2, demo's "Load 3000 strokes": 3000 random 30-point strokes)

In-page synthetic pointer stream at 240 Hz:

| gesture | strokes cut / pieces | per-frame preview mask | rAF interval p50 / p95 | pen-up → document updated (plan) | pen-up → next frame |
|---|---|---|---|---|---|
| pen stroke (baseline) | – | – | 16.7 / 33.4 ms | – | 13 ms |
| pixel, short 200-unit swipe | 67 / 119 | 0.05 ms | 16.7 / 33.4 ms | 13 ms (9) | 18 ms |
| pixel, 1100-unit L-swipe | 283 / 464 | 0.04 ms | 16.7 / 33–50 ms | 30 ms (19) | 35 ms |
| pixel, page-wide zig-zag (9 s) | 1706 / 3055 | 0.04 ms (p95 0.1) | 16.7 / 33.4 ms | 108–117 ms (56) | 126–133 ms |
| object mode (F3 behaviour), 1200-unit swipe | – | – | 16.7 / 117–183 ms | – | – |

The move handler costs ≤ 0.2 ms (p95) in pixel mode. The pixel eraser keeps up with the pen at
the same frame pacing as drawing; the headless 33 ms p95 also shows for the pen baseline. Object
mode redraws the whole ink layer after every deletion (inherited) and drops frames on 3000
strokes. The commit runs on the main thread at pen-up: roughly half planning (flattening + cut),
half the Yjs transaction. Expect 3–4× on a mid-range tablet, i.e. ~50 ms for typical gestures and
~0.4 s for wiping half of a very dense page.

## Page background (E1)

* Stored in the Yjs doc as `page.background` (not an object): synced, and set through the same
  per-user UndoManager, so it is **one undo step** for the user who changed it. Default `#ffffff`
  (when unset).
* Toolbar: the page button (with a swatch of the current colour) opens a popover with 9 paper
  colours and a custom colour picker.
* API: property `background` (get = effective colour; set = `setBackground`), `setBackground(color)`
  (returns false for an invalid CSS colour or in readonly mode), event `ink-background-change`
  `{background, origin: 'local'|'remote'}`.
* **Attribute `background`:** the value present when the element is first connected is only the
  **fallback** shown while the document has no colour of its own (so markup like
  `<ink-canvas background="#fff">` never overwrites a room's colour on join). Changing the
  attribute afterwards sets the document's colour like `setBackground()`.
* Never erasable: no eraser mode touches it; pixel-erased areas show the background colour.
  The bucket still creates fill objects (F3), it never changes the background.
* **Clear** removes all objects but keeps the background. **loadJSON** replaces it (a file
  without `background` resets it to white).
* Exports: `toJSON()` includes `background`; SVG and PNG paint it unless
  `exportSVG({ background: 'transparent' })` / `exportPNG({ background: 'transparent' })`.
  `transparent` as the document colour shows as white on screen.

## Design notes (inherited from C)

* **Rendering.** (F3: fills and the background now live on their own canvas beneath the static
  layer, which is transparent; see above.) Only the static layer holds committed ink. When the change is "new objects on
  top" (the usual case: your stroke or a remote one is committed), only those objects are drawn
  onto it. Anything else (delete, move, undo, remote edit) triggers a full redraw of the static
  layer. That redraw uses cached `Path2D`s; 3,000 strokes of 30 points each took about 9 ms in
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
* **Undo granularity.** Every user action is one undo step. That includes a whole eraser drag,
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

## Testing done (E1)

* `npm test`: **44 tests, all passing** (F3's 33 + 11 in `test/erase.test.ts`): a stroke split into
  two pieces (no kept point within r + w/2, pieces render within 0.1 units of the original curve,
  same z/colour/author), cuts ending exactly on vertices, dots; one gesture = one undo step and
  undo restores the original document byte-for-byte, redo deterministic; a fill with a hole cut
  (area ≈ eraser disc), split, fully erased → removed; erase a gap through a loop → bucket leaks;
  shape conversion (rect/ellipse/line pieces, sharp rect corners, filled rect → fill object, interior-only
  erase keeps the shape, unfilled interior unchanged); text deleted whole; background
  set/undo/redo/clear/JSON round trip/SVG/transparent and the eraser never touching it; two clients
  through the real server converging after a concurrent erase + draw + recolour, with per-user
  undo of the erase; background sync, per-user undo and late joiner.
* **Browser check** (Playwright + headless Chromium, script outside the project, two pages at DPR
  2 and 1 in one room): 44/44 checks passed — real mouse pixel-erase across strokes, a fill,
  text, a filled rect and an ellipse; the **second page masks the area mid-gesture** before
  anything is committed; convergence; undo restores the exact original; the bucket leaks after
  erasing a loop gap; background via the toolbar popover → remote `ink-background-change`,
  erased area shows the background, PNG (solid and transparent), SVG, JSON; undo of the
  background syncs; toggling the mode by tapping the eraser button (+ popup); object mode;
  `eraser-size` attribute; the timings above on 3000 strokes; no console errors.

## Testing done (F3, inherited)

* `npm test`: 33 tests, all passing: C's 21 and 12 new fill tests in `test/fill.test.ts`. The fill
  tests cover a closed square (inside only, tucked under the ink at widths 1/4/20), nested rings
  (disc, annulus with a hole, background with a hole), an open area (reaches the edge, holes
  only where areas are enclosed), a 9-cell stroke grid, the gap case (4- and 1-unit gaps leak,
  0.4 is sealed), tap on ink, fill-object sanitize/JSON/move/lasso/SVG, recolour of a fill (fast
  path, geometry path, split by newer ink) and of a shape, undo/redo, every preset item, tiled
  versus untiled equivalence, and two clients through the real server (sync, convergence,
  concurrent recolours, per-user undo). C's tests cover:
  * the model: round-trip, validation, undo grouping, undo of a clear, per-user undo, field-wise merge, change events
  * geometry and SVG export
  * the palm-rejection policy
  * a real server with headless Yjs clients: concurrent edits converge, including a delete/update race and conflicting field edits; per-user undo over the network; offline edits on both sides merged after reconnect; server-initiated drop and automatic reconnect; awareness and ephemeral relay; persistence across a server restart with FileStorage; room isolation and reload; malformed and garbage frames; a raw client that follows PROTOCOL.md by hand
* **F3 browser check** (not part of `npm test`, not committed): a Playwright script was run
  against the built demo over `https` in headless Chromium, with two pages at DPR 2 and DPR 1 in
  one room. 65 of 65 checks passed. It checked:
  * every preset item fills as in the table above, checked by colour at the tap pixel, including
    that the ring centre is not painted over and neighbouring grid cells stay unfilled
  * the gap leak and its "Filled background" popup
  * no halo: radial pixel scans across the boundary of the w1, w4 and w20 loops and the ring at
    DPR 2 and DPR 1 found no lightening toward white between fill and ink
  * recolour of a fill (fast path), of a rect fill and of the background
  * undo/redo of four steps, one at a time
  * both pages converge to an identical document
  * select a fill by tap, move it, delete it, undo; lasso picks only fills fully inside it
  * eraser that starts on ink keeps the fills; eraser that starts on a fill deletes it
  * SVG contains the fills group with even-odd paths and the shape fills; PNG pixels contain the fills
  * a tap on ink gives no fill and a popup
  * the debug panel's Fill section is populated
  * a pen stroke and the "Pen detected" popup still work
  * the timings listed above
  * no console errors
* Inherited from C, not re-run for F3: a Playwright smoke test against the built demo in
  headless Chromium, WebKit and Firefox. It checked:
  * drawing, shapes, text placement, re-editing text with a double-click, moving and deleting a selection, lasso, undo/redo
  * sync and per-user undo between two pages
  * synthetic touch → pen palm-rejection sequences, the S Pen button, `input-mode`
  * readonly mode, PNG/SVG/JSON export, the debug panel, the headless tab
  * remote live strokes mid-gesture, and the "simulate offline" round trip

  There were no console errors in any of the three engines.

## Known limitations / untested on real hardware

* **E1: concurrent erases of the same stroke** by two users both replace it with their own pieces,
  so the union of both piece sets survives: the overlap of the two erased areas stays erased,
  but each user's erased area can reappear where the other's pieces cover it. A concurrent
  *move* of a stroke while someone erases it is lost (the stroke is deleted). Documents converge
  in all cases.
* **E1: commit at pen-up is synchronous on the main thread** (13 ms for a typical swipe, ~120 ms
  for wiping 1700 strokes at once on desktop; several times that on a tablet).
* **E1: data growth.** A cut stroke is stored as its flattened curve (≈1.5–3× the points). Each
  piece is a new object (Yjs keeps tombstones of the originals for undo/merge).
* **E1: preview vs result.** Thick strokes' cut ends change from the circle edge (preview) to
  round caps (result); the eraser removes the full stroke width where it only nicks the edge of
  a thick stroke (it removes everything within r + w/2 of its path).
* **E1: text is deleted whole**, not cut. Filled shapes that get cut lose their "shape fill"
  (the paint becomes a separate fill object that does not move with the pieces).
* **E1: remote previews mask everything** under the path, including strokes a third user draws
  concurrently that the eraser's client may not cut (if they arrive after its pen-up); those
  reappear when the preview ends.
* **E1: not tested on the Samsung tablet / S Pen** — only synthetic and mouse input in headless Chromium.

* **F3: visible gaps leak.** Only gaps under about 0.7 units are sealed. The preset's 4-unit
  gap fills the whole background. A gap-closing tolerance would need F4's approach.
* **F3: dense pages make background fills slow.** They take about 100 ms here at 1000–5000
  scribble strokes, and 265 ms for 3000 dense handwriting letters. On a tablet expect a few
  hundred ms; the work runs in the worker with a "Filling…" popup. Right after a large import,
  the first fill can be slower while outlines and tiles are still being built (cold column above).
* **F3: fills are snapshots.** If you move a stroke that bounded a fill, the fill keeps its
  shape. That follows the spec, but it may look odd. The recolour rule is a heuristic: reuse the
  old fill unless newer ink split it below 90 % of its area.
* **F3: text is not a boundary**, and fills render under text.
* **F3: moving a fill** draws it on the live layer above the ink for the duration of the drag.
* **F3: bundle size.** `ink-canvas.js` is about 380 KB minified (about 110 KB gzip), up from C's size,
  because Clipper2 is included twice: once in the inlined worker and once as the main-thread fallback.
* **F3: dependency.** `@countertype/clipper2-ts` is pinned to `1.5.4-3.9a869ba`, a prerelease
  tag of a TS port. Its `rectClip` and PolyTree had problems (see above) and are not used.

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
                 fill.ts (F3 engine), fill-tool.ts (tap rules), fill-worker.ts (worker entry),
                 erase.ts (E1 pixel eraser: cut planning)
src/component/   <ink-canvas> element, toolbar, styles, fill-client.ts (worker wrapper + fallback)
src/server/      server.ts (http+ws), storage.ts (RoomStorage, FileStorage, MemoryStorage), main.ts (CLI)
src/index.ts     library entry (registers <ink-canvas>)
demo/            index.html, demo.css, demo.ts, fill-preset.ts
bench/           fill-bench.ts (npm run bench)
test/            node:test suites (tsx); erase.test.ts = E1
build.mjs        esbuild bundling → dist/public/{ink-canvas.js,demo.js,…}, dist/server.js (fill worker inlined as a string)
```
