import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { InkObject } from '../shared/model.ts';

/** Persisted state of a room. `clients` = highest opId applied per clientId (for dedupe on resend). */
export interface RoomData { seq: number; objects: InkObject[]; clients: Record<string, number> }

/** Pluggable storage. Implementations must be safe to call repeatedly with the latest snapshot. */
export interface RoomStorage {
  load(room: string): Promise<RoomData | null>;
  save(room: string, data: RoomData): Promise<void>;
}

export class MemoryStorage implements RoomStorage {
  private rooms = new Map<string, string>();
  async load(room: string) { const s = this.rooms.get(room); return s ? (JSON.parse(s) as RoomData) : null; }
  async save(room: string, data: RoomData) { this.rooms.set(room, JSON.stringify(data)); }
}

/** One JSON file per room in `dir`, written atomically (tmp + rename). Room ids are pre-validated [A-Za-z0-9_-]. */
export class FileStorage implements RoomStorage {
  private dir: string;
  constructor(dir: string) { this.dir = dir; }
  async load(room: string): Promise<RoomData | null> {
    try {
      const d = JSON.parse(await readFile(join(this.dir, `${room}.json`), 'utf8')) as RoomData;
      return d && Array.isArray(d.objects) ? { seq: d.seq | 0, objects: d.objects, clients: d.clients ?? {} } : null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[storage] failed to load room ${room}:`, e);
      return null;
    }
  }
  async save(room: string, data: RoomData): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const file = join(this.dir, `${room}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(data));
    await rename(tmp, file);
  }
}
