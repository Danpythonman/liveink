# Ink Canvas: Variant B (SVG + Yjs CRDT)

This folder contains `<ink-canvas>`, a framework-agnostic drawing Web Component. It renders to **SVG** and keeps its document in a
**Yjs CRDT**. It syncs through a custom WebSocket protocol, documented in [PROTOCOL.md](PROTOCOL.md). Palm rejection uses a
**time-window** strategy. The scope is "polished": the toolbar and demo have a considered visual design, the demo shows remote cursors,
text can be re-edited, and edge cases get extra handling.

## Run

```bash
npm install
npm run build     # esbuild: dist/browser/{ink-canvas,demo}.js + dist/server/main.js
npm start         # http + ws on 0.0.0.0:8102, prints the LAN URLs
npm test          # node:test (protocol, model, palm guard, server + headless clients)
npm run typecheck # tsc --noEmit (strict)
```

Open the printed LAN URL (for example `http://192.168.2.25:8102/?room=demo`) on the tablet and the PC. The demo header shows a share URL
you can type on another device. When the page is opened through `localhost`, the demo asks the server for its LAN address and shows that
instead.

You can configure the server with environment variables:

| Variable | Default | Effect |
|---|---|---|
| `PORT` | 8102 | Port for HTTP and WebSocket |
| `HOST` | 0.0.0.0 | Bind address |
| `STORAGE` | file | `file` saves to `DATA_DIR`; `memory` keeps rooms in memory only |
| `DATA_DIR` | ./data | Folder that holds one `<room>.ydoc` file per room |
| `QUIET` | (unset) | Set to `1` to silence join/leave logs |

Node 22.18 or later is required (Node 24 was used to build and test this). The tests run the `.ts` sources directly through Node's
built-in type stripping.

## Using the component

```html
<script type="module">
  import { WebSocketTransport } from '/dist/ink-canvas.js'; // also registers <ink-canvas>
  const ink = document.querySelector('ink-canvas');
  await ink.connect(new WebSocketTransport('ws://192.168.2.25:8102/ws'), {
    room: 'demo', user: { name: 'Dana', color: '#22c55e' },
  });
</script>
<ink-canvas toolbar width="1600" height="1000" input-mode="auto" style="height:80vh"></ink-canvas>
```

The full §6 API is implemented: `tool`, `color`, `strokeWidth`, `readonly`, `inputMode`, `penDetected`, `undo/redo/canUndo/canRedo`,
`clear`, `deleteSelection`, `toJSON/loadJSON`, `exportSVG`, `exportPNG({scale=2, background='#fff'|'transparent'})`,
`connect/disconnect`. It fires these events: `ink-change`, `ink-tool-change`, `ink-pen-detected`, `ink-history-change`,
`ink-connection` (`connecting | connected | disconnected`) and `ink-peers` (`{peers, count}`).

The component also has some extras:
- `resetPenDetection()`
- `select(ids)` and `selectedIds`
- `penState`, which exposes palm-rejection internals
- `debugPointer = true`, which makes the component emit `ink-pointer-debug` events
- the `ink-selection-change` and `ink-error` events
- the `stroke-width`, `tool` and `color` attributes
- the CSS custom properties `--ink-accent` and `--ink-stage`
- the `::part(toolbar | stage | page)` selectors

If the host element has no height, it sizes itself from the page's aspect ratio.

The transport is a small "message pipe" interface (`connect(handlers) → {send, close}`). Reconnect, backoff, resync and presence live in
`InkSyncProvider`, so any transport gets them automatically. A host site with a different backend only needs to speak PROTOCOL.md.

### JSON format

```jsonc
{ "format": "ink-canvas", "version": 1, "width": 1600, "height": 1000,
  "objects": [ { "id": "…", "type": "stroke", "author": "u-…", "color": "#1f2328", "width": 4, "points": [x0, y0, x1, y1, …] },
               { "type": "line", "x1":…, "y1":…, "x2":…, "y2":… }, { "type": "rect"|"ellipse", "x":…, "y":…, "w":…, "h":… },
               { "type": "text", "x":…, "y":…, "text": "a\nb", "fontSize": 30 } ] }
```

Coordinates in exported JSON are absolute, with moves already applied. `loadJSON` validates and sanitizes its input: it skips invalid
objects, replaces unsafe colors, and runs the whole replacement as one undoable action that syncs to other clients.

## Design choices

**Rendering (SVG).** Each object is one SVG element (`path`, `line`, `rect`, `ellipse` or `text`/`tspan`). Elements are keyed by their
`Y.Map`, and changes are applied once per animation frame. Only changed objects are touched; adding, removing or reordering objects
triggers one O(n) pass to fix the order. SVG is resolution-independent, so it stays sharp at any devicePixelRatio. Text is measured with
`getComputedTextLength`. SVG and PNG export are built from the model, not the live DOM, so selection boxes and cursors never appear in
an export. PNG export rasterizes that SVG through an `<img>` and a `<canvas>`, and caps the canvas area so iOS doesn't produce a blank
image. Strokes have constant width (`stroke-width` with round caps and joins). Points get light exponential smoothing on input
(α≈0.5), are spaced at least 0.6 units apart, and are drawn as quadratic Béziers through the midpoints between points. The final point
is always exactly where the pen lifted. Coalesced events are used when the browser provides consistent ones.

