/**
 * Reference server for the "ink-y/1" protocol: HTTP static files + WebSocket sync on one port.
 */
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { WebSocketServer, type WebSocket, type RawData } from 'ws';
import * as Y from 'yjs';
import {
  LIMITS, PROTOCOL_VERSION, ProtocolError, decodeFrame, encodeControl, encodeFrame,
  type AwarenessMessage, type ErrorCode, type Frame,
} from '../src/core/protocol.ts';
import type { RoomStorage } from './storage.ts';

export interface InkServerOptions {
  port?: number;
  host?: string;
  storage: RoomStorage;
  /** Map of URL prefix → directory for static files. '/' should contain index.html. */
  staticDirs?: { prefix: string; dir: string }[];
  /** Debounce for persisting room state (ms). */
  saveDelayMs?: number;
  /** Keep an empty room in memory this long before unloading (ms). */
  unloadDelayMs?: number;
  maxClientsPerRoom?: number;
  /** Max frames per second per connection before frames are dropped. */
  maxFramesPerSecond?: number;
  log?: (...args: unknown[]) => void;
  /** Extra JSON served at GET /api/info (e.g. LAN addresses for the demo's share link). */
  info?: () => Record<string, unknown>;
}

interface Conn {
  ws: WebSocket;
  id: number;
  room: Room | null;
  clientId: number | null;
  state: 'await-hello' | 'joining' | 'joined' | 'closed';
  pending: Frame[];
  rate: { windowStart: number; count: number; strikes: number };
  alive: boolean;
}

interface AwarenessEntry {
  conn: Conn;
  clock: number;
  msg: AwarenessMessage;
}

