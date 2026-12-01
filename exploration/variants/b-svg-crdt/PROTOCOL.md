# Protocol `ink-y/1` (variant B)

A small, documented framing around **Yjs** document updates plus a JSON presence
("awareness") channel, carried over a WebSocket. It is meant to be easy to re-implement:
a compatible server needs a WebSocket library, JSON, and either a Yjs implementation
(Yjs for JS, [`yrs`/`y-crdt`](https://github.com/y-crdt/y-crdt) for Rust/Python/…) **or** none
at all (see §7, "dumb relay" servers).

Reference implementations: client `src/core/provider.ts`, codec `src/core/protocol.ts`,
server `server/server.ts`.

## 1. Transport

* WebSocket endpoint: `ws://<host>:<port>/ws` (reference server; any path works for custom hosts).
* **Every message is one binary frame.** Text frames are not part of the protocol; the
  reference server answers them with an `error` (`bad-frame`) and ignores them.
* Frame layout: `[type: u8][payload…]`

| type | name            | direction | payload |
|------|-----------------|-----------|---------|
| 0x01 | `CONTROL`       | both      | UTF-8 JSON object with a string `type` (§3) |
| 0x02 | `SYNC_REQUEST`  | C → S     | client's Yjs **state vector** (`Y.encodeStateVector`, v1 encoding) |
| 0x03 | `SYNC_RESPONSE` | S → C     | `varuint(svLen)` · server state vector (`svLen` bytes) · Yjs **update** (v1) |
| 0x04 | `UPDATE`        | both      | one Yjs **update** (v1 encoding, `Y.encodeStateAsUpdate` / `doc.on('update')` format) |
| 0x05 | `AWARENESS`     | both      | UTF-8 JSON awareness message (§4) |

`varuint` is unsigned LEB128 (7 bits per byte, low bits first, high bit = continuation) — the
same encoding lib0/Yjs use.

Limits enforced by the reference server (a compatible server may choose its own):

| limit | value |
|---|---|
| max frame size | 8 MiB (WebSocket `maxPayload`; oversize closes with 1009) |
| max CONTROL / AWARENESS JSON | 16 KiB |
| room id | `/^[A-Za-z0-9_-]{1,64}$/` |
| frames / second / connection | 400 (excess dropped + one `rate-limited` error; 5 consecutive bad seconds → close) |
| clients per room | 100 |
| hello timeout | 10 s after connect |

## 2. Session flow

```
Client                                   Server
  | -- CONTROL {type:"hello", v:1, room, clientId, user} -->|  (must be the first frame)
  |<-- CONTROL {type:"welcome", v:1, room, peers} ----------|
  |<-- AWARENESS (one per other present peer) -------------|
  | -- SYNC_REQUEST (client state vector) ----------------->|
  |<-- SYNC_RESPONSE (server SV, diff for the client) ------|
  | -- UPDATE (diff for the server: everything it lacks) -->|  (omitted if empty)
  | -- AWARENESS (own presence) --------------------------->|
  |                    … live phase …                       |
  | <-> UPDATE / AWARENESS / CONTROL ping/pong              |
```

1. **hello** – `clientId` is the Yjs `doc.clientID` of the client's document (a uint53). It is
   also the awareness key. `user = {id, name, color}`; the server sanitizes these (id ≤ 64,
   name ≤ 48 chars, color must be `#rgb…#rrggbbaa`).
2. **welcome** – sent once the room is loaded. `peers` = number of other connections.
   Frames the client sends after `hello` but before `welcome` are queued by the server and
   processed after joining (clients normally wait).
3. **SYNC_REQUEST / SYNC_RESPONSE** – standard Yjs state-vector exchange. The server replies
   with `Y.encodeStateAsUpdate(roomDoc, clientSV)` and its own `Y.encodeStateVector(roomDoc)`.
   If the client's state vector is empty or unparsable the server sends its full state.
4. **Client diff** – after applying the response, the client sends
   `Y.encodeStateAsUpdate(doc, serverSV)` as an `UPDATE`. This is how **offline edits are
   never lost**: anything made while disconnected (or not yet acknowledged) is included.
   If the server state vector in the response is **empty** (length 0), the client must send its
   **full** state (`Y.encodeStateAsUpdate(doc)`); this lets Yjs-less servers participate (§7).
   An "empty" update is the two bytes `00 00` and is not sent.
5. **Live phase** – each local Yjs transaction produces an update; the client batches them for
   ~30 ms and sends one merged `UPDATE` (`Y.mergeUpdates`). While not synced (between
   connect and SYNC_RESPONSE, or while disconnected) the client sends **no** updates — the
   diff in step 4 covers them. Updates are idempotent and commutative, so ordering between
   clients does not matter for convergence.

### Server handling of `UPDATE`

1. Validate (`Y.decodeUpdate` must succeed), apply to the room document.
2. Relay the **same bytes** to every *other* connection in the room.
3. Persist (debounced, see §6).
Invalid updates are answered with `error/bad-update` and not relayed; the connection stays open.

## 3. CONTROL messages

```jsonc
{"type":"hello","v":1,"room":"demo","clientId":123456789,"user":{"id":"u-abc","name":"Teal Otter","color":"#22c55e"}}
{"type":"welcome","v":1,"room":"demo","peers":2}
{"type":"error","code":"bad-update","message":"…","fatal":false}
{"type":"ping","t":1732700000000}   // either side; the receiver answers with pong echoing t
{"type":"pong","t":1732700000000}
```

Error codes: `bad-frame`, `bad-json`, `bad-hello`, `bad-room`, `version`, `not-joined`,
`too-large`, `rate-limited`, `bad-update`, `bad-awareness`, `room-full`, `server-error`.
If `fatal` is true the server closes the socket right after (close code 1008, or 1009 for size).
Clients treat `bad-room`, `version` and `bad-hello` as permanent (stop reconnecting) and
everything else as transient.

Unknown `type` values are a `bad-json` error (non-fatal once joined).

## 4. Awareness (presence, remote cursors)

```jsonc
{
  "clientId": 123456789,          // must equal the hello clientId (else error bad-awareness)
  "clock": 17,                    // strictly increasing per client; receivers drop clock <= last seen
  "state": {                      // or null = peer left
    "user": {"id":"u-abc","name":"Teal Otter","color":"#22c55e"},
    "cursor": {"x": 812, "y": 403} ,   // logical page units, or null when off-page
    "tool": "pen", "color": "#1f2328", "drawing": true
  }
}
```

* Clients send their state after syncing, on change (throttled to ≤ 20/s) and as a
  keep-alive with every heartbeat (15 s). Extra keys are allowed and relayed unchanged.
* The server remembers the latest state per `clientId`, sends all of them to a newly joined
  client right after `welcome`, relays every awareness frame to the other connections, and
  when a connection closes broadcasts `{clientId, clock: last+1, state: null}` for it — but
  only if that entry still belongs to the closing connection (a client that reconnected
  quickly under the same `clientId` keeps its presence).
* Clients expire remote states not refreshed for 45 s, and clear all remote states when
  their own connection drops.

## 5. Document schema (inside the Yjs doc)

Everything lives in `doc.getArray("objects")`: a `Y.Array<Y.Map>` whose order is the z-order.

| key | type | notes |
|---|---|---|
| `id` | string | random, unique, `[a-z0-9]{16}` |
| `type` | `"stroke" \| "line" \| "rect" \| "ellipse" \| "text"` | never changes |
| `author` | string | user id of the creator |
| `color` | string | CSS color (`#hex`, name, `rgb()/hsl()`) |
| `width` | number | stroke width in logical units |
| `dx`, `dy` | number | translation applied by moves (LWW per key) |
| `points` | `Y.Array<int>` | strokes only: flat `x0,y0,x1,y1,…` in **tenths** of a logical unit; appended live while drawing |
| `x1,y1,x2,y2` | number | line |
| `x,y,w,h` | number | rect/ellipse bounding box (w,h ≥ 0) |
| `x,y,text,fontSize` | number/string | text box top-left, content (`\n` = newline), font size |

Coordinates are logical page units (default page 1600×1000), identical on every device.
Delete = remove the map from the array; clear = delete all entries in one transaction.

## 6. Persistence

The reference server keeps one `Y.Doc` per loaded room and persists
`Y.encodeStateAsUpdate(doc)` through a pluggable interface:

```ts
interface RoomStorage {
  load(room: string): Promise<Uint8Array | null>;
  save(room: string, state: Uint8Array): Promise<void>;
  delete?(room: string): Promise<void>;
}
```

`FileStorage` writes `data/<room>.ydoc` atomically (tmp + rename, writes serialized per room);
`MemoryStorage` keeps blobs in a Map. Saves are debounced (400 ms, never postponed > 5 s), run
when the last client leaves, before a room is unloaded (30 s idle) and on SIGINT/SIGTERM.

## 7. Writing a compatible server

Minimal **with a Yjs implementation**: do exactly what §2 says.

Minimal **without Yjs** ("dumb relay"): keep an append-only list of the `UPDATE` payloads
received per room. Answer `SYNC_REQUEST` with a `SYNC_RESPONSE` whose state vector is empty
(`varuint(0)`) and whose update is the empty update `00 00`, then send every stored update
as its own `UPDATE` frame. Clients apply `UPDATE` frames at any time, and because the state
vector was empty each client uploads its full state, so nothing is lost. Relay and append
every incoming `UPDATE`. The log grows without bound; compacting it (merging updates) is the
only step that needs a Yjs library.

## 8. Reconnect & heartbeat (client behavior)

* Backoff: `min(10 s, 400 ms × 2^attempt)` × random(0.7…1.3); reset after a successful sync.
  Browser `online` / tab-visible events trigger an immediate retry.
* Heartbeat: `ping` every 15 s; if nothing at all was received for 37.5 s the client drops the
  socket and reconnects (catches half-open connections after a tablet sleeps). The server
  additionally uses WebSocket-level pings every 30 s and terminates silent sockets.
* On every reconnect the full join flow (§2) runs again with the **same** `clientId`, so
  undo history and unsent work survive.
