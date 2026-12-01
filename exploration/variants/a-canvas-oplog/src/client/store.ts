// DOM-free document store + op-log sync client + per-user undo history.
// Works in the browser and in Node (used directly by the tests).
import { applyOp, compareObjects, isEmptyOp, opWrites, restoreOp, type InkObject, type Op } from '../shared/model.ts';
import { PROTOCOL_VERSION, type LiveMsg, type PeerInfo, type ServerMsg, type UserInfo } from '../shared/protocol.ts';
import type { InkTransport, TransportStatus } from './transport.ts';

export type ConnectionStatus = 'offline' | 'connecting' | 'connected' | 'disconnected';
export interface LiveEntry { from: string; obj: InkObject; t: number }

type Before = Map<string, InkObject | null>;

/** Per-client undo/redo. Entries are "before" snapshots of the ids an action touched. */
export class History {
  private undoStack: Before[] = [];
  private redoStack: Before[] = [];
  private group: Before | null = null;
  private store: InkStore;
  onchange: (() => void) | null = null;

  constructor(store: InkStore) { this.store = store; }

  canUndo(): boolean { return this.undoStack.length > 0; }
  canRedo(): boolean { return this.redoStack.length > 0; }

  /** Called by the store before a local op is applied. */
  record(op: Op): void {
    const before = this.capture(op);
    if (this.group) {
      for (const [id, v] of before) if (!this.group.has(id)) this.group.set(id, v);
      return;
    }
    if (!before.size) return;
    this.undoStack.push(before);
    if (this.undoStack.length > 500) this.undoStack.shift();
    this.redoStack = [];
    this.onchange?.();
  }

  /** Groups several ops (e.g. one eraser gesture) into a single undo step. */
  beginGroup(): void { if (!this.group) this.group = new Map(); }
  endGroup(): void {
    const g = this.group;
    this.group = null;
    if (g && g.size) { this.undoStack.push(g); this.redoStack = []; this.onchange?.(); }
  }

  undo(): void { this.step(this.undoStack, this.redoStack); }
  redo(): void { this.step(this.redoStack, this.undoStack); }

  private step(from: Before[], to: Before[]): void {
    // Skip entries that would change nothing (e.g. our stroke was already erased by a peer).
    while (from.length) {
      const entry = from.pop()!;
      const op = restoreOp(entry);
      const inverse = this.capture(op);
      if (!inverse.size) continue;
      this.store.applyLocal(op, false);
      to.push(inverse);
      break;
    }
    this.onchange?.();
  }

  private capture(op: Op): Before {
    const before: Before = new Map();
    for (const [id, v] of opWrites(op)) {
      const cur = this.store.get(id) ?? null;
      if (!sameValue(cur, v)) before.set(id, cur);
    }
    return before;
  }
}

function sameValue(a: InkObject | null, b: InkObject | null): boolean {
  return a === b || (!!a && !!b && JSON.stringify(a) === JSON.stringify(b));
}

/**
 * Holds the document. Standalone it applies ops directly. When attached to a
 * transport it keeps `confirmed` (server state at `seq`) plus a queue of pending
 * local ops; the visible document is confirmed overridden by the latest pending
 * write per id (valid because every op writes whole object values).
 */
export class InkStore {
  readonly clientId: string;
  author: string;
  readonly history: History;
  readonly live = new Map<string, LiveEntry>();
  status: ConnectionStatus = 'offline';
  peers: PeerInfo[] = [];
  seq = 0;

  onchange: ((source: 'local' | 'remote') => void) | null = null;
  onstatus: ((status: ConnectionStatus) => void) | null = null;
  onpeers: ((peers: PeerInfo[]) => void) | null = null;
  onlive: (() => void) | null = null;

  private confirmed = new Map<string, InkObject>();
  private pending: { opId: number; op: Op }[] = [];
  private overlay = new Map<string, InkObject | null>();
  private sorted: InkObject[] | null = null;
  private maxZ = 0;
  private nextOpId = 1;
  private transport: InkTransport | null = null;
  private room = '';
  private user: UserInfo = {};
  private joined = false;

  constructor(clientId: string, author?: string) {
    this.clientId = clientId;
    this.author = author ?? clientId;
    this.history = new History(this);
  }

  // ------------------------------------------------------------ reading
  get(id: string): InkObject | undefined {
    if (this.overlay.has(id)) return this.overlay.get(id) ?? undefined;
    return this.confirmed.get(id);
  }

  /** Visible objects in z-order (cached until the next change). */
  list(): InkObject[] {
    if (!this.sorted) {
      const arr: InkObject[] = [];
      for (const [id, o] of this.confirmed) if (!this.overlay.has(id)) arr.push(o);
      for (const o of this.overlay.values()) if (o) arr.push(o);
      arr.sort(compareObjects);
      this.sorted = arr;
      this.maxZ = arr.length ? arr[arr.length - 1].z : 0;
    }
    return this.sorted;
  }

  nextZ(): number { this.list(); return Math.floor(this.maxZ) + 1; }
  get pendingCount(): number { return this.pending.length; }
  get isJoined(): boolean { return this.joined; }

