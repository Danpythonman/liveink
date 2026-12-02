# Ink Canvas — Shared Specification

This is the shared spec every variant in `variants/` builds against. Variants differ
only in the architectural choices listed under "Variant matrix" — everything else here is
a requirement for all of them.

## 1. Goal

A reusable, framework-agnostic drawing component for websites, delivered as a **Web Component**
(`<ink-canvas>`), written in **TypeScript**. It works standalone as a canvas with no backend,
and can optionally sync with other devices/users through a **pluggable transport** that speaks a
**documented protocol**. Each variant ships a **reference server** (Node + TypeScript, plain
WebSocket) implementing that protocol.

Primary use case to make great: the same user (or several users) open the same room on a
tablet/phone and a PC; drawing on either shows up live on the other.

## 2. Input

Must work with: mouse, finger (touch), generic stylus (Wacom/Surface), **Samsung S Pen**
(Android Chrome), **Apple Pencil** (iPad Safari). Use Pointer Events.

- **Palm rejection rule (required behavior):** until a pen (`pointerType === "pen"`) has been
  seen, fingers draw normally. Once a pen is detected, **touch input is ignored entirely**
  (no drawing, no gestures). Variants may differ in *how* they detect/maintain "pen mode" and
  what extra heuristics they add, but this user-visible rule must hold.
- Only one finger draws at a time; additional simultaneous touches are ignored (they are
  likely palms/accidental).
- Pen side buttons / Pencil gestures: **not used**. (A pen with `buttons` other than primary
  should still just draw — don't break when the S Pen button is held.)
- **Constant stroke width** — pressure and tilt are ignored for width.
- Must prevent browser scroll/zoom/text-selection/callout while drawing on the canvas
  (`touch-action: none`, `user-select: none`, `-webkit-touch-callout: none`, prevent
  default on relevant events, handle iOS Safari quirks such as the magnifier/scribble).
- Strokes should be smooth (light smoothing of input points is fine; no visible lag).
- Host API override: property/attribute `input-mode` = `auto` (default, rule above) |
  `any` (touch always draws) | `pen-only` (touch never draws).

## 3. Tools (v1)

- **Pen** — color + width selectable.
- **Eraser** — whole-object eraser (touching an object with the eraser deletes it).
- **Shapes** — line, rectangle, ellipse (drag to create; uses current color/width).
- **Text** — tap/click to place a text box, type, commit on blur/Enter; uses current color;
  editable later by selecting + double-click/tap is nice-to-have.
- **Select** — tap an object or lasso-select multiple; drag to move; Delete/Backspace or a
  toolbar button deletes the selection.
- **Undo/Redo — per-user**: undo only reverts actions made by this client, never other users'.
  Keyboard: Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z / Ctrl+Y.
- **Clear** — clears the whole canvas (syncs; undoable by the user who cleared).

## 4. Canvas & UI

- **Fixed-size page** in logical units (default 1600×1000; attributes `width`/`height`).
  The page scales to fit its container while preserving aspect ratio. All stored coordinates
  are in logical units so devices with different screens see identical drawings.
  HiDPI-crisp rendering (devicePixelRatio).
- **Optional built-in toolbar** (attribute `toolbar` present = shown; absent = hidden) with:
  tools, color, width, undo, redo, clear. Must be touch-friendly (≥44px targets).
- **Headless JS API** so host sites can build their own UI (see §6).
- **View-only mode**: attribute/property `readonly` — renders (and live-syncs) but accepts
  no input and hides the toolbar's editing controls.
- Up to a few thousand objects per drawing must stay smooth. No need for heavy spatial indexing.

## 5. Data & Export

- Document is **vector** data (strokes as point lists, shapes, text) with stable unique IDs
  per object and an author/client id.
- Export: **JSON** (save/load round-trip), **SVG**, **PNG** (Blob).
- Import: load JSON (replaces document; syncs if connected).

## 6. Public API (shared shape across variants, so demos are comparable)

```ts
// <ink-canvas width="1600" height="1000" toolbar readonly input-mode="auto">
interface InkCanvasElement extends HTMLElement {
  // state
  tool: 'pen' | 'eraser' | 'line' | 'rect' | 'ellipse' | 'text' | 'select';
  color: string;          // CSS color
  strokeWidth: number;    // logical units
  readonly: boolean;
  inputMode: 'auto' | 'any' | 'pen-only';
  readonly penDetected: boolean;

  // actions
  undo(): void; redo(): void; clear(): void;
  canUndo(): boolean; canRedo(): boolean;
  deleteSelection(): void;

  // data
  toJSON(): InkDocument;
  loadJSON(doc: InkDocument): void;
  exportSVG(): string;
  exportPNG(opts?: { scale?: number; background?: string }): Promise<Blob>;

  // sync
  connect(transport: InkTransport, opts: { room: string; user?: { id?: string; name?: string; color?: string } }): Promise<void>;
  disconnect(): void;
}
// Events (CustomEvent, bubbling): 'ink-change', 'ink-tool-change', 'ink-pen-detected',
// 'ink-history-change' ({canUndo, canRedo}), 'ink-connection' ({status}), 'ink-peers' ({peers}).
```

The transport is an interface the component depends on; the variant provides a default
WebSocket implementation (e.g. `new WebSocketTransport('ws://host:port')`). A host site could
replace it with its own backend that speaks the same protocol.

## 7. Sync, Protocol & Server

- **Multi-user**: any number of clients in a room can draw simultaneously. Concurrent edits
  must converge to the same document on all clients.
- **Room ID** is supplied by the host site; the component does not do pairing.
- **Live in-progress strokes**: remote users should see a stroke as it is being drawn
  (not only on pen-up). Throttle/batch sensibly.
- **Presence**: show which peers are connected (count/names) via `ink-peers`; remote
  cursors are nice-to-have.
- **Reconnect**: automatic reconnect with backoff; on reconnect, the client resyncs and
  any local edits made while disconnected are not lost.
- **Protocol** must be documented in the variant's `PROTOCOL.md` (message types, fields,
  ordering, join/resync flow, error handling) well enough that someone could write a
  compatible server in another language.
