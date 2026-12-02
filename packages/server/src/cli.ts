#!/usr/bin/env node
/**
 * liveink-server: run a sync server for <ink-canvas> rooms.
 *
 *   liveink-server [--port 8080] [--host 0.0.0.0] [--data-dir ./liveink-data | --memory]
 *                  [--static ./site] [--https [--https-port 8443] [--cert c.pem --key k.pem]]
 *
 * Every flag can also be given as an environment variable: PORT, HOST, DATA_DIR, STORAGE=memory,
 * STATIC_DIR, HTTPS=1, HTTPS_PORT, HTTPS_CERT, HTTPS_KEY.
 */
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createInkServer } from './server.js';
import { FileStorage, MemoryStorage } from './storage.js';

const { values: a } = parseArgs({
  options: {
    port: { type: 'string' },
    host: { type: 'string' },
    'data-dir': { type: 'string' },
    memory: { type: 'boolean' },
    static: { type: 'string' },
    https: { type: 'boolean' },
    'https-port': { type: 'string' },
    cert: { type: 'string' },
    key: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (a.help) {
  console.log(`liveink-server: sync server for <ink-canvas> (@liveink/canvas)

  --port <n>         HTTP + WebSocket port (default 8080, env PORT)
  --host <addr>      bind address (default 0.0.0.0, env HOST)
  --data-dir <dir>   where rooms are saved (default ./liveink-data, env DATA_DIR)
  --memory           keep rooms in memory only (env STORAGE=memory)
  --static <dir>     also serve this folder over HTTP, e.g. your page (env STATIC_DIR)
  --https            also serve HTTPS/WSS (env HTTPS=1); self-signed cert unless --cert/--key
  --https-port <n>   (default 8443, env HTTPS_PORT)
  --cert, --key      PEM files for HTTPS (env HTTPS_CERT, HTTPS_KEY)

  WebSocket endpoint: ws://<host>:<port>/ws    health: GET /healthz`);
  process.exit(0);
}

const env = process.env;
const port = Number(a.port ?? env.PORT ?? 8080);
const host = a.host ?? env.HOST ?? '0.0.0.0';
const dataDir = path.resolve(a['data-dir'] ?? env.DATA_DIR ?? 'liveink-data');
const memory = a.memory ?? env.STORAGE === 'memory';
const staticDir = a.static ?? env.STATIC_DIR ?? null;
const storage = memory ? new MemoryStorage() : new FileStorage(dataDir);

const lanIps: Array<[string, string]> = [];
for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
  for (const x of addrs ?? []) if (x.family === 'IPv4' && !x.internal) lanIps.push([x.address, name]);
}

/**
 * Optional HTTPS. Browsers expose some low-latency pen APIs (getCoalescedEvents,
 * pointerrawupdate) only in secure contexts, so over plain http://<LAN-IP> a tablet gets fewer
 * pen samples. Uses the given cert/key, else generates a self-signed one with openssl.
 */
function loadHttps(): { key: Buffer; cert: Buffer; port: number } | undefined {
  const on = a.https ?? (!!env.HTTPS && env.HTTPS !== '0');
  if (!on) return undefined;
  const httpsPort = Number(a['https-port'] ?? env.HTTPS_PORT ?? 8443);
  let keyFile = a.key ?? env.HTTPS_KEY, certFile = a.cert ?? env.HTTPS_CERT;
  if (!keyFile || !certFile) {
    const dir = path.join(dataDir, 'tls');
    keyFile = path.join(dir, 'key.pem');
    certFile = path.join(dir, 'cert.pem');
    if (!existsSync(keyFile) || !existsSync(certFile)) {
      mkdirSync(dir, { recursive: true });
      const san = ['DNS:localhost', 'IP:127.0.0.1', ...lanIps.map(([ip]) => `IP:${ip}`)].join(',');
      try {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '825', '-subj', '/CN=liveink-server', '-addext', `subjectAltName=${san}`, '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
      } catch (e) {
        console.error('HTTPS requested but no certificate could be generated (is openssl installed?). Pass --cert and --key.', e);
        return undefined;
      }
    }
  }
  return { key: readFileSync(keyFile), cert: readFileSync(certFile), port: httpsPort };
}

const srv = await createInkServer({ port, host, storage, staticDir, info: !!staticDir, https: loadHttps() });

console.log(`\n  liveink-server listening on ${host}:${srv.port}   (WebSocket path /ws)`);
console.log(`  storage: ${memory ? 'memory' : dataDir}${staticDir ? `   static: ${path.resolve(staticDir)}` : ''}\n`);
const hosts = host === '0.0.0.0' ? ['localhost', ...lanIps.map(([ip]) => ip)] : [host];
for (const h of hosts) console.log(`    ws://${h}:${srv.port}/ws${staticDir ? `    http://${h}:${srv.port}/` : ''}`);
if (srv.httpsPort) for (const h of hosts) console.log(`    wss://${h}:${srv.httpsPort}/ws`);
console.log('');

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  console.log('\nshutting down, saving rooms…');
  const t = setTimeout(() => process.exit(1), 5000);
  await srv.close();
  clearTimeout(t);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
