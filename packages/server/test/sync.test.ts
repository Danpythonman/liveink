import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as Y from 'yjs';
import WS from 'ws';
import { createInkServer, type InkServer } from '../src/server.js';
import { FileStorage, MemoryStorage } from '../src/storage.js';
import { MsgType, PROTOCOL_VERSION, frame, jsonFrame, parseFrame, parseJson } from '@liveink/canvas/protocol';
import { makeClient, snapshot, stroke, waitFor, type TestClient } from './helpers.js';

let srv: InkServer;
const storage = new MemoryStorage();
const open: TestClient[] = [];
const client = (room: string, name: string) => {
  const c = makeClient(srv.port, room, name);
  open.push(c);
  return c;
};

before(async () => {
  srv = await createInkServer({ port: 0, host: '127.0.0.1', storage, saveDebounceMs: 20, roomIdleMs: 50, log: () => {} });
});
after(async () => {
  for (const c of open) c.close();
  await srv.close();
});

test('two clients: concurrent edits converge', async () => {
  const A = client('converge', 'A');
  const B = client('converge', 'B');
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  // Concurrent burst from both sides without waiting.
  for (let i = 0; i < 20; i++) {
    A.model.add(stroke(i * 5, 0, '#a00'));
    B.model.add(stroke(i * 5, 100, '#00b'));
  }
  const shared = A.model.add({ type: 'rect', color: '#000', width: 2, x1: 0, y1: 0, x2: 10, y2: 10 });
  await waitFor(() => B.model.has(shared.id));
  // Concurrent conflicting updates on the same object + a delete race.
  A.model.update({ [shared.id]: { color: '#ff0000' } });
  B.model.update({ [shared.id]: { x2: 500 } as never });
  const victim = A.model.list()[0]!.id;
  A.model.remove([victim]);
  B.model.update({ [victim]: { color: '#00ff00' } });
  await waitFor(() => A.model.size === 40 && B.model.size === 40 && snapshot(A.model) === snapshot(B.model), 3000, 'convergence');
  assert.equal(A.model.get(shared.id)!.color, '#ff0000');
  assert.equal((A.model.get(shared.id) as { x2: number }).x2, 500);
  assert.equal(A.model.has(victim), false);
});

test('per-user undo over the server only reverts own actions', async () => {
  const A = client('undo', 'A');
  const B = client('undo', 'B');
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  const a = A.model.add(stroke(0, 0));
  await waitFor(() => B.model.has(a.id));
  const b = B.model.add(stroke(50, 50));
  await waitFor(() => A.model.has(b.id));
  A.model.undo();
  await waitFor(() => !B.model.has(a.id));
  assert.ok(B.model.has(b.id), "A's undo must not touch B's stroke");
  assert.equal(A.model.canUndo(), false);
  B.model.clear();
  await waitFor(() => A.model.size === 0);
  B.model.undo();
  await waitFor(() => A.model.has(b.id));
  A.model.redo();
  await waitFor(() => B.model.has(a.id) && B.model.size === 2);
  assert.equal(snapshot(A.model), snapshot(B.model));
});

test('reconnect: offline edits on both sides are merged after resync', async () => {
  const A = client('offline', 'A');
  const B = client('offline', 'B');
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  const base = A.model.add(stroke(0, 0));
  await waitFor(() => B.model.has(base.id));

  B.transport.pause(); // B goes offline
  await waitFor(() => B.provider.status === 'disconnected');
  const offline = [B.model.add(stroke(1, 1, '#b00')), B.model.add(stroke(2, 2, '#b00'))];
  B.model.remove([base.id]);
  const online = A.model.add(stroke(3, 3, '#a00'));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(A.model.has(offline[0]!.id), false, 'not delivered while offline');

  B.transport.resume();
  await waitFor(() => snapshot(A.model) === snapshot(B.model) && A.model.size === 3, 3000, 'resync');
  assert.ok(A.model.has(offline[0]!.id) && A.model.has(offline[1]!.id));
  assert.ok(B.model.has(online.id));
  assert.equal(A.model.has(base.id), false, 'offline delete applied');
  // B can still undo its offline edits after reconnecting
  B.model.undo(); // undo delete of base
  await waitFor(() => A.model.has(base.id));
  assert.ok(B.statuses.filter((s) => s === 'synced').length >= 2, 'synced twice');
});

