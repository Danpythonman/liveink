/** Attaching to an existing HTTP server: only the WebSocket path is taken over; /api/info is opt-in. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createInkServer } from '../src/server.js';
import { makeClient, waitFor } from './helpers.js';

test('attach to an existing http.Server: app routes untouched, sync works, close() leaves the app running', async () => {
  const app = http.createServer((_req, res) => res.end('my app'));
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  const port = (app.address() as { port: number }).port;
  const ink = await createInkServer({ server: app, log: () => {} });
  assert.equal(ink.port, port);
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/anything`)).text(), 'my app');
  const A = makeClient(port, 'attach', 'A');
  const B = makeClient(port, 'attach', 'B');
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  const s = A.model.add({ type: 'stroke', color: '#000', width: 4, points: [1, 1, 9, 9] });
  await waitFor(() => B.model.has(s.id));
  A.close();
  B.close();
  await ink.close();
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/still`)).text(), 'my app', 'the app keeps serving');
  await new Promise<void>((r) => app.close(() => r()));
});

test('/api/info (LAN addresses) is off by default', async () => {
  const ink = await createInkServer({ port: 0, host: '127.0.0.1', log: () => {} });
  assert.equal((await fetch(`http://127.0.0.1:${ink.port}/api/info`)).status, 404);
  await ink.close();
  const on = await createInkServer({ port: 0, host: '127.0.0.1', info: true, log: () => {} });
  assert.equal((await fetch(`http://127.0.0.1:${on.port}/api/info`)).status, 200);
  await on.close();
});
