import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { applyOp, sanitizeObject, sanitizeOp, type InkObject } from '../shared/model.ts';
import { MAX_MESSAGE_BYTES, PROTOCOL_VERSION, ROOM_RE, type PeerInfo, type ServerMsg } from '../shared/protocol.ts';
import type { RoomData, RoomStorage } from './storage.ts';

export interface InkServerOptions {
  port: number;
  host?: string;
  storage: RoomStorage;
  /** Directory served over HTTP (the demo). Omit to disable static serving. */
  staticDir?: string;
  saveDelayMs?: number;
  log?: (...a: unknown[]) => void;
}

interface Conn { ws: WebSocket; alive: boolean; room?: Room; clientId?: string; peer?: PeerInfo }

const MAX_CLIENT_ENTRIES = 1000;
const MAX_LIVE_PTS = 4000;

class Room {
  objects = new Map<string, InkObject>();
  seq = 0;
  clients = new Map<string, number>();
  conns = new Set<Conn>();
  saveTimer: ReturnType<typeof setTimeout> | undefined;
  saving: Promise<void> = Promise.resolve();
  readonly id: string;
  constructor(id: string, data: RoomData | null) {
    this.id = id;
    if (data) {
      for (const o of data.objects) { const s = sanitizeObject(o); if (s) this.objects.set(s.id, s); }
      this.seq = data.seq;
      this.clients = new Map(Object.entries(data.clients));
    }
  }
  snapshot(): RoomData {
    return { seq: this.seq, objects: [...this.objects.values()], clients: Object.fromEntries(this.clients) };
  }
  peers(): PeerInfo[] { return [...this.conns].map((c) => c.peer!); }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.map': 'application/json', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

export async function startInkServer(opts: InkServerOptions): Promise<{ port: number; close(): Promise<void> }> {
  const log = opts.log ?? (() => {});
  const saveDelay = opts.saveDelayMs ?? 500;
  const rooms = new Map<string, Promise<Room>>();

  const getRoom = (id: string): Promise<Room> => {
    let p = rooms.get(id);
    if (!p) {
      p = opts.storage.load(id).then((d) => new Room(id, d));
      rooms.set(id, p);
      p.catch(() => rooms.delete(id));
    }
    return p;
  };

  const persist = (room: Room): Promise<void> => {
    clearTimeout(room.saveTimer);
    room.saveTimer = undefined;
    const data = room.snapshot();
    room.saving = room.saving.then(() => opts.storage.save(room.id, data)).catch((e) => log('[server] save failed', room.id, e));
    return room.saving;
  };
  const scheduleSave = (room: Room) => { if (!room.saveTimer) room.saveTimer = setTimeout(() => void persist(room), saveDelay); };

  const send = (c: Conn, m: ServerMsg) => { if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(m)); };
  const broadcast = (room: Room, m: ServerMsg, except?: Conn) => {
    const s = JSON.stringify(m);
    for (const c of room.conns) if (c !== except && c.ws.readyState === c.ws.OPEN) c.ws.send(s);
  };

  const leave = (c: Conn) => {
    const room = c.room;
    if (!room) return;
    c.room = undefined;
    room.conns.delete(c);
    broadcast(room, { type: 'peers', peers: room.peers() });
    if (room.conns.size === 0) {
      void persist(room).then(() => { if (room.conns.size === 0 && !room.saveTimer) rooms.delete(room.id); });
    }
  };

