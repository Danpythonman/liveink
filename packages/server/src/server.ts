/**
 * @liveink/server: WebSocket sync for <ink-canvas> rooms, standalone (HTTP + WebSocket on one
 * port, optionally serving a static site) or attached to an existing Node HTTP(S) server.
 * Holds one authoritative Y.Doc + Awareness per active room, relays updates,
 * persists via a pluggable RoomStorage.
 */
import http from 'node:http';
import https from 'node:https';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import { WebSocketServer, type WebSocket, type RawData } from 'ws';
import { LIMITS, MsgType, PROTOCOL_VERSION, frame, isValidRoom, jsonFrame, parseFrame, parseJson } from '@liveink/canvas/protocol';
import { MemoryStorage, type RoomStorage } from './storage.js';

export interface InkServerOptions {
  /**
   * Attach to an existing HTTP(S) server instead of starting one: only WebSocket upgrades on
   * `path` are handled; all other requests stay with your app, and `port`, `host`, `staticDir`,
   * `https` and `info` are ignored. close() does not close your server.
   */
  server?: http.Server | https.Server;
  /** WebSocket path (default '/ws'). */
  path?: string;
  /** Serve GET /api/info (LAN addresses + port, used by the demo's share link). Default false. */
  info?: boolean;
  port?: number;
  host?: string;
  storage?: RoomStorage;
  /** Directory with the built demo (index.html etc). null = no static serving. */
  staticDir?: string | null;
  /** Debounce before persisting a changed room. */
  saveDebounceMs?: number;
  /** Max time a dirty room may stay unsaved while edits keep coming. */
  saveMaxWaitMs?: number;
  /** Keep an empty room in memory this long before unloading it. */
  roomIdleMs?: number;
  log?: (...args: unknown[]) => void;
  /** Optionally ALSO serve HTTPS/WSS (same rooms) on another port, e.g. to unlock secure-context-only input APIs. */
  https?: { key: string | Buffer; cert: string | Buffer; port: number };
}

export interface InkServer {
  /** Listening port (when attached: the host server's port, or 0 if it isn't listening yet). */
  port: number;
  http: http.Server | https.Server;
  https: https.Server | null;
  httpsPort: number | null;
  /** Rooms currently loaded in memory. */
  rooms: ReadonlyMap<string, InkRoom>;
  /** Persist all dirty rooms now. */
  flush(): Promise<void>;
  close(): Promise<void>;
}

class Conn {
  room: Room | null = null;
  joining = false;
  queue: Uint8Array[] = [];
  controlled = new Set<number>();
  user: { id?: string; name?: string; color?: string } = {};
  windowStart = Date.now();
  windowCount = 0;
  constructor(readonly ws: WebSocket, readonly remote: string) {}
  send(data: Uint8Array) {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(data, { binary: true });
  }
  error(code: string, message: string, fatal = false) {
    this.send(jsonFrame(MsgType.ERROR, { code, message, fatal }));
    if (fatal) this.ws.close(1008, code);
  }
}

/** Public view of an active room. */
export interface InkRoom {
  readonly name: string;
  /** The room's authoritative Yjs document (read it; edits made here sync to every client). */
  readonly doc: Y.Doc;
  /** Connected clients. */
  readonly clients: number;
}

