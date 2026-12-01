# Ink Canvas — Variant F1: C + paint bucket (raster → vector trace)

This is a copy of variant C (layered canvas + Yjs + low-latency input) with a **paint-bucket
fill tool** added, following `FILL-SPEC.md` §4 "F1": the ink is rasterized, flood-filled and
traced back into a vector region. C's input pipeline, rendering layers and sync are unchanged.
The [Paint bucket](#paint-bucket-f1-raster--vector-trace) section describes the fill.

`<ink-canvas>` Web Component (TypeScript, no framework), a Yjs CRDT sync layer with its own small
WebSocket protocol, a Node reference server, and a demo page. Ports **8201** (http) and
**9201** (https).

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
npm start         # http + ws on 0.0.0.0:8201, prints LAN URLs
npm test          # node:test — model, input policy, server/protocol, 2-client convergence, fill
```

Open `http://<LAN-IP>:8201/?room=anything` on the tablet and the PC (the startup log and the
page header both show the LAN link). Add `&debug` to open the debug panel straight away.

Environment variables: `PORT` (8201), `HOST` (0.0.0.0), `STORAGE=memory` (default: files in
`./data/`), `DATA_DIR`, `HTTPS=1` / `HTTPS_PORT` (9201) / `HTTPS_KEY` / `HTTPS_CERT`.

> **Port 8201 was taken on the dev machine.** When this variant was built, a system nginx site
> (`/etc/nginx/sites-available/hls`, `listen 8201`) was already listening on 8201, so a plain
> `npm start` exits with `EADDRINUSE`. Either free the port, or run with another one:
> `PORT=8211 npm start` / `PORT=8211 npm run start:https` (https stays on 9201).

### Optional HTTPS, recommended for evaluating pen latency on the tablet

Chrome (and Firefox) only expose `getCoalescedEvents()` and `pointerrawupdate` in **secure
contexts**. This was verified in headless Chromium: over `http://192.168.2.25:…` coalesced events
are unavailable; over https they are available. Plain http still works for everything the spec
requires, but you get one point per frame instead of the full 120–240 Hz pen stream.

```bash
npm run start:https   # http on 8201 AND https/wss on 9201 (same rooms)
```

On the first run this generates a self-signed certificate with `openssl` into `data/tls/`,
covering localhost and the current LAN IPs. Open `https://<LAN-IP>:9201/?room=x` on the tablet
and accept the certificate warning once. Clients on http and https can share a room.

## Using the component

```html
<script type="module" src="/ink-canvas.js"></script>
<ink-canvas width="1600" height="1000" toolbar input-mode="auto"></ink-canvas>
<script type="module">
  import { WebSocketTransport } from '/ink-canvas.js';
  const ink = document.querySelector('ink-canvas');
  await ink.connect(new WebSocketTransport('ws://host:8201/ws'), { room: 'my-room', user: { name: 'Ana' } });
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
  tool keys P E L R O T V F; Shift constrains shapes (square, circle, 45° lines) and adds to the selection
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
  clear (tap twice to confirm; also undoable).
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
* **Z-order:** every static redraw (and PNG/SVG export) runs two passes. Fill objects and shape
  interiors go first, ordered by z, so newer fills sit on top. Then all ink. A new stroke drawn
  over fills still uses C's incremental append path. Only fills themselves trigger a full redraw.
* **Fills are static:** moving or erasing their outline doesn't change them.
* **Editing:**
  * Select: a tap on a fill (where there's no ink) selects it. A lasso picks fills whose bounds
    are fully inside it. Fills can be moved and deleted.
  * Eraser: it deletes the topmost fill, or clears a shape's fill, **only when the gesture starts
    on a fill and not on ink**. Erasing strokes never deletes fills.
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

* `npm test`: 35 tests, all passing: C's 21, plus 14 fill tests in `test/fill.test.ts`. The fill
  tests cover:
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
* Not part of `npm test`: a Playwright smoke test that was run against the built demo in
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
                 fill (engine), fill-tool (bucket logic), fill-worker (Worker entry), fill-preset (demo preset)
src/component/   <ink-canvas> element, toolbar, styles
src/server/      server.ts (http+ws), storage.ts (RoomStorage, FileStorage, MemoryStorage), main.ts (CLI)
src/index.ts     library entry (registers <ink-canvas>)
demo/            index.html, demo.css, demo.ts
test/            node:test suites (tsx)
build.mjs        esbuild bundling → dist/public/{ink-canvas.js,ink-fill-worker.js,demo.js,…}, dist/server.js
```