- **Reference server**: Node + TypeScript, plain WebSocket (`ws` package fine).
  - **Pluggable storage** interface (e.g. `loadRoom/saveRoom` or append-log style), with a
    default **file-based** implementation (in `./data/`) plus an in-memory one.
  - Rooms persist: rejoining a room later reloads the drawing.
  - **Open access**: anyone with the room ID can join. No auth.
  - Validate/limit incoming messages (size limits, malformed JSON) so one bad client can't
    crash the server.
  - Binds `0.0.0.0` so phones/tablets on the LAN can connect.
  - The same server process also **serves the demo page** over HTTP on the same port.

## 8. Demo requirements (each variant)

- `npm install && npm run build && npm start` from the variant folder starts the server and
  demo on the variant's assigned port. Print the LAN URL(s) on startup.
- Demo page: room from `?room=` (default `demo`), with a visible "share" link/QR-free
  plain URL that includes the room so it can be typed on a tablet. Shows connection status
  and peer count.
- A **debug panel** (toggleable) showing the last pointer events: `pointerType`, `pressure`,
  `width/height`, `buttons`, `isPrimary`, whether it was accepted or rejected and why.
  This is how palm rejection gets evaluated on a real Samsung S Pen device.
- Buttons for: export JSON/SVG/PNG (download), import JSON, readonly toggle, input-mode
  selector, and a "headless" example (a few custom HTML buttons driving the API with the
  built-in toolbar hidden) — can be a second tab/section of the page.
- Works over plain `http://` on the LAN (no secure-context-only APIs required for core use).

## 9. Targets

iPad Safari (Apple Pencil), Android Chrome (Samsung S Pen), desktop Chrome/Firefox/Safari/Edge.
Hands-on testing is only possible on **Samsung + S Pen** and desktop; be careful and explicit
about Safari/iPadOS-specific handling since it can't be hardware-tested.

## 10. Variant matrix

| Variant | Folder | Port | Rendering | Sync model | Palm/input strategy | Scope |
|---|---|---|---|---|---|---|
| A | `variants/a-canvas-oplog` | 8101 | Canvas 2D | Server-ordered operation log (custom JSON protocol) | **Sticky**: first pen event flips into pen mode for the session | Lean |
| B | `variants/b-svg-crdt` | 8102 | SVG / DOM | **Yjs CRDT** (custom WS provider; protocol wraps Yjs updates + awareness) | **Time window**: touch blocked while pen is down/hovering and for a grace period after; pen mode persists once detected | Polished |
| C | `variants/c-canvas-crdt-fast` | 8103 | **Layered** Canvas 2D (static layer + live layer, `desynchronized` context where supported) | Yjs CRDT | Sticky + **latency work**: `getCoalescedEvents`, `getPredictedEvents`, rAF batching | Polished, feature-rich |
| D | `variants/d-svg-oplog` | 8104 | SVG / DOM | Server-ordered operation log (custom JSON protocol) | **Heuristic**: pen mode + contact-geometry filtering (`width/height` size, multi-touch) + pen hover/proximity tracking | Lean |

