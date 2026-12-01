# Ink Canvas — Variant C: layered canvas + Yjs + low-latency input

`<ink-canvas>` Web Component (TypeScript, no framework), a Yjs CRDT sync layer with its own small
WebSocket protocol, a Node reference server, and a demo page. Port **8103**.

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
npm start         # http + ws on 0.0.0.0:8103, prints LAN URLs
npm test          # node:test — model, input policy, server/protocol, 2-client convergence
```

Open `http://<LAN-IP>:8103/?room=anything` on the tablet and the PC (the startup log and the
page header both show the LAN link). Add `&debug` to open the debug panel straight away.

Environment variables: `PORT` (8103), `HOST` (0.0.0.0), `STORAGE=memory` (default: files in
`./data/`), `DATA_DIR`, `HTTPS=1` / `HTTPS_PORT` (9103) / `HTTPS_KEY` / `HTTPS_CERT`.

### Optional HTTPS, recommended for evaluating pen latency on the tablet

Chrome (and Firefox) only expose `getCoalescedEvents()` and `pointerrawupdate` in **secure
contexts**. This was verified in headless Chromium: over `http://192.168.2.25:…` coalesced events
are unavailable; over https they are available. Plain http still works for everything the spec
requires, but you get one point per frame instead of the full 120–240 Hz pen stream.

```bash
npm run start:https   # http on 8103 AND https/wss on 9103 (same rooms)
```

On the first run this generates a self-signed certificate with `openssl` into `data/tls/`,
covering localhost and the current LAN IPs. Open `https://<LAN-IP>:9103/?room=x` on the tablet
and accept the certificate warning once. Clients on http and https can share a room.

## Using the component

```html
<script type="module" src="/ink-canvas.js"></script>
<ink-canvas width="1600" height="1000" toolbar input-mode="auto"></ink-canvas>
<script type="module">
  import { WebSocketTransport } from '/ink-canvas.js';
  const ink = document.querySelector('ink-canvas');
  await ink.connect(new WebSocketTransport('ws://host:8103/ws'), { room: 'my-room', user: { name: 'Ana' } });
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

* `npm test`: 21 tests, all passing. They cover:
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
src/core/        DOM-free: types, model (Yjs), protocol framing, provider, transport, geometry, render, input policy
src/component/   <ink-canvas> element, toolbar, styles
src/server/      server.ts (http+ws), storage.ts (RoomStorage, FileStorage, MemoryStorage), main.ts (CLI)
src/index.ts     library entry (registers <ink-canvas>)
demo/            index.html, demo.css, demo.ts
test/            node:test suites (tsx)
build.mjs        esbuild bundling → dist/public/{ink-canvas.js,demo.js,…}, dist/server.js
```
