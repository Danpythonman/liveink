import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startInkServer } from '../src/server/server.ts';
import { FileStorage, MemoryStorage, type RoomStorage } from '../src/server/storage.ts';
import { InkStore } from '../src/client/store.ts';
import { WebSocketTransport } from '../src/client/transport.ts';
import type { StrokeObj } from '../src/shared/model.ts';
import type { ServerMsg } from '../src/shared/protocol.ts';

const servers: { close(): Promise<void> }[] = [];
const clients: InkStore[] = [];
after(async () => { for (const c of clients) c.detach(); for (const s of servers) await s.close(); });

async function server(storage: RoomStorage = new MemoryStorage(), port = 0) {
  const s = await startInkServer({ port, host: '127.0.0.1', storage, saveDelayMs: 10 });
  servers.push(s);
  return s;
}
function client(port: number, room: string, id: string): InkStore {
  const c = new InkStore(id);
  c.attach(new WebSocketTransport(`ws://127.0.0.1:${port}/`, { minDelay: 30, maxDelay: 200 }), room, { name: id });
  clients.push(c);
  return c;
}
async function until(cond: () => boolean, what = 'condition', ms = 4000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
let n = 0;
const stroke = (author: string, z: number, id = `${author}-${++n}`): StrokeObj =>
  ({ id, author, z, color: '#000', type: 'stroke', width: 3, points: [z, z, z + 5, z + 5] });
const ids = (c: InkStore) => c.list().map((o) => o.id);
const settled = (...cs: InkStore[]) => cs.every((c) => c.isJoined && c.pendingCount === 0 && c.seq === cs[0].seq);

test('two clients making concurrent edits converge', async () => {
  const s = await server();
  const a = client(s.port, 'conv', 'A');
  const b = client(s.port, 'conv', 'B');
  await until(() => a.isJoined && b.isJoined, 'join');
  await until(() => a.peers.length === 2 && b.peers.length === 2, 'presence');

  // Interleaved concurrent adds, moves and deletes, including conflicting writes to the same id.
  for (let i = 0; i < 30; i++) {
    a.applyLocal({ put: [stroke('A', i)] });
    b.applyLocal({ put: [stroke('B', i)] });
  }
  const shared = stroke('A', 99, 'shared');
  a.applyLocal({ put: [shared] });
  await until(() => !!b.get('shared'), 'shared visible on B');
  a.applyLocal({ put: [{ ...shared, color: 'red' }] });
  b.applyLocal({ put: [{ ...shared, color: 'blue' }] });
  a.applyLocal({ del: [ids(a)[0]] });
  b.applyLocal({ del: [ids(b)[1]] });

  await until(() => settled(a, b), 'settle');
  assert.deepEqual(a.list(), b.list());
  assert.equal(a.list().length, 61 - 2);
  assert.ok(['red', 'blue'].includes(a.get('shared')!.color));
});

test('per-user undo only reverts own actions, and syncs', async () => {
  const s = await server();
  const a = client(s.port, 'undo', 'A');
  const b = client(s.port, 'undo', 'B');
  await until(() => a.isJoined && b.isJoined, 'join');
  a.applyLocal({ put: [stroke('A', 1, 'a1')] });
  b.applyLocal({ put: [stroke('B', 2, 'b1')] });
  await until(() => settled(a, b) && a.list().length === 2, 'both strokes');

  a.history.undo();
  await until(() => settled(a, b), 'settle undo');
  assert.deepEqual(ids(a), ['b1']);
  assert.deepEqual(ids(b), ['b1']);
  assert.equal(a.history.canUndo(), false, 'A has nothing left to undo');
  assert.equal(b.history.canUndo(), true);

  a.history.redo();
  await until(() => settled(a, b) && b.list().length === 2, 'redo');

  // Clear by A (deletes what A sees), B draws afterwards; A's undo restores only A's cleared set.
  a.applyLocal({ del: ids(a) });
  await until(() => settled(a, b) && b.list().length === 0, 'clear');
  b.applyLocal({ put: [stroke('B', 3, 'b2')] });
  await until(() => settled(a, b) && a.list().length === 1, 'b2');
  a.history.undo();
  await until(() => settled(a, b) && b.list().length === 3, 'undo clear');
  assert.deepEqual(ids(a), ['a1', 'b1', 'b2']);
  assert.deepEqual(a.list(), b.list());

  // B undoes b2 only.
  b.history.undo();
  await until(() => settled(a, b) && a.list().length === 2, 'B undo');
  assert.deepEqual(ids(a), ['a1', 'b1']);
});

test('reconnect: edits made while the server is down are not lost; clients resync', async () => {
  const storage = new MemoryStorage();
  const s1 = await server(storage);
  const port = s1.port;
  const a = client(port, 'rc', 'A');
  const b = client(port, 'rc', 'B');
  await until(() => a.isJoined && b.isJoined, 'join');
  a.applyLocal({ put: [stroke('A', 1, 'before')] });
  await until(() => settled(a, b) && b.list().length === 1, 'initial');

  await s1.close();
  servers.splice(servers.indexOf(s1), 1);
  await until(() => a.status === 'disconnected' || a.status === 'connecting', 'A notices disconnect');

  // Offline edits on both sides (optimistically visible locally).
  a.applyLocal({ put: [stroke('A', 2, 'offlineA')] });
  b.applyLocal({ put: [stroke('B', 3, 'offlineB')] });
  b.applyLocal({ del: ['before'] });
  assert.deepEqual(ids(a), ['before', 'offlineA']);
  assert.equal(a.pendingCount, 1);

  await server(storage, port); // same port, same storage
  await until(() => a.status === 'connected' && b.status === 'connected', 'reconnected', 6000);
  await until(() => settled(a, b) && a.list().length === 2 && b.list().length === 2, 'resync');
  assert.deepEqual(ids(a), ['offlineA', 'offlineB']);
  assert.deepEqual(a.list(), b.list());

  // Undo still works across the reconnect.
  b.history.undo(); // undo delete of 'before'
  await until(() => settled(a, b) && a.list().length === 3, 'undo after reconnect');
});

test('server dedupes resent ops (ack lost) using per-client opId', async () => {
  const s = await server();
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/`);
  const msgs: ServerMsg[] = [];
  ws.onmessage = (e) => msgs.push(JSON.parse(String(e.data)));
  await new Promise((r) => (ws.onopen = r));
  const hello = { type: 'hello', v: 1, room: 'dup', clientId: 'raw1' };
  ws.send(JSON.stringify(hello));
  await until(() => msgs.some((m) => m.type === 'welcome'));
  const op = { type: 'op', opId: 1, op: { put: [stroke('raw1', 1, 'x')] } };
  ws.send(JSON.stringify(op));
  ws.send(JSON.stringify(op));
  ws.send(JSON.stringify({ ...op, opId: 2 }));
  await until(() => msgs.filter((m) => m.type === 'op').length === 2, 'two ops');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(msgs.filter((m) => m.type === 'op').map((m) => (m as { seq: number }).seq), [1, 2]);
  // Rejoin: welcome reports acked = 2 so the client knows not to resend.
  msgs.length = 0;
  ws.send(JSON.stringify(hello));
  await until(() => msgs.some((m) => m.type === 'welcome'));
  const w = msgs.find((m) => m.type === 'welcome') as Extract<ServerMsg, { type: 'welcome' }>;
  assert.equal(w.acked, 2);
  assert.equal(w.seq, 2);
  ws.close();
});

test('server survives malformed input and rejects invalid ops', async () => {
  const s = await server();
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/`);
  const msgs: ServerMsg[] = [];
  ws.onmessage = (e) => msgs.push(JSON.parse(String(e.data)));
  await new Promise((r) => (ws.onopen = r));
  ws.send('{not json');
  ws.send(JSON.stringify({ type: 'op', opId: 1, op: {} })); // not joined
  ws.send(JSON.stringify({ type: 'hello', v: 1, room: '../../etc', clientId: 'x' }));
  ws.send(JSON.stringify({ type: 'hello', v: 1, room: 'bad', clientId: 'rawbad' }));
  await until(() => msgs.some((m) => m.type === 'welcome'));
  ws.send(JSON.stringify({ type: 'op', opId: 1, op: { put: [{ id: 'q', type: 'stroke', points: 'lol' }] } }));
  ws.send(JSON.stringify({ type: 'wat' }));
  ws.send(JSON.stringify({ type: 'ping' }));
  await until(() => msgs.some((m) => m.type === 'pong'));
  const types = msgs.map((m) => m.type);
  assert.equal(types.filter((t) => t === 'error').length, 4);
  assert.ok(types.includes('reject'));
  assert.ok(!types.includes('op'));
  ws.close();

  // Oversized frame closes only that socket; server keeps working.
  const big = new WebSocket(`ws://127.0.0.1:${s.port}/`);
  await new Promise((r) => (big.onopen = r));
  const closed = new Promise((r) => (big.onclose = r));
  big.send('x'.repeat(9 * 1024 * 1024));
  await closed;
  const c = client(s.port, 'bad', 'ok-client');
  await until(() => c.isJoined, 'server still alive');
});

