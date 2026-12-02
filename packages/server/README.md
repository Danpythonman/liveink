# @liveink/server

Sync server for [`@liveink/canvas`](https://www.npmjs.com/package/@liveink/canvas) (`<ink-canvas>`).
Every device that opens the same **room** sees the same drawing live:

- strokes appear while they are being drawn;
- edits merge without conflicts (Yjs CRDT);
- rooms are saved and reload on rejoin.

You can run it as a command, or mount it on your existing Node HTTP server.

## Run it

```bash
npx @liveink/server --port 8080
#   ws://localhost:8080/ws   ← pass this to ink.connect()
```

```
--port <n>         HTTP + WebSocket port (default 8080, env PORT)
--host <addr>      bind address (default 0.0.0.0, env HOST)
--data-dir <dir>   where rooms are saved (default ./liveink-data, env DATA_DIR)
--memory           keep rooms in memory only (env STORAGE=memory)
--static <dir>     also serve this folder over HTTP, e.g. your page (env STATIC_DIR)
--https            also serve HTTPS/WSS; self-signed unless --cert/--key (env HTTPS=1)
--https-port <n>   default 8443 (env HTTPS_PORT)
--cert, --key      PEM files (env HTTPS_CERT, HTTPS_KEY)
```

`GET /healthz` returns `{ ok, rooms, protocol }`.

## Use it as a library

Standalone:

```js
import { createInkServer, FileStorage } from '@liveink/server';

const srv = await createInkServer({ port: 8080, storage: new FileStorage('./rooms') });
// … later
await srv.close(); // saves rooms
```

Attached to the HTTP server your app already has (Express, Fastify, plain `http`):

```js
import http from 'node:http';
import express from 'express';
import { createInkServer } from '@liveink/server';

const app = express();
const server = http.createServer(app);
await createInkServer({ server, path: '/ink' }); // handles only WebSocket upgrades on /ink
server.listen(3000);
// client: ink.connect('wss://your-site.example/ink', { room })
```

When attached, every other request and upgrade path stays with your app, and `close()` leaves
your server running.

### Options

| Option | Default | |
|---|---|---|
| `server` | (none) | Existing `http.Server` / `https.Server` to attach to. |
| `path` | `/ws` | WebSocket path. |
| `port`, `host` | `8080`, `0.0.0.0` | Standalone mode only. |
| `storage` | `MemoryStorage` | Where rooms persist (see below). |
| `staticDir` | `null` | Serve a folder over HTTP (standalone mode). |
| `info` | `false` | Serve `GET /api/info` (LAN addresses + port, for share links in demos). |
| `https` | (none) | `{ key, cert, port }`: also serve HTTPS/WSS (standalone mode). |
| `saveDebounceMs`, `saveMaxWaitMs` | `500`, `5000` | When a changed room is saved. |
| `roomIdleMs` | `30000` | Unload an empty room after this long. |
| `log` | `console.log` | |

### Storage

```ts
interface RoomStorage {
  loadRoom(room: string): Promise<Uint8Array | null>;  // the room's Yjs state, or null if new
  saveRoom(room: string, state: Uint8Array): Promise<void>;
  deleteRoom?(room: string): Promise<void>;            // optional
}
```

`FileStorage(dir)` writes one file per room (atomically); `MemoryStorage` keeps rooms in
memory. Implement `RoomStorage` to use Redis, S3, a database, and so on.

## Access and limits

Rooms are **open**: anyone who knows a room name can join it, and there is no authentication.
Use unguessable room names, or put the server behind your own auth (for example, attach it to
your app's server and check the session in front of the upgrade). The server validates every
message, enforces frame-size and rate limits, and drops misbehaving connections without
affecting the room.

## Protocol

The wire protocol is documented in [PROTOCOL.md](PROTOCOL.md) (also at
[docs/protocol.md](https://github.com/Danpythonman/liveink/blob/main/docs/protocol.md)), well enough to
write a compatible server in another language.

## License

MIT
