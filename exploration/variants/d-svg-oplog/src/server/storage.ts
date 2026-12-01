// Pluggable room storage: snapshot style (whole room state per save).
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { validateObject } from '../core/doc.js';
import type { InkObject } from '../core/types.js';

export interface RoomSnapshot {
  /** Random id fixed at room creation; lets clients detect a reset room. */
  epoch: string;
  /** Last assigned sequence number. */
  seq: number;
  objects: InkObject[];
  /** clientId -> highest processed cseq (for de-duplicating resent ops). */
  clients: Record<string, number>;
}

export interface RoomStorage {
  load(roomId: string): Promise<RoomSnapshot | null>;
  save(roomId: string, snap: RoomSnapshot): Promise<void>;
}

export class MemoryStorage implements RoomStorage {
  private rooms = new Map<string, string>();
  async load(roomId: string): Promise<RoomSnapshot | null> {
    const s = this.rooms.get(roomId);
    return s ? (JSON.parse(s) as RoomSnapshot) : null;
  }
  async save(roomId: string, snap: RoomSnapshot): Promise<void> {
    this.rooms.set(roomId, JSON.stringify(snap));
  }
}

/** One JSON file per room in `dir`. Room ids are restricted to [A-Za-z0-9_-] by the server. */
export class FileStorage implements RoomStorage {
  constructor(readonly dir: string) {}

  private file(roomId: string): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(roomId)) throw new Error('invalid room id');
    return path.join(this.dir, `${roomId}.json`);
  }

  async load(roomId: string): Promise<RoomSnapshot | null> {
    let text: string;
    try {
      text = await fs.readFile(this.file(roomId), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    const raw = JSON.parse(text) as Partial<RoomSnapshot>;
    const objects = Array.isArray(raw.objects)
      ? raw.objects.map(validateObject).filter((o): o is InkObject => o !== null)
      : [];
    return {
      epoch: typeof raw.epoch === 'string' ? raw.epoch : 'legacy',
      seq: typeof raw.seq === 'number' ? raw.seq : 0,
      objects,
      clients: raw.clients && typeof raw.clients === 'object' ? raw.clients : {},
    };
  }

  async save(roomId: string, snap: RoomSnapshot): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    const file = this.file(roomId);
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(snap));
    await fs.rename(tmp, file);
  }
}