"Lean" = meets the spec with minimal code and a plain, functional toolbar.
"Polished" = same spec, plus a considered visual design, nice-to-haves (remote cursors,
text re-editing, smooth animations), and extra care in edge cases.

## 11. Constraints for implementers

- TypeScript throughout. Small focused dependencies are OK (e.g. `ws`, `yjs`,
  `perfect-freehand` only for smoothing outlines at constant width, `esbuild`/`vite` for
  bundling). No UI frameworks inside the component.
- Each variant is **fully self-contained** in its folder (own `package.json`, no imports from
  other variants or shared packages).
- Each variant includes `README.md` (how to run, design choices, known limitations),
  `PROTOCOL.md`, and at least a basic automated test of the server/protocol and document
  model (e.g. two headless clients converge).

---

## 12. Decisions so far (from hands-on testing)

| Round | Result |
|---|---|
| 1: base component (A–D) | **C** chosen as the base: layered Canvas 2D, Yjs CRDT, sticky pen mode, low-latency input, "switched to pen" popup. None of the variants left palm marks on a Samsung S Pen. B's pen strokes collapsed to dots, A felt laggy. |
| 2: paint bucket (F1–F4, see [FILL-SPEC.md](FILL-SPEC.md)) | **F3 (pure geometry)** chosen. F1/F2 couldn't fill a shape drawn on top of an existing fill (a tap-rule bug, not a raster limitation). F4's gap closing is **dropped for now** to keep things simple. |
| 3: pixel eraser + background (E1–E3) | **E3 (F3 + exact outline cuts)** chosen. E2's exact cuts were liked, but its erase marks keep erased content and had raster fill bugs. E1's commit didn't match the preview. E3 makes the cut match the preview and turns cut strokes into `inkshape` pieces. |

Current base for further work: `variants/e3-f3-outline`; G1 (`variants/g1-e3-complete`) adds §16–19 on top of it.

## 13. Fill tap rule (required, clarified after round 2)

Tapping with the bucket on an existing fill **recolors it only if no newer ink subdivides
it**. If ink drawn after the fill now encloses a smaller region at the tap point (e.g. a shape
drawn on top of a filled background), the bucket creates a **new fill for that smaller
region** on top. Tests must cover: fill background → draw a closed shape on it → bucket inside
the shape fills only the shape, and the background keeps its color.

## 14. Eraser modes

The eraser tool has two modes, switched with a toggle on the eraser button and the
`eraserMode: 'object' | 'pixel'` property (attribute `eraser-mode`, default `pixel`):

- **Object eraser:** the existing behavior. Touching an object deletes it, and fills follow
  FILL-SPEC rules.
- **Pixel eraser:** removes only the area swept by the eraser (a circle of `eraserSize`
  logical units, adjustable in the toolbar) from **strokes, shape outlines and fills**. It never
  erases the page background (§15).
  - Each eraser gesture is **one per-user undo step**, syncs to all peers, and is visible live
    to remote users while the gesture is in progress.
  - Exports (JSON/SVG/PNG) must show the erased result.
  - Text: erasing part of a text object may either delete it whole or mask it. Document which.
  - Performance: erasing must keep up with the pen (no visible lag at the eraser tip) on a
    document of a few thousand strokes.
  - The bucket treats erased areas as gone: a gap erased through a loop's outline makes it
    leak.

Two implementation approaches are to be built as variants and compared:

| Approach | Idea | Expected trade-offs |
|---|---|---|
| **Cut geometry** | The swept area is subtracted from objects: strokes are split into separate pieces, fills and shapes get the area subtracted using the existing polygon engine. | Clean data, and the pieces remain real objects (selectable, movable). More complex, more synced data per erase. Closed shapes turn into strokes or polygons when cut. |
| **Erase marks** | Each pixel-erase gesture is stored as an `erase` object (path + width) that masks the ink and fills beneath it (composited `destination-out`). | Simple, small, fast. Erased content still exists underneath, so moving an object later can reveal parts that were erased. Hit-testing, selection, export and bucket fill all need to account for the masks. |

