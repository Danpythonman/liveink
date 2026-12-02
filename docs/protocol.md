# liveink wire protocol (v1)

How `<ink-canvas>` clients (`@liveink/canvas`) and a sync server (`@liveink/server`, or your own)
talk to each other.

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
| `type`   | string   | all     | `stroke` · `line` · `rect` · `ellipse` · `text` · `fill` · `inkshape` |
| `author` | string   | all     | author/user id |
| `color`  | string   | all     | CSS color |
| `z`      | number   | all     | paint order (ascending; ties broken by `id` string compare) |
| `width`  | number   | stroke, line, rect, ellipse, inkshape | stroke width in logical units (inkshape: the width of the ink it was cut from; informational, see §4.3) |
| `fill`   | string   | rect, ellipse (optional) | Interior fill colour (CSS). Absent, `""` or `"none"` = unfilled. Set by the paint bucket. |
| `rings`  | number[][] | fill, inkshape | Region rings, each flat `[x0, y0, x1, y1, …]` (≥ 3 points, implicitly closed), logical units, rounded to 0.01. Painted with the **even-odd** rule. |
| `points` | number[] | stroke  | flat `[x0, y0, x1, y1, …]` in logical units (a single point = dot) |
| `x1,y1,x2,y2` | number | line, rect, ellipse | drag start / end corner in logical units |
| `x, y`   | number   | text    | top-left of the first line |
| `text`   | string   | text    | `\n`-separated lines |
| `fontSize` | number | text    | logical units; line height = 1.25 × fontSize, baseline at 0.82 × fontSize |

Coordinates are logical page units (default page 1600 × 1000), independent of device size.

**Fill objects.** `{ id, type: "fill", author, color, z, rings }`. A fill is a static vector
region produced by the paint bucket: the free area around the tap, bounded by ink, grown a little
under the bounding ink so no halo shows. Moving or deleting the ink later does not change it.
Rendering order on every client:

1. the background
2. all fill-layer items, in ascending `z` / id order. These are `fill` objects (even-odd) and
   the interiors of rect/ellipse objects that have `fill` set. A shape's interior uses its
   centre-line geometry.
3. all ink, in ascending `z` / id order: strokes, shape outlines, `inkshape`s and text.

Fills are therefore always beneath ink, and newer fills are on top of older ones. Limits enforced
by clients: at most 20 000 rings and 600 000 coordinates per fill; rings with fewer than 3 points
are dropped. A recolour is a single-field update (`color`, or `fill` for shapes), so concurrent
recolours resolve last-writer-wins per field.
Clients ignore objects that fail validation (wrong types etc.), so a buggy peer cannot crash others.
Deletion = removing the key from `objects`. "Clear" = removing all keys in one transaction.
Undo/redo is purely client-side (Y.UndoManager restricted to the client's own transaction origin)
and is transmitted as normal updates.

The JSON export format (`toJSON()`) is `{ format: "ink-canvas", version: 1, width, height, background, objects: [...] }`
with the same fields, objects sorted by paint order.

### 4.1 Page settings

```
doc.getMap("page") : Y.Map
  "background" : string   // CSS colour of the page, 1–64 chars; absent = "#ffffff"
```

The background is document-level state, not an object: it is never erased or selected. It is set
in a client transaction with the client's own origin, so it is undone per user like any edit.
`toJSON()` writes it as the top-level `background` field; `loadJSON()` sets it from that field
(a file without it resets it to the default) in the same transaction that replaces the objects.

### 4.2 Pixel erase = ordinary edits

A pixel-erase gesture is committed by the erasing client as ordinary edits, grouped into one undo
step on that client; there is no erase object in the document. The reference client applies a
large erase as several small transactions (so its main thread never blocks), and peers receive them
as several `UPDATE`s; see §6. Let E be the swept area: the gesture's path
(the same points that were sent in `erase` messages, §6) ⊕ a disc of radius r (round caps and
joins). Then:

* a `stroke`, `line`, `rect` or `ellipse` whose ink meets E is **removed**, and each connected
  piece of `ink − E` is **added** as a new `inkshape` (new id, same `color`, `z`, `author`, and
  `width`). The ink is the shape's rendered centre-line (for a stroke the midpoint-quadratic
  curve, §4.3) offset by `width/2` with round caps and joins. So the stored result is exactly what
  the erasing client and its peers previewed;
* an `inkshape` that E meets gets `ink − E`: the largest piece **updates** its `rings` in place
  (same id); further pieces are **added** as new `inkshape`s; nothing left = **removed**;
* a filled rect/ellipse that is cut also yields a new `fill` object (colour = the shape's `fill`,
  same `z`) with E removed; if only its interior was touched, the shape keeps its id
  and gets `fill: ""` (= unfilled) instead of being removed;
* a cut `fill` gets its `rings` field **updated in place** (or the object is removed if empty);
* a touched `text` is removed.

Peers therefore need nothing special to render the result, and undo is the normal Yjs undo of
the erasing client's step.

### 4.3 `inkshape` objects

`{ id, type: "inkshape", author, color, z, width, rings }`: ink that the pixel eraser has cut,
stored as its exact outline. One object is one connected piece: its outer ring(s) and the holes
inside them (islands inside a hole are separate objects). Rings never cross each other or
themselves (they come out of a polygon clipper), so the even-odd and non-zero rules paint the
same area; clients paint with **even-odd**, like `fill`. An `inkshape` is **ink**, not a fill:

* it renders in the ink pass (step 3 above), filled with `color` (no stroke);
* it is a boundary for the paint bucket (its rings are its ink outline) and a tap on it is a tap
  on ink;
