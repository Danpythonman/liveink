/**
 * InkSyncProvider — binds a Y.Doc + Awareness to an InkTransport using the framing
 * in protocol.ts. Handles join, two-way state-vector resync on every (re)connect
 * (so offline edits are merged), incremental updates, awareness, ephemeral
 * messages and heartbeats.
 */
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import { MsgType, PROTOCOL_VERSION, frame, jsonFrame, parseFrame, parseJson, type EphemeralMessage } from './protocol.js';
import type { InkTransport } from './transport.js';
import type { ConnectionStatus, UserInfo } from './types.js';

export interface ProviderEvents {
  onStatus?(status: ConnectionStatus, detail: { reason?: string; retryInMs?: number }): void;
  onEphemeral?(msg: EphemeralMessage): void;
  onError?(err: { code: string; message: string; fatal: boolean }): void;
  onRtt?(ms: number): void;
}

const HEARTBEAT_MS = 10_000;
const HEARTBEAT_TIMEOUT_MS = 8_000;

export class InkSyncProvider {
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  readonly transport: InkTransport;
  readonly room: string;
  status: ConnectionStatus = 'disconnected';
  rtt = -1;
  /** Bytes/frames counters for the debug panel. */
  stats = { framesIn: 0, framesOut: 0, bytesIn: 0, bytesOut: 0, reconnects: 0 };

  private user: UserInfo;
  private events: ProviderEvents;
  private destroyed = false;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private pingSentAt = 0;
  private awaitingPong = false;
  private everOpened = false;
  private syncedResolvers: Array<() => void> = [];

  constructor(
    doc: Y.Doc,
    awareness: awarenessProtocol.Awareness,
    transport: InkTransport,
    opts: { room: string; user: UserInfo },
    events: ProviderEvents = {},
  ) {
    this.doc = doc;
    this.awareness = awareness;
    this.transport = transport;
    this.room = opts.room;
    this.user = opts.user;
    this.events = events;
    doc.on('update', this.onDocUpdate);
    awareness.on('update', this.onAwarenessUpdate);
    this.setStatus('connecting', {});
    transport.start({
      onOpen: () => this.onOpen(),
      onMessage: (d) => this.onMessage(d),
      onClose: (info) => this.onClose(info),
    });
  }

  /** Resolves once the first full sync with the server completed. */
  whenSynced(): Promise<void> {
    if (this.status === 'synced') return Promise.resolve();
    return new Promise((res) => this.syncedResolvers.push(res));
  }

