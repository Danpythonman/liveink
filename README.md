# liveink

A drawing component for websites, delivered as the Web Component `<ink-canvas>`:

- **Any input, with palm rejection:** pen, mouse and finger. Tested on a Samsung S Pen, an Apple
  Pencil and desktop.
- **Live sync:** draw on a tablet and watch it appear on a PC. Multi-user, with per-user undo.
- **Tools:** pen, shapes, text, select, a paint bucket, and a pixel eraser that cuts lines
  exactly.
- **Replay:** export how a drawing was made, step by step with real timings, as JSON or an
  animated GIF.
- **Bring your own backend**, or use the reference server: the protocol is documented.

```html
<script type="module" src="https://cdn.jsdelivr.net/npm/@liveink/canvas/dist/liveink.min.js"></script>
<ink-canvas toolbar style="display:block; height:80vh"></ink-canvas>
<script type="module">
  document.querySelector('ink-canvas').connect('wss://your-server.example/ws', { room: 'my-room' });
</script>
```

```bash
npx @liveink/server --port 8080   # → ws://localhost:8080/ws
```

## Packages

| Package | |
|---|---|
| [`@liveink/canvas`](packages/canvas) | The `<ink-canvas>` element, plus DOM-free `core` and `protocol` entry points. |
| [`@liveink/server`](packages/server) | Reference sync server: a CLI, or a library you can attach to your own Node HTTP server. Pluggable storage. |

[docs/protocol.md](docs/protocol.md) documents the wire protocol, well enough to write a
compatible server in another language.

## Development

```bash
npm install
npm test          # builds @liveink/canvas, runs both packages' tests
npm run demo      # builds everything, serves the demo page on http://localhost:8080
```

The demo page (`examples/demo`) has a debug panel that shows every pointer event and whether it
was accepted or rejected as a palm. It also has a stress test (3 000 strokes) and a headless-API
example. Open it on a tablet through your LAN IP: the server prints the URLs.

## How it was built

This repository also keeps the whole exploration behind the result: competing implementations
of a shared spec, built in rounds and tested by hand, with the best one carried forward each
round. Four architectures, four paint-bucket algorithms and three erasers are all still
runnable. The story is in [exploration/README.md](exploration/README.md).

| Round | Variants | Chosen |
|---|---|---|
| 1. Base component | A–D: canvas vs. SVG, op log vs. Yjs CRDT, palm rejection strategies | **C**: layered canvas, Yjs, sticky pen mode |
| 2. Paint bucket | F1–F4: raster trace, raster mask, pure geometry, gap closing | **F3**: pure polygon geometry |
| 3. Pixel eraser + background | E1–E3: cut geometry, erase marks, exact outline cuts | **E3**: exact outline cuts |
| 4. Spec completion | G1: fills as walls, bucket recolours lines, clear to white, off-thread erase | became `packages/` |
| 0.2.0 | Drawing history and GIF export (SPEC §21) | built directly on `packages/` |

The commit history follows the rounds. It was assembled after the fact, so commit dates don't
reflect when each round was built.

## License

MIT
