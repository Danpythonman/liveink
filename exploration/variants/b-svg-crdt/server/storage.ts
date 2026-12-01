/**
 * Pluggable room storage. A room's persisted state is one opaque binary blob:
 * a Yjs v1 update encoding the whole document (Y.encodeStateAsUpdate).
 */
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';

export interface RoomStorage {
  /** Returns the stored state for a room, or null if the room is new. */
  load(room: string): Promise<Uint8Array | null>;
  /** Replaces the stored state for a room. */
  save(room: string, state: Uint8Array): Promise<void>;
  /** Optional: remove a room. */
  delete?(room: string): Promise<void>;
}

export class MemoryStorage implements RoomStorage {
  private rooms = new Map<string, Uint8Array>();
  async load(room: string) {
    const s = this.rooms.get(room);
    return s ? s.slice() : null;
  }
  async save(room: string, state: Uint8Array) {
    this.rooms.set(room, state.slice());
  }
  async delete(room: string) {
    this.rooms.delete(room);
  }
}

/** One file per room in `dir` (default ./data), written atomically (tmp + rename). */
export class FileStorage implements RoomStorage {
  readonly dir: string;
  private ready: Promise<unknown>;
  private chains = new Map<string, Promise<void>>();

  constructor(dir = path.resolve('data')) {
    this.dir = dir;
    this.ready = mkdir(dir, { recursive: true });
  }
  private file(room: string) {
    // Room ids are validated by the server (/^[A-Za-z0-9_-]{1,64}$/), so they are safe file names.
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(room)) throw new Error('invalid room id');
    return path.join(this.dir, `${room}.ydoc`);
  }
  async load(room: string) {
    await this.ready;
    try {
      return new Uint8Array(await readFile(this.file(room)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }
  save(room: string, state: Uint8Array): Promise<void> {
    // Serialize writes per room so an older snapshot can never overwrite a newer one.
    const prev = this.chains.get(room) ?? Promise.resolve();
    const next = prev.then(async () => {
      await this.ready;
      const f = this.file(room);
      const tmp = `${f}.${process.pid}.tmp`;
      await writeFile(tmp, state);
      await rename(tmp, f);
    });
    const tail = next.catch(() => {});
    this.chains.set(room, tail);
    void tail.then(() => {
      if (this.chains.get(room) === tail) this.chains.delete(room);
    });
    return next;
  }
  async delete(room: string) {
    await this.ready;
    await unlink(this.file(room)).catch(() => {});
  }
}