test('server-side forced disconnect triggers automatic reconnect with backoff', async () => {
  const A = client('drop', 'A');
  await A.provider.whenSynced();
  // Kill all server-side sockets for this room.
  for (const c of (srv.rooms.get('drop') as unknown as { conns: Set<{ ws: { terminate(): void } }> }).conns) c.ws.terminate();
  await waitFor(() => A.statuses.includes('connecting'));
  const s = A.model.add(stroke(9, 9));
  await waitFor(() => A.provider.status === 'synced' && A.provider.stats.reconnects >= 1, 3000, 'reconnect');
  const B = client('drop', 'B');
  await B.provider.whenSynced();
  await waitFor(() => B.model.has(s.id));
});

test('awareness presence + ephemeral live strokes are relayed', async () => {
  const A = client('presence', 'Alice');
  const B = client('presence', 'Bob');
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  await waitFor(() => A.awareness.getStates().size === 2 && B.awareness.getStates().size === 2, 3000, 'awareness');
  const bobSeenByA = A.awareness.getStates().get(B.model.doc.clientID) as { user: { name: string } };
  assert.equal(bobSeenByA.user.name, 'Bob');
  A.provider.sendEphemeral({ k: 'live', c: A.model.doc.clientID, id: 's1', tool: 'pen', color: '#000', width: 2, pts: [1, 2, 3, 4], from: 0 });
  await waitFor(() => B.ephemeral.length === 1);
  assert.equal(A.ephemeral.length, 0, 'not echoed to sender');
  assert.deepEqual((B.ephemeral[0] as { pts: number[] }).pts, [1, 2, 3, 4]);
  // Leaving removes presence on the other side.
  A.close();
  await waitFor(() => B.awareness.getStates().size === 1, 3000, 'presence removal');
});

test('rooms persist across server restarts (file storage)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ink-c-'));
  try {
    const fsStore = new FileStorage(dir);
    let s1 = await createInkServer({ port: 0, host: '127.0.0.1', storage: fsStore, saveDebounceMs: 10, log: () => {} });
    const A = makeClient(s1.port, 'persist/room ünïcode', 'A');
    await A.provider.whenSynced();
    const o = A.model.add({ type: 'text', color: '#000', x: 1, y: 2, text: 'hello', fontSize: 20 });
    await new Promise((r) => setTimeout(r, 100));
    A.close();
    await s1.close();
    const files = await readdir(dir);
    assert.equal(files.length, 1);
    assert.match(files[0]!, /^persist_room_/);

    s1 = await createInkServer({ port: 0, host: '127.0.0.1', storage: new FileStorage(dir), log: () => {} });
    const B = makeClient(s1.port, 'persist/room ünïcode', 'B');
    await B.provider.whenSynced();
    assert.equal(B.model.get(o.id)?.type, 'text');
    // The drawing history is part of the room and survives the restart too.
    assert.deepEqual(B.model.history().map((e) => [e.u, e.a]), [['A', 'edit']]);
    assert.equal(B.model.history()[0]!.add?.[0]?.id, o.id);
    B.close();
    await s1.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rooms are isolated and memory storage reloads an unloaded room', async () => {
  const A = client('iso-1', 'A');
  const B = client('iso-2', 'B');
  await Promise.all([A.provider.whenSynced(), B.provider.whenSynced()]);
  const s = A.model.add(stroke(0, 0));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(B.model.size, 0);
  A.close();
  await waitFor(() => !srv.rooms.has('iso-1'), 3000, 'room unload');
  const C = client('iso-1', 'C');
  await C.provider.whenSynced();
  assert.ok(C.model.has(s.id));
});

// ---------------------------------------------------------------- raw protocol / robustness

const send = (ws: WebSocket, d: Uint8Array | string) => ws.send(d as Uint8Array<ArrayBuffer>);

