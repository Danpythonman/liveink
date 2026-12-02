import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createInkServer, type InkServer } from '../src/server.js';
import { MemoryStorage } from '../src/storage.js';
import { makeClient, snapshot, waitFor, type TestClient } from './helpers.js';

let srv: InkServer;
const open: TestClient[] = [];
before(async () => {
  srv = await createInkServer({ port: 0, host: '127.0.0.1', storage: new MemoryStorage(), saveDebounceMs: 20, roomIdleMs: 50, log: () => {} });
});
after(async () => {
  for (const c of open) c.close();
  await srv.close();
});

test('clear syncs: both clients see an empty white page, undo brings everything back on both', async () => {
  const A = makeClient(srv.port, 'clear18', 'A');
  const B = makeClient(srv.port, 'clear18', 'B');
  open.push(A, B);
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  A.model.add({ type: 'stroke', color: '#000', width: 4, points: [300, 300, 500, 300, 500, 500, 300, 500, 300, 300] });
  A.model.add({ type: 'fill', color: '#ff0000', rings: [[302, 302, 498, 302, 498, 498, 302, 498]] });
  A.model.setBackground('#fdf6e3');
  const full = snapshot(A.model);
  await waitFor(() => snapshot(B.model) === full, 3000, 'B has the drawing');
  A.model.clear();
  await waitFor(() => B.model.size === 0 && B.model.background === '#ffffff', 3000, 'B cleared');
  A.model.undo();
  await waitFor(() => snapshot(B.model) === full, 3000, 'B restored');
  assert.equal(B.model.background, '#fdf6e3');
});
