# Variant E2 wire protocol (v1)

The wire protocol is unchanged from variants C and F1. Inside the Yjs document E2 adds (on top of
F1's `fill` object type and the shapes' `fill` field):

* a new object type **`erase`** (a pixel-eraser gesture, "erase mark") — §4.1,
* an optional **`erased`** field on any visible object (bound erase masks) — §4.2,
* a document-level map **`meta`** with the page **`background`** colour — §4.3,
* a new `tool: "erase"` value for the ephemeral live message — §6.

The server needs no changes, because it never interprets objects.

This document is enough to write a compatible server (or client) in another language.
The document model is a [Yjs](https://github.com/yjs/yjs) CRDT; any Yjs-compatible
library can be used on the server (`yjs` in JS, `yrs`/`y-crdt` in Rust, `pycrdt`/`ypy` in Python,
`y-octo`, …). The server does **not** need to understand drawings: it merges Yjs updates,
relays presence, and stores bytes.

## 1. Transport

* One WebSocket per client per room: `ws://<host>:<port>/ws` (`wss://` behind TLS).
* **Binary frames only.** Text frames are answered with a non-fatal `ERROR text-frame` and ignored.
* Each WebSocket message is exactly one *frame*:

  ```
  +---------+---------------------------+
  | type u8 | payload (0..N bytes)      |
  +---------+---------------------------+
  ```

* JSON payloads are UTF-8 JSON **objects** (not arrays/scalars), max 64 KiB.
* Max frame size 16 MiB (server closes the socket with code 1009 above that).
* The component accepts any `InkTransport` (an ordered, reliable, binary, reconnecting pipe), so a
  host can carry the very same frames over something other than WebSocket.

## 2. Frame types

| Hex  | Name          | Direction | Payload |
|------|---------------|-----------|---------|
| 0x00 | `HELLO`       | C → S     | JSON `{ "v": 1, "room": string, "user"?: { "id"?: string, "name"?: string, "color"?: string } }` |
| 0x01 | `WELCOME`     | S → C     | JSON `{ "v": 1, "room": string, "serverTime": number }` |
| 0x02 | `PING`        | C → S     | any bytes (≤ 64 echoed) |
| 0x03 | `PONG`        | S → C     | same bytes as the PING |
| 0x10 | `SYNC_STEP1`  | C ↔ S     | Yjs **state vector** (`Y.encodeStateVector(doc)`) |
| 0x11 | `SYNC_STEP2`  | C ↔ S     | Yjs **update** with everything the other side lacks (`Y.encodeStateAsUpdate(doc, theirStateVector)`) |
| 0x12 | `UPDATE`      | C ↔ S     | Incremental Yjs **update** (v1 encoding, as emitted by `doc.on('update')`) |
| 0x20 | `AWARENESS`   | C ↔ S     | y-protocols awareness update (`encodeAwarenessUpdate`, see §5) |
| 0x30 | `EPHEMERAL`   | C ↔ S     | JSON object, relayed verbatim to the *other* members of the room; never stored (see §6) |
| 0x7F | `ERROR`       | S → C     | JSON `{ "code": string, "message": string, "fatal": boolean }` |

Unknown frame types received by a **client** must be ignored (forward compatibility).
Unknown types received by the **server** produce a non-fatal `ERROR unknown-type`.

All Yjs payloads use the **v1** update encoding (`encodeStateAsUpdate`, not `…V2`).

## 3. Connection / join / resync flow

```
Client                                         Server
  | -- WS connect /ws ------------------------> |
  | -- HELLO {v:1, room, user} ---------------> |   validate; load room (async) — frames that
  | -- SYNC_STEP1 (client state vector) ------> |   arrive meanwhile are queued, in order
  | -- AWARENESS (own state) -----------------> |
  | <------------------------------ WELCOME --- |
  | <------- SYNC_STEP1 (server state vector) - |
  | <--- AWARENESS (all known peers' states) -- |   (only if any)
  | <-- SYNC_STEP2 (what the client lacks) ---- |   reply to the client's STEP1
  | -- SYNC_STEP2 (what the server lacks) ----> |   reply to the server's STEP1  ← offline edits
  |                                             |
  | <=========== UPDATE / AWARENESS / EPHEMERAL in both directions ==========> |
```

Rules:

1. `HELLO` **must** be the first frame. Anything else first → fatal `ERROR not-joined`.
   (`PING` is allowed at any time.)
2. A connection belongs to exactly one room for its lifetime; a second `HELLO` → non-fatal
   `ERROR already-joined`. To switch rooms open a new connection.
3. Either side answers every `SYNC_STEP1` with a `SYNC_STEP2`. The client sends `SYNC_STEP1`
   immediately after `HELLO`, the server sends its own after `WELCOME`. Because Yjs updates are
   idempotent and commutative, this two-way exchange is all that is needed after *any*
   (re)connect: edits made while offline are contained in the client's `SYNC_STEP2`.
4. The client considers itself **synced** after applying the server's `SYNC_STEP2`.
5. Server applies client `SYNC_STEP2`/`UPDATE` to the room document and broadcasts the
   resulting update as `UPDATE` to all *other* connections of the room (never echoed to the sender).
6. Clients send every local Yjs update as `UPDATE` while connected. Updates produced while
   disconnected are simply not sent; the next resync carries them.
7. Ordering: the server processes the frames of one connection strictly in order, and
   relays to each receiver in the order it processed them. Clients rely on this only for
   cosmetic purposes (an `EPHEMERAL live-end` arriving after the `UPDATE` that commits the same stroke).

### Reconnect (client side, reference implementation)

* Exponential backoff with jitter: 400 ms × 1.8ⁿ, capped at 10 s, ±25 % jitter; reset on success.
* Immediate retry on `online` and when the page becomes visible again.
* Heartbeat: `PING` every 10 s; if no `PONG` within ~8 s the socket is considered half-open
  (typical after a tablet sleeps) and is replaced.
* On every reconnect the full flow in §3 is repeated (HELLO, STEP1, AWARENESS).
* The server additionally sends WebSocket-level pings every 30 s and terminates dead sockets.

## 4. Document schema (inside the Yjs doc)

```
doc.getMap("objects") : Y.Map< id: string, Y.Map<field, value> >
```

Every value of `objects` is a nested `Y.Map` whose fields are the object's properties
(so concurrent edits of *different* fields of one object merge; the same field is last-writer-wins).

| field    | type     | objects | meaning |
|----------|----------|---------|---------|
| `id`     | string   | all     | equals the key in `objects` |
| `type`   | string   | all     | `stroke` · `line` · `rect` · `ellipse` · `text` · `fill` · `erase` |
| `author` | string   | all     | author/user id |
| `color`  | string   | all     | CSS color |
| `z`      | number   | all     | paint order (ascending; ties broken by `id` string compare) |
| `width`  | number   | stroke, line, rect, ellipse, erase | stroke width in logical units (erase: eraser diameter) |
| `points` | number[] | stroke, erase | flat `[x0, y0, x1, y1, …]` in logical units (a single point = dot) |
| `x1,y1,x2,y2` | number | line, rect, ellipse | drag start / end corner in logical units |
| `x, y`   | number   | text    | top-left of the first line |
| `text`   | string   | text    | `\n`-separated lines |
| `fontSize` | number | text    | logical units; line height = 1.25 × fontSize, baseline at 0.82 × fontSize |
| `fill`   | string   | rect, ellipse (optional) | CSS colour of the shape's interior (set by the paint bucket). Absent = unfilled. Removing the fill deletes the key. |
| `rings`  | number[][] | fill  | closed polygons, each flat `[x0, y0, x1, y1, …]` (≥ 3 points, implicitly closed), logical units, rounded to 0.01 |
| `erased` | number[][] | all but erase (optional) | bound erase masks: each entry `[width, x0, y0, x1, y1, …]` (§4.2). Absent = none. |

### 4.1 Erase marks (`type: "erase"`)

One pixel-eraser gesture, written once at pen-up (one transaction = one undo step of its author).
Fields: `id`, `type`, `author`, `color` (unused, `"#000000"`), `z`, `width`, `points`.

* **Geometry:** the swept area is the centre-line `points`, smoothed exactly like a stroke
  (midpoint quadratic Béziers, see `strokePath`), stroked at `width` with round caps and joins.
  A single point is a disc of diameter `width`.
* **Semantics:** it removes (masks) the swept area from **every visible object with a lower paint
  order** (z, ties by id), on both paint layers. Objects with a higher paint order are not affected.
  It never affects the page background. It is not visible and not selectable.
* **Paint algorithm** (both layers, each starting transparent):
  ```
  for o in objects sorted by (z, id):
    if o.type == 'erase': fillLayer.destinationOut(o); inkLayer.destinationOut(o)
    else:
      if o is a fill object or a rect/ellipse with `fill`: fillLayer.paint(fill part of o, masked by o.erased)
      if o is not a fill object:                         inkLayer.paint(ink part of o,  masked by o.erased)
  output = background, then fillLayer, then inkLayer (source-over)
  ```
  SVG equivalent: wrap everything painted so far in a layer in `<g mask="url(#m)">`, where `m` is a
  `<mask maskUnits="userSpaceOnUse">` with a white page-sized rect and the mark's path stroked
  black; consecutive marks may share one mask.
* **Paint bucket:** the boundary raster is built in the same order; an erase mark clears the
  raster cells under its swept area, so erased gaps in outlines leak.
* **Hit-testing:** a point of an object is not hittable if it lies in the swept area of a newer
  mark (or of one of its own `erased` masks).
* **Validation (readers):** `points` must be numbers, 1–100,000 points (odd trailing value dropped);
  `width` clamped to 0.5–1000; invalid → object ignored.
* **Removal:** undo of the author, Clear, or deletion as an "orphan" (see §4.2).

### 4.2 Bound masks (`erased` field)

Written when objects that are (partly) erased are **moved**, so they keep their erased look:

* every moved object gets `erased` = its previous `erased` entries plus, for every erase mark that
  is newer than it and overlaps its bounds, `[mark.width, ...mark.points]`; all translated by the
  move along with the object's geometry. Each entry is painted like an erase mark but masks only
  that object (any paint order).
* if any newer erase mark overlaps the object's **new** bounds, the object also gets a new `z`
  (above everything), so that mark doesn't cut into it.
* erase marks that afterwards overlap no older visible object ("orphans") are deleted.
* All of it happens in one transaction (one undo step). Deleting objects also deletes the marks
  they orphan, in the same transaction.
* Validation: ≤ 2,000 entries and ≤ 200,000 numbers per object; an entry needs a width and ≥ 1
  point (width clamped to 0.5–1000); non-numeric entries are dropped.

### 4.3 Page background (`meta` map)

```
doc.getMap("meta") : Y.Map<string, unknown>
  "background" : string   CSS colour of the page, ≤ 64 chars (absent = "#ffffff")
```

Set with one transaction by the acting client (one undo step of that client; the UndoManager tracks
both `objects` and `meta`). It is not an object: no eraser affects it and erased areas reveal it.
Clear does not change it. Exports paint it unless a transparent export is requested.

### Fill objects (`type: "fill"`)

A paint-bucket region, created once and **static** after that: it does not follow later edits to
the ink that bounded it. Fields: `id`, `type`, `author`, `color`, `z`, `rings`.

* **Fill rule: even-odd**, applied over all rings together. The writer stores the outer contour
  first and holes after (largest |area| first), but readers must not rely on the order or on the
  orientation. The contours don't cross, so non-zero with the stored orientations gives the same
  result; even-odd is the defined rule. SVG: `<path d="M…Z M…Z" fill-rule="evenodd">`. Canvas:
  `ctx.fill(path, 'evenodd')`.
* **Paint order:** renderers paint in two passes. First, all `fill` objects and the interiors of
  rect/ellipse objects that have a `fill` field, in ascending `z` (ties by `id`). Then all other
  objects (strokes, outlines, text), in ascending `z`. So fills are always beneath ink, and among
  fills newer `z` is on top.
* A rect/ellipse interior fill covers the geometric shape up to its outline's centre-line, and
  the outline is painted over it.
* The region already extends under the boundary ink by up to 2 units, stopping at thin lines'
  centre-lines, so renderers must **not** stroke or inflate it.
* **Validation (readers):**
  * at most 5,000 rings and 400,000 numbers per fill
  * non-finite numbers make the whole object invalid
  * rings with fewer than 3 points are dropped
  * a fill without rings is invalid
* **Edits:**
  * Recolor = set `color` (fill) or `fill` (shape) in one transaction.
  * Move = rewrite `rings` translated.
  * Delete = remove the key.
  * Each is one undo step of the acting client.


Coordinates are logical page units (default page 1600 × 1000), independent of device size.
Clients ignore objects that fail validation (wrong types etc.), so a buggy peer cannot crash others.
Deletion = removing the key from `objects`. "Clear" = removing all keys in one transaction.
Undo/redo is purely client-side (Y.UndoManager restricted to the client's own transaction origin)
and is transmitted as normal updates.

The JSON export format (`toJSON()`) is `{ format: "ink-canvas", version: 1, width, height, background?, objects: [...] }`
with the same fields, objects sorted by `z` (fill objects included; renderers apply the two-pass
order above; erase marks included and applied as in §4.1). `background` is present only when the
document stores one; `loadJSON` sets it, or removes the stored value when absent. Older readers
that don't know `fill`/`erase` skip those objects, because unknown types fail validation, and
ignore the extra `fill`/`erased` keys — they would show erased content un-erased.

## 5. Awareness (presence)

Standard [y-protocols awareness](https://github.com/yjs/y-protocols) binary encoding:

```
varUint  count
repeat count:
  varUint   clientID      (the Yjs doc clientID of that tab)
  varUint   clock         (monotonic per clientID)
  varString stateJSON     (JSON text, or "null" = client left)
```

(`varUint` / `varString` = lib0 encoding: LEB128-style unsigned varint; string = varUint byte length + UTF-8.)

State used by this component:

```json
{ "user": { "id": "abc", "name": "Calm Otter", "color": "#30a46c" },
  "cursor": { "x": 812.4, "y": 233.1, "ptype": "pen", "down": false, "tool": "pen" } }
```

`cursor` is `null` when the pointer left the canvas. Cursor updates are throttled to 20 Hz.
Clients re-send their state every ~15 s (awareness renewal); states not renewed for 30 s are dropped.

Server duties:

* Keep an awareness instance per room. Apply incoming updates, remember which clientIDs each
  connection announced, broadcast each applied update to the room's other connections.
* On `HELLO` send the full current awareness of the room (if non-empty).
* When a connection closes, mark its clientIDs as removed (state `null`, clock+1) and broadcast that.

A server that does not want to decode awareness may instead relay `AWARENESS` frames verbatim to
the other connections and cache the last frame per connection for newcomers; it then has to
synthesize a "removed" update on disconnect, so decoding is recommended.

## 6. Ephemeral messages (live strokes)

`EPHEMERAL` payloads are JSON objects relayed verbatim (the server only checks it is a JSON object
≤ 64 KiB). Defined kinds (`k`):

```jsonc
// in-progress stroke, shape or pixel-erase gesture, ~30 Hz while drawing
{ "k": "live", "c": 123456789,          // sender's awareness clientID
  "id": "q3k…",                         // id the object will have once committed
  "tool": "pen" | "line" | "rect" | "ellipse" | "erase",
  "color": "#1f2328", "width": 4,       // erase: width = eraser diameter, color unused
  "pts": [x, y, x, y, …],              // pen/erase: points appended since last message; shapes: [x1,y1,x2,y2]
  "from": 120 }                         // pen/erase: index in the flat array where `pts` starts
// stroke finished (committed or cancelled)
{ "k": "live-end", "c": 123456789, "id": "q3k…" }
```

Receivers draw live strokes on their live layer, drop one when an object with the same `id`
appears in the document or `live-end` arrives, when the sender's awareness disappears, or after
5 s without updates. Unknown `k` values must be ignored.

A live `erase` is shown by cutting its path (so far) out of the receiver's committed content, as if
it were a mark on top of everything. When it is dropped without a committed `erase` object with the
same `id` (cancelled gesture, peer gone, timeout) the receiver repaints the area to undo the preview.
The committed mark gets its `z` at pen-up, so content committed by others during the gesture ends up
beneath it.

## 7. Errors

| code | fatal | when |
|------|-------|------|
| `not-joined` | yes | first frame was not `HELLO` |
| `bad-hello` | yes | HELLO payload is not a JSON object |
| `version` | yes | `v` ≠ 1 |
| `bad-room` | yes | room is not a 1–128 char string without control chars |
| `join-failed` | yes | storage failure while opening the room |
| `queue-overflow` | yes | > 1000 frames sent before the join completed |
| `rate-limit` | first: no, later: yes | > 600 frames/s (frames over the limit are dropped; > 3× → close) |
| `already-joined` | no | second HELLO |
| `bad-frame` | no | empty frame |
| `text-frame` | no | text WebSocket frame |
| `bad-update` | no | Yjs update could not be applied |
| `bad-awareness` | no | awareness update could not be decoded |
| `bad-ephemeral` | no | EPHEMERAL payload not a JSON object ≤ 64 KiB |
| `unknown-type` | no | unknown frame type |
| `internal` | no | unexpected server exception while handling a frame |

After a fatal error the server closes the socket with code 1008; the reference client stops
reconnecting and reports `disconnected`. Clients must treat any other close as transient and reconnect.

## 8. Persistence (reference server)

* One `Y.Doc` per active room, loaded via `RoomStorage.loadRoom(room)` on first join.
* Saved as a full snapshot (`Y.encodeStateAsUpdate(doc)`) via `saveRoom(room, bytes)` 500 ms after
  the last change (at most 5 s after the first unsaved change), when the last client leaves, and on shutdown.
* Rooms are unloaded 30 s after the last client left.
* `FileStorage` writes `./data/<slug>-<sha256(room)[0..16]>.ydoc` atomically (temp file + rename);
  `MemoryStorage` keeps bytes in a Map (`STORAGE=memory npm start`).

```ts
interface RoomStorage {
  loadRoom(room: string): Promise<Uint8Array | null>;
  saveRoom(room: string, state: Uint8Array): Promise<void>;
  deleteRoom?(room: string): Promise<void>;
}
```

Because the stored snapshot includes Yjs tombstones/state vectors, a client that was offline for
days can still merge its edits correctly when it reconnects.

## 9. Other HTTP endpoints (same port)

* `GET /healthz` → `{ ok, rooms, protocol }`
* `GET /api/info` → `{ addresses: [LAN IPv4…], port, protocol }` (used by the demo to show a typeable LAN link)
* everything else: static files of the demo (`dist/public`).