  // ------------------------------------------------------------ writing
  /** Apply a local action. `record` = push onto this client's undo stack. */
  applyLocal(op: Op, record = true): void {
    if (isEmptyOp(op)) return;
    if (record) this.history.record(op);
    if (!this.transport) {
      applyOp(this.confirmed, op);
    } else {
      const opId = this.nextOpId++;
      this.pending.push({ opId, op });
      for (const [id, v] of opWrites(op)) this.overlay.set(id, v);
      if (this.joined) this.transport.send({ type: 'op', opId, op });
    }
    this.sorted = null;
    this.onchange?.('local');
  }

  /** Replace everything (one undoable op). */
  replaceAll(objects: InkObject[]): void {
    const del = this.list().map((o) => o.id);
    this.applyLocal({ del, put: objects });
  }

  sendLive(msg: Omit<LiveMsg, 'type'>): void {
    if (this.joined) this.transport!.send({ type: 'live', ...msg });
  }

  // ------------------------------------------------------------ sync
  attach(transport: InkTransport, room: string, user: UserInfo = {}): void {
    this.detach();
    this.transport = transport;
    this.room = room;
    this.user = user;
    // Anything drawn while standalone becomes a pending op merged into the room.
    if (this.confirmed.size) {
      const put = [...this.confirmed.values()];
      this.confirmed = new Map();
      this.pending.push({ opId: this.nextOpId++, op: { put } });
      for (const o of put) this.overlay.set(o.id, o);
    }
    transport.onmessage = (m) => this.handle(m);
    transport.onstatus = (s) => this.onTransportStatus(s);
    transport.open();
  }

  detach(): void {
    const t = this.transport;
    if (!t) return;
    t.onmessage = null;
    t.onstatus = null;
    t.close();
    // Fold the optimistic state into a standalone document.
    for (const p of this.pending) applyOp(this.confirmed, p.op);
    this.pending = [];
    this.overlay.clear();
    this.live.clear();
    this.transport = null;
    this.joined = false;
    this.peers = [];
    this.sorted = null;
    this.setStatus('offline');
    this.onpeers?.([]);
  }

  private onTransportStatus(s: TransportStatus): void {
    if (s === 'open') {
      this.setStatus('connecting');
      this.sendHello();
    } else {
      this.joined = false;
      this.setStatus(s === 'connecting' ? 'connecting' : 'disconnected');
    }
  }

  private sendHello(): void {
    this.joined = false;
    this.transport?.send({ type: 'hello', v: PROTOCOL_VERSION, room: this.room, clientId: this.clientId, user: this.user });
  }

  private setStatus(s: ConnectionStatus): void {
    if (s !== this.status) { this.status = s; this.onstatus?.(s); }
  }

  private rebuildOverlay(): void {
    this.overlay.clear();
    for (const p of this.pending) for (const [id, v] of opWrites(p.op)) this.overlay.set(id, v);
  }

  /** Process one server message. Public so tests / custom transports can drive it. */
  handle(m: ServerMsg): void {
    switch (m.type) {
      case 'welcome': {
        this.confirmed = new Map(m.objects.map((o) => [o.id, o]));
        this.seq = m.seq;
        this.pending = this.pending.filter((p) => p.opId > m.acked);
        this.rebuildOverlay();
        this.joined = true;
        for (const p of this.pending) this.transport!.send({ type: 'op', opId: p.opId, op: p.op });
        this.sorted = null;
        this.setPeers(m.peers);
        this.setStatus('connected');
        this.onchange?.('remote');
        break;
      }
      case 'op': {
        if (!this.joined || m.seq <= this.seq) return;
        if (m.seq !== this.seq + 1) { this.sendHello(); return; } // gap: resync
        applyOp(this.confirmed, m.op);
        this.seq = m.seq;
        if (m.from === this.clientId) {
          this.pending = this.pending.filter((p) => p.opId !== m.opId);
          this.rebuildOverlay();
        }
        let liveChanged = false;
        for (const id of opWrites(m.op).keys()) liveChanged = this.live.delete(id) || liveChanged;
        this.sorted = null;
        this.onchange?.('remote');
        if (liveChanged) this.onlive?.();
        break;
      }
      case 'reject': {
        this.pending = this.pending.filter((p) => p.opId !== m.opId);
        this.rebuildOverlay();
        this.sorted = null;
        this.onchange?.('remote');
        break;
      }
      case 'peers': this.setPeers(m.peers); break;
      case 'live': {
        if (m.from === this.clientId) return;
        const cur = this.live.get(m.id);
        if (m.end) this.live.delete(m.id);
        else if (m.obj) this.live.set(m.id, { from: m.from, obj: m.obj.type === 'stroke' ? { ...m.obj, points: m.obj.points.slice() } : { ...m.obj }, t: Date.now() });
        else if (m.pts && cur && cur.obj.type === 'stroke') { cur.obj.points.push(...m.pts); cur.t = Date.now(); }
        this.onlive?.();
        break;
      }
      case 'error': console.warn('[ink] server error:', m.reason); break;
    }
  }

  private setPeers(peers: PeerInfo[]): void {
    this.peers = peers;
    const ids = new Set(peers.map((p) => p.clientId));
    for (const [id, e] of this.live) if (!ids.has(e.from)) this.live.delete(id);
    this.onpeers?.(peers);
  }

  /** Drop live previews that stopped updating (peer crashed mid-stroke). */
  pruneLive(maxAge = 15000): boolean {
    const now = Date.now();
    let changed = false;
    for (const [id, e] of this.live) if (now - e.t > maxAge) { this.live.delete(id); changed = true; }
    return changed;
  }
}