  sendEphemeral(msg: EphemeralMessage): void {
    if (this.status === 'connected' || this.status === 'synced') this.send(jsonFrame(MsgType.EPHEMERAL, msg));
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    // Tell peers we are gone before closing.
    try {
      awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], 'local');
    } catch {
      /* ignore */
    }
    this.doc.off('update', this.onDocUpdate);
    this.awareness.off('update', this.onAwarenessUpdate);
    this.stopHeartbeat();
    this.transport.stop();
    this.dropRemoteAwareness();
    this.setStatus('disconnected', { reason: 'destroyed' });
  }

  // ----------------------------------------------------------------- internals

  private send(data: Uint8Array): boolean {
    const ok = this.transport.send(data);
    if (ok) {
      this.stats.framesOut++;
      this.stats.bytesOut += data.length;
    }
    return ok;
  }

  private setStatus(s: ConnectionStatus, detail: { reason?: string; retryInMs?: number }) {
    if (this.status === s && !detail.retryInMs) return;
    this.status = s;
    if (s === 'synced') {
      const r = this.syncedResolvers;
      this.syncedResolvers = [];
      r.forEach((f) => f());
    }
    this.events.onStatus?.(s, detail);
  }

  private onOpen() {
    if (this.everOpened) this.stats.reconnects++;
    this.everOpened = true;
    this.send(
      jsonFrame(MsgType.HELLO, {
        v: PROTOCOL_VERSION,
        room: this.room,
        user: { id: this.user.id, name: this.user.name, color: this.user.color },
      }),
    );
    // Our state vector: server answers with everything we miss.
    this.send(frame(MsgType.SYNC_STEP1, Y.encodeStateVector(this.doc)));
    if (this.awareness.getLocalState() !== null) {
      this.send(frame(MsgType.AWARENESS, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID])));
    }
    this.startHeartbeat();
  }

  private onClose(info: { reason: string; willReconnect: boolean; retryInMs?: number }) {
    this.stopHeartbeat();
    this.dropRemoteAwareness();
    if (this.destroyed) return;
    this.setStatus(info.willReconnect ? 'connecting' : 'disconnected', { reason: info.reason, retryInMs: info.retryInMs });
  }

  private dropRemoteAwareness() {
    const others = [...this.awareness.getStates().keys()].filter((c) => c !== this.doc.clientID);
    if (others.length) awarenessProtocol.removeAwarenessStates(this.awareness, others, this);
  }

  private onMessage(data: Uint8Array) {
    this.stats.framesIn++;
    this.stats.bytesIn += data.length;
    const f = parseFrame(data);
    if (!f) return;
    try {
      switch (f.type) {
        case MsgType.WELCOME:
          if (this.status !== 'synced') this.setStatus('connected', {});
          break;
        case MsgType.SYNC_STEP1:
          this.send(frame(MsgType.SYNC_STEP2, Y.encodeStateAsUpdate(this.doc, f.payload)));
          break;
        case MsgType.SYNC_STEP2:
          Y.applyUpdate(this.doc, f.payload, this);
          this.setStatus('synced', {});
          break;
        case MsgType.UPDATE:
          Y.applyUpdate(this.doc, f.payload, this);
          break;
        case MsgType.AWARENESS:
          awarenessProtocol.applyAwarenessUpdate(this.awareness, f.payload, this);
          break;
        case MsgType.EPHEMERAL: {
          const m = parseJson(f.payload);
          if (m && typeof m.k === 'string') this.events.onEphemeral?.(m as unknown as EphemeralMessage);
          break;
        }
        case MsgType.PONG:
          if (this.awaitingPong) {
            this.awaitingPong = false;
            this.rtt = Math.round(performance.now() - this.pingSentAt);
            this.events.onRtt?.(this.rtt);
          }
          break;
        case MsgType.ERROR: {
          const m = parseJson(f.payload) ?? {};
          const err = { code: String(m.code ?? 'error'), message: String(m.message ?? ''), fatal: !!m.fatal };
          this.events.onError?.(err);
          if (err.fatal) {
            this.transport.stop();
            this.setStatus('disconnected', { reason: err.message });
          }
          break;
        }
        default:
          break; // unknown frame types are ignored (forward compatibility)
      }
    } catch (e) {
      this.events.onError?.({ code: 'client-apply-failed', message: String(e), fatal: false });
    }
  }

  private onDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this) return;
    // If offline, nothing is lost: the next SYNC_STEP1/2 exchange carries it.
    this.send(frame(MsgType.UPDATE, update));
  };

  private onAwarenessUpdate = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => {
    if (origin === this) return;
    const changed = [...added, ...updated, ...removed].filter((c) => c === this.doc.clientID);
    if (changed.length) this.send(frame(MsgType.AWARENESS, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)));
  };

  private startHeartbeat() {
    this.stopHeartbeat();
    const ping = () => {
      if (!this.heartbeat) return;
      if (this.awaitingPong && performance.now() - this.pingSentAt > HEARTBEAT_TIMEOUT_MS) {
        // Half-open connection (common after a tablet sleeps) → force reconnect.
        this.awaitingPong = false;
        this.transport.reconnectNow?.();
        return;
      }
      if (this.awaitingPong) return;
      this.pingSentAt = performance.now();
      this.awaitingPong = true;
      this.send(frame(MsgType.PING, new Uint8Array(0)));
    };
    this.heartbeat = setInterval(ping, HEARTBEAT_MS);
    setTimeout(ping, 300);
  }

  private stopHeartbeat() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.awaitingPong = false;
  }
}
