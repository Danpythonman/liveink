# Variant A wire protocol (v1)

A server-ordered operation log over a single WebSocket per client. All frames are
**UTF-8 JSON text frames**, one message object per frame, each with a string `type`.
Binary frames are rejected. The reference server lives in `src/server/server.ts`; the
client side in `src/client/store.ts`. Types are in `src/shared/protocol.ts` and
`src/shared/model.ts`.

## 1. Document model

A room's document is a set of objects keyed by `id`. Render order is ascending `z`,
ties broken by `id` (plain string comparison). All coordinates are logical page units.

```ts
interface Base   { id: string; author: string; z: number; color: string }   // id, author ≤ 64 chars; color ≤ 64 chars (any CSS color)
interface Stroke extends Base { type: 'stroke'; width: number; points: number[] } // flat [x0,y0,x1,y1,...], even length ≥ 2, ≤ 40000 numbers
interface Shape  extends Base { type: 'line'|'rect'|'ellipse'; width: number; x1: number; y1: number; x2: number; y2: number } // rect/ellipse: bounding box corners
interface Text   extends Base { type: 'text'; x: number; y: number; size: number; text: string } // (x,y) = top-left; 1..2000 chars; '\n' = line break
```

Numbers must be finite with |v| ≤ 1e6; `width` and `size` > 0. Unknown fields are dropped.

### Operations

There is exactly one operation shape:

```ts
interface Op { put?: InkObject[]; del?: string[] }
```

Applying an op: first remove every id in `del` (missing ids are ignored), then insert or
**replace whole** each object in `put`. An op therefore fully determines the resulting
value of every id it touches, which is what makes optimistic overlay and undo simple.
All user actions map onto it:

| Action | Op |
|---|---|
| finish stroke / shape / text | `put: [obj]` |
| move selection, edit text | `put: [modified objs]` (same ids) |
| erase, delete selection | `del: [ids]` |
| clear | `del: [every id the client currently sees]` |
| import JSON | `del: [all visible ids], put: [imported objs]` |
| undo / redo | `put`/`del` restoring the previous values of the touched ids |

## 2. Messages

### Client → server

| type | fields | meaning |
|---|---|---|
| `hello` | `v: 1`, `room: string` (`[A-Za-z0-9_-]{1,64}`), `clientId: string` (`[A-Za-z0-9_-]{1,64}`), `user?: {id?, name?, color?}` | Join (or re-join) a room. May be sent again on the same socket to resync or switch room. |
| `op` | `opId: number` (positive integer, strictly increasing per `clientId`), `op: Op` | Submit an operation. |
| `live` | `id: string`, and one of `obj: InkObject` / `pts: number[]` / `end: true` | Ephemeral in-progress preview. Not stored, not sequenced. |
| `ping` | – | App-level keepalive; server answers `pong`. |

### Server → client