test('live in-progress strokes are relayed to peers but not stored', async () => {
  const s = await server();
  const a = client(s.port, 'live', 'A');
  const b = client(s.port, 'live', 'B');
  await until(() => a.isJoined && b.isJoined, 'join');
  const obj = stroke('A', 1, 'L');
  a.sendLive({ id: 'L', obj });
  a.sendLive({ id: 'L', pts: [50, 50, 60, 60] });
  await until(() => (b.live.get('L')?.obj as StrokeObj | undefined)?.points.length === 8, 'live points');
  assert.equal(b.list().length, 0);
  a.applyLocal({ put: [obj] });
  await until(() => !b.live.has('L') && b.list().length === 1, 'final op replaces preview');
});

test('rooms persist to files and reload after a server restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ink-a-'));
  try {
    const s1 = await server(new FileStorage(dir));
    const a = client(s1.port, 'persist', 'A');
    await until(() => a.isJoined, 'join');
    a.applyLocal({ put: [stroke('A', 1, 'p1'), stroke('A', 2, 'p2')] });
    await until(() => a.pendingCount === 0, 'ack');
    a.detach();
    await s1.close();
    servers.splice(servers.indexOf(s1), 1);

    const s2 = await server(new FileStorage(dir));
    const c = client(s2.port, 'persist', 'C');
    await until(() => c.isJoined, 'rejoin');
    assert.deepEqual(ids(c), ['p1', 'p2']);
    assert.equal(c.seq, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('content drawn before connect() is merged into the room', async () => {
  const s = await server();
  const a = new InkStore('pre');
  clients.push(a);
  a.applyLocal({ put: [stroke('pre', 1, 'early')] });
  a.attach(new WebSocketTransport(`ws://127.0.0.1:${s.port}/`), 'merge');
  const b = client(s.port, 'merge', 'B');
  await until(() => settled(a, b) && b.list().length === 1, 'merged');
  assert.deepEqual(ids(b), ['early']);
});
