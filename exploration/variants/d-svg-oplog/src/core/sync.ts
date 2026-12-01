// Client side of the server-ordered op log.
//
//   confirmed = all server ops applied in seq order  (identical on every client)
//   visible   = confirmed + this client's pending (unacknowledged) ops, replayed in order
//
// Local ops are applied to `visible` immediately (optimistic) and queued. Every
// server op (including the echo of our own, which acts as the ack) is applied to
// `confirmed`; if we have pending ops, `visible` is rebuilt by replaying them on top.
// Because ops are deterministic and the server order is total, all clients converge.
//
// Per-user undo: each local op is recorded with its inverse. The inverse is first
// computed against `visible`, then recomputed against the canonical pre-state once
// the server has ordered the op (matters for `clear`/`load` racing remote adds).
// Undo sends the inverse as a new, ordinary op, so it only touches this user's
// objects/changes and never reverts other users' work.
import { Doc, invert } from './doc.js';
import type { InkTransport } from './transport.js';
import {
  PROTOCOL_VERSION,
  type InkObject,
  type Op,
  type Peer,
  type SequencedOp,
  type ServerLiveMsg,
  type ServerMessage,
  type UserInfo,
} from './types.js';
import { randomId } from './util.js';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected';
export type ChangeSource = 'local' | 'remote';

interface HistoryEntry {
  op: Op;
  inverse: Op | null;
  cseq?: number;
}

interface Pending {
  cseq: number;
  op: Op;
}

const HISTORY_LIMIT = 200;

export class SyncEngine {
  readonly clientId: string;
  private confirmed = new Doc();
  private visibleDoc = new Doc();
  private pending: Pending[] = [];
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private cseq = 0;
  private seq = 0;
  private epoch: string | undefined;
  private room: string | null = null;
  private user: UserInfo | null = null;
  private transport: InkTransport | null = null;
  private welcomed = false;
  private firstSync: { resolve: () => void } | null = null;
  status: ConnectionStatus = 'disconnected';
  peers: Peer[] = [];

  // callbacks (set by the owner)
  onChange: (source: ChangeSource) => void = () => {};
  onHistory: () => void = () => {};
  onStatus: (s: ConnectionStatus) => void = () => {};
  onPeers: (peers: Peer[]) => void = () => {};
  onLive: (msg: ServerLiveMsg) => void = () => {};
  onError: (message: string) => void = () => {};

  constructor(clientId = randomId(16)) {
    this.clientId = clientId;
  }

  get doc(): Doc {
    return this.visibleDoc;
  }
  get pendingCount(): number {
    return this.pending.length;
  }
  get serverSeq(): number {
    return this.seq;
  }
  canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Apply a local op (optimistically) and send it. Returns false if it was a no-op. */
  perform(op: Op, record = true): boolean {
    const inverse = invert(op, this.visibleDoc);
    if (!inverse) return false;
    const entry: HistoryEntry = { op, inverse };
    this.submit(entry);
    if (record) {
      this.undoStack.push(entry);
      if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
      this.redoStack = [];
      this.onHistory();
    }
    return true;
  }

  undo(): boolean {
    return this.step(this.undoStack, this.redoStack);
  }
  redo(): boolean {
    return this.step(this.redoStack, this.undoStack);
  }

  private step(from: HistoryEntry[], to: HistoryEntry[]): boolean {
    while (from.length) {
      const e = from.pop()!;
      if (!e.inverse) continue;
      const op = e.inverse;
      const inverse = invert(op, this.visibleDoc);
      if (!inverse) continue; // nothing left to undo (e.g. others already deleted those objects)
      const entry: HistoryEntry = { op, inverse };
      this.submit(entry);
      to.push(entry);
      this.onHistory();
      return true;
    }
    this.onHistory();
    return false;
  }

  private submit(entry: HistoryEntry): void {
    this.visibleDoc.apply(entry.op);
    if (this.room) {
      const p: Pending = { cseq: ++this.cseq, op: entry.op };
      entry.cseq = p.cseq;
      this.pending.push(p);
      if (this.welcomed) this.transport?.send({ t: 'op', cseq: p.cseq, op: p.op });
    }
    this.onChange('local');
  }

  sendLive(id: string, obj: InkObject | null, offset?: number): void {
    if (this.welcomed) this.transport?.send({ t: 'live', id, obj, ...(offset !== undefined ? { offset } : {}) });
  }

