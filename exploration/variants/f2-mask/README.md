# Ink Canvas — Variant F2: C + raster-mask paint bucket

A copy of variant C (layered canvas + Yjs + low-latency input) with a **paint-bucket (fill) tool**
whose fills are stored as **compressed 1-bit raster masks** (FILL-SPEC.md §4 "F2"). Everything
about C below still applies; the fill is described first. Ports **8202** (http) / **9202** (https).

## Paint bucket (F2 — raster mask)

**Use:** pick the bucket in the toolbar (or press `F`/`G`), then tap. Any accepted input
(pen, mouse, finger per the palm rules) works; a tap is a down/up that moves less than 10 CSS px.
API: `tool = 'fill'`, `fillAt(x, y)` (logical units, current `color`), `fillResolution`
(property / `fill-resolution` attribute, 0.25–4 px per unit, default 1), `lastFill`, and the
event `ink-fill` `{ outcome, ms, rasterMs, floodMs, dilateMs, encodeMs, res, mw, mh, pixels, rleBytes, bytes, touchesEdge, id }`.

What a tap does (in this order):
1. On ink (a stroke/line/shape outline under the point): nothing, popup "Tap inside an area".
2. On an existing fill (topmost fill object or filled rect/ellipse under the point): **recolor** it.
3. Inside an unfilled rect/ellipse whose interior contains no other ink (strokes, shapes or text;
   the smallest such shape wins): set the shape's **`fill`** property, so the fill moves with it.
4. Otherwise: compute the region and create a **fill object**. If it touched the page edge the
   demo shows "Filled background".

Every fill / recolor / shape fill is one undo step (per user) and syncs like any other object.

### Algorithm (`src/core/fill.ts`, DOM-free, runs in Node)

1. **Rasterize the boundary ink** into a page-sized `Uint8Array` at `res` px per logical unit
   (default **1 px/unit → 1600×1000** for the default page). Strokes are flattened from the same
   midpoint-quadratic curve the renderer draws, then every segment is stamped as a capsule
   (exact per-row spans) of radius `max(width/2 · res, 0.6 px)`. Lines, rect and ellipse outlines
   use their real width. **Text is not a boundary** (fills run under text, which still draws on
   top); existing fills are not boundaries either.
2. **Scanline flood fill**, 4-connected, from the tap pixel (if the tap lands on an
   anti-aliased fringe pixel, the nearest free pixel within 2 px is used). The 0.6 px minimum
   radius makes even width-1 lines watertight for a 4-connected fill.
3. **No-halo dilation:** the region grows into *ink pixels only* (8-connected) by up to
   **2 px**, and at most about the stroke's half-width (each ink pixel stores 1 or 2 as its allowed
   depth), so the fill tucks under the line without poking out of the far side of thin lines.
   Free pixels are never added, so neighbouring regions don't bleed into each other.
4. **Store** the dilated region cropped to its bounding box as a 1-bit mask: per-row run lengths
   (LEB128 varints) compressed with raw DEFLATE (`fflate`, level 9), as a **binary Yjs value**
   (`Uint8Array`). JSON export carries it as base64.
5. **Render** as a tinted image: the mask is decoded once (cached per byte array) into an alpha
   canvas; a tinted copy is made with `source-in` and re-tinted on recolor. It is drawn with
   bilinear smoothing at `(x, y, mw/res, mh/res)`, so edges are soft when upscaled — but those
   edges lie under the ink.

**Moving a fill** only changes its `x, y` (the mask bytes are untouched and need not be
re-encoded or re-sent); it is drawn at the new offset, so it is not snapped to the pixel grid.

**Z-order:** a *fill layer* (fill objects and the interiors of filled rects/ellipses, by `z`) is
painted beneath all ink. Newer fills are on top. Moving an old fill does not raise it.