## 15. Page background color

- The page has a **background color**: document-level, synced, and per-user undoable.
  Default white. Set it via a toolbar control and the `background` attribute/property
  (`setBackground(color)`), and listen for it with an `ink-background-change` event.
- The background is **not an object**. No eraser mode can erase it, and pixel-erased areas
  reveal the background color, not transparency.
- The bucket on the open (edge-touching) area still creates a normal fill object
  (FILL-SPEC §1). It does **not** change the background color.
- PNG/SVG export paint the background color unless a transparent export is requested
  (`exportPNG({ background: 'transparent' })`). JSON round-trips it.

## 16. Fills are objects: existing fills are walls (added after round 2 testing)

Supersedes the "bounded by visible ink" region definition in FILL-SPEC §1 and refines §13.
**Implemented in G1** (`variants/g1-e3-complete`).

**Problem observed:** fill an area, erase the line that bounded it, then bucket the blank
background → the new background fill covers the old fill (it is newer, so it paints on top).
If the background was already filled, the tap recolors the background fill, and the old fill
stays visible. The result should not depend on whether the background was blank.

**Rule:** every fill (fill objects and filled rect/ellipse interiors) is a separate object.
**The bucket never paints over or merges into another fill, whatever its color.**

- **Walls:** when the bucket computes a region, the walls are visible ink **plus the outline of
  every existing fill**, except the fill under the tap point, if there is one. That applies to
  fills of the same color too (**no color-based merging**).
  - *Rationale:* a brown tree drawn touching a person's brown hair must not turn blond when the
    hair is recolored.
- **Tap on blank space** (no fill under the point): the region is bounded by ink and all
  existing fills. So after erasing a fill's outline, a background fill flows *around* it, and
  the old fill keeps its color.
- **Tap on an existing fill F:** the region is computed inside F, bounded by ink and by other
  fills. If the region is ≥ 90 % of F (nothing subdivided it), **recolor F**. Otherwise
  create a new fill for that sub-region on top. This replaces §13's rule and gives the same
  result for its test case.
- **Recoloring several same-colored fills** takes one tap each. That is intentional.
- **Tests:**
  1. Fill inside a loop, erase the loop, bucket the blank background with another color: the
     old fill is unchanged and the background fill has a hole where it is.
  2. The same with the background already filled: identical end result.
  3. Two touching fills of the same color: recoloring one leaves the other unchanged.
  4. The §13 case (a shape drawn on a filled background, then the bucket inside the shape)
     still creates a new fill only inside the shape.

## 17. Bucket on ink recolors it (added after round 2 testing)

Replaces the "tap on ink does nothing / 'Tap inside an area, not on a line'" behavior.
**Implemented in G1** (`variants/g1-e3-complete`).

- A bucket tap that lands **on visible ink** recolors that object's ink color with the current
  color. If several overlap, the **topmost** wins. This applies to strokes, lines, and rect/
  ellipse **outlines** (the outline color, not the interior fill). Text recolors its text color.
- **Hit test:** only taps that land on the actually painted ink (its real width) count, with
  **no extra tolerance**. So a near-miss inside a small cell fills the cell instead of
  recoloring its border.
- **Feedback and undo:** one per-user undo step that syncs like any edit. Show a brief popup,
  "Recolored line", and nothing if the color is already the same.
- **With the pixel eraser:** with cut geometry, a cut stroke's pieces are separate objects, so
  only the tapped piece is recolored. With erase marks, the whole underlying stroke is
  recolored, and its erased parts stay hidden.
- **Tests:**
  1. A tap on a stroke recolors only that stroke.
  2. A tap on a rect outline changes its outline color but not its fill.
  3. A tap 1 unit beside a thin line fills the area instead.
  4. Overlapping strokes: only the topmost changes.
  5. Undo restores the original color.

## 18. Clear resets to a plain white canvas (added after round 3)

Refines §3's Clear now that a page background exists (§15). **Implemented in G1** (`variants/g1-e3-complete`).

- **Clear** removes **everything**: all strokes, shapes, text, fills and erase marks. It also
  resets the page background to the default white, leaving a plain white canvas.
- **Undo:** one per-user undo step that restores all objects *and* the previous background.
  It syncs to all peers.