| type | fields | meaning |
|---|---|---|
| `welcome` | `seq: number`, `objects: InkObject[]`, `acked: number`, `peers: Peer[]` | Full snapshot at sequence `seq`. `acked` = highest `opId` from this `clientId` the server has applied (0 if none). |
| `op` | `seq: number`, `from: clientId`, `opId: number`, `op: Op` | A sequenced op. Sent to **every** client in the room, including the author (that copy is the author's ack). |
| `reject` | `opId: number`, `reason: string` | The op was invalid and was **not** applied. It still counts as consumed (`acked` advances). |
| `peers` | `peers: Peer[]` | Presence list, sent to all on any join/leave. `Peer = {clientId, name, color}`. |
| `live` | `from: clientId`, `id`, `obj?` / `pts?` / `end?` | Relayed preview from another client (never echoed to the sender). |
| `error` | `reason: string` | Bad message (malformed JSON, unknown type, not joined, bad room id, unsupported version…). The connection stays open. |
| `pong` | – | Reply to `ping`. |

## 3. Ordering and consistency

* The server is the single source of order. Each accepted op increments the room's
  `seq` by exactly 1 and is broadcast as `op {seq, …}`. All clients apply ops in `seq`
  order to their **confirmed** state, so confirmed states are identical at equal `seq`.
* Messages on one socket are processed strictly in order (the server serialises a
  connection's handling even across the async room load in `hello`).
* A client that receives `op` with `seq ≠ lastSeq + 1` must resync by sending `hello`
  again (cannot happen with the reference server on a single socket, but is handled).
* Ops with `seq ≤ lastSeq` are duplicates and are ignored.

### Optimistic local apply (client)

The client keeps `confirmed` (server state at `seq`) plus a FIFO of **pending** local ops
(`opId`, `op`). The visible document is `confirmed` with, for each id written by any
pending op, the value written by the **latest** pending op (an overlay). Because ops write
whole values, this equals "replay pending ops on top of confirmed" — the rebase is
just re-deriving the overlay. On receiving:

* `op` from another client → apply to `confirmed`; the overlay still wins for ids the client has pending writes to.
* `op` with `from === myClientId` → apply to `confirmed`, drop that `opId` from pending, rebuild overlay.
* `reject` → drop that `opId` from pending, rebuild overlay (the local change visibly reverts).

When all pending ops are acked, every client's visible doc equals the server doc.
Concurrent writes to the same id resolve as last-writer-wins **in server order**.

## 4. Join / resync / reconnect flow

```
client                               server
  |-- hello {room, clientId} ------->|  load room (storage) if not in memory
  |<------------- welcome {seq, objects, acked, peers}
  |                                   |-- peers {…} --> everyone else
  |  drop pending ops with opId ≤ acked (already applied; their ack was lost)
  |  re-send remaining pending ops in order
  |-- op {opId, op} ----------------->|  if opId ≤ last opId for clientId: ignore (duplicate)
  |                                   |  else validate → apply → seq++ → broadcast
  |<------------- op {seq, from, opId, op}   (to all, incl. author)
```

* A client keeps the same `clientId` for the lifetime of the page and keeps `opId`
  increasing across reconnects. The server remembers the last `opId` per `clientId`
  (persisted with the room; the most recent 1000 clients per room), so a resend after a
  lost ack is applied exactly once.
* Edits made while offline simply accumulate as pending ops and are sent after the next
  `welcome`. Reconnect uses exponential backoff (0.5 s doubling to 10 s, ±25 % jitter),
  plus an immediate retry on the browser `online` event / tab becoming visible.
* If a second socket joins with a `clientId` already present in the room, the server
  terminates the older socket (half-open connection after a network switch).
* Every resync is a full snapshot (no incremental catch-up). Simple and robust; costs
  bandwidth for very large rooms.

## 5. Live previews

* Start of a stroke/shape: `live {id, obj}` with the object so far.
* Stroke continuation: `live {id, pts}` with only the **new** points (append). Clients send
  at most one `live` per 50 ms per gesture.
* Shapes resend `live {id, obj}` (they are small).
* Abort (palm rejected mid-stroke, Escape, tiny shape): `live {id, end: true}`.
* The final `op` that `put`s or `del`s the same `id` replaces the preview. Receivers also
  drop previews from peers that left and previews not updated for 15 s.
* `pts` for an unknown `id` are ignored (preview is best effort).

## 6. Per-user undo

Undo is purely client-side. For each local action the client records the **previous
value** (object or "absent") of every id the op touches, as seen in its visible state.
Undo sends a normal `op` restoring those values and pushes the then-current values onto
the redo stack. Hence:

* Undo never touches ids the user's own action did not touch — other users' work is safe.
* Undoing a clear restores exactly what that user cleared (concurrently added objects stay).
* If a peer later modified the same object, undo restores this user's prior version (LWW).
* Entries that would change nothing (e.g. the stroke was already erased by a peer) are skipped.
* One eraser drag is grouped into a single undo step.

## 7. Limits and error handling (reference server)

* Max frame size 8 MiB (`ws` `maxPayload`); larger frames close that socket with code 1009.
* Malformed JSON, unknown `type`, invalid `hello`, `op` before `hello` → `error`, socket stays open.
* Invalid op content (bad object, too many objects, bad ids) → `reject {opId}`; nothing applied.
* Invalid `live` messages are silently dropped.
* Max 20 000 objects per op, 40 000 numbers per stroke, 2 000 chars per text, 4 000 numbers per `live.pts`.
* WebSocket protocol pings every 30 s; sockets that miss one round are terminated.
* Handler exceptions are caught per message and answered with `error: internal error`.

## 8. Persistence

`RoomStorage { load(room): RoomData | null; save(room, data) }` with
`RoomData = { seq, objects, clients: {clientId: lastOpId} }`. The server saves a snapshot
debounced 500 ms after changes and when the last client leaves / on shutdown. Default:
`FileStorage` writing `data/<room>.json` atomically; `MemoryStorage` for tests
(`INK_STORAGE=memory`).