**Rendering cost:** the static layer keeps a cached **fill-layer canvas** (background + all
fills). Ink edits blit it and redraw only the ink. A new fill on top of the others is painted
onto the cache (one `drawImage`); recolor/delete/move/undo of a fill re-renders the cache.

**Selection / eraser:** the select tool's tap order is ink outline → fills → shape/text areas,
so tapping a fill where there's no ink selects it; lasso picks a fill only when its whole
bounding box is inside. Selected fills move and delete like anything else. The eraser deletes
fills only when the gesture **starts on a fill and not on ink** (then fills along the drag are
erased too; for a filled shape it removes the shape's `fill`). Erasing strokes never removes the
fills under them, and fills are static: moving/erasing the outline doesn't change them.

**Exports:** PNG draws the fill layer then the ink. SVG emits each fill as a grayscale PNG
(data URI) inside a `<mask>` applied to a `<rect fill="color">`, placed before all ink, and filled
shapes as plain filled `<rect>`/`<ellipse>` elements.

### Gap behaviour (expected for F2)

There is **no gap closing**: any opening of about one mask pixel (≈1 unit at the default
resolution) or more leaks. The preset's nearly-closed loop with a 4-unit gap therefore fills the
**whole open background including the loop's inside** ("Filled background"). Ends whose round caps
touch or overlap are sealed.

### Measured (headless Chromium on a desktop Linux PC, default res 1, preset drawing)

| Tap | outcome | time | mask (px) | RLE → stored bytes |
|---|---|---|---|---|
| 1 closed loop | filled | 11–12 ms (first fill, JIT cold) | 263×261 | 985 → **657** |
| 2 gap loop (leaks) | background | 19–26 ms | 1600×1000 | 8 992 → **3 483** |
| 3 ring band | filled | 4.7 ms | 280×280 | 1 260 → **734** |
| 3 ring centre / 5 rect / 5 ellipse | shape fill | 0.2–1 ms | – | 0 (just a `fill` field) |
| 4 grid cells (×9) | filled | 2–3.5 ms | ~107×97 | ~200–280 → **12–19** |
| 6 thin (w=1) / thick (w=20) loop | filled | 2–3 ms | ~234×232 | ~870 → **~600** |

Breakdown for the background fill: rasterize ~2 ms, flood ~4.5 ms, dilate ~9 ms, encode ~10 ms.
With Chrome DevTools CPU throttling ×4 / ×6 (a rough stand-in for a mid-range tablet): closed
loop 12 / 15 ms, background 50 / 78 ms, grid cell 8 / 13 ms. Tap → fill on screen (incl. two
animation frames): ~20–55 ms unthrottled; ×4: ~40–160 ms; ×6: ~50–230 ms (the slow end is the
full-page background). In a 1 050-stroke document fills took median 6 ms, max 12 ms; a background
fill there was 22 ms and 13.2 KB stored. At res 2 the background takes ~50 ms in Node (9.3 KB).
If a fill takes > 80 ms, the next one first shows a "Filling…" pill and yields a frame.

Static-layer redraw (JS time, headless/software raster, 1 050 strokes, DPR 2): no fills 0.4 ms;
with 50 small fills 0.45 ms (cache blit) and 4.5 ms when the fill cache is re-rendered;
with **50 full-page fills** 0.5 ms for ink edits and 1 ms for a new top fill, but **~335 ms**
whenever the fill layer must be re-rendered (recolor/delete/undo of a non-top fill). That last case is
the worst case of this design (software rasterization in headless Chrome; GPU canvases should be
far faster, but it is unmeasured on the tablet). Memory: each fill keeps two canvases of its mask
size (≈ 4 bytes/px each; a full-page fill ≈ 12.8 MB at res 1).

Not measured: a real Samsung tablet. The numbers above are desktop headless Chromium.

### Limitations / trade-offs

* Masks are pixel-faithful at 1 px/unit: edges are soft/stair-stepped when exported large (PNG ×4,
  SVG zoomed); at boundaries this is hidden under the ink, but at page edges or where the
  boundary ink was later moved/erased the soft edge shows.
* Text is not a boundary.
* Small gaps leak (no gap closing).
* A fill is always computed against the whole page (no incremental raster cache).
* The fill runs on the main thread (no worker); background fills on a slow device may block
  input for ~100–250 ms.
* Width-1 lines: the fill may show a faint tint up to ~0.5 unit past the far side of the line.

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
npm start         # http + ws on 0.0.0.0:8202, prints LAN URLs
npm test          # node:test — model, input policy, server/protocol, 2-client convergence
```

Open `http://<LAN-IP>:8202/?room=anything` on the tablet and the PC (the startup log and the
page header both show the LAN link). Add `&debug` to open the debug panel straight away.

