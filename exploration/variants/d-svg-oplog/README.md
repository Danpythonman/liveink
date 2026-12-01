# Variant D: `<ink-canvas>` with SVG rendering, a server-ordered op log and heuristic palm rejection

This is a lean variant. It follows the shared `SPEC.md` using:

- **SVG / DOM rendering**: one SVG element per object.
- **Sync through a server-ordered operation log**: a custom JSON protocol, documented
  in [PROTOCOL.md](PROTOCOL.md).
- **Heuristic palm rejection**: pen mode, plus filters on contact size, multi-touch and
  pen hover.

## Run

```sh
npm install
npm run build      # tsc (server + tests), tsc --noEmit (client), esbuild bundles -> public/build/
npm start          # http://0.0.0.0:8104, prints the LAN URLs
npm test           # node:test: document model, palm filter, server + headless clients
npm run typecheck
```

Open `http://<LAN-IP>:8104/?room=demo` on the tablet and on the PC. The header shows the
room's share URL, the connection status and the peers.

Environment variables:

- `PORT` (default 8104)
- `HOST` (default 0.0.0.0)
- `STORAGE=memory` (keeps nothing on disk; the default is `data/<room>.json`)
- `DATA_DIR`

## Layout

```
src/core/      DOM-free, shared by browser, server and tests
  types.ts       document + protocol types
  doc.ts         Doc model, apply/invert ops, validation
  sync.ts        SyncEngine: optimistic apply, pending queue, resync, per-user undo
  transport.ts   InkTransport interface + WebSocketTransport (reconnect/backoff/heartbeat)
  palm.ts        PalmFilter: the heuristic input filter (unit-tested)
  geom.ts        hit-testing, lasso, bounding boxes
  svg.ts         object -> SVG node (used for both live rendering and export)
src/client/    the <ink-canvas> custom element (index.ts = public entry)
src/server/    reference server: server.ts (HTTP static + /ws), room.ts, storage.ts, main.ts
src/demo/      demo page logic;  public/index.html = demo page
test/          doc, palm and sync tests
```

`public/build/ink-canvas.js` is the standalone ES module of the component. It defines
`<ink-canvas>` and exports `WebSocketTransport`.

## Using the component

```html
<ink-canvas toolbar width="1600" height="1000" input-mode="auto"></ink-canvas>
<script type="module">
  import { WebSocketTransport } from './build/ink-canvas.js';
  const ink = document.querySelector('ink-canvas');
  ink.connect(new WebSocketTransport(`ws://${location.host}/ws`), { room: 'demo', user: { name: 'Ann' } });
