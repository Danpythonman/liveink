# Ink Canvas — Variant F4: gap-closing paint bucket (on top of variant C)

F4 is a copy of variant C (layered canvas + Yjs + low-latency input) with a **paint-bucket
(fill) tool** whose fill pipeline is *raster → vector trace with gap closing*. Everything C does is
unchanged (input pipeline, sticky pen mode and its popup, sync, debug panel, https mode). Ports
**8204** (http) / **9204** (https). The fill design is described in the
[Fill tool](#fill-tool-variant-f4) section below; everything after it is C's original README,
with the ports updated.

## Fill tool (variant F4)

**Using it.** The paint-bucket button sits in the toolbar after Select, and the **Gap** button
(`GAP off / S / M / L`, tap to cycle) sits right next to it. Keyboard: `F` selects the fill tool,
`G` cycles the gap while the fill tool is active. A **tap** (down and up with less than 10 CSS px
of movement) fills with the current colour. It works with pen, mouse or finger, following the
same palm rules as drawing. API: `tool = 'fill'`, `fillGapTolerance = 'off'|'small'|'medium'|'large'`
(attribute `fill-gap-tolerance`, default `medium`), `fillAt(x, y, {color?, tolerance?})` returns a
Promise of `FillInfo`, plus `lastFillInfo`, `fillGapUnits`, `fillWorkerUrl` (set it to `null` to
compute on the main thread), and the events `ink-fill` (detail `FillInfo`) and
`ink-fill-gap-change`.

**What a tap does** (`src/core/fill-actions.ts`), in order:
1. **Recolour** the topmost fill under the point. That can be a fill object, or a rect/ellipse
   with its own `fill`. One exception: if boundary ink *newer than that fill* has been drawn
   across it, the area was subdivided after it was filled, so a new fill is computed instead.
   (This is a deliberate extension of the spec. Otherwise, a stroke drawn through an old fill
   could never be used to fill one half.)
2. If the tap is inside an **unfilled rect/ellipse whose interior contains no other boundary
   ink** (the innermost such shape), set that shape's `fill` property, so the fill moves and
   resizes with the shape.
3. Otherwise **compute a new fill object**.

Each outcome is one undo step and syncs through Yjs like any object. Popups use the same style
as C's pen-mode toast and appear for "Filled background", recolours, "Filled shape",
"Already this colour", "Tap inside an area, not on a line", and "Filling…" when a compute takes
longer than 120 ms.

**Boundaries.** Strokes, lines and rect/ellipse outlines count at their actual stroke width,
along exactly the curve the renderer draws (C's midpoint-quadratic smoothing is flattened to
0.08 units). The page edge is also a boundary. **Text is not a boundary**: fills flow underneath
text. Fill objects are never boundaries.

**Pipeline** (`src/core/fill.ts`, pure TypeScript, also runs in Node and in a Web Worker):
1. **Rasterise** the boundary ink at **1 px per logical unit** (1600×1000 = 1.6 M px). Other
   page sizes get the resolution that gives the same pixel budget, clamped to 0.25–2. Each
   object becomes capsules (segment plus round cap). Each pixel stores whether it is a wall
   (centre within max(r, 0.6 px) of a centre line, which is watertight for 4-connected flooding)
   and, near ink, the exact signed distance `phi` to the ink edge plus that capsule's radius.
   The raster is cached: added ink is rasterised incrementally; a move, delete or change
   triggers a rebuild (8 ms for the preset).
2. **Raw flood**: a 4-connected scanline flood from the tap. With gap `off` this is the region.
   Otherwise it bounds the work window: the raw region's bbox plus g, the largest stroke radius
   and 3 px.
3. **Gap closing** (g > 0):
   - **Dilate.** Squared Euclidean distance transform of the walls in the window
     (Felzenszwalb; page edges count as walls). Pixels within g of ink form the dilated ink.
   - **Label.** Every connected component of the remaining "core" space gets a label. An
     opening narrower than about 2g−1 disappears, so the inside of a nearly-closed loop
     becomes its own component.
   - **Grow back by g, constrained by the original ink**: a multi-source BFS from all core
     components through the band of free (undilated) pixels. Each band pixel joins the
     component that reaches it first. The band along a wall, sharp corners and narrow tails
     belong to the region they are in, so the fill reaches the real strokes and corners are
     not rounded. In a gap, the inside and outside fronts meet at about the gap line, so the
     seal is a straight line across the opening with no bulge. (Plain morphological dilation
     would round every corner by g and push a bump out of each gap; the tests check for both.)
   - **Narrow regions**: if the tap is in a passage narrower than 2g (steepest ascent on the
     distance field from the tap ends below g), g is reduced to half that passage's half-width
     for this fill. Thin regions still fill; only their own much smaller gaps get sealed.
4. **No halo**: the region is extended into the adjacent ink by monotone descent (never past a
   stroke's centre line, at most r+2 px). The contour is placed on the iso-line
   `phi = −0.6·r`, i.e. **60 % of the half-width under the ink**, using the exact distance field
   for sub-pixel accuracy. For a width-1 line the fill edge is 0.2 units from the centre line;
   for width 20 it is 4 units. At the page edge the region is extended one pixel past the page.
5. **Trace**: marching squares (consistent orientation, saddles resolved by the cell average),
   closed Douglas–Peucker (ε = 0.2 units), coordinates quantised to 1/8 unit. Stored as `rings`
   (outer first, then holes), painted with the **even-odd** rule. See PROTOCOL.md §4.

**Gap tolerances** (radius g; openings up to about 2g−1 units between the ink edges are sealed):

| level | g (units) | seals openings up to |
|---|---|---|
| off | 0 | nothing (leaks like MS Paint) |
| small | 4 | ~6 units |
| **medium** (default) | 6 | ~10 units |
| large | 12 | ~22 units |

The trade-off: a legitimate region with a "waist" narrower than 2g is split at the waist, the
same way a gap is. At the default that means waists under ~12 units.

**Rendering and editing.** Fills are drawn in a first pass: fill objects and shape fills, in
paint order. All ink is drawn in a second pass, so fills are always beneath strokes, outlines and
text, and newer fills sit above older ones. Adding a fill triggers a full static-layer redraw;
adding ink keeps C's append-only fast path. Fill objects cache a `Path2D`. Tapping a fill with
the **select** tool (where there is no ink) selects it. **Lasso** selects a fill only when its
outline lies entirely inside the lasso. Selected fills move and delete like any object. The
**eraser** deletes fills only when the gesture *starts on a fill and not on ink*; such a
gesture then also deletes the other fills it crosses. Erasing strokes never removes the fills
beneath them. Fills are static: moving or erasing the outlining strokes does not change them.
**Export**: JSON round-trip, SVG (fills as `<path fill-rule="evenodd">` in a group before all
ink; shape fills as `<rect>`/`<ellipse>` with `stroke="none"`) and PNG all include fills.

**Off the main thread.** The browser computes fills in a Web Worker
(`dist/public/ink-fill-worker.js`, 12 KB, loaded via `new URL('./ink-fill-worker.js',
import.meta.url)`). The worker keeps a mirror of the boundary ink; each request sends only the
objects that changed (identity diff), so its raster cache stays incremental. If the worker
cannot load, fills run on the main thread. Taps are queued, and drawing stays live while a fill
computes.

### Demo additions

* **Load fill test** (in the controls row) replaces the room's drawing with the preset
  (`src/core/fill-preset.ts`, via `loadJSON`, undoable) and selects the fill tool. It contains:
  1. a closed hand-drawn loop
  2. a nearly-closed loop with a **4-unit** opening between the ink edges
  3. an extra loop with a **14-unit** opening (sealed only by *large*)
  4. a ring between two hand-drawn circles (about 50 units wide)
  5. a tic-tac-toe grid of overlapping strokes inside a box (cells about 66 units)
  6. a rect and an ellipse
  7. a width-1 loop and a width-20 loop
  8. text labels and a word inside the thick loop
* **Debug panel → Fill**:
  * tap → visible ms
  * compute ms (+ raster rebuild ms)
  * resolution and tolerance (with the adapted radius, if any)
  * stored size in Yjs-encoded bytes
  * vertices and rings
  * touched edge
  * action
  * per-stage timings
  * whether the Web Worker was used
* **Headless tab**: a Fill button and a Gap selector; `ink-fill` events appear in the log.

### Behaviour on the preset (verified in headless Chromium and in `npm test`)

| item | off | small | medium | large |
|---|---|---|---|---|
| closed loop | inside | inside | inside | inside |
| gap 4 | **leaks** (background) | inside | inside | inside |
| gap 14 | leaks | leaks | leaks | inside |
| ring / ring centre | ring with hole / disc | same | same | same |
| grid cells (centre, corner) | single cell | single cell | single cell | single cell |
| rect, ellipse | shape `fill` set (empty interior) | ← | ← | ← |
| thin (1) / thick (20) loop | inside, no seam | ← | ← | ← |
| background | page minus all enclosed areas, "Filled background" | ← | ← | ← |

### Measured timings

All numbers are from headless Chromium 147 on a desktop Linux machine, page 1600×1000, preset
drawing. "Visible" means from the tap to the first static-layer paint that shows the fill.

| case | compute | tap → visible |
|---|---|---|
| enclosed regions (loops, ring, cells, thin/thick), Web Worker | 0.3–4 ms | 20–30 ms (mostly worker round trip and frame wait) |
| region whose window spans the whole page (background, or a loop that leaks), Web Worker | 25–70 ms (EDT about 30 ms, labelling about 11 ms) | 37–89 ms |
| rect/ellipse shape fill, recolour | – | 2–13 ms |
| same, **main thread with 4× CPU throttling** (a rough mid-range-tablet stand-in) | enclosed: 1–16 ms; full page: 220–275 ms | – |
| raster (re)build for the preset | 8–10 ms (once; incremental afterwards) | |

Per-frame render cost of fills: a full static redraw with 50 extra fills (20 k fill vertices,
80 objects) averaged 0.26 ms (p95 1.6 ms), against 0.12 ms without them. That is far inside the
20 ms budget. Pen input→draw in the same session was about 15 ms, the same as C. Stored size:
800–1,600 bytes for a typical loop or ring fill, and about 10–11 KB for the background fill
with its holes (1,000–1,170 vertices).

On a real mid-range tablet, page-wide fills will probably take 150–300 ms in the worker. The
"Filling…" indicator appears after 120 ms and input stays responsive meanwhile. Enclosed
regions should stay well under 150 ms.

### Fill limitations

* **Rasterisation at 1 px/unit**: the 0.6·r under-ink placement and the 0.2-unit simplification
  hide this at every zoom and DPR (checked at DPR 1, 2 and 3). Gap thresholds are quantised to
  whole pixels, so an opening right at the 2g−1 limit may or may not seal depending on its
  position.
* **Waists narrower than 2g are split like gaps** (see the table). The adaptive radius only
  helps when the tap itself is in the narrow part.
* **Text is not a boundary**.
* **Self-intersecting or overlapping strokes of different widths**: under-ink depth follows the
  nearest stroke. At junctions of a thin and a thick stroke, the fill tucks under the thin one
  by only 0.6 of *its* half-width.
* **A fill is a snapshot.** Later edits to the outline do not update it. That is per spec;
  shape fills are the exception and move with their rect/ellipse.
* **Page-wide fills cost the most** (full-page distance transform). There is no tiling or
  early-out yet.
* Not tested on a real S Pen tablet. All fill checks were headless Chromium with mouse input.


| Aspect | Choice in this variant |
|---|---|
| Rendering | Two stacked Canvas 2D layers: **static** (committed objects, redrawn only on document change, with an append-only fast path) and **live** (in-progress stroke + predicted tail, shape preview, selection, lasso, remote live strokes, remote cursors) using `getContext('2d', { desynchronized: true })` where supported. HiDPI-aware. A DOM `<textarea>` overlay is used only while editing text. |
| Sync | **Yjs** CRDT, custom provider + server; framing documented in [PROTOCOL.md](PROTOCOL.md). Presence via y-protocols awareness, live strokes via an ephemeral relay channel. |
| Undo | Per-client `Y.UndoManager` that tracks only this client's transaction origin, so undo never reverts other users' work. |
| Palm rejection | **Sticky** pen mode (first pen event of any kind, including hover, switches to pen mode; touch then ignored) + `input-mode` override. |
| Latency work | `getCoalescedEvents()` (all points), `getPredictedEvents()` (drawn as a tail on the live layer, never committed), rAF-batched rendering, `pointerrawupdate` when available, desynchronized live context. Input-to-paint and frame stats are shown in the debug panel. |

## Run

```bash
npm install
npm run build     # type-checks (tsc) and bundles with esbuild into dist/
npm start         # http + ws on 0.0.0.0:8204, prints LAN URLs
npm test          # node:test — model, input policy, server/protocol, 2-client convergence, fill (14 tests)
```

Open `http://<LAN-IP>:8204/?room=anything` on the tablet and the PC (the startup log and the
page header both show the LAN link). Add `&debug` to open the debug panel straight away.

Environment variables: `PORT` (8204), `HOST` (0.0.0.0), `STORAGE=memory` (default: files in
`./data/`), `DATA_DIR`, `HTTPS=1` / `HTTPS_PORT` (9204) / `HTTPS_KEY` / `HTTPS_CERT`.

### Optional HTTPS, recommended for evaluating pen latency on the tablet

Chrome (and Firefox) only expose `getCoalescedEvents()` and `pointerrawupdate` in **secure
contexts**. This was verified in headless Chromium: over `http://192.168.2.25:…` coalesced events
are unavailable; over https they are available. Plain http still works for everything the spec
requires, but you get one point per frame instead of the full 120–240 Hz pen stream.

```bash
npm run start:https   # http on 8204 AND https/wss on 9204 (same rooms)
```

On the first run this generates a self-signed certificate with `openssl` into `data/tls/`,
covering localhost and the current LAN IPs. Open `https://<LAN-IP>:9204/?room=x` on the tablet
and accept the certificate warning once. Clients on http and https can share a room.

## Using the component

```html
<script type="module" src="/ink-canvas.js"></script>
<ink-canvas width="1600" height="1000" toolbar input-mode="auto"></ink-canvas>
<script type="module">
  import { WebSocketTransport } from '/ink-canvas.js';
  const ink = document.querySelector('ink-canvas');
  await ink.connect(new WebSocketTransport('ws://host:8204/ws'), { room: 'my-room', user: { name: 'Ana' } });
</script>
```

The shared API from SPEC §6 is implemented as specified (`tool`, `color`, `strokeWidth`,
`readonly`, `inputMode`, `penDetected`, `undo/redo/clear/canUndo/canRedo/deleteSelection`,
`toJSON/loadJSON/exportSVG/exportPNG`, `connect/disconnect`, and the events `ink-change`,
`ink-tool-change`, `ink-pen-detected`, `ink-history-change`, `ink-connection`, `ink-peers`).

Things this variant adds:

* attributes `tool`, `color`, `stroke-width`, `background`; property `fontSize`
* events `ink-selection-change` `{ids}`, `ink-error` `{code,message,fatal}`, and `ink-pointer`
  (per pointer event, only while `pointerDebug = true`)
* `connect()` also accepts a ws URL string; it resolves after the first full sync and rejects on a fatal protocol error
* `getStats()`, `resetStats()`, `resetPenDetection()`, `predict`, `coalesce`, `lowLatency`, `rawUpdate`
  (latency experiments), `connectionStatus`, `peerList`, `selectedIds`, `objectCount`, `userInfo`, `transport`
* keyboard: Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl+Y, Delete/Backspace, Esc, Ctrl+A (select tool),
  tool keys P E L R O T V; Shift constrains shapes (square, circle, 45° lines) and adds to the selection
* CSS parts: `wrap`, `toolbar`, `page`, `live`

## Demo page

* Room comes from `?room=` (default `demo`). The header shows the plain share URL (it swaps
  `localhost` for the LAN IP), connection status (offline / connecting with retry countdown / syncing / live) and peer avatars plus a count.
* Built-in toolbar: 7 tools, 8 colours plus a custom colour, 4 widths, undo/redo, delete selection,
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

## Design notes

* **Rendering.** Only the static layer holds committed ink. When the change is "new objects on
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

## Testing done

* `npm test`: 35 tests, all passing (C's 21 plus 14 fill tests in `test/fill.test.ts`). They cover:
  * the model: round-trip, validation, undo grouping, undo of a clear, per-user undo, field-wise merge, change events
  * geometry and SVG export
  * the palm-rejection policy
  * a real server with headless Yjs clients: concurrent edits converge, including a delete/update race and conflicting field edits; per-user undo over the network; offline edits on both sides merged after reconnect; server-initiated drop and automatic reconnect; awareness and ephemeral relay; persistence across a server restart with FileStorage; room isolation and reload; malformed and garbage frames; a raw client that follows PROTOCOL.md by hand
* Not part of `npm test`: a Playwright smoke test that was run against the built demo in
  headless Chromium, WebKit and Firefox. It checked:
  * drawing, shapes, text placement, re-editing text with a double-click, moving and deleting a selection, lasso, undo/redo
  * sync and per-user undo between two pages
  * synthetic touch → pen palm-rejection sequences, the S Pen button, `input-mode`
  * readonly mode, PNG/SVG/JSON export, the debug panel, the headless tab
  * remote live strokes mid-gesture, and the "simulate offline" round trip

  There were no console errors in any of the three engines.

## Known limitations / untested on real hardware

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
                 fill.ts (fill engine), fill-actions.ts (recolor/shape/new), fill-preset.ts
src/worker/      fill-worker.ts (Web Worker entry → dist/public/ink-fill-worker.js)
src/component/   <ink-canvas> element, toolbar, styles
src/server/      server.ts (http+ws), storage.ts (RoomStorage, FileStorage, MemoryStorage), main.ts (CLI)
src/index.ts     library entry (registers <ink-canvas>)
demo/            index.html, demo.css, demo.ts
test/            node:test suites (tsx)
build.mjs        esbuild bundling → dist/public/{ink-canvas.js,demo.js,…}, dist/server.js
```
