/**
 * InkSyncProvider — client side of the "ink-y/1" protocol (see PROTOCOL.md).
 *
 * Responsibilities: join handshake, state-vector resync (so offline edits are
 * never lost), batching of live updates, awareness (presence/cursors),
 * heartbeat, and automatic reconnect with jittered exponential backoff.
 * DOM-free: runs in browsers and in Node (tests).
 */
import * as Y from 'yjs';
import {
  PROTOCOL_VERSION, ProtocolError, decodeFrame, encodeControl, encodeFrame,
  type AwarenessMessage, type AwarenessState, type PeerUser,
} from './protocol.ts';
import type { ConnectionStatus, InkTransport, Peer, TransportConnection } from './types.ts';

export interface ProviderOptions {
  room: string;
  user: PeerUser;
  /** Delay for batching outgoing doc updates (ms). */
  flushMs?: number;
  /** Awareness send throttle (ms). */
  awarenessMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** Heartbeat interval (ms); connection is dropped after 2.5× without traffic. */
  heartbeatMs?: number;
}

export interface ProviderEvents {
  status: (s: ConnectionStatus) => void;
  synced: () => void;
  peers: (peers: Peer[]) => void;
  error: (e: { code: string; message: string; fatal: boolean }) => void;
}

interface RemoteAwareness {
  clock: number;
  state: AwarenessState;
  seen: number;
}

const now = () => Date.now();

export class InkSyncProvider {
  readonly doc: Y.Doc;
  readonly room: string;
  user: PeerUser;
  status: ConnectionStatus = 'disconnected';
  /** True after the current connection finished its initial sync. */
  synced = false;
  /** Number of successful syncs (first sync = 1). */
  syncCount = 0;

  private transport: InkTransport;
  private conn: TransportConnection | null = null;
  private stopped = true;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private awarenessTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRx = 0;
  private queue: Uint8Array[] = [];
  private opts: Required<Omit<ProviderOptions, 'room' | 'user'>>;
  private listeners: { [K in keyof ProviderEvents]: Set<ProviderEvents[K]> } = {
    status: new Set(), synced: new Set(), peers: new Set(), error: new Set(),
  };

  // awareness
  private localState: AwarenessState;
  private localClock = 0;
  private lastAwarenessSent = 0;
  private remotes = new Map<number, RemoteAwareness>();

  private firstSync: { resolve: () => void; reject: (e: Error) => void; promise: Promise<void> };

  constructor(doc: Y.Doc, transport: InkTransport, opts: ProviderOptions) {
    this.doc = doc;
    this.transport = transport;
    this.room = opts.room;
    this.user = opts.user;
    this.opts = {
      flushMs: opts.flushMs ?? 30,
      awarenessMs: opts.awarenessMs ?? 50,
      backoffBaseMs: opts.backoffBaseMs ?? 400,
      backoffMaxMs: opts.backoffMaxMs ?? 10_000,
      heartbeatMs: opts.heartbeatMs ?? 15_000,
    };
    this.localState = { user: this.user };
    this.firstSync = makeDeferred();
    doc.on('update', this.onDocUpdate);
  }

  on<K extends keyof ProviderEvents>(ev: K, fn: ProviderEvents[K]): () => void {
    this.listeners[ev].add(fn);
    return () => this.listeners[ev].delete(fn);
  }
  private emit<K extends keyof ProviderEvents>(ev: K, ...args: Parameters<ProviderEvents[K]>) {
    for (const fn of this.listeners[ev]) (fn as (...a: unknown[]) => void)(...args);
  }

  /** Starts connecting. Resolves after the first successful sync; rejects on a fatal server error or stop(). */
  start(): Promise<void> {
    if (!this.stopped) return this.firstSync.promise;
    this.stopped = false;
    this.firstSync = makeDeferred();
    this.open();
    return this.firstSync.promise;
  }

