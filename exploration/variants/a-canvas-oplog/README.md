# Ink Canvas — Variant A: Canvas 2D + server-ordered op log

`<ink-canvas>` Web Component (TypeScript, no framework) with a Node/WebSocket reference
server and a demo page. Variant matrix position: **Canvas 2D** rendering, **server-ordered
operation log** sync, **sticky** pen mode, **lean** scope.

## Run

```bash
npm install
npm run build     # type-check (tsc) + esbuild bundles into dist/
npm start         # http + ws on 0.0.0.0:8101, prints LAN URLs
npm test          # node:test — model, input policy, server/protocol, 2-client convergence, undo, reconnect, persistence
```

Open the printed LAN URL (e.g. `http://192.168.2.25:8101/?room=demo`) on the tablet and
the PC. The header shows the share URL for the current room, connection status and peers.

Env vars: `PORT` (default 8101), `INK_STORAGE=memory` (default: files in `./data/`),
`INK_DATA_DIR`.

## Demo page

* Room from `?room=` (default `demo`), plain share URL in the header, status + peer names.
* Tab **Built-in toolbar**: `<ink-canvas toolbar>`.
* Tab **Headless API example**: `<ink-canvas>` without toolbar driven by custom buttons
  (`tool`, `color`, `strokeWidth`, `undo()`, `redo()`, `deleteSelection()`, `clear()`).
  Only the visible tab's canvas is connected.
* Export JSON / SVG / PNG (download), Import JSON, Read-only toggle, input-mode selector.
* **Debug panel**: last pointer events with `pointerType#id`, `pressure`, `width×height`,
  `buttons`, `isPrimary`, and accepted/rejected + reason (consecutive moves collapsed
  as `move ×N`). Header shows "Pen mode: ON" once the sticky pen mode engaged.

## Using the component

```html
<script type="module" src="/ink-canvas.js"></script>
<ink-canvas width="1600" height="1000" toolbar input-mode="auto" style="height:600px"></ink-canvas>
<script type="module">
  import { WebSocketTransport } from '/ink-canvas.js';
  const ink = document.querySelector('ink-canvas');
  await ink.connect(new WebSocketTransport('ws://host:8101/'), { room: 'abc', user: { name: 'Dan' } });
</script>
```

API per SPEC §6 (`tool`, `color`, `strokeWidth`, `readonly`, `inputMode`, `penDetected`,
`undo/redo/clear/canUndo/canRedo/deleteSelection`, `toJSON/loadJSON/exportSVG/exportPNG`,
`connect/disconnect`) and events `ink-change`, `ink-tool-change`, `ink-pen-detected`,
`ink-history-change`, `ink-connection` (`offline|connecting|connected|disconnected`),
`ink-peers`. Extra: `ink-pointer` (debug info per pointer event), `clientId`,
`connectionStatus`, `peers`. The element defaults to `height: 480px`; give it a size
from the outside. `InkTransport` (in `src/client/transport.ts`) is a small message-level
interface, so a host can plug in another transport speaking `PROTOCOL.md`.

## Design choices

* **One op shape** `{put?: objects[], del?: ids[]}` writing *whole* object values.
  Every action (draw, move, erase, edit text, clear, import, undo) is one of these. This makes
  the optimistic overlay trivial (latest pending write per id) and inverse ops exact.
* **Server-ordered log**: server assigns `seq`, broadcasts to everyone incl. the author
  (= ack). Clients keep `confirmed` + pending ops; convergence is guaranteed because all
  confirmed states apply the same ops in the same order. Concurrent writes to one object
  are last-writer-wins in server order.
* **Exactly-once on reconnect**: per-client increasing `opId`; server stores the last
  applied `opId` per client, `welcome.acked` tells the client what to drop before resending.
* **Resync = full snapshot** on every (re)join. No log compaction logic needed; the
  server keeps only the current document + `seq`.
* **Clear** deletes the ids the clearing user sees (so a peer's concurrent stroke
  survives, and undo restores exactly what was cleared).
* **Per-user undo** stores "before" values of the ids an action touched; undo sends them
  as a normal op. Eraser drags are grouped into one undo step. No-op undo entries are skipped.
* **z-order** is a number assigned at creation (`max z + 1`), ties broken by id, so
  undoing a delete puts the object back at its original depth.
* **Rendering**: two stacked canvases — a *base* layer redrawn only when the document
  changes (cached `Path2D` per immutable stroke object), and an *overlay* layer for the
  in-progress gesture, remote live strokes, selection boxes, lasso and eraser cursor.
  Backing store = CSS size × `devicePixelRatio` (capped at 16 M pixels for iOS), redrawn
  when DPR changes. Strokes are smoothed with quadratic curves through midpoints; input
  points closer than 0.6 units are dropped; `getCoalescedEvents()` used when available.