</script>
```

The API matches SPEC §6: `tool`, `color`, `strokeWidth`, `readonly`, `inputMode`,
`penDetected`, `undo/redo/clear/canUndo/canRedo/deleteSelection`,
`toJSON/loadJSON/exportSVG/exportPNG`, `connect/disconnect`, and the events
`ink-change`, `ink-tool-change`, `ink-pen-detected`, `ink-history-change`,
`ink-connection`, `ink-peers`.

Variant-specific extras:

- `palmConfig`: get it, or assign a partial object to change it.
- `resetPenDetection()`.
- `connectionStatus` and `peers` getters.
- `exportSVG({background})`.
- The `ink-pointer` event: one per pointer decision. The demo's debug panel is built on it.

Without `connect()` the component works standalone.

## Design choices

**Rendering (SVG).** Each document object is one SVG element inside a `viewBox` of the
logical page size, so drawings are resolution-independent and sharp at any
devicePixelRatio. Rendering diffs by object identity: objects are immutable, so an
element is only recreated when its object changed. Other choices:

- The stroke in progress lives in a separate layer and is updated at most once per
  animation frame.
- Strokes are drawn at constant width as quadratic curves through segment midpoints.
  This is the smoothing; it adds no input lag.
- `getCoalescedEvents()` is used where the browser supports it.
- SVG export uses the same object-to-SVG function as the screen. PNG export rasterizes
  that SVG through an `<img>` into a canvas.
- The eraser and tap-select hit-test geometrically. A circle of about 10 screen px is
  checked against the stroke outline, with a bounding-box prefilter and a per-object
  cache. Text bounding boxes come from SVG's `getBBox()`, so they reflect real font
  metrics.
- A lasso selects objects with at least half of their outline inside it.
- Moving a selection uses an SVG `transform` while dragging, then sends one `move` op.

**Sync (op log).** See PROTOCOL.md. The server is the single source of order. Clients
keep `confirmed` (server ops in order) and `visible` (`confirmed` plus pending local
ops). Every op is deterministic and tolerant of missing targets, so convergence follows
from the total order alone; there is no operational transform. In-progress strokes go
out as throttled `live` deltas, are relayed and never stored. Presence is the room's
member list.

**Per-user undo.** Each local op is stored with its inverse. Undo sends the inverse as
a new op, so it only reverts this user's actions. The inverse is recomputed against the
canonical pre-state when the server orders the op (see PROTOCOL §2).

**Offline and reconnect.** The transport reconnects with jittered exponential backoff.
Pending ops survive, the server de-duplicates by `(clientId, cseq)`, and a resync is
incremental when possible and a snapshot otherwise. The demo's "Go offline" button
calls `disconnect()`; local edits keep working and are sent when you go online again.

**Input and palm rejection (heuristic).** `src/core/palm.ts` handles pointerdown in
this order:

1. **Mouse**: only the primary button draws. **Pen**: always accepted, whatever
   `buttons` says, so drawing works with the S Pen button held. Any pen event, hover
   included, sets `penDetected`.
2. **Touch** with `input-mode=pen-only` is rejected.
3. **`input-mode=auto`** checks, in order:
   - a pen is currently down → rejected;
   - a pen was seen within `hoverBlockMs` (500) → rejected as "pen near". This covers
     hover and proximity, so a palm landing just before or after the pen touches is
     blocked;
   - **pen mode** (the spec rule) → touch is ignored for the rest of the session;
   - a contact larger than `maxContactSize` (40 CSS px, taking the larger of `width`
     and `height`) → rejected as a palm. Values ≤ `minReportedSize` (1) count as "not
     reported" and do not trigger the size check, because several browsers and devices
     report 0×0 or 1×1.
4. **Only one finger draws** (all modes). Non-primary or extra contacts are ignored.
   In auto mode, if the second contact arrives within `secondContactWindowMs` (250 ms)
   of the stroke starting, and it is large or its size is unreported, the stroke just
   started is **cancelled**. This catches the "finger, then palm lands" case.
5. **While a touch is drawing**: if the contact grows past the size threshold, the
   stroke is cancelled. A browser `pointercancel` on a touch (Chrome Android sends one
   when its own palm detection fires) discards the touch stroke. Pen and mouse strokes
   are kept on `pointercancel`.
6. **`input-mode=any`** means touch always draws. Only the one-finger rule applies;
   the pen, size and hover heuristics are off.

Every decision shows in the debug panel with its reason: accepted or rejected, the
size, pen near, pen mode, an additional touch, or a stroke cancelled and why. The
thresholds can be edited live in the debug panel and are saved in localStorage per
device. "Reset pen detection" lets you test the pre-pen heuristics again without a
reload. "Sticky pen mode" can be switched off for experiments only; the spec requires
it on.

**Browser default suppression (Safari/iOS details).** The stage and SVG use
`touch-action: none`, `user-select: none` and `-webkit-touch-callout: none`. On top of
that:

- Non-passive `touchstart`/`touchmove`/`touchend` listeners call `preventDefault()`.
  On iOS, pointer events plus `touch-action` alone do not stop the long-press
  magnifier/loupe, Scribble (Pencil handwriting), double-tap zoom or rubber-band
  scrolling.
- `contextmenu`, `selectstart`, `dragstart` and Safari's `gesturestart`/`gesturechange`
  are prevented as well.
- The text editor input is excluded from all of this, so it can take focus and the
  keyboard.
- The editor's font is at least 16 px (and scaled down visually when needed), so iOS
  does not auto-zoom when it gains focus.
- IDs come from `crypto.getRandomValues`, not `randomUUID`. `randomUUID` needs a secure
  context, and this runs over plain http on the LAN.

## Known limitations

- **No remote cursors** (a nice-to-have). Presence is the list of names and the count only.
- **Text is single-line.** It commits on Enter or blur and is re-editable: double-tap
  it with Select, or tap it with the Text tool. The font size comes from the stroke
  width (16 + 4×width).
- **Moves are not transformed.** A user dragging an object that another user deletes at
  the same moment loses the move silently. That is the intended op semantics, but there
  is no feedback. A `load` (import) replaces everything, including concurrent edits
  that the server ordered before it.
- **Snapshot persistence only; the op log is not on disk.** After a server restart,
  reconnecting clients get a full snapshot, which is correct but not incremental.
- **Coordinates outside the page are clamped** to the page edge.
- **Undo history is per element instance.** It survives reconnects but not page reloads.
- **JSON import keeps the element's page size** and does not adopt the file's
  `width`/`height`.
- **Pen pressure and tilt are ignored**, as the spec requires.
- **Pen hover only counts over the canvas element**, because the listeners are scoped
  to the SVG.

## What was tested, and what was not

Automated tests (`npm test`, 18 tests):

- Op apply/invert round-trips, validation, export, geometry.
- Palm-filter decisions.
- Two headless clients over real WebSockets converging under concurrent conflicting
  edits.
- Per-user undo and redo.
- Undo of a clear that raced a remote add.
- Reconnect after a server-side socket drop and after an explicit offline period, with
  no loss or duplication.
- File persistence across a server restart.
- Malformed, oversized and rate-limited input not crashing the server.

During development the demo was also driven in headless Chromium, WebKit (Playwright's
build, not real iOS Safari) and Firefox. Covered there:

- Mouse strokes with a live preview on a second page.
- Shapes and text.
- Synthetic touch/pen pointer events: a palm-sized touch rejected, a finger drawing
  before the pen, a pen with the barrel button held drawing, touch ignored after the pen.
- Lasso, delete and undo.
- SVG/PNG export, JSON round-trip, readonly.
- 3000 strokes: load about 60 ms, eraser pass about 50 ms.

No console errors in any of the three engines. That harness is not part of this folder.

**Not verified on real hardware:**

- Samsung S Pen on Android Chrome: the actual `width`/`height` values fingers and palms
  report there (40 px is a guess, so tune it in the debug panel), whether S Pen hover
  events arrive (they need Chrome's hover support / Air view), and pointercancel
  behavior.
- iPad Safari with Apple Pencil: Scribble and magnifier suppression, Pencil hover
  (M2+ iPads), keyboard focus for the text editor started from `pointerup`, and PNG
  export through an SVG data URL. These were written from documentation and knowledge
  only.
- Real multi-device latency on a LAN.