  /**
   * Connect to a room. Resolves after the first full sync. Reconnecting to the same
   * room keeps pending (offline) edits and history; a different room starts fresh.
   */
  connect(transport: InkTransport, room: string, user: UserInfo): Promise<void> {
    this.disconnect();
    if (this.room !== room) {
      this.room = room;
      this.pending = [];
      this.seq = 0;
      this.epoch = undefined;
      this.undoStack = [];
      this.redoStack = [];
      this.onHistory();
    }
    this.user = user;
    this.transport = transport;
    this.setStatus('connecting');
    const p = new Promise<void>((resolve) => (this.firstSync = { resolve }));
    transport.start({
      onOpen: () => {
        this.welcomed = false;
        transport.send({
          t: 'join',
          proto: PROTOCOL_VERSION,
          room,
          clientId: this.clientId,
          user,
          ...(this.epoch ? { since: this.seq, epoch: this.epoch } : {}),
        });
      },
      onMessage: (m) => this.handle(m),
      onClose: () => {
        this.welcomed = false;
        if (this.transport === transport) this.setStatus('connecting');
      },
    });
    return p;
  }

  /** Stop syncing. The document and pending edits are kept; connect() to the same room resumes. */
  disconnect(): void {
    const t = this.transport;
    this.transport = null;
    this.welcomed = false;
    if (t) t.stop();
    if (this.peers.length) {
      this.peers = [];
      this.onPeers([]);
    }
    this.setStatus('disconnected');
  }

  private setStatus(s: ConnectionStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.onStatus(s);
  }

  /** Feed a server message (normally called by the transport). */
  handle(m: ServerMessage): void {
    switch (m.t) {
      case 'welcome': {
        if (m.snapshot) this.confirmed = Doc.from(m.snapshot);
        if (m.ops) for (const s of m.ops) this.applyServerOp(s, false);
        this.seq = m.seq;
        this.epoch = m.epoch;
        this.pending = this.pending.filter((p) => p.cseq > m.lastCseq);
        if (this.cseq < m.lastCseq) this.cseq = m.lastCseq; // never reuse a cseq the server has seen
        this.rebuild();
        this.welcomed = true;
        for (const p of this.pending) this.transport?.send({ t: 'op', cseq: p.cseq, op: p.op });
        this.peers = m.peers;
        this.onPeers(m.peers);
        this.setStatus('connected');
        this.onChange('remote');
        this.firstSync?.resolve();
        this.firstSync = null;
        break;
      }
      case 'op':
        if (!this.welcomed) return;
        this.applyServerOp(m, true);
        break;
      case 'nack': {
        const i = this.pending.findIndex((p) => p.cseq === m.cseq);
        if (i >= 0) this.pending.splice(i, 1);
        this.undoStack = this.undoStack.filter((e) => e.cseq !== m.cseq);
        this.redoStack = this.redoStack.filter((e) => e.cseq !== m.cseq);
        this.rebuild();
        this.onChange('remote');
        this.onHistory();
        this.onError(`Server rejected op ${m.cseq}: ${m.reason}`);
        break;
      }
      case 'live':
        this.onLive(m);
        break;
      case 'peers':
        this.peers = m.peers;
        this.onPeers(m.peers);
        break;
      case 'error':
        this.onError(`${m.code}: ${m.message}`);
        break;
      case 'pong':
        break;
    }
  }

  private applyServerOp(s: SequencedOp, notify: boolean): void {
    if (s.seq <= this.seq) return; // duplicate
    const mine = s.clientId === this.clientId;
    if (mine) {
      const entry = this.findEntry(s.cseq);
      if (entry) entry.inverse = invert(s.op, this.confirmed); // canonical inverse
      this.pending = this.pending.filter((p) => p.cseq > s.cseq);
    }
    this.confirmed.apply(s.op);
    this.seq = s.seq;
    if (!mine && this.pending.length === 0) this.visibleDoc.apply(s.op);
    else this.rebuild();
    if (notify) this.onChange(mine ? 'local' : 'remote');
  }

  private findEntry(cseq: number): HistoryEntry | undefined {
    return this.undoStack.find((e) => e.cseq === cseq) ?? this.redoStack.find((e) => e.cseq === cseq);
  }

  private rebuild(): void {
    const v = this.confirmed.clone();
    for (const p of this.pending) v.apply(p.op);
    this.visibleDoc = v;
  }

  /** Replace everything (JSON import). Synced as a single undoable `load` op. */
  load(objects: InkObject[]): void {
    this.perform({ type: 'load', objects });
  }
}