  /** Disconnects permanently (until start() is called again). */
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.sendAwareness(null);
    this.teardown();
    this.clearTimer('retryTimer');
    this.setStatus('disconnected');
    this.firstSync.reject(new Error('disconnected'));
  }

  /** Permanently detaches from the doc. */
  destroy() {
    this.stop();
    this.doc.off('update', this.onDocUpdate);
    for (const k of Object.keys(this.listeners) as (keyof ProviderEvents)[]) this.listeners[k].clear();
  }

  /** Skip the backoff and reconnect now (e.g. browser "online" / tab visible). */
  reconnectNow() {
    if (this.stopped || this.status === 'connected') return;
    if (this.status === 'connecting' && this.conn) return;
    this.clearTimer('retryTimer');
    this.attempt = 0;
    this.open();
  }

  /** Merge into the local awareness state (cursor, tool, ...). Throttled. */
  setAwareness(partial: Partial<AwarenessState>) {
    this.localState = { ...this.localState, ...partial, user: this.user };
    this.scheduleAwareness();
  }
  setUser(user: PeerUser) {
    this.user = user;
    this.setAwareness({});
  }

  peers(): Peer[] {
    const out: Peer[] = [];
    for (const [clientId, r] of this.remotes) {
      out.push({ clientId, id: r.state.user.id, name: r.state.user.name, color: r.state.user.color, tool: r.state.tool, cursor: r.state.cursor ?? null });
    }
    return out.sort((a, b) => a.clientId - b.clientId);
  }

  // ---------------------------------------------------------------- internals
  private clearTimer(k: 'retryTimer' | 'flushTimer' | 'awarenessTimer') {
    const t = this[k];
    if (t) clearTimeout(t);
    this[k] = null;
  }

  private setStatus(s: ConnectionStatus) {
    if (this.status === s) return;
    this.status = s;
    this.emit('status', s);
  }

  private open() {
    if (this.stopped) return;
    this.teardown();
    this.setStatus('connecting');
    let conn: TransportConnection | null = null;
    let closed = false;
    const isCurrent = () => this.conn === conn && !closed;
    conn = this.transport.connect({
      onOpen: () => {
        if (!isCurrent()) return;
        this.lastRx = now();
        this.send(encodeControl({ type: 'hello', v: PROTOCOL_VERSION, room: this.room, clientId: this.doc.clientID, user: this.user }));
        this.heartbeatTimer = setInterval(() => this.heartbeat(), this.opts.heartbeatMs);
      },
      onMessage: (data) => {
        if (!isCurrent()) return;
        this.lastRx = now();
        this.handle(data);
      },
      onClose: () => {
        if (closed) return;
        closed = true;
        if (this.conn !== conn) return;
        this.conn = null;
        this.teardown();
        this.scheduleReconnect();
      },
    });
    this.conn = conn;
  }

  private teardown() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.clearTimer('flushTimer');
    this.clearTimer('awarenessTimer');
    this.queue = []; // anything unsent is covered by the next state-vector resync
    this.synced = false;
    const c = this.conn;
    this.conn = null;
    if (c) {
      try { c.close(); } catch { /* ignore */ }
    }
    if (this.remotes.size) {
      this.remotes.clear();
      this.emit('peers', []);
    }
  }

  private scheduleReconnect() {
    if (this.stopped) return;
    this.setStatus('connecting');
    const base = Math.min(this.opts.backoffMaxMs, this.opts.backoffBaseMs * 2 ** this.attempt);
    const delay = base * (0.7 + Math.random() * 0.6);
    this.attempt = Math.min(this.attempt + 1, 16);
    this.clearTimer('retryTimer');
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, delay);
  }

  private heartbeat() {
    if (!this.conn) return;
    if (now() - this.lastRx > this.opts.heartbeatMs * 2.5) {
      // Dead connection (e.g. tablet slept / Wi-Fi switched): drop and reconnect.
      const c = this.conn;
      this.conn = null;
      try { c.close(); } catch { /* ignore */ }
      this.teardown();
      this.scheduleReconnect();
      return;
    }
    this.send(encodeControl({ type: 'ping', t: now() }));
    if (this.synced) this.sendAwareness(this.localState); // keep-alive for presence
    this.expireRemotes();
  }

  private send(data: Uint8Array) {
    try {
      this.conn?.send(data);
    } catch {
      /* transport will report close */
    }
  }

  private handle(data: Uint8Array) {
    let frame;
    try {
      frame = decodeFrame(data);
    } catch (e) {
      // Ignore malformed server frames rather than crashing.
      this.emit('error', { code: e instanceof ProtocolError ? e.code : 'bad-frame', message: String((e as Error).message), fatal: false });
      return;
    }
    switch (frame.kind) {
      case 'control': {
        const m = frame.msg;
        if (m.type === 'welcome') {
          this.send(encodeFrame({ kind: 'sync-request', stateVector: Y.encodeStateVector(this.doc) }));
        } else if (m.type === 'ping') {
          this.send(encodeControl({ type: 'pong', t: m.t }));
        } else if (m.type === 'error') {
          this.emit('error', { code: m.code, message: m.message, fatal: !!m.fatal });
          if (m.fatal && (m.code === 'bad-room' || m.code === 'version' || m.code === 'bad-hello')) {
            // Not recoverable by retrying.
            this.firstSync.reject(new Error(`${m.code}: ${m.message}`));
            this.stop();
          }
        }
        break;
      }
      case 'sync-response': {
        try {
          if (frame.update.length) Y.applyUpdate(this.doc, frame.update, this);
        } catch (e) {
          this.emit('error', { code: 'bad-update', message: String((e as Error).message), fatal: false });
        }
        // Send everything the server is missing (includes all offline edits).
        // An empty server state vector means "unknown" → send the full state.
        const diff = frame.stateVector.length
          ? Y.encodeStateAsUpdate(this.doc, frame.stateVector)
          : Y.encodeStateAsUpdate(this.doc);
        if (!isEmptyUpdate(diff)) this.send(encodeFrame({ kind: 'update', update: diff }));
        this.synced = true;
        this.syncCount++;
        this.attempt = 0;
        this.setStatus('connected');
        this.sendAwareness(this.localState);
        this.emit('synced');
        this.firstSync.resolve();
        break;
      }
      case 'update':
        try {
          Y.applyUpdate(this.doc, frame.update, this);
        } catch (e) {
          this.emit('error', { code: 'bad-update', message: String((e as Error).message), fatal: false });
        }
        break;
      case 'awareness':
        this.onRemoteAwareness(frame.msg);
        break;
      case 'sync-request':
        // Servers don't send this; ignore.
        break;
    }
  }

  private onDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this || !this.synced || !this.conn) return;
    this.queue.push(update);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), this.opts.flushMs);
  };

  /** Sends queued updates now (merged into one frame). */
  flush() {
    this.clearTimer('flushTimer');
    if (!this.queue.length || !this.synced) return;
    const update = this.queue.length === 1 ? this.queue[0] : Y.mergeUpdates(this.queue);
    this.queue = [];
    this.send(encodeFrame({ kind: 'update', update }));
  }

  private scheduleAwareness() {
    if (!this.synced || this.awarenessTimer) return;
    const wait = Math.max(0, this.opts.awarenessMs - (now() - this.lastAwarenessSent));
    this.awarenessTimer = setTimeout(() => {
      this.awarenessTimer = null;
      if (this.synced) this.sendAwareness(this.localState);
    }, wait);
  }

  private sendAwareness(state: AwarenessState | null) {
    if (!this.conn || !this.synced) return;
    this.lastAwarenessSent = now();
    const msg: AwarenessMessage = { clientId: this.doc.clientID, clock: ++this.localClock, state };
    this.send(encodeFrame({ kind: 'awareness', msg }));
  }

  private onRemoteAwareness(m: AwarenessMessage) {
    if (m.clientId === this.doc.clientID) return;
    const prev = this.remotes.get(m.clientId);
    if (m.state === null) {
      if (prev && m.clock !== 0 && m.clock < prev.clock) return;
      if (this.remotes.delete(m.clientId)) this.emit('peers', this.peers());
      return;
    }
    if (prev && m.clock <= prev.clock) return;
    this.remotes.set(m.clientId, { clock: m.clock, state: m.state, seen: now() });
    this.emit('peers', this.peers());
  }

  private expireRemotes() {
    const limit = now() - this.opts.heartbeatMs * 3;
    let changed = false;
    for (const [id, r] of this.remotes) if (r.seen < limit) { this.remotes.delete(id); changed = true; }
    if (changed) this.emit('peers', this.peers());
  }
}

function makeDeferred() {
  let resolve!: () => void, reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
  promise.catch(() => {}); // avoid unhandled rejection if nobody awaits
  return { resolve, reject, promise };
}

/** An update with no structs and no deletes is exactly [0, 0]. */
function isEmptyUpdate(u: Uint8Array) {
  return u.length === 0 || (u.length === 2 && u[0] === 0 && u[1] === 0);
}