**Document (Yjs).** The document is a `Y.Array<Y.Map>`, where array order is the z-order. A stroke's points are stored as a nested
`Y.Array<int>` in tenths of a unit. The stroke is created on pointer-down and points are appended each frame, so other users see it
**live** while it is drawn, and a disconnect in the middle of a stroke loses nothing. Moving objects writes only `dx/dy`. Concurrent
edits merge through the CRDT: a delete wins over a concurrent move, and when two people move the same object, the last write wins.

**Per-user undo.** A `Y.UndoManager` only tracks transactions tagged with the local origin, so remote edits are never on your stack.
Undo steps are marked off explicitly with `beginAction/endAction` (`stopCapturing`) and an effectively infinite capture timeout. This
keeps a slow stroke or a long drag as a single undo step even if the pen pauses. Clear is one transaction, so undoing it restores
exactly what you cleared and leaves objects others added since then alone.

**Sync.** The client and server exchange Yjs state vectors on every (re)connect, and the client then uploads whatever the server lacks.
This is why edits made while offline are never lost. Outgoing updates are batched every 30 ms. Reconnects use jittered exponential
backoff from 0.4 s up to 10 s, and the `online` and `visibilitychange` events trigger an immediate retry. A 15 s heartbeat detects dead
sockets after a tablet sleeps. Presence uses a small JSON awareness channel that carries names, colors and remote cursors. Joining a
*different* room starts from a fresh document; reconnecting to the same room keeps the local document and undo history.

**Server.** The server uses plain `ws` and `node:http`, and serves the demo and `/ws` on the same port. Each loaded room is held as a
`Y.Doc` in memory. Persistence goes through `RoomStorage` (`FileStorage` or `MemoryStorage`) with debounced, atomic writes, and rooms
are flushed on shutdown. Every frame is validated: size caps, strict JSON, `Y.decodeUpdate` before any update is applied, the room id
pattern, the protocol version, awareness spoofing checks, and a per-connection rate limit. A handler exception is caught and reported
to that client only. There is no auth, as the spec requires.

**Palm rejection: the time window (`src/core/palm-guard.ts`).**
- Every pen pointer event counts as pen activity: hover (`buttons=0`), `pointerover`/`pointerenter`, down and move. Touch is blocked
  while the pen is down or hovering, and for 600 ms after the pen was last seen.
- Once any pen event has been seen, auto mode keeps pen mode for the rest of the session and ignores touch entirely, as the spec
  requires. `resetPenDetection()` or the demo's "Reset pen" button switches back to finger drawing.
- **Retroactive guard:** before a pen has been seen, a finger stroke is *provisional* for its first 300 ms. It is drawn locally right
  away but is not written to the shared document yet. If the first pen event (including hover) arrives inside that window, the stroke
  was almost certainly the palm landing just before the pen tip, so it is discarded without a trace and never enters undo history or
  reaches other users. Otherwise it is committed and continues live. The `ink-pen-detected` event reports how many strokes were
  discarded.
- Only one finger draws at a time. A second simultaneous touch is rejected, and a pen arriving during a touch stroke takes over.
- A pen with its side button held (`buttons` of 2, 3, 32, …) still draws. Only the primary mouse button draws.
- `input-mode="any"` lets touch always draw, and `"pen-only"` stops touch from ever drawing.

**Browser and Safari handling.**
- `touch-action: none` is set on the page, its stage and the SVG.
- `user-select: none` and `-webkit-touch-callout: none` are set.
- `touchstart`, `touchmove` and `touchend` get non-passive `preventDefault()`. On iOS this suppresses the magnifier loupe, the
  selection callout, double-tap zoom and Apple Pencil **Scribble**.
- Safari's `gesturestart`/`gesturechange`/`gestureend` events are cancelled to stop pinch zoom.
- `contextmenu`, `selectstart`, `dragstart` and `dblclick` are cancelled.
- The text editor is a `<textarea>`. Its font size is kept at 16 px or more and scaled down visually with a CSS transform, so iOS
  doesn't zoom into the page when it gets focus. Focus is called synchronously inside `pointerup` so iOS shows the keyboard.
- IDs come from `crypto.getRandomValues`, not `randomUUID`, because `randomUUID` needs a secure context and the demo runs over plain
  http on the LAN. Clipboard copy falls back to selecting the text.
- A `pointermove` with `buttons=0` during a gesture ends that gesture, which covers releases that happen outside the window.

