/**
 * Entry point: `npm start` → http://0.0.0.0:8102 (demo) + ws://…/ws (sync).
 * Env: PORT (8102), HOST (0.0.0.0), STORAGE=file|memory (file), DATA_DIR (./data), QUIET=1.
 */
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { InkServer } from './server.ts';
import { FileStorage, MemoryStorage, type RoomStorage } from './storage.ts';

const here = path.dirname(fileURLToPath(import.meta.url)); // dist/server
const root = path.resolve(here, '..', '..');
const port = Number(process.env.PORT ?? 8102);
const host = process.env.HOST ?? '0.0.0.0';
const storage: RoomStorage =
  process.env.STORAGE === 'memory' ? new MemoryStorage() : new FileStorage(path.resolve(process.env.DATA_DIR ?? path.join(root, 'data')));

const lanAddresses = () =>
  Object.values(os.networkInterfaces())
    .flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => a!.address)
    // Most likely LAN address first (home Wi-Fi), container bridges / VPNs last.
    .sort((x, y) => rank(x) - rank(y));
const rank = (ip: string) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 3 : 2);

const server = new InkServer({
  info: () => ({ lan: lanAddresses(), port }),
  storage,
  staticDirs: [
    { prefix: '/', dir: path.join(root, 'demo', 'public') },
    { prefix: '/dist/', dir: path.join(root, 'dist', 'browser') },
  ],
  log: process.env.QUIET ? () => {} : (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a),
});

const actual = await server.listen(port, host);
const ifName = new Map<string, string>();
for (const [name, addrs] of Object.entries(os.networkInterfaces())) for (const a of addrs ?? []) ifName.set(a.address, name);
const urls = lanAddresses().map((ip) => `http://${ip}:${actual}/?room=demo   (${ifName.get(ip)})`);
console.log(`\n  ink-canvas · variant B (SVG + Yjs CRDT)`);
console.log(`  storage: ${storage instanceof FileStorage ? `file (${storage.dir})` : 'memory'}`);
console.log(`\n  Local:   http://localhost:${actual}/?room=demo`);
for (const u of urls) console.log(`  LAN:     ${u}`);
if (!urls.length) console.log('  LAN:     (no non-internal IPv4 interface found)');
console.log(`  Sync:    ws://<host>:${actual}/ws\n`);

let stopping = false;
const shutdown = async (sig: string) => {
  if (stopping) process.exit(1);
  stopping = true;
  console.log(`\n${sig}: flushing rooms to storage…`);
  await server.close().catch((e) => console.error(e));
  process.exit(0);
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
