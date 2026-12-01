import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInkServer, type InkServer } from '../src/server/server.js';
import { FileStorage, MemoryStorage, type RoomStorage } from '../src/server/storage.js';
import { SyncEngine } from '../src/core/sync.js';
import { WebSocketTransport } from '../src/core/transport.js';
import type { InkObject } from '../src/core/types.js';

const servers: InkServer[] = [];
const engines: SyncEngine[] = [];
after(async () => {
  engines.forEach((e) => e.disconnect());
  await Promise.all(servers.map((s) => s.close()));
});

async function startServer(storage: RoomStorage = new MemoryStorage()) {
  const s = await createInkServer({ port: 0, host: '127.0.0.1', storage, log: () => {}, room: { saveDelayMs: 10 } });
  servers.push(s);
  return s;
}

function transport(s: InkServer) {
  return new WebSocketTransport(`ws://127.0.0.1:${s.port}/ws`, { minDelayMs: 20, maxDelayMs: 100 });
}

async function client(s: InkServer, room: string, name: string) {
  const e = new SyncEngine();
  engines.push(e);
  const t = transport(s);
  await e.connect(t, room, { id: name, name, color: '#000' });
  return { e, t };
}

async function waitFor(pred: () => boolean, ms = 3000, what = 'condition') {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

let n = 0;
const stroke = (author: string, x = 0): InkObject => ({
  id: `${author}-${++n}`,
  author,
  color: '#123456',
  type: 'stroke',
  width: 3,
  points: [x, x, x + 5, x + 7, x + 9, x + 1],
});

const json = (e: SyncEngine) => JSON.stringify(e.doc.objects);

async function settled(s: InkServer, room: string, ...es: SyncEngine[]) {
  const r = await s.rooms.get(room)!;
  await waitFor(() => es.every((e) => e.status === 'connected' && e.pendingCount === 0 && e.serverSeq === r.seq), 4000, 'convergence');
  const serverJson = JSON.stringify(r.doc.objects);
  for (const e of es) assert.equal(json(e), serverJson, 'client matches server');
  return r;
}

test('two clients making concurrent edits converge', async () => {
  const s = await startServer();
  const { e: a } = await client(s, 'conv', 'alice');
  const { e: b } = await client(s, 'conv', 'bob');
  await waitFor(() => a.peers.length === 2 && b.peers.length === 2, 2000, 'peers');

  const shared = stroke('alice');
  a.perform({ type: 'add', objects: [shared] });
  await settled(s, 'conv', a, b);

  // Fire conflicting edits from both sides without waiting.
  for (let i = 0; i < 30; i++) {
    a.perform({ type: 'add', objects: [stroke('alice', i)] });
    b.perform({ type: 'add', objects: [stroke('bob', i)] });
  }
  a.perform({ type: 'move', ids: [shared.id], dx: 10, dy: 10 });
  b.perform({ type: 'remove', ids: [shared.id] }); // concurrent delete of the object A moves
  b.perform({ type: 'move', ids: [b.doc.objects[1].id], dx: -3, dy: 4 });
  const r = await settled(s, 'conv', a, b);
  assert.equal(r.doc.size, 60);
  assert.equal(r.doc.has(shared.id), false);

  // Concurrent clear vs. add: everyone ends with the same result, whatever the server order.
  a.perform({ type: 'clear' });
  b.perform({ type: 'add', objects: [stroke('bob', 99)] });
  await settled(s, 'conv', a, b);
});

test('undo is per-user and never reverts other users', async () => {
  const s = await startServer();
  const { e: a } = await client(s, 'undo', 'alice');
  const { e: b } = await client(s, 'undo', 'bob');
  const a1 = stroke('alice'), b1 = stroke('bob');
  a.perform({ type: 'add', objects: [a1] });
  b.perform({ type: 'add', objects: [b1] });
  await settled(s, 'undo', a, b);

  assert.ok(a.undo());
  await settled(s, 'undo', a, b);
  assert.equal(b.doc.has(a1.id), false);
  assert.equal(b.doc.has(b1.id), true, "alice's undo leaves bob's stroke");
  assert.equal(a.canUndo(), false);
  assert.equal(a.undo(), false);

  assert.ok(a.redo());
  await settled(s, 'undo', a, b);
  assert.equal(b.doc.has(a1.id), true);

  // Bob moves alice's stroke; alice undoing her (re)add removes it; bob's undo of his move is then a no-op.
  b.perform({ type: 'move', ids: [a1.id], dx: 5, dy: 5 });
  await settled(s, 'undo', a, b);
  b.perform({ type: 'clear' });
  await settled(s, 'undo', a, b);
  assert.equal(a.doc.size, 0);
  assert.equal(a.canUndo(), true);
  assert.ok(b.undo(), 'bob undoes his clear');
  await settled(s, 'undo', a, b);
  assert.equal(a.doc.size, 2);
  assert.ok(a.doc.has(a1.id) && a.doc.has(b1.id));
});

test('undo of clear restores objects added concurrently before the clear was ordered', async () => {
  const s = await startServer();
  const { e: a } = await client(s, 'clear', 'alice');
  const { e: b } = await client(s, 'clear', 'bob');
  a.perform({ type: 'add', objects: [stroke('alice')] });
  await settled(s, 'clear', a, b);
  a.disconnect();
  b.perform({ type: 'add', objects: [stroke('bob')] }); // alice has not seen this
  await settled(s, 'clear', b);
  a.perform({ type: 'clear' }); // locally clears only her own stroke...
  await a.connect(transport(s), 'clear', { id: 'alice', name: 'alice', color: '#000' });
  await settled(s, 'clear', a, b);
  assert.equal(a.doc.size, 0, '...but on the server the clear also removed bob\'s stroke');
  assert.ok(a.undo());
  await settled(s, 'clear', a, b);
  assert.equal(a.doc.size, 2, 'undo restores what the clear actually removed on the server');
});

test('reconnect: resync and no loss of edits made while disconnected', async () => {
  const s = await startServer();
  const { e: a, t: ta } = await client(s, 'recon', 'alice');
  const { e: b } = await client(s, 'recon', 'bob');
  a.perform({ type: 'add', objects: [stroke('alice')] });
  await settled(s, 'recon', a, b);

  // 1) network drop: server kills sockets; both sides keep editing, transport reconnects with backoff.
  s.dropAllConnections();
  a.perform({ type: 'add', objects: [stroke('alice', 1)] });
  b.perform({ type: 'add', objects: [stroke('bob', 2)] });
  await waitFor(() => a.status !== 'connected' || a.pendingCount === 0);
  a.perform({ type: 'add', objects: [stroke('alice', 3)] });
  let r = await settled(s, 'recon', a, b);
  assert.equal(r.doc.size, 4);

  // 2) explicit offline: disconnect(), edit, connect() again to the same room.
  a.disconnect();
  a.perform({ type: 'add', objects: [stroke('alice', 4)] });
  a.perform({ type: 'remove', ids: [a.doc.objects[0].id] });
  b.perform({ type: 'add', objects: [stroke('bob', 5)] });
  await settled(s, 'recon', b);
  assert.equal(a.pendingCount, 2);
  await a.connect(transport(s), 'recon', { id: 'alice', name: 'alice', color: '#000' });
  r = await settled(s, 'recon', a, b);
  assert.equal(r.doc.size, 5);
  assert.ok(a.canUndo(), 'history survives reconnect');
  void ta;

  // 3) a resent op that the server had already applied is not duplicated
  assert.equal(new Set(r.doc.objects.map((o) => o.id)).size, r.doc.size);
});

test('rooms persist across server restarts (file storage), stale clients get a snapshot', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ink-d-'));
  try {
    const s1 = await startServer(new FileStorage(dir));
    const { e: a } = await client(s1, 'persist', 'alice');
    a.perform({ type: 'add', objects: [stroke('alice'), stroke('alice', 3)] });
    await settled(s1, 'persist', a);
    a.disconnect();
    await s1.close();
    servers.splice(servers.indexOf(s1), 1);

    const s2 = await startServer(new FileStorage(dir));
    const { e: b } = await client(s2, 'persist', 'bob');
    assert.equal(b.doc.size, 2);
    // alice reconnects with since = her old seq; the new server has no op log -> snapshot path
    a.perform({ type: 'add', objects: [stroke('alice', 7)] });
    await a.connect(transport(s2), 'persist', { id: 'alice', name: 'alice', color: '#000' });
    await settled(s2, 'persist', a, b);
    assert.equal(b.doc.size, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('server survives malformed and oversized messages', async () => {
  const s = await startServer();
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws`);
  const got: string[] = [];
  ws.onmessage = (ev) => got.push(JSON.parse(String(ev.data)).code ?? JSON.parse(String(ev.data)).t);
  await new Promise((r) => (ws.onopen = r));
  ws.send('not json{');
  ws.send(JSON.stringify([1, 2]));
  ws.send(JSON.stringify({ t: 'op', cseq: 1, op: { type: 'add' } }));
  ws.send(JSON.stringify({ t: 'join', proto: 1, room: '../etc', clientId: 'x', user: {} }));
  ws.send(JSON.stringify({ t: 'join', proto: 1, room: 'bad', clientId: 'raw1', user: { name: 5 } }));
  ws.send(JSON.stringify({ t: 'op', cseq: 1, op: { type: 'add', objects: [{ id: 1 }] } }));
  ws.send(JSON.stringify({ t: 'op', cseq: 'x', op: { type: 'clear' } }));
  await waitFor(() => got.includes('nack'), 2000, 'nack');
  assert.ok(got.includes('bad_json'));
  assert.ok(got.includes('bad_message'));
  assert.ok(got.includes('not_joined'));
  assert.ok(got.includes('bad_room'));
  assert.ok(got.includes('welcome'));

  const closed = new Promise((r) => (ws.onclose = r));
  ws.send('x'.repeat(5 * 1024 * 1024)); // over maxPayload -> server closes that socket
  await closed;

  // server still healthy
  const { e } = await client(s, 'bad', 'carol');
  e.perform({ type: 'add', objects: [stroke('carol')] });
  await settled(s, 'bad', e);
});
