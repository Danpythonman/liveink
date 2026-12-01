// CLI entry: `npm start`. Env: PORT (default 8104), HOST (0.0.0.0), STORAGE=file|memory, DATA_DIR (./data).
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInkServer } from './server.js';
import { FileStorage, MemoryStorage } from './storage.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '../../..'); // dist/src/server -> project root
const port = Number(process.env.PORT ?? 8104);
const host = process.env.HOST ?? '0.0.0.0';
const dataDir = path.resolve(projectRoot, process.env.DATA_DIR ?? 'data');
const storage = process.env.STORAGE === 'memory' ? new MemoryStorage() : new FileStorage(dataDir);

const server = await createInkServer({ port, host, storage, publicDir: path.join(projectRoot, 'public') });

console.log(`ink-canvas variant D (SVG + server-ordered op log) listening on ${host}:${server.port}`);
console.log(`storage: ${storage instanceof FileStorage ? `file (${dataDir})` : 'memory'}`);
console.log(`  local:  http://localhost:${server.port}/?room=demo`);
for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
  for (const a of addrs ?? []) {
    if (a.family === 'IPv4' && !a.internal) console.log(`  LAN:    http://${a.address}:${server.port}/?room=demo   (${name})`);
  }
}

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  console.log('shutting down, saving rooms...');
  await server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