- **Confirmation:** keep the tap-twice-to-confirm Clear from C, so a stray tap doesn't wipe
  the page.
- **API:** `clear()` does the same. Optionally, `clear({ keepBackground: true })` leaves the
  background color.
- **Tests:** after drawing, filling and setting a colored background, `clear()` → no objects
  and a white background on both clients. Undo → everything and the old background are back.

## 19. Pixel-erase commit off the main thread (added after round 3)

Refines §14's performance requirement. **Implemented in G1** (`variants/g1-e3-complete`). E3 computed the cut synchronously
at pen-up (~360–450 ms on desktop for a page-wide wipe of ~2 500 strokes, several times that on
a tablet).

- Computing the cut when the eraser lifts must **not block the main thread**. Run it in the
  existing fill worker (or a second worker), with the same synchronous fallback when Workers are
  unavailable.
- While the cut is computing, keep showing the eraser preview so nothing flickers back, and
  keep accepting input. A new stroke or erase started meanwhile must not be lost or reordered
  wrongly. If an object the cut touches changed in the meantime (e.g. a remote edit), recompute
  or apply the cut to the current state; never resurrect deleted content.
- The result is still one per-user undo step and must match the preview as it does now.
- **Tests:** a page-wide wipe on 3 000 strokes keeps frames under ~16 ms on the main thread
  (measure the longest task); the committed result equals the synchronous path's result;
  drawing during a pending cut keeps both edits.

## 20. Accepted limitations / out of scope (decided after round 3)

- **Concurrent edits:** if two users cut the same piece at once and one cut is lost, that is
  acceptable, as long as all clients converge to the same drawing.
- **Text and the pixel eraser:** text is deleted whole. Partial text erasing is out of scope.
- **Fills are snapshots:** a fill does not change shape when its bounding ink moves.
- **Persistence of offline edits** (e.g. IndexedDB) is the host application's job, not the
  component's.
- **Hardware:** verified by hand on Samsung S Pen and iPad + Apple Pencil (round 3, E3).

## 21. Drawing history and GIF export (added after release 0.1.0)

Users can watch how a drawing was made, not only the finished page.

- **Recording.** Every completed local step is appended to a history that lives in the room's
  shared document (a Y.Array next to the objects). It is synced and saved with the room, so it
  works with any backend and needs no protocol change. Each entry has a timestamp, the author,
  an action label (`stroke`, `shape`, `text`, `erase`, `fill`, `move`, `delete`, `clear`,
  `background`, `load`, `undo`, `redo`, `edit`), and the **result** of the step as a diff:
  removed ids, added objects, changed fields, background change. Erase and fill record the
  geometry they produced, so replay never recomputes anything and matches what users saw.
- **Live strokes.** A pen stroke also records a time offset for each of its points, so replay
  draws it at the speed it was drawn.
- **Undo is not hidden.** Undo and redo are recorded as steps of their own.
- **Order and clocks.** Order is the order of the shared array. Device clocks differ, so a
  client only uses its clock for gaps: each new timestamp is at least the last entry's, and a
  client whose clock is behind a peer's adopts the peer's (learned from remote entries).
- **Old drawings.** A room that already has content when the first step is recorded gets a
  `base` entry with that content first; replay starts from it.
- **Size cap.** Default 2 MB of history JSON per room, not counting the `base` (which is about
  the size of the drawing itself). Past the cap, the oldest steps are folded into the `base`
  until the steps are under half the cap. Only a leading
  run of `base` entries counts (the one that folded the most steps wins); a later `base` is
  ignored.
- **Opt-out.** `history="off"` stops this client from recording. All clients of a room should
  use the same setting, or the history has gaps.
- **API.** `exportHistory()` returns `{ format: 'ink-canvas-history', version: 1, width,
  height, entries }`. `exportGIF({ fps, speed, maxPause, endHold, scale, maxSize, background,
  onProgress, signal })` replays it offscreen and encodes a GIF in the browser. Real timings
  are always stored; `maxPause` (default 1 s) only shortens long idle gaps in the replay.
  `HistoryReplay` (in `core`) gives any host the state at a replay time, to build its own
  player or video.
- **Tests:** a scripted session (stroke, partial erase, fill, move, undo, background, clear)
  replays to exactly the final document; a peer's steps interleave in array order; a stroke
  replays progressively; idle gaps are capped; compaction keeps replay's final state equal to
  the document; old content becomes a base.