Environment variables: `PORT` (8202), `HOST` (0.0.0.0), `STORAGE=memory` (default: files in
`./data/`), `DATA_DIR`, `HTTPS=1` / `HTTPS_PORT` (9202) / `HTTPS_KEY` / `HTTPS_CERT`.

### Optional HTTPS, recommended for evaluating pen latency on the tablet

Chrome (and Firefox) only expose `getCoalescedEvents()` and `pointerrawupdate` in **secure
contexts**. This was verified in headless Chromium: over `http://192.168.2.25:…` coalesced events
are unavailable; over https they are available. Plain http still works for everything the spec
requires, but you get one point per frame instead of the full 120–240 Hz pen stream.

```bash
npm run start:https   # http on 8202 AND https/wss on 9202 (same rooms)
```

On the first run this generates a self-signed certificate with `openssl` into `data/tls/`,
covering localhost and the current LAN IPs. Open `https://<LAN-IP>:9202/?room=x` on the tablet
and accept the certificate warning once. Clients on http and https can share a room.

## Using the component

```html
<script type="module" src="/ink-canvas.js"></script>
<ink-canvas width="1600" height="1000" toolbar input-mode="auto"></ink-canvas>
<script type="module">
  import { WebSocketTransport } from '/ink-canvas.js';
  const ink = document.querySelector('ink-canvas');
  await ink.connect(new WebSocketTransport('ws://host:8202/ws'), { room: 'my-room', user: { name: 'Ana' } });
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

F2 additions: **Load fill test** (loads the FILL-SPEC preset into the room via `loadJSON`, one
undo step, and selects the bucket), toasts for fill outcomes, a **Fill** section in the debug panel
(last outcome, total time and raster/flood/dilate/encode breakdown, mask resolution with a
selector, mask size, RLE → stored bytes, whether the page edge was touched, number of fills) and a
Fill button on the headless tab. The browser checks were run with Playwright (not part of the
project): every preset region, no-halo pixel scans at DPR 1/2 and in PNG ×1/×4 and SVG ×4
exports, recolor, undo/redo, two-page sync, select/move, eraser rules, SVG/PNG content.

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

* `npm test`: 33 tests, all passing (C's 21 + 12 fill tests in `test/fill.test.ts`: mask codec,
  closed square, nested rings, open area with holes, stroke grid, gap case, recolor of a fill
  and of shapes, undo/redo, static/move/select/lasso, JSON + SVG export, the preset, and two
  clients through the real server converging with a binary mask). C's tests cover:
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
                 fill.ts (rasterize / flood / dilate / tap decision), mask.ts (RLE, deflate, base64, PNG)
demo/fill-preset.ts  the "Load fill test" drawing (also used by the tests)
src/component/   <ink-canvas> element, toolbar, styles
src/server/      server.ts (http+ws), storage.ts (RoomStorage, FileStorage, MemoryStorage), main.ts (CLI)
src/index.ts     library entry (registers <ink-canvas>)
demo/            index.html, demo.css, demo.ts
test/            node:test suites (tsx)
build.mjs        esbuild bundling → dist/public/{ink-canvas.js,demo.js,…}, dist/server.js
```