* it is selected, moved (all `rings` coordinates translated), deleted and object-erased like any
  ink; hit-testing is point-in-rings (even-odd) or within the tolerance of a ring edge;
* SVG export: `<path d="M…L…Z…" fill="<color>" fill-rule="evenodd"/>` in the ink part;
* `width` is the width of the stroke/shape it came from. It does not change the geometry (the
  shape is already an area, so it cannot be re-stroked thicker or thinner); the bucket uses it as
  the stroke width for its tuck rule. Missing → 2.

Geometry used by this client (other clients only need to render the rings): centre-lines are
flattened to ≤ 0.03 units (strokes: `p0`, then a quadratic from the previous junction through
control point `p[i]` to the midpoint of `p[i]`,`p[i+1]`, …, a straight segment to the last point;
one point = a disc), arcs to ≤ 0.02 units, the boolean operation runs on a 1/32-unit integer
grid, and every ring is simplified with Ramer–Douglas–Peucker at 0.1 units before rounding to 0.01.
Limits as for `fill` (20 000 rings, 600 000 coordinates).

### 4.4 Drawing history

```
doc.getArray("history") : Y.Array<JSON entry>   // append-only, oldest first
```

Each client appends one entry per completed local step, in its own transaction, under an origin
that its undo manager does not track (so undo never removes history). Entries are plain JSON:

```
{
  t:   number,            // ms since the epoch when the step finished, on the room clock (below)
  u:   string,            // author id ("" for a base)
  a:   "stroke" | "shape" | "text" | "erase" | "fill" | "move" | "delete" | "edit"
     | "clear" | "background" | "load" | "undo" | "redo" | "base",
  del?: string[],         // object ids removed          (applied 1st)
  add?: InkObject[],      // objects added, in full       (applied 2nd)
  upd?: { [id]: fields }, // fields changed on objects    (applied 3rd)
  bg?:  string | null,    // page background changed; null = default
  pt?:  { [strokeId]: number[] }, // pen strokes in add: ms since the stroke's first point, per point
  n?:   number            // base only: number of steps folded into it
}
```

An entry is the **result** of the step on the document (§4–4.2), so a replayer only applies diffs:
erase and fill geometry is never recomputed. Undo and redo are steps of their own, with the diff
that the undo made.

* **Order** is array order. **Time:** a client stamps `max(now + offset, t of the last entry)`,
  where `offset ≥ 0` is the largest `t − now` it has seen on a peer's entry as it arrived (a
  clock that is behind adopts the peer's). A replayer uses `t` only for the gaps between steps.
* **Base:** when a client records its first step into an empty history while the document already
  has content, it first appends `{ a: "base", add: <all objects>, bg, n: 0 }`.
* **Compaction:** when the entries other than the base exceed the cap (reference client: 2 MB of
  JSON), the client that appended replaces the oldest entries with one `base` holding the state
  they produce, keeping the newest steps that fit in half the cap.
* **Replay rule:** only a leading run of `base` entries counts, and of those the one with the
  largest `n`; any later `base` is ignored. Untrusted entries are validated like objects (§4).
* A client may not record at all (`history="off"`); the history then has gaps.

`exportHistory()` returns `{ format: "ink-canvas-history", version: 1, width, height, entries }`.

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
// in-progress stroke or shape, ~30 Hz while drawing
{ "k": "live", "c": 123456789,          // sender's awareness clientID
  "id": "q3k…",                         // id the object will have once committed
  "tool": "pen" | "line" | "rect" | "ellipse",
  "color": "#1f2328", "width": 4,
  "pts": [x, y, x, y, …],              // pen: points appended since last message; shapes: [x1,y1,x2,y2]
  "from": 120 }                         // pen: index in the flat array where `pts` starts
// stroke finished (committed or cancelled)
{ "k": "live-end", "c": 123456789, "id": "q3k…" }
```

```jsonc
// in-progress pixel-eraser gesture, ~30 Hz, and at least every 1 s while it lasts
{ "k": "erase", "c": 123456789, "id": "q3k…",   // gesture id (not an object id)
  "r": 10,                                     // eraser radius, logical units (0 < r ≤ 500)
  "pts": [x, y, x, y, …],                      // centre-line points appended since last message
  "from": 120 }                                // index in the flat array where `pts` starts
// the gesture ends with { "k": "live-end", "c": …, "id": "q3k…" }, sent right AFTER the UPDATE(s)
// that commit the cut (or after nothing, if nothing was erased / the gesture was cancelled)
```

The reference client computes the cut off its main thread after pen-up and applies it as a series
of small `UPDATE`s (one undo step for the sender; to peers they are ordinary updates). So there can
be a delay between the gesture's last `erase` message and `live-end`, and several `UPDATE`s in
between, each holding part of the cut. Receivers keep the mask until `live-end`; the reference
client also holds its own redraw until then (the mask already shows the result).

Receivers of `erase` mask the swept path (width 2r, round caps/joins) on their rendering of the
document: the ink is cleared and fills show the background colour. They drop the mask on
`live-end` (by then the committing UPDATE has been applied, because the server relays in order),
when the sender's awareness disappears, or after 5 s without messages (a cut normally lands well within
that; on a very large wipe on a slow device the mask may drop a moment early).

Receivers draw live strokes on their live layer, drop one when an object with the same `id`
appears in the document or `live-end` arrives, when the sender's awareness disappears, or after
5 s without updates. Unknown `k` values must be ignored.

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