function rawSocket(): Promise<{ ws: WebSocket; frames: Array<{ type: number; payload: Uint8Array }>; closed: () => boolean }> {
  return new Promise((resolve, reject) => {
    const ws = new (WS as unknown as typeof WebSocket)(`ws://127.0.0.1:${srv.port}/ws`); // ws: Node 20 has no global WebSocket
    ws.binaryType = 'arraybuffer';
    const frames: Array<{ type: number; payload: Uint8Array }> = [];
    let isClosed = false;
    ws.onmessage = (e) => frames.push(parseFrame(new Uint8Array(e.data as ArrayBuffer))!);
    ws.onclose = () => (isClosed = true);
    ws.onopen = () => resolve({ ws, frames, closed: () => isClosed });
    ws.onerror = reject;
  });
}
const errors = (f: Array<{ type: number; payload: Uint8Array }>) => f.filter((x) => x.type === MsgType.ERROR).map((x) => parseJson(x.payload)!);

test('malformed input is rejected without crashing the server', async () => {
  // 1. Non-HELLO first frame → fatal error + close
  const r1 = await rawSocket();
  send(r1.ws, frame(MsgType.UPDATE, new Uint8Array([1, 2, 3])));
  await waitFor(() => r1.closed());
  assert.equal(errors(r1.frames)[0]!.code, 'not-joined');

  // 2. Garbage HELLO JSON
  const r2 = await rawSocket();
  send(r2.ws, new Uint8Array([MsgType.HELLO, 0x7b, 0x7b, 0xff]));
  await waitFor(() => r2.closed());
  assert.equal(errors(r2.frames)[0]!.code, 'bad-hello');

  // 3. Valid join, then garbage Yjs update, bad ephemeral, text frame, unknown type, empty frame
  const r3 = await rawSocket();
  send(r3.ws, jsonFrame(MsgType.HELLO, { v: PROTOCOL_VERSION, room: 'robust', user: { name: 'x' } }));
  await waitFor(() => r3.frames.some((f) => f.type === MsgType.WELCOME));
  send(r3.ws, frame(MsgType.UPDATE, new Uint8Array([255, 255, 255, 255, 1, 2])));
  send(r3.ws, frame(MsgType.EPHEMERAL, new TextEncoder().encode('[not an object')));
  send(r3.ws, 'hello text');
  send(r3.ws, new Uint8Array([0x55, 1]));
  send(r3.ws, new Uint8Array(0));
  send(r3.ws, frame(MsgType.AWARENESS, new Uint8Array([9, 9, 9])));
  await waitFor(() => errors(r3.frames).length >= 5, 3000, 'error frames');
  const codes = errors(r3.frames).map((e) => e.code);
  for (const c of ['bad-ephemeral', 'text-frame', 'unknown-type', 'bad-frame']) assert.ok(codes.includes(c), `expected ${c} in ${codes}`);
  assert.equal(r3.closed(), false, 'non-fatal errors keep the connection');

  // 4. PING/PONG
  send(r3.ws, frame(MsgType.PING, new Uint8Array([7])));
  await waitFor(() => r3.frames.some((f) => f.type === MsgType.PONG));

  // 5. Bad version
  const r4 = await rawSocket();
  send(r4.ws, jsonFrame(MsgType.HELLO, { v: 999, room: 'x' }));
  await waitFor(() => r4.closed());
  assert.equal(errors(r4.frames)[0]!.code, 'version');
  r3.ws.close();

  // Server still healthy: a normal client can sync in the same room.
  const ok = client('robust', 'ok');
  await ok.provider.whenSynced();
  const res = await fetch(`http://127.0.0.1:${srv.port}/healthz`);
  assert.equal(((await res.json()) as { ok: boolean }).ok, true);
});

test('a raw client following PROTOCOL.md can sync (language-neutral flow)', async () => {
  const A = client('raw-flow', 'A');
  await A.provider.whenSynced();
  const s = A.model.add(stroke(5, 5));
  const r = await rawSocket();
  const doc = new Y.Doc();
  send(r.ws, jsonFrame(MsgType.HELLO, { v: PROTOCOL_VERSION, room: 'raw-flow' }));
  send(r.ws, frame(MsgType.SYNC_STEP1, Y.encodeStateVector(doc)));
  await waitFor(() => r.frames.some((f) => f.type === MsgType.SYNC_STEP2));
  for (const f of r.frames) if (f.type === MsgType.SYNC_STEP2 || f.type === MsgType.UPDATE) Y.applyUpdate(doc, f.payload);
  assert.ok(doc.getMap('objects').has(s.id));
  // Server also asked us for our state with SYNC_STEP1
  assert.ok(r.frames.some((f) => f.type === MsgType.SYNC_STEP1));
  r.ws.close();
});