class Room implements InkRoom {
  readonly doc = new Y.Doc();
  readonly awareness: awarenessProtocol.Awareness;
  readonly conns = new Set<Conn>();
  get clients() {
    return this.conns.size;
  }
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private firstDirtyAt = 0;
  private dirty = false;
  unloadTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(
    readonly name: string,
    private storage: RoomStorage,
    private opts: { saveDebounceMs: number; saveMaxWaitMs: number },
    private log: (...a: unknown[]) => void,
  ) {
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.awareness.setLocalState(null); // the server is not a peer
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      const msg = frame(MsgType.UPDATE, update);
      for (const c of this.conns) if (c !== origin) c.send(msg);
      this.markDirty();
    });
    this.awareness.on('update', ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      if (origin instanceof Conn) {
        for (const id of [...added, ...updated]) origin.controlled.add(id);
        for (const id of removed) origin.controlled.delete(id);
      }
      const changed = [...added, ...updated, ...removed];
      if (!changed.length) return;
      const msg = frame(MsgType.AWARENESS, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed));
      for (const c of this.conns) if (c !== origin) c.send(msg);
    });
  }

  markDirty() {
    this.dirty = true;
    const now = Date.now();
    if (!this.firstDirtyAt) this.firstDirtyAt = now;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    const wait = Math.max(0, Math.min(this.opts.saveDebounceMs, this.firstDirtyAt + this.opts.saveMaxWaitMs - now));
    this.saveTimer = setTimeout(() => void this.save(), wait);
  }

  async save(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.dirty) return;
    this.dirty = false;
    this.firstDirtyAt = 0;
    try {
      await this.storage.saveRoom(this.name, Y.encodeStateAsUpdate(this.doc));
    } catch (e) {
      this.log(`[room ${this.name}] save failed:`, e);
      this.dirty = true;
      this.markDirty();
    }
  }

  destroy() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    if (this.unloadTimer) clearTimeout(this.unloadTimer);
    this.awareness.destroy();
    this.doc.destroy();
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export async function createInkServer(options: InkServerOptions = {}): Promise<InkServer> {
  const opts = {
    port: options.port ?? 8080,
    host: options.host ?? '0.0.0.0',
    storage: options.storage ?? new MemoryStorage(),
    staticDir: options.staticDir ?? null,
    path: options.path ?? '/ws',
    info: options.info ?? false,
    saveDebounceMs: options.saveDebounceMs ?? 500,
    saveMaxWaitMs: options.saveMaxWaitMs ?? 5000,
    roomIdleMs: options.roomIdleMs ?? 30_000,
    log: options.log ?? ((...a: unknown[]) => console.log(...a)),
  };
  const rooms = new Map<string, Room>();
  const loading = new Map<string, Promise<Room>>();

  async function getRoom(name: string): Promise<Room> {
    const existing = rooms.get(name);
    if (existing) return existing;
    const pending = loading.get(name);
    if (pending) return pending;
    const p = (async () => {
      const room = new Room(name, opts.storage, opts, opts.log);
      try {
        const state = await opts.storage.loadRoom(name);
        if (state && state.length) Y.applyUpdate(room.doc, state, 'storage');
      } catch (e) {
        opts.log(`[room ${name}] load failed, starting empty:`, e);
      }
      rooms.set(name, room);
      loading.delete(name);
      return room;
    })();
    loading.set(name, p);
    return p;
  }

  // ------------------------------------------------------------ HTTP

  const onRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, rooms: rooms.size, protocol: PROTOCOL_VERSION }));
        return;
      }
      if (opts.info && url.pathname === '/api/info') {
        const addresses: string[] = [];
        for (const list of Object.values(os.networkInterfaces())) for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) addresses.push(a.address);
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ addresses, port: (server.address() as { port?: number } | null)?.port ?? opts.port, protocol: PROTOCOL_VERSION }));
        return;
      }
      if (!opts.staticDir || (req.method !== 'GET' && req.method !== 'HEAD')) {
        res.writeHead(404).end('not found');
        return;
      }
      let rel = decodeURIComponent(url.pathname);
      if (rel.endsWith('/')) rel += 'index.html';
      const root = path.resolve(opts.staticDir);
      const file = path.resolve(root, '.' + rel);
      if (!file.startsWith(root + path.sep)) {
        res.writeHead(403).end('forbidden');
        return;
      }
      const st = await stat(file).catch(() => null);
      if (!st || !st.isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
        return;
      }
      const body = await readFile(file);
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-cache',
        'content-length': body.length,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  };
  const attached = options.server ?? null;
  const server: http.Server | https.Server = attached ?? http.createServer(onRequest);
  const secure = !attached && options.https ? https.createServer({ key: options.https.key, cert: options.https.cert }, onRequest) : null;

  // ------------------------------------------------------------ WebSocket

  const wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.maxFrameBytes, perMessageDeflate: false });
  const onUpgrade = (req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== opts.path) {
      // Attached to someone else's server: other upgrade handlers may want this request.
      if (!attached) socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  };
  server.on('upgrade', onUpgrade);
  secure?.on('upgrade', onUpgrade);

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
    const conn = new Conn(ws, req.socket.remoteAddress ?? '?');
    (ws as unknown as { isAlive: boolean }).isAlive = true;
    ws.on('pong', () => ((ws as unknown as { isAlive: boolean }).isAlive = true));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      try {
        if (!isBinary) {
          conn.error('text-frame', 'Only binary frames are supported');
          return;
        }
        // Rate limiting
        const now = Date.now();
        if (now - conn.windowStart > 1000) {
          conn.windowStart = now;
          conn.windowCount = 0;
        }
        if (++conn.windowCount > LIMITS.maxFramesPerSecond) {
          if (conn.windowCount === LIMITS.maxFramesPerSecond + 1) conn.error('rate-limit', 'Too many frames; dropping');
          if (conn.windowCount > LIMITS.maxFramesPerSecond * 3) conn.error('rate-limit', 'Too many frames', true);
          return;
        }
        handle(conn, toBytes(data));
      } catch (e) {
        opts.log('[ws] handler error:', e);
        conn.error('internal', 'Failed to process frame');
      }
    });
    ws.on('close', () => onClose(conn));
    ws.on('error', () => {
      /* close follows */
    });
  });

  function handle(conn: Conn, bytes: Uint8Array) {
    const f = parseFrame(bytes);
    if (!f) {
      conn.error('bad-frame', 'Empty frame');
      return;
    }
    if (f.type === MsgType.PING) {
      conn.send(frame(MsgType.PONG, f.payload.subarray(0, 64)));
      return;
    }
    if (!conn.room) {
      if (conn.joining) {
        if (conn.queue.length > 1000) conn.error('queue-overflow', 'Too many frames before join completed', true);
        else conn.queue.push(bytes.slice());
        return;
      }
      if (f.type !== MsgType.HELLO) {
        conn.error('not-joined', 'First frame must be HELLO', true);
        return;
      }
      const hello = parseJson(f.payload);
      if (!hello) return conn.error('bad-hello', 'HELLO payload must be a JSON object', true);
      if (hello.v !== PROTOCOL_VERSION) return conn.error('version', `Unsupported protocol version (server speaks ${PROTOCOL_VERSION})`, true);
      if (!isValidRoom(hello.room)) return conn.error('bad-room', 'Invalid room id', true);
      const u = (hello.user && typeof hello.user === 'object' ? hello.user : {}) as Record<string, unknown>;
      const str = (v: unknown) => (typeof v === 'string' ? v.slice(0, LIMITS.maxNameLength) : undefined);
      conn.user = { id: str(u.id), name: str(u.name), color: str(u.color) };
      conn.joining = true;
      const roomName = hello.room;
      getRoom(roomName).then(
        (room) => {
          if (conn.ws.readyState !== conn.ws.OPEN) return;
          if (room.unloadTimer) clearTimeout(room.unloadTimer);
          room.unloadTimer = null;
          conn.room = room;
          conn.joining = false;
          room.conns.add(conn);
          conn.send(jsonFrame(MsgType.WELCOME, { v: PROTOCOL_VERSION, room: roomName, serverTime: Date.now() }));
          conn.send(frame(MsgType.SYNC_STEP1, Y.encodeStateVector(room.doc)));
          const states = [...room.awareness.getStates().keys()];
          if (states.length) conn.send(frame(MsgType.AWARENESS, awarenessProtocol.encodeAwarenessUpdate(room.awareness, states)));
          const q = conn.queue;
          conn.queue = [];
          for (const b of q) {
            try {
              handle(conn, b);
            } catch (e) {
              opts.log('[ws] queued frame error:', e);
            }
          }
        },
        (e) => {
          opts.log('[ws] join failed', e);
          conn.error('join-failed', 'Could not open room', true);
        },
      );
      return;
    }
    const room = conn.room;
    switch (f.type) {
      case MsgType.HELLO:
        conn.error('already-joined', 'HELLO already received; open a new connection to switch rooms');
        return;
      case MsgType.SYNC_STEP1:
        conn.send(frame(MsgType.SYNC_STEP2, Y.encodeStateAsUpdate(room.doc, f.payload)));
        return;
      case MsgType.SYNC_STEP2:
      case MsgType.UPDATE:
        try {
          Y.applyUpdate(room.doc, f.payload, conn);
        } catch {
          conn.error('bad-update', 'Could not apply Yjs update');
        }
        return;
      case MsgType.AWARENESS:
        try {
          awarenessProtocol.applyAwarenessUpdate(room.awareness, f.payload, conn);
        } catch {
          conn.error('bad-awareness', 'Could not apply awareness update');
        }
        return;
      case MsgType.EPHEMERAL: {
        if (!parseJson(f.payload)) {
          conn.error('bad-ephemeral', 'EPHEMERAL payload must be a JSON object ≤ 64 KiB');
          return;
        }
        for (const c of room.conns) if (c !== conn) c.send(bytes);
        return;
      }
      default:
        conn.error('unknown-type', `Unknown frame type 0x${f.type.toString(16)}`);
    }
  }

  let closing = false;
  function onClose(conn: Conn) {
    const room = conn.room;
    conn.room = null;
    if (!room || closing) return;
    room.conns.delete(conn);
    if (conn.controlled.size) awarenessProtocol.removeAwarenessStates(room.awareness, [...conn.controlled], null);
    if (room.conns.size === 0) {
      void room.save();
      if (room.unloadTimer) clearTimeout(room.unloadTimer);
      room.unloadTimer = setTimeout(async () => {
        if (room.conns.size) return;
        await room.save();
        if (room.conns.size) return;
        rooms.delete(room.name);
        room.destroy();
      }, opts.roomIdleMs);
    }
  }

  // Protocol-level ping to cull dead TCP connections.
  const liveness = setInterval(() => {
    for (const ws of wss.clients) {
      const w = ws as unknown as { isAlive: boolean };
      if (!w.isAlive) {
        ws.terminate();
        continue;
      }
      w.isAlive = false;
      ws.ping();
    }
  }, 30_000);

  const listen = (srv: http.Server | https.Server, port: number) =>
    new Promise<number>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(port, opts.host, () => {
        srv.off('error', reject);
        const addr = srv.address();
        resolve(typeof addr === 'object' && addr ? addr.port : port);
      });
    });
  const port = attached ? ((attached.address() as { port?: number } | null)?.port ?? 0) : await listen(server, opts.port);
  const httpsPort = secure && options.https ? await listen(secure, options.https.port) : null;

  async function flush() {
    await Promise.all([...rooms.values()].map((r) => r.save()));
  }

  return {
    port,
    http: server,
    https: secure,
    httpsPort,
    rooms,
    flush,
    async close() {
      closing = true;
      clearInterval(liveness);
      for (const ws of wss.clients) ws.terminate();
      await flush();
      for (const r of rooms.values()) r.destroy();
      rooms.clear();
      await new Promise<void>((res) => wss.close(() => res()));
      if (attached) attached.off('upgrade', onUpgrade);
      else await new Promise<void>((res) => server.close(() => res()));
      if (secure) await new Promise<void>((res) => secure.close(() => res()));
    },
  };
}
