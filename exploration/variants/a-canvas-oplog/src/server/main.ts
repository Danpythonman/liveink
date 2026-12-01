import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startInkServer } from './server.ts';
import { FileStorage, MemoryStorage } from './storage.ts';

const here = dirname(fileURLToPath(import.meta.url)); // dist/
const port = Number(process.env.PORT ?? 8101);
const storage = process.env.INK_STORAGE === 'memory' ? new MemoryStorage() : new FileStorage(process.env.INK_DATA_DIR ?? join(here, '..', 'data'));

const server = await startInkServer({ port, host: '0.0.0.0', storage, staticDir: join(here, 'public'), log: console.error });

console.log(`ink-canvas variant A (canvas + op-log) listening on 0.0.0.0:${server.port}`);
console.log(`  local:   http://localhost:${server.port}/?room=demo`);
for (const [name, addrs] of Object.entries(networkInterfaces())) {
  for (const a of addrs ?? []) if (a.family === 'IPv4' && !a.internal) console.log(`  LAN:     http://${a.address}:${server.port}/?room=demo   (${name})`);
}

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await server.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
