// Reference server: static demo files + WebSocket sync endpoint on one HTTP port.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ClientMessage, JoinMsg, Peer, ServerMessage } from '../core/types.js';
import { PROTOCOL_VERSION } from '../core/types.js';
import { DEFAULT_ROOM_OPTIONS, Room, type Member, type RoomOptions } from './room.js';
import type { RoomStorage } from './storage.js';

export interface InkServerOptions {
  port: number;
  host?: string;
  storage: RoomStorage;
  /** Directory with the demo page; omit to disable static serving. */
  publicDir?: string;
  /** Max WebSocket message size in bytes. */
  maxPayload?: number;
  /** Rooms with no members are flushed and unloaded after this long. */
  roomIdleMs?: number;
  room?: Partial<RoomOptions>;
  /** Token bucket: sustained messages/second per connection, and burst size. */
  rateLimit?: { perSecond: number; burst: number };
  log?: (msg: string) => void;
}

export interface InkServer {
  port: number;
  close(): Promise<void>;
  /** For tests: forcibly drop every socket (simulates a network outage). */
  dropAllConnections(): void;
  rooms: Map<string, Promise<Room>>;
}

const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

interface Conn extends Member {
  ws: WebSocket;
  room: Room | null;
  queue: Promise<void>;
  tokens: number;
  lastRefill: number;
  alive: boolean;
}