## Demo (§8)

The demo includes:
- the room taken from `?room=`, a typeable share URL with a Copy button, the connection status, peer avatars and count, and an
  editable display name
- export to JSON, SVG and PNG, and JSON import
- a read-only toggle, an input-mode selector, a pen-state indicator and a Reset pen button
- a **pointer debug panel** (toggle it, or add `?debug`). It lists the last 60 events with `pointerType`, `pointerId`, `pressure`,
  `width×height`, `buttons`, `isPrimary`, whether each was accepted or rejected, and the reason. A live strip shows `penDetected`,
  `penDown`, `penHovering`, the time since the last pen event, and whether the touch window is blocking. Move events are hidden
  unless you tick "moves".
- a **Headless API** tab: a second `<ink-canvas>` without a toolbar, driven by plain HTML buttons through the JS API and connected to
  the same room.

## Tests

`npm test` runs 23 tests:
- **Protocol:** codec round-trips and rejection of malformed frames.
- **Model:** CRUD operations, hit-testing and lasso, a JSON round-trip with sanitizing, per-client undo across linked documents,
  slow strokes producing a single undo step, and undo of clear.
- **Palm guard:** hover detection, the grace window, persistent pen mode, input-mode overrides, the side button, and reset.
- **Server with real WebSocket clients** (each test uses two headless clients):
  - concurrent bursts that converge, including move-vs-delete and move-vs-move conflicts, checked against the server's copy
  - live in-progress strokes that peers see before pen-up
  - per-user undo, redo and clear-undo over the network
  - **a network cut with backoff, offline edits on both sides, and a resync in which nothing is lost**
  - file persistence across a server restart on the same port, with the client reconnecting on its own and an edit made while the
    server was down
  - presence join and leave
  - hostile input: garbage before hello, a bad room, a wrong version, bad JSON, text frames, a corrupt Yjs update and spoofed
    awareness. The server stays up and the honest client is unaffected.

I also checked things outside the committed test suite, using Playwright from a scratch folder:
- In Chromium, Firefox and WebKit (Linux builds), I drove the demo with two pages and confirmed:
  - live strokes, the palm sequence (a touch, then a pen hover 120 ms later, then the touch is discarded), pen-mode touch rejection,
    and a pen with its side button held
  - shapes, text and re-editing, lasso, move, delete, keyboard undo/redo, and that undo on B never undoes A's work
  - SVG and PNG export, read-only mode, remote cursors, the debug panel, and the headless tab
- I emulated tablet and phone touch layouts in Chromium.
- With 3,000 strokes on the page, frames stayed at about 16.7 ms while drawing, and loading them took about 150 ms.

## Known limitations

- Text uses the system UI font, so SVG and PNG exports look slightly different on machines with different fonts. Multi-line text is
  supported (Shift+Enter adds a line; Enter commits).
- Shapes are unfilled, and there is no resize or rotate. Selection supports move and delete only.
- Text font size comes from the current width (`18 + 3×width`); there is no separate font-size control.
- Hit-testing is a linear scan with bounding-box pre-checks. That is fine for a few thousand objects but has no spatial index.
- If two users import the same JSON at the same moment, the document can contain duplicate object ids. Rendering copes, but selecting
  by id picks the first match.
- Moves are last-writer-wins per object, so two people dragging the same object at once end up with one of the two positions.
- The server keeps every active room fully in memory, and storage saves full snapshots rather than incremental updates. A crash can
  lose up to about 0.4–5 s of edits; a clean SIGINT or SIGTERM flushes everything.
- The awareness/presence channel trusts the `user` that clients report; there is no identity, as the spec allows.
- A finger stroke drawn before any pen has been seen reaches other users about 300 ms late. That is the cost of the retroactive palm
  guard; once the stroke is committed it streams live as normal.
- If a pen never sends `pointerleave` after hovering (some devices), "hovering" stays true. This only matters after
  `resetPenDetection()`, because in pen mode touch is ignored anyway.

## Untested on real hardware

I couldn't run anything here on real touch or pen hardware. Please verify:
- **Samsung S Pen on Android Chrome:** palm rejection with hover, the side button (Chrome may report the barrel button as
  `buttons=2`; on some older builds the S Pen may even arrive as `pointerType:"mouse"` while the button is held, which would bypass pen
  detection), and the feel at 120 Hz with coalesced events.
- **iPad Safari with Apple Pencil:** all of it, from knowledge only. That includes Scribble suppression, magnifier and callout
  suppression, the keyboard appearing for text, Pencil hover on M2+ iPads, pointer capture, and PNG export size limits.
- Real multi-finger palms, and large `width`/`height` contact values.
- Desktop Safari and Edge. Linux WebKit and Chromium were smoke-tested, but the real Safari and Edge browsers were not.
- Behavior after a mobile device sleeps and wakes (the heartbeat and reconnect paths are covered by tests, but not on a real device).
