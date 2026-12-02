/**
 * Pluggable room storage. The server keeps one Y.Doc per active room and persists
 * the full encoded Yjs state (Y.encodeStateAsUpdate) — a compact snapshot that already
 * contains tombstones needed to merge late offline edits.
 */
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

export interface RoomStorage {
  /** Return the stored Yjs state for a room, or null if the room is new. */
  loadRoom(room: string): Promise<Uint8Array | null>;
  /** Persist the full Yjs state of a room (replaces previous snapshot). */
  saveRoom(room: string, state: Uint8Array): Promise<void>;
  /** Optional: remove a room. */
  deleteRoom?(room: string): Promise<void>;
}

export class MemoryStorage implements RoomStorage {
  private rooms = new Map<string, Uint8Array>();
  async loadRoom(room: string) {
    const s = this.rooms.get(room);
    return s ? s.slice() : null;
  }
  async saveRoom(room: string, state: Uint8Array) {
    this.rooms.set(room, state.slice());
  }
  async deleteRoom(room: string) {
    this.rooms.delete(room);
  }
}

/**
 * One file per room in `dir` (default ./data). File name = readable slug + hash of the
 * exact room id, so arbitrary room strings can't escape the directory or collide.
 * Writes are atomic (temp file + rename).
 */
export class FileStorage implements RoomStorage {
  readonly dir: string;
  private ready: Promise<void>;
  private writing = new Map<string, Promise<void>>();

  constructor(dir = path.resolve('data')) {
    this.dir = dir;
    this.ready = mkdir(dir, { recursive: true }).then(() => undefined);
  }

  fileFor(room: string): string {
    const slug = room.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
    const hash = createHash('sha256').update(room).digest('hex').slice(0, 16);
    return path.join(this.dir, `${slug}-${hash}.ydoc`);
  }

  async loadRoom(room: string): Promise<Uint8Array | null> {
    await this.ready;
    try {
      return new Uint8Array(await readFile(this.fileFor(room)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async saveRoom(room: string, state: Uint8Array): Promise<void> {
    await this.ready;
    // Serialise writes per room so renames never race.
    const prev = this.writing.get(room) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        const file = this.fileFor(room);
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tmp, state);
        await rename(tmp, file);
      });
    this.writing.set(room, next);
    try {
      await next;
    } finally {
      if (this.writing.get(room) === next) this.writing.delete(room);
    }
  }

  async deleteRoom(room: string): Promise<void> {
    try {
      await unlink(this.fileFor(room));
    } catch {
      /* ignore */
    }
  }
}