class Room {
  readonly name: string;
  readonly doc = new Y.Doc({ gc: true });
  readonly conns = new Set<Conn>();
  readonly awareness = new Map<number, AwarenessEntry>();
  saveTimer: ReturnType<typeof setTimeout> | null = null;
  firstDirtyAt = 0;
  unloadTimer: ReturnType<typeof setTimeout> | null = null;
  dirty = false;
  constructor(name: string) {
    this.name = name;
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

export class InkServer {
  readonly http: http.Server;
  readonly wss: WebSocketServer;
  private rooms = new Map<string, Room>();
  private loading = new Map<string, Promise<Room>>();
  private opts: Required<Omit<InkServerOptions, 'port' | 'host' | 'staticDirs'>> & { staticDirs: { prefix: string; dir: string }[] };
  private nextConnId = 1;
  private pingTimer: ReturnType<typeof setInterval>;

  constructor(opts: InkServerOptions) {
    this.opts = {
      storage: opts.storage,
      staticDirs: opts.staticDirs ?? [],
      saveDelayMs: opts.saveDelayMs ?? 400,
      unloadDelayMs: opts.unloadDelayMs ?? 30_000,
      maxClientsPerRoom: opts.maxClientsPerRoom ?? 100,
      maxFramesPerSecond: opts.maxFramesPerSecond ?? 400,
      log: opts.log ?? (() => {}),
      info: opts.info ?? (() => ({})),
    };
    this.http = http.createServer((req, res) => void this.serveStatic(req, res));
    this.wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.maxFrameBytes });
    this.http.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
    });
    // Transport-level keepalive: terminate sockets that stop answering pings.
    this.pingTimer = setInterval(() => {
      for (const ws of this.wss.clients) {
        const c = (ws as WebSocket & { _ink?: Conn })._ink;
        if (!c) continue;
        if (!c.alive) {
          ws.terminate();
          continue;
        }
        c.alive = false;
        try { ws.ping(); } catch { /* ignore */ }
      }
    }, 30_000);
    this.pingTimer.unref?.();
  }

  listen(port: number, host = '0.0.0.0'): Promise<number> {
    return new Promise((resolve, reject) => {
      this.http.once('error', reject);
      this.http.listen(port, host, () => {
        const addr = this.http.address();
        resolve(typeof addr === 'object' && addr ? addr.port : port);
      });
    });
  }

  /** Persist all dirty rooms (e.g. on shutdown). */
  async flushAll() {
    await Promise.all([...this.rooms.values()].map((r) => this.saveRoom(r)));
  }

  async close() {
    clearInterval(this.pingTimer);
    for (const ws of this.wss.clients) ws.terminate();
    await this.flushAll();
    for (const r of this.rooms.values()) {
      if (r.unloadTimer) clearTimeout(r.unloadTimer);
      if (r.saveTimer) clearTimeout(r.saveTimer);
      r.doc.destroy();
    }
    this.rooms.clear();
    await new Promise<void>((res) => this.wss.close(() => res()));
    await new Promise<void>((res) => this.http.close(() => res()));
  }

  /** For tests/inspection: current server-side document of a loaded room. */
  roomDoc(room: string): Y.Doc | undefined {
    return this.rooms.get(room)?.doc;
  }
  stats() {
    return { rooms: this.rooms.size, connections: this.wss.clients.size };
  }

  // ------------------------------------------------------------------ static
  private async serveStatic(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end();
        return;
      }
      const url = new URL(req.url ?? '/', 'http://x');
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === '/api/info') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache' })
          .end(JSON.stringify({ protocol: `ink-y/${PROTOCOL_VERSION}`, ...this.opts.info() }));
        return;
      }
      if (pathname === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, ...this.stats() }));
        return;
      }
      if (pathname.endsWith('/')) pathname += 'index.html';
      // Longest prefix first.
      const dirs = [...this.opts.staticDirs].sort((a, b) => b.prefix.length - a.prefix.length);
      for (const { prefix, dir } of dirs) {
        if (!pathname.startsWith(prefix)) continue;
        const rel = pathname.slice(prefix.length);
        const root = path.resolve(dir);
        const file = path.resolve(root, '.' + path.posix.normalize('/' + rel));
        if (file !== root && !file.startsWith(root + path.sep)) continue; // traversal guard
        const st = await stat(file).catch(() => null);
        if (!st || !st.isFile()) continue;
        const body = await readFile(file);
        res.writeHead(200, {
          'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
    } catch (e) {
      this.opts.log('static error', e);
      if (!res.headersSent) res.writeHead(500).end();
    }
  }

  // --------------------------------------------------------------- websocket
  private onConnection(ws: WebSocket) {
    const conn: Conn = {
      ws, id: this.nextConnId++, room: null, clientId: null, state: 'await-hello', pending: [],
      rate: { windowStart: Date.now(), count: 0, strikes: 0 }, alive: true,
    };
    (ws as WebSocket & { _ink?: Conn })._ink = conn;
    ws.on('pong', () => (conn.alive = true));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      conn.alive = true;
      try {
        this.onMessage(conn, data, isBinary);
      } catch (e) {
        // Never let one client's message crash the process.
        this.opts.log('handler error', e);
        this.sendError(conn, 'server-error', 'internal error');
      }
    });
    ws.on('close', () => this.onClose(conn));
    ws.on('error', (e) => this.opts.log('ws error', conn.id, e.message));
    // Clients must say hello promptly.
    setTimeout(() => {
      if (conn.state === 'await-hello') this.fatal(conn, 'bad-hello', 'no hello within 10s');
    }, 10_000).unref?.();
  }

  private send(conn: Conn, data: Uint8Array) {
    if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(data);
  }
  private sendError(conn: Conn, code: ErrorCode, message: string) {
    this.send(conn, encodeControl({ type: 'error', code, message }));
  }
  private fatal(conn: Conn, code: ErrorCode, message: string) {
    this.send(conn, encodeControl({ type: 'error', code, message, fatal: true }));
    conn.ws.close(code === 'too-large' ? 1009 : 1008, code);
  }

  private onMessage(conn: Conn, data: RawData, isBinary: boolean) {
    if (conn.state === 'closed') return;
    // Rate limiting (fixed 1s window). Over the limit: drop + warn; persistent abuse: close.
    const now = Date.now();
    if (now - conn.rate.windowStart >= 1000) {
      if (conn.rate.count > this.opts.maxFramesPerSecond) conn.rate.strikes++;
      else conn.rate.strikes = 0;
      conn.rate.windowStart = now;
      conn.rate.count = 0;
    }
    if (++conn.rate.count > this.opts.maxFramesPerSecond) {
      if (conn.rate.strikes >= 5) this.fatal(conn, 'rate-limited', 'too many messages');
      else if (conn.rate.count === this.opts.maxFramesPerSecond + 1) this.sendError(conn, 'rate-limited', 'slow down; frames dropped');
      return;
    }
    if (!isBinary) {
      this.sendError(conn, 'bad-frame', 'text frames are not supported; send binary frames');
      return;
    }
    const buf = Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? Buffer.from(data) : data;
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    let frame: Frame;
    try {
      frame = decodeFrame(bytes);
    } catch (e) {
      if (e instanceof ProtocolError) {
        if (conn.state === 'await-hello') this.fatal(conn, e.code, e.message);
        else this.sendError(conn, e.code, e.message);
        return;
      }
      throw e;
    }
    if (conn.state === 'await-hello') {
      if (frame.kind !== 'control' || frame.msg.type !== 'hello') {
        this.fatal(conn, 'not-joined', 'first message must be hello');
        return;
      }
      void this.join(conn, frame.msg.room, frame.msg.clientId, frame.msg.v);
      return;
    }
    if (conn.state === 'joining') {
      // Copy: the underlying buffer may be reused.
      conn.pending.push(copyFrame(frame));
      if (conn.pending.length > 1000) this.fatal(conn, 'rate-limited', 'too many frames before join completed');
      return;
    }
    this.handleFrame(conn, frame);
  }

  private async join(conn: Conn, roomName: string, clientId: number, v: number) {
    if (v !== PROTOCOL_VERSION) return this.fatal(conn, 'version', `server speaks protocol v${PROTOCOL_VERSION}`);
    if (!LIMITS.roomPattern.test(roomName)) return this.fatal(conn, 'bad-room', 'room must match /^[A-Za-z0-9_-]{1,64}$/');
    conn.state = 'joining';
    let room: Room;
    try {
      room = await this.getRoom(roomName);
    } catch (e) {
      this.opts.log('room load failed', roomName, e);
      return this.fatal(conn, 'server-error', 'could not load room');
    }
    if (conn.state !== 'joining') return; // closed while loading
    if (room.conns.size >= this.opts.maxClientsPerRoom) return this.fatal(conn, 'room-full', 'room is full');
    if (room.unloadTimer) {
      clearTimeout(room.unloadTimer);
      room.unloadTimer = null;
    }
    conn.room = room;
    conn.clientId = clientId;
    conn.state = 'joined';
    room.conns.add(conn);
    this.send(conn, encodeControl({ type: 'welcome', v: PROTOCOL_VERSION, room: room.name, peers: room.conns.size - 1 }));
    // Current presence of everyone else.
    for (const [cid, a] of room.awareness) {
      if (cid !== clientId && a.msg.state) this.send(conn, encodeFrame({ kind: 'awareness', msg: a.msg }));
    }
    this.opts.log(`join room=${room.name} conn=${conn.id} client=${clientId} (${room.conns.size} in room)`);
    const pending = conn.pending;
    conn.pending = [];
    for (const f of pending) this.handleFrame(conn, f);
  }

  private handleFrame(conn: Conn, frame: Frame) {
    const room = conn.room;
    if (!room) return;
    switch (frame.kind) {
      case 'control': {
        const m = frame.msg;
        if (m.type === 'ping') this.send(conn, encodeControl({ type: 'pong', t: m.t }));
        else if (m.type === 'hello') this.sendError(conn, 'bad-hello', 'already joined');
        // pong / others: ignore
        return;
      }
      case 'sync-request': {
        let diff: Uint8Array;
        try {
          diff = Y.encodeStateAsUpdate(room.doc, frame.stateVector.length ? frame.stateVector : undefined);
        } catch {
          this.sendError(conn, 'bad-frame', 'invalid state vector; sending full state');
          diff = Y.encodeStateAsUpdate(room.doc);
        }
        this.send(conn, encodeFrame({ kind: 'sync-response', stateVector: Y.encodeStateVector(room.doc), update: diff }));
        return;
      }
      case 'update': {
        const update = frame.update;
        try {
          // Parse first: rejects garbage without touching the room document.
          Y.decodeUpdate(update);
          Y.applyUpdate(room.doc, update, conn);
        } catch (e) {
          this.sendError(conn, 'bad-update', `update rejected: ${(e as Error).message}`.slice(0, 200));
          return;
        }
        const out = encodeFrame({ kind: 'update', update });
        for (const c of room.conns) if (c !== conn) this.send(c, out);
        this.markDirty(room);
        return;
      }
      case 'awareness': {
        const m = frame.msg;
        if (m.clientId !== conn.clientId) {
          this.sendError(conn, 'bad-awareness', 'awareness clientId must match hello.clientId');
          return;
        }
        const prev = room.awareness.get(m.clientId);
        if (prev && prev.conn === conn && m.clock <= prev.clock) return; // stale
        if (m.state === null) room.awareness.delete(m.clientId);
        else room.awareness.set(m.clientId, { conn, clock: m.clock, msg: m });
        const out = encodeFrame({ kind: 'awareness', msg: m });
        for (const c of room.conns) if (c !== conn) this.send(c, out);
        return;
      }
      case 'sync-response':
        this.sendError(conn, 'bad-frame', 'clients must not send sync-response');
        return;
    }
  }

  private onClose(conn: Conn) {
    const prevState = conn.state;
    conn.state = 'closed';
    const room = conn.room;
    if (!room || prevState !== 'joined') return;
    room.conns.delete(conn);
    // Remove presence — but only if the entry still belongs to this connection
    // (a reconnecting client may already have re-registered the same clientId).
    for (const [cid, a] of room.awareness) {
      if (a.conn !== conn) continue;
      room.awareness.delete(cid);
      const out = encodeFrame({ kind: 'awareness', msg: { clientId: cid, clock: a.clock + 1, state: null } });
      for (const c of room.conns) this.send(c, out);
    }
    this.opts.log(`leave room=${room.name} conn=${conn.id} (${room.conns.size} left)`);
    if (room.conns.size === 0) {
      void this.saveRoom(room);
      room.unloadTimer = setTimeout(() => this.unloadRoom(room), this.opts.unloadDelayMs);
      room.unloadTimer.unref?.();
    }
  }

  private async getRoom(name: string): Promise<Room> {
    const existing = this.rooms.get(name);
    if (existing) return existing;
    let p = this.loading.get(name);
    if (!p) {
      p = (async () => {
        const room = new Room(name);
        const state = await this.opts.storage.load(name);
        if (state && state.length) Y.applyUpdate(room.doc, state, 'storage');
        this.rooms.set(name, room);
        return room;
      })().finally(() => this.loading.delete(name));
      this.loading.set(name, p);
    }
    return p;
  }

  private markDirty(room: Room) {
    if (!room.dirty) room.firstDirtyAt = Date.now();
    room.dirty = true;
    if (room.saveTimer) clearTimeout(room.saveTimer);
    // Debounced, but never postpone a save by more than 5s under constant activity.
    const delay = Date.now() - room.firstDirtyAt > 5000 ? 0 : this.opts.saveDelayMs;
    room.saveTimer = setTimeout(() => void this.saveRoom(room), delay);
    room.saveTimer.unref?.();
  }

  private async saveRoom(room: Room) {
    if (room.saveTimer) clearTimeout(room.saveTimer);
    room.saveTimer = null;
    if (!room.dirty) return;
    room.dirty = false;
    try {
      await this.opts.storage.save(room.name, Y.encodeStateAsUpdate(room.doc));
    } catch (e) {
      room.dirty = true;
      this.opts.log('save failed', room.name, e);
    }
  }

  private async unloadRoom(room: Room) {
    if (room.conns.size > 0 || this.rooms.get(room.name) !== room) return;
    await this.saveRoom(room);
    if (room.conns.size > 0) return;
    this.rooms.delete(room.name);
    room.doc.destroy();
    this.opts.log(`unloaded room=${room.name}`);
  }
}

function copyFrame(f: Frame): Frame {
  switch (f.kind) {
    case 'update': return { kind: 'update', update: f.update.slice() };
    case 'sync-request': return { kind: 'sync-request', stateVector: f.stateVector.slice() };
    case 'sync-response': return { kind: 'sync-response', stateVector: f.stateVector.slice(), update: f.update.slice() };
    default: return f;
  }
}
