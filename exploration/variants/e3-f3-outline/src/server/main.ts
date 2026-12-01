/** CLI entry: `npm start` → serves dist/public + WebSocket /ws on 0.0.0.0:8403. */
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createInkServer } from './server.js';
import { FileStorage, MemoryStorage } from './storage.js';

const here = path.dirname(fileURLToPath(import.meta.url)); // .../dist
const root = path.resolve(here, '..');
const port = Number(process.env.PORT ?? 8403);
const host = process.env.HOST ?? '0.0.0.0';
const storage = process.env.STORAGE === 'memory' ? new MemoryStorage() : new FileStorage(process.env.DATA_DIR ?? path.join(root, 'data'));

const lanIps: Array<[string, string]> = [];
for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
  for (const a of addrs ?? []) if (a.family === 'IPv4' && !a.internal) lanIps.push([a.address, name]);
}

/**
 * Optional HTTPS (HTTPS=1): Chrome only exposes getCoalescedEvents() and pointerrawupdate in
 * secure contexts, so over plain http://LAN-IP the tablet loses full-fidelity input.
 * Uses HTTPS_KEY/HTTPS_CERT if given, else generates a self-signed cert with openssl.
 */
function loadHttps(): { key: Buffer; cert: Buffer; port: number } | undefined {
  if (!process.env.HTTPS || process.env.HTTPS === '0') return undefined;
  const httpsPort = Number(process.env.HTTPS_PORT ?? 9403);
  let keyFile = process.env.HTTPS_KEY, certFile = process.env.HTTPS_CERT;
  if (!keyFile || !certFile) {
    const dir = path.join(root, 'data', 'tls');
    keyFile = path.join(dir, 'key.pem');
    certFile = path.join(dir, 'cert.pem');
    if (!existsSync(keyFile) || !existsSync(certFile)) {
      mkdirSync(dir, { recursive: true });
      const san = ['DNS:localhost', 'IP:127.0.0.1', ...lanIps.map(([ip]) => `IP:${ip}`)].join(',');
      try {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '825', '-subj', '/CN=ink-canvas-demo', '-addext', `subjectAltName=${san}`, '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
      } catch (e) {
        console.error('HTTPS requested but could not generate a certificate (is openssl installed?). Set HTTPS_KEY/HTTPS_CERT.', e);
        return undefined;
      }
    }
  }
  return { key: readFileSync(keyFile), cert: readFileSync(certFile), port: httpsPort };
}

const srv = await createInkServer({ port, host, storage, staticDir: path.join(here, 'public'), https: loadHttps() });

const urls: string[] = [`http://localhost:${srv.port}/`];
for (const [ip, name] of lanIps) urls.push(`http://${ip}:${srv.port}/   (${name})`);
if (srv.httpsPort) for (const [ip, name] of lanIps) urls.push(`https://${ip}:${srv.httpsPort}/   (${name}, self-signed: accept the warning once)`);
console.log(`\n  ink-canvas variant E3 (F3 + exact-outline pixel eraser, page background) listening on ${host}:${srv.port}`);
console.log(`  storage: ${storage instanceof FileStorage ? storage.dir : 'memory'}\n`);
for (const u of urls) console.log(`    ${u}`);
console.log(`\n  Open the same ?room=<name> on each device, e.g. ${urls[1]?.split(' ')[0] ?? urls[0]}?room=demo\n`);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  console.log('\nshutting down, flushing rooms…');
  const t = setTimeout(() => process.exit(1), 5000);
  await srv.close();
  clearTimeout(t);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