* **Live strokes**: `live` messages every ≤ 50 ms with only new points (not persisted).
* **Palm rejection — sticky pen mode** (`src/client/input.ts`): any pen pointer event
  (including S Pen / Pencil *hover* `pointerover`/`pointermove`) sets `penDetected`
  for the lifetime of the element; from then on touch is ignored in `input-mode=auto`.
  If a palm was already drawing when the pen appears, that touch stroke is discarded
  (not committed). Only one pointer draws at a time; extra touches are rejected. Pen
  `buttons`/`button` values are not checked, so drawing with the S Pen button held works.
  Non-left mouse buttons are ignored. `pointercancel` discards touch strokes but keeps
  pen/mouse strokes. `input-mode=any` lets touch always draw, `pen-only` never.
* **Browser default suppression**: `touch-action: none` on the drawing surface,
  `user-select`/`-webkit-user-select: none`, `-webkit-touch-callout: none`,
  `preventDefault` on `pointerdown`, non-passive `touchstart`/`touchmove` (blocks iOS
  scrolling, loupe/magnifier, double-tap zoom and Scribble), `gesturestart/change`
  (Safari pinch), `contextmenu` (Android long-press / S Pen button), `selectstart`, `dragstart`.
* **Text**: tap places a `<textarea>` overlay; Enter commits, Shift+Enter newline,
  Escape cancels, blur commits. Font size = `max(16, strokeWidth × 6)`. Tap an existing
  text with the Text tool, or tap an already-selected text with Select, to edit it.
* **Select**: tap object (topmost hit) or lasso (objects whose bbox centre is inside the
  lasso); drag to move (one op on release); Delete/Backspace or toolbar button deletes.
* **Server**: `ws` + `node:http`, also serves the demo from `dist/public`. Per-message
  validation, 8 MiB frame cap, per-connection ordered processing, heartbeat, atomic file
  writes, rooms unloaded from memory when empty.

## Layout

```
src/shared/model.ts      document types, op apply, validation, geometry helpers
src/shared/protocol.ts   message types
src/client/store.ts      InkStore (doc + op-log sync client) and History (per-user undo) — DOM-free
src/client/transport.ts  InkTransport interface + WebSocketTransport (backoff, heartbeat)
src/client/input.ts      InputPolicy (sticky pen mode) — DOM-free
src/client/render.ts     canvas drawing, SVG export, bbox, hit-testing
src/client/ink-canvas.ts the Web Component
src/client/index.ts      entry: registers <ink-canvas>, re-exports API
src/server/              server.ts (http+ws), storage.ts (File/Memory), main.ts (CLI)
demo/                    index.html + demo.ts
test/                    model.test.ts, sync.test.ts (real server + real WebSocket clients)
```

## Known limitations

* Move/selection drags are not streamed live (peers see the move on release); only
  strokes and shapes have live previews. No remote cursors.
* Concurrent edits of the *same* object are last-writer-wins; undo can overwrite a
  peer's later edit of an object you also edited.
* Every reconnect transfers a full snapshot; very large rooms (MBs) reconnect slower.
  `loadJSON` refuses documents over ~7 MB of JSON while connected (server frame cap is
  8 MiB); a single op that still exceeded the cap would make the client retry forever.
* Undo history is per page load (`clientId` is per element instance); reloading the
  page starts a fresh history.
* Sticky pen mode lasts for the element's lifetime; there is no automatic way back to
  finger drawing except `input-mode="any"` (or reloading).
* Text box sizing during editing is approximate (monospace-ish estimate); text
  measurement in SVG export may differ slightly by font.
* No auth, no rate limiting (open-access per spec). Room ids `[A-Za-z0-9_-]{1,64}`.
* No spatial index; hit-testing is linear (fine for a few thousand objects).

## Tested vs. untested

* Automated: `npm test` (15 tests) — model/validation, input policy, two real WebSocket
  clients converging under concurrent edits, per-user undo incl. clear, reconnect after
  server restart with offline edits on both sides, duplicate-op dedupe, malformed
  input/oversized frames, live relay, file persistence across restarts.
* Manually smoke-tested headless (Playwright, during development): Chromium with
  mouse, CDP touch and CDP `pointerType: "pen"` events (touch draws before pen, is
  ignored after; pen detection), shapes, text, lasso + move, delete, undo, eraser, two-page
  sync, exports; WebKit (desktop engine, iPad viewport emulation) for touch tap + text input.
* **Not tested on real hardware**: Samsung S Pen (hover detection, palm `pointercancel`
  behaviour, side button), Apple Pencil / iPadOS Safari (Scribble suppression, loupe
  suppression, keyboard appearing for the text box, canvas memory limits), Firefox,
  Edge, desktop Safari. The iOS handling above is based on documented WebKit behaviour.