export async function createInkServer(opts: InkServerOptions): Promise<InkServer> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const roomOpts: RoomOptions = { ...DEFAULT_ROOM_OPTIONS, ...opts.room };
  const rate = opts.rateLimit ?? { perSecond: 400, burst: 800 };
  const roomIdleMs = opts.roomIdleMs ?? 60_000;
  const rooms = new Map<string, Promise<Room>>();
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const getRoom = (id: string): Promise<Room> => {
    let p = rooms.get(id);
    if (!p) {
      p = opts.storage.load(id).then((snap) => new Room(id, snap, opts.storage, roomOpts));
      p.catch(() => rooms.delete(id));
      rooms.set(id, p);
    }
    const t = idleTimers.get(id);
    if (t) {
      clearTimeout(t);
      idleTimers.delete(id);
    }
    return p;
  };

  let closed = false;
  const releaseRoom = (room: Room) => {
    if (room.members.size || closed) return;
    idleTimers.set(
      room.id,
      setTimeout(() => {
        idleTimers.delete(room.id);
        if (room.members.size) return;
        void room.flush().then(() => {
          if (!room.members.size) rooms.delete(room.id);
        });
      }, roomIdleMs),
    );
  };

  const http = createServer((req, res) => {
    serveStatic(req, res, opts.publicDir).catch(() => {
      res.writeHead(500).end();
    });
  });

  const wss = new WebSocketServer({ server: http, path: '/ws', maxPayload: opts.maxPayload ?? 4 * 1024 * 1024 });

  const connByWs = new WeakMap<WebSocket, Conn>();
  wss.on('connection', (ws) => {
    const conn: Conn = {
      ws,
      clientId: '',
      peer: { clientId: '', userId: '', name: '', color: '' },
      room: null,
      queue: Promise.resolve(),
      tokens: rate.burst,
      lastRefill: Date.now(),
      alive: true,
      send(msg: ServerMessage) {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
      },
    };
    connByWs.set(ws, conn);
    const fail = (code: string, message: string) => conn.send({ t: 'error', code, message });

    ws.on('pong', () => (conn.alive = true));
    ws.on('message', (data, isBinary) => {
      conn.alive = true;
      // rate limit (token bucket)
      const now = Date.now();
      conn.tokens = Math.min(rate.burst, conn.tokens + ((now - conn.lastRefill) / 1000) * rate.perSecond);
      conn.lastRefill = now;
      if (conn.tokens < 1) return fail('rate_limited', 'too many messages; message dropped');
      conn.tokens -= 1;

      if (isBinary) return fail('bad_message', 'binary frames are not supported');
      let msg: ClientMessage;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return fail('bad_json', 'message is not valid JSON');
      }
      if (typeof msg !== 'object' || msg === null || typeof (msg as { t?: unknown }).t !== 'string')
        return fail('bad_message', 'message must be an object with a string "t"');
      conn.queue = conn.queue
        .then(() => handle(conn, msg, fail))
        .catch((err) => {
          log(`handler error: ${err?.stack ?? err}`);
          fail('internal', 'internal server error');
        });
    });
    ws.on('close', () => {
      conn.queue = conn.queue.then(() => {
        const room = conn.room;
        if (!room) return;
        conn.room = null;
        room.leave(conn);
        releaseRoom(room);
      });
    });
    ws.on('error', () => ws.terminate());
  });

  const handle = async (conn: Conn, msg: ClientMessage, fail: (c: string, m: string) => void) => {
    switch (msg.t) {
      case 'join': {
        if (conn.room) return fail('already_joined', 'this connection already joined a room');
        const j = msg as Partial<JoinMsg>;
        if (j.proto !== PROTOCOL_VERSION) return fail('bad_proto', `unsupported protocol version (server speaks ${PROTOCOL_VERSION})`);
        if (typeof j.room !== 'string' || !ROOM_RE.test(j.room)) return fail('bad_room', 'room must match [A-Za-z0-9_-]{1,64}');
        if (typeof j.clientId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(j.clientId))
          return fail('bad_message', 'clientId must match [A-Za-z0-9_-]{1,64}');
        const u = (j.user ?? {}) as Partial<Peer> & { id?: unknown; name?: unknown; color?: unknown };
        const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
        const room = await getRoom(j.room);
        if (conn.ws.readyState !== conn.ws.OPEN) {
          releaseRoom(room);
          return;
        }
        conn.clientId = j.clientId;
        conn.peer = { clientId: j.clientId, userId: str(u.id, 64), name: str(u.name, 64), color: str(u.color, 64) };
        conn.room = room;
        room.join(conn, j as JoinMsg);
        return;
      }
      case 'op':
        if (!conn.room) return fail('not_joined', 'join a room first');
        conn.room.handleOp(conn, msg.cseq, msg.op);
        return;
      case 'live':
        if (!conn.room) return;
        conn.room.handleLive(conn, msg);
        return;
      case 'ping':
        conn.send({ t: 'pong' });
        return;
      default:
        return fail('unknown_type', `unknown message type`);
    }
  };

  // Heartbeat: terminate sockets that stop answering pings.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      const c = connByWs.get(ws);
      if (c && !c.alive) {
        ws.terminate();
        continue;
      }
      if (c) c.alive = false;
      ws.ping();
    }
  }, 30_000);

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(opts.port, opts.host ?? '0.0.0.0', () => resolve());
  });
  const addr = http.address();
  const port = typeof addr === 'object' && addr ? addr.port : opts.port;

  return {
    port,
    rooms,
    dropAllConnections() {
      for (const ws of wss.clients) ws.terminate();
    },
    async close() {
      closed = true;
      clearInterval(heartbeat);
      for (const t of idleTimers.values()) clearTimeout(t);
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => http.close(() => r()));
      const all = await Promise.allSettled([...rooms.values()]);
      await Promise.all(all.map((r) => (r.status === 'fulfilled' ? r.value.flush() : undefined)));
    },
  };
}

async function serveStatic(req: IncomingMessage, res: ServerResponse, dir?: string): Promise<void> {
  if (!dir || (req.method !== 'GET' && req.method !== 'HEAD')) {
    res.writeHead(dir ? 405 : 404).end();
    return;
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (pathname.endsWith('/')) pathname += 'index.html';
  const root = path.resolve(dir);
  const file = path.resolve(root, '.' + pathname);
  if (!file.startsWith(root + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const data = await fs.readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
  }
}
