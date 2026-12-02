# Changelog

Both packages are versioned together.

## 0.2.0

- **Drawing history and replay.** Every completed step (stroke, shape, text, erase, fill, move,
  delete, clear, background, undo, redo) is recorded with its timing into the room's shared
  document, so it syncs and is saved with the room. Pen strokes keep per-point timing.
- `exportHistory()` returns the timed list of steps; `exportGIF()` replays it as an animated GIF
  in the browser (`fps`, `speed`, `maxPause`, `endHold`, `scale`/`maxSize`, `onProgress`, `signal`).
- `historyToGIF()` (main entry) and `HistoryReplay` (`/core`) for hosts that build their own
  player or export.
- `history="off"` attribute / `recordHistory` property; `historyLimit` (default 2 MB) folds the
  oldest steps into a starting snapshot.
- Protocol: no wire change; the history is a new `Y.Array("history")` in the document
  ([protocol.md §4.4](docs/protocol.md)).
- Bundles `gifenc` (MIT), the GIF encoder (~10 KB); no new runtime dependency.

## 0.1.0

First release: `<ink-canvas>` with palm rejection, live sync, per-user undo, paint bucket,
pixel eraser, page background; `@liveink/server` reference server and CLI.
