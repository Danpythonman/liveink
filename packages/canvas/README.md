# @liveink/canvas

`<ink-canvas>` is a drawing Web Component for any website or framework:

- **Input:** pen, mouse and finger, with palm rejection that works with a Samsung S Pen and an
  Apple Pencil.
- **Tools:** pen, shapes, text, select/move, a paint bucket, a pixel eraser that cuts lines
  exactly, and a page background colour.
- **Sync:** live multi-device drawing (draw on a tablet, watch it appear on a PC) over a
  documented protocol, with per-user undo.

```html
<ink-canvas toolbar></ink-canvas>
```

Without a server it is a standalone canvas. Connect it to
[`@liveink/server`](https://www.npmjs.com/package/@liveink/server), or to your own backend that
speaks [the protocol](https://github.com/Danpythonman/liveink/blob/main/docs/protocol.md), and every
device in the same room sees the same drawing live.

## Install

```bash
npm install @liveink/canvas
```

```js
import '@liveink/canvas'; // registers <ink-canvas>
```

No bundler? Use the standalone build, which includes everything:

```html
<script type="module" src="https://cdn.jsdelivr.net/npm/@liveink/canvas/dist/liveink.min.js"></script>
```

## Quick start

```html
<ink-canvas id="ink" width="1600" height="1000" toolbar style="display:block; height:80vh"></ink-canvas>

<script type="module">
  import { WebSocketTransport } from '@liveink/canvas';

  const ink = document.getElementById('ink');
  // Every device that opens the same room shares the drawing.
  await ink.connect(new WebSocketTransport('wss://your-server.example/ws'), {
    room: 'lesson-42',
    user: { id: 'u-123', name: 'Ana' },
  });
</script>
```

Run a server with `npx @liveink/server` (see its README). The page itself has a fixed size in
logical units (`width` × `height`, default 1600 × 1000) and scales to fit the element, so every
device sees identical drawings.

## Input and palm rejection

- **Until a pen is seen, fingers draw.** As soon as any pen event arrives (including hover),
  the canvas switches to pen mode and **ignores touch entirely**, so your palm never draws. A
  short "Pen detected" popup confirms the switch. Override with `input-mode`: `auto` (the
  default), `any` (touch always draws), `pen-only` (touch never draws).
- Only one finger draws at a time. Pen side buttons are ignored, so holding the S Pen button
  still just draws.
- Strokes have constant width (pressure and tilt are ignored), with light smoothing.
  Coalesced events, predicted points and a low-latency canvas are used where the browser has
  them.
- Some low-latency APIs (`getCoalescedEvents`, `pointerrawupdate`) only exist in secure contexts.
  Over `https://` or `localhost` a tablet gets more pen samples than over plain `http://<LAN-IP>`.
  Drawing works either way.

## Tools

| Tool | Key | Notes |
|---|---|---|
| `pen` | P | |
| `eraser` | E | **Pixel** mode (default) cuts exactly the swept area out of lines, shapes and fills; **object** mode deletes whatever it touches. Tap the eraser button again, or press E again, to switch. `[` `]` change the size. Text is deleted whole. |
| `line`, `rect`, `ellipse` | L R O | Shift constrains (45°, square, circle). |
| `text` | T | Tap to place, Enter/blur commits; tap existing text to edit. |
| `select` | V | Tap or lasso; drag to move; Delete removes. Shift adds to the selection. |
| `fill` | F | Paint bucket. Tap an enclosed area to fill it, tap a fill to recolour it, tap a line to recolour the line. Existing fills act as walls (fills never merge by colour), so recolouring one area never spills into a touching area of the same colour. |

Undo/redo: Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z, Ctrl+Y. **Undo is per user**: it only reverts this
client's own actions, never anyone else's. Clear needs two taps and resets the page to plain
white; it is one undo step.

## Attributes

| Attribute | Default | |
|---|---|---|
| `width`, `height` | `1600`, `1000` | Page size in logical units. |
| `toolbar` | absent | Present = show the built-in toolbar. Absent = headless (build your own UI with the API). |
| `readonly` | absent | View only: renders and live-syncs, accepts no input. |
| `input-mode` | `auto` | `auto` · `any` · `pen-only` (see above). |
| `tool`, `color`, `stroke-width` | `pen`, `#1f2328`, `4` | Initial tool settings. |
| `eraser-mode`, `eraser-size` | `pixel`, `20` | Eraser mode and diameter (logical units). |
| `background` | `#ffffff` | Fallback page colour while the document has none. A room's own colour wins on join. |

## API

```ts
interface InkCanvasElement extends HTMLElement {
  // state
  tool: 'pen' | 'eraser' | 'line' | 'rect' | 'ellipse' | 'text' | 'select' | 'fill';
  color: string;            // CSS colour
  strokeWidth: number;      // logical units
  fontSize: number;
  eraserMode: 'pixel' | 'object';
  eraserSize: number;
  background: string;       // page colour (synced, undoable)
  readonly: boolean;
  inputMode: 'auto' | 'any' | 'pen-only';
  readonly penDetected: boolean;
  readonly connectionStatus: 'disconnected' | 'connecting' | 'connected' | 'synced';
  readonly peerList: PeerInfo[];
  readonly selectedIds: string[];
  readonly objectCount: number;

  // actions
  undo(): void; redo(): void; canUndo(): boolean; canRedo(): boolean;
  clear(opts?: { keepBackground?: boolean }): void;  // plain white page, one undo step
  deleteSelection(): void;
  setBackground(color: string): boolean;
  toggleEraserMode(): void;
  fillAt(x: number, y: number): Promise<FillInfo | null>;     // a bucket tap, in logical units
  erasePath(points: number[], size?: number): EraseInfo | null; // a pixel-erase gesture
  whenErased(): Promise<void>;  // resolves when pending eraser cuts are applied
  resetPenDetection(): void;

  // data
  toJSON(): InkDocument;
  loadJSON(doc: InkDocument | string): void;  // replaces the document (one undo step, synced)
  exportSVG(opts?: { background?: string }): string;
  exportPNG(opts?: { scale?: number; background?: string }): Promise<Blob>;  // background: 'transparent' to omit

  // sync
  connect(transport: InkTransport | string, opts: { room: string; user?: { id?: string; name?: string; color?: string } }): Promise<void>;
  disconnect(): void;
}
```

`connect()` resolves after the first full sync and rejects on a fatal protocol error. Passing a
`ws://` / `wss://` URL string creates a `WebSocketTransport` for you. Reconnects use backoff, and
edits made while offline are merged on reconnect, as long as the page stays open. Saving offline
edits across page reloads is up to the host app.

After a large pixel erase, the cut is computed in a Web Worker and applied in small slices, so
the page never freezes. Call `await ink.whenErased()` before `toJSON()` / `exportSVG()` if an
erase may have just finished.

### Events

All are bubbling `CustomEvent`s; `detail` is shown.

| Event | `detail` |
|---|---|
| `ink-change` | `{ origin: 'local' \| 'remote', added, updated, removed }` (object ids) |
| `ink-history-change` | `{ canUndo, canRedo }` |
| `ink-tool-change` | `{ tool }` |
| `ink-pen-detected` | `{ pointerType: 'pen' }`: pen mode switched on |
| `ink-connection` | `{ status }` |
| `ink-peers` | `{ peers, count }` |
| `ink-selection-change` | `{ ids }` |
| `ink-background-change` | `{ background, origin }` |
| `ink-eraser-change` | `{ mode, size }` |
| `ink-fill` | `FillInfo`: outcome (`new`, `recolor`, `recolor-ink`, `shape`, …), timings |
| `ink-erase` | `EraseInfo`: what was cut, timings |
| `ink-error` | `{ code, message, fatal }` from the sync layer |

### Styling

The element is a block you size with CSS. Shadow parts: `::part(wrap)`, `::part(toolbar)`,
`::part(page)`, `::part(live)`.

### Custom backends

`connect()` takes any object that implements `InkTransport` (send/receive binary frames plus
status callbacks), so you can route sync through your own channel. The wire format is in
[docs/protocol.md](https://github.com/Danpythonman/liveink/blob/main/docs/protocol.md): Yjs updates and
awareness inside a small framing, documented well enough to write a server in another language.

### Headless and Node use

`@liveink/canvas/core` has the DOM-free parts: the document model (`InkModel`, Yjs), the sync
provider and `WebSocketTransport`, the fill engine and the eraser geometry. `@liveink/canvas/protocol`
has just the framing constants. Both work in Node. On Node 20, which has no global `WebSocket`,
pass one: `new WebSocketTransport(url, { WebSocket })` with `import WebSocket from 'ws'`. Importing `@liveink/canvas` on a server (SSR)
does not throw; the element simply isn't registered there.

## Document format

`toJSON()` returns `{ format: 'ink-canvas', version: 1, width, height, background, objects }`.
Objects are strokes (point lists), lines, rects, ellipses, text, fills and `inkshape`s (ink that
the pixel eraser has cut, stored as its exact outline). All coordinates are in logical units.
See [docs/protocol.md §4](https://github.com/Danpythonman/liveink/blob/main/docs/protocol.md) for every
field.

## Browsers

Tested by hand on Android Chrome with a Samsung S Pen, iPad Safari with an Apple Pencil, and
desktop Chrome. It targets current Chrome, Edge, Firefox and Safari (ES2020; `safari15`,
`chrome90`, `firefox90`).

## Performance notes

- Designed for drawings of up to a few thousand objects.
- The paint bucket and the pixel eraser's cuts run in a Web Worker. They fall back to the main
  thread if workers are blocked, for example by a CSP that forbids `blob:` workers.
- A bucket fill or a huge wipe on a page dense with lines can take a noticeable moment, but
  input stays live meanwhile.
- Bundle: about 425 KB minified (about 125 KB gzipped) for the standalone build. The geometry library is included
  twice, once in the worker and once for the main-thread fallback.

## License

MIT. The standalone build includes third-party code; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
