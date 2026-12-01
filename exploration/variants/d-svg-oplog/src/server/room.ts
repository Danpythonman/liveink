// One room: authoritative document, sequence counter, recent op log, members.
import { Doc, validateObject, validateOp } from '../core/doc.js';
import { PROTOCOL_VERSION, type JoinMsg, type LiveMsg, type Peer, type SequencedOp, type ServerMessage } from '../core/types.js';
import { randomId } from '../core/util.js';
import type { RoomSnapshot, RoomStorage } from './storage.js';

export interface Member {
  clientId: string;
  peer: Peer;
  send(msg: ServerMessage): void;
}

export interface RoomOptions {
  /** Ops kept in memory for incremental resync of reconnecting clients. */
  logSize: number;
  maxObjects: number;
  saveDelayMs: number;
  maxClientsTracked: number;
}

export const DEFAULT_ROOM_OPTIONS: RoomOptions = { logSize: 5000, maxObjects: 50000, saveDelayMs: 300, maxClientsTracked: 2000 };

export class Room {
  doc: Doc;
  seq: number;
  epoch: string;
  private log: SequencedOp[] = [];
  private clients: Map<string, number>;
  readonly members = new Set<Member>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    readonly id: string,
    snap: RoomSnapshot | null,
    private storage: RoomStorage,
    private opts: RoomOptions = DEFAULT_ROOM_OPTIONS,
  ) {
    this.doc = Doc.from(snap?.objects ?? []);
    this.seq = snap?.seq ?? 0;
    this.epoch = snap?.epoch ?? randomId(10);
    this.clients = new Map(Object.entries(snap?.clients ?? {}));
  }

  peers(): Peer[] {
    return [...this.members].map((m) => m.peer);
  }

  join(member: Member, msg: JoinMsg): void {
    this.members.add(member);
    const lastCseq = this.clients.get(member.clientId) ?? 0;
    const oldest = this.log.length ? this.log[0].seq : this.seq + 1;
    const canResume =
      msg.epoch === this.epoch && typeof msg.since === 'number' && msg.since <= this.seq && msg.since >= oldest - 1;
    member.send({
      t: 'welcome',
      proto: PROTOCOL_VERSION,
      epoch: this.epoch,
      seq: this.seq,
      lastCseq,
      ...(canResume ? { ops: this.log.filter((o) => o.seq > msg.since!) } : { snapshot: this.doc.objects }),
      peers: this.peers(),
    });
    this.broadcast({ t: 'peers', peers: this.peers() }, member);
  }

  leave(member: Member): void {
    if (!this.members.delete(member)) return;
    this.broadcast({ t: 'peers', peers: this.peers() });
  }

  handleOp(member: Member, cseq: unknown, rawOp: unknown): void {
    if (!Number.isInteger(cseq) || (cseq as number) < 1) {
      member.send({ t: 'error', code: 'bad_message', message: 'op.cseq must be a positive integer' });
      return;
    }
    const c = cseq as number;
    const last = this.clients.get(member.clientId) ?? 0;
    if (c <= last) return; // duplicate (resent after reconnect) - already applied
    this.trackClient(member.clientId, c);
    const op = validateOp(rawOp);
    if (!op) {
      member.send({ t: 'nack', cseq: c, reason: 'invalid op' });
      return;
    }
    const after = op.type === 'add' ? this.doc.size + op.objects.length : op.type === 'load' ? op.objects.length : 0;
    if (after > this.opts.maxObjects) {
      member.send({ t: 'nack', cseq: c, reason: `room object limit (${this.opts.maxObjects}) reached` });
      return;
    }
    this.doc.apply(op);
    const s: SequencedOp = { seq: ++this.seq, clientId: member.clientId, cseq: c, op };
    this.log.push(s);
    if (this.log.length > this.opts.logSize) this.log.splice(0, this.log.length - this.opts.logSize);
    this.broadcast({ t: 'op', ...s });
    this.scheduleSave();
  }

  handleLive(member: Member, msg: LiveMsg): void {
    if (typeof msg.id !== 'string' || msg.id.length > 64) return;
    const obj = msg.obj === null ? null : validateObject(msg.obj);
    if (msg.obj !== null && !obj) return;
    const offset = Number.isInteger(msg.offset) && (msg.offset as number) >= 0 ? msg.offset : undefined;
    this.broadcast(
      { t: 'live', clientId: member.clientId, id: msg.id, obj, ...(offset !== undefined ? { offset } : {}) },
      member,
    );
  }

  private trackClient(clientId: string, cseq: number): void {
    this.clients.delete(clientId); // re-insert to keep most recent last
    this.clients.set(clientId, cseq);
    while (this.clients.size > this.opts.maxClientsTracked) {
      const oldest = this.clients.keys().next().value as string;
      this.clients.delete(oldest);
    }
  }

  broadcast(msg: ServerMessage, except?: Member): void {
    for (const m of this.members) if (m !== except) m.send(msg);
  }

  snapshot(): RoomSnapshot {
    return { epoch: this.epoch, seq: this.seq, objects: this.doc.objects.slice(), clients: Object.fromEntries(this.clients) };
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, this.opts.saveDelayMs);
  }

  /** Persist now (serialized with any in-flight save). */
  flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const snap = this.snapshot();
    this.saving = this.saving
      .then(() => this.storage.save(this.id, snap))
      .catch((err) => console.error(`[room ${this.id}] save failed:`, err));
    return this.saving;
  }
}