  // ---------------------------------------------------------- message handling
  async function onMessage(c: Conn, raw: string): Promise<void> {
    let m: Record<string, unknown>;
    try { m = JSON.parse(raw); } catch { return send(c, { type: 'error', reason: 'malformed JSON' }); }
    if (!m || typeof m !== 'object' || typeof m.type !== 'string') return send(c, { type: 'error', reason: 'missing type' });

    switch (m.type) {
      case 'ping': return send(c, { type: 'pong' });
      case 'hello': {
        const room = m.room, clientId = m.clientId;
        if (m.v !== PROTOCOL_VERSION) return send(c, { type: 'error', reason: `unsupported protocol version ${String(m.v)}` });
        if (typeof room !== 'string' || !ROOM_RE.test(room)) return send(c, { type: 'error', reason: 'invalid room id' });
        if (typeof clientId !== 'string' || !/^[\w-]{1,64}$/.test(clientId)) return send(c, { type: 'error', reason: 'invalid clientId' });
        const user = (m.user && typeof m.user === 'object' ? m.user : {}) as Record<string, unknown>;
        const str = (v: unknown, d: string, max: number) => (typeof v === 'string' && v.length ? v.slice(0, max) : d);
        if (c.room) leave(c);
        const r = await getRoom(room);
        if (c.ws.readyState !== c.ws.OPEN) return;
        // A reconnecting client may still have a half-dead old socket: drop it.
        for (const other of r.conns) if (other.clientId === clientId && other !== c) { leave(other); other.ws.terminate(); }
        c.room = r;
        c.clientId = clientId;
        c.peer = { clientId, name: str(user.name, 'anon', 40), color: str(user.color, '#888888', 32) };
        r.conns.add(c);
        send(c, { type: 'welcome', seq: r.seq, objects: [...r.objects.values()], acked: r.clients.get(clientId) ?? 0, peers: r.peers() });
        broadcast(r, { type: 'peers', peers: r.peers() }, c);
        return;
      }
      case 'op': {
        const r = c.room;
        if (!r || !c.clientId) return send(c, { type: 'error', reason: 'not joined' });
        const opId = m.opId;
        if (typeof opId !== 'number' || !Number.isSafeInteger(opId) || opId <= 0) return send(c, { type: 'error', reason: 'invalid opId' });
        const last = r.clients.get(c.clientId) ?? 0;
        if (opId <= last) return; // duplicate resend; already applied
        r.clients.delete(c.clientId); // re-insert to keep Map in LRU order
        r.clients.set(c.clientId, opId);
        if (r.clients.size > MAX_CLIENT_ENTRIES) r.clients.delete(r.clients.keys().next().value!);
        const op = sanitizeOp(m.op);
        if (!op) { scheduleSave(r); return send(c, { type: 'reject', opId, reason: 'invalid op' }); }
        applyOp(r.objects, op);
        r.seq++;
        broadcast(r, { type: 'op', seq: r.seq, from: c.clientId, opId, op });
        scheduleSave(r);
        return;
      }
      case 'live': {
        const r = c.room;
        if (!r || !c.clientId) return;
        if (typeof m.id !== 'string' || m.id.length > 64) return;
        const out: ServerMsg = { type: 'live', from: c.clientId, id: m.id };
        if (m.end === true) out.end = true;
        else if (m.obj !== undefined) { const o = sanitizeObject(m.obj); if (!o) return; out.obj = o; }
        else if (Array.isArray(m.pts) && m.pts.length <= MAX_LIVE_PTS && m.pts.length % 2 === 0 && m.pts.every((v) => typeof v === 'number' && Number.isFinite(v))) out.pts = m.pts as number[];
        else return;
        broadcast(r, out, c);
        return;
      }
      default: return send(c, { type: 'error', reason: `unknown type ${m.type.slice(0, 32)}` });
    }
  }

  // ---------------------------------------------------------- HTTP
  const staticRoot = opts.staticDir ? resolve(opts.staticDir) : null;
  async function onHttp(req: IncomingMessage, res: ServerResponse) {
    try {
      if (!staticRoot || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404).end(); return; }
      let path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
      if (path.endsWith('/')) path += 'index.html';
      const file = resolve(join(staticRoot, path));
      if (!file.startsWith(staticRoot + sep)) { res.writeHead(403).end(); return; }
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    }
  }

  const http = createServer((req, res) => void onHttp(req, res));
  const wss = new WebSocketServer({ server: http, maxPayload: MAX_MESSAGE_BYTES });
  const allConns = new Set<Conn>();

  wss.on('connection', (ws) => {
    const c: Conn = { ws, alive: true };
    allConns.add(c);
    // Process each connection's messages strictly in order (hello is async).
    let chain = Promise.resolve();
    ws.on('pong', () => { c.alive = true; });
    ws.on('message', (data, isBinary) => {
      c.alive = true;
      if (isBinary) { send(c, { type: 'error', reason: 'binary frames not supported' }); return; }
      const raw = data.toString();
      chain = chain.then(() => onMessage(c, raw)).catch((e) => { log('[server] handler error', e); send(c, { type: 'error', reason: 'internal error' }); });
    });
    ws.on('close', () => { allConns.delete(c); chain = chain.then(() => leave(c)); });
    ws.on('error', () => {});
  });

  // Protocol-level heartbeat: terminate sockets that miss a ping round (dead tablets on Wi-Fi).
  const ping = setInterval(() => {
    for (const c of allConns) {
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      c.ws.ping();
    }
  }, 30000);
  await new Promise<void>((ok, fail) => { http.once('error', fail); http.listen(opts.port, opts.host ?? '0.0.0.0', () => ok()); });
  const addr = http.address();
  const port = typeof addr === 'object' && addr ? addr.port : opts.port;

  return {
    port,
    async close() {
      clearInterval(ping);
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((ok) => wss.close(() => ok()));
      await new Promise<void>((ok) => http.close(() => ok()));
      for (const p of rooms.values()) { const r = await p.catch(() => null); if (r) await persist(r); }
      rooms.clear();
    },
  };
}
