import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { FileStorage } from '../server/storage.ts';
import { InkModel } from '../src/core/model.ts';
import { InkSyncProvider } from '../src/core/provider.ts';
import { WebSocketTransport } from '../src/core/websocket-transport.ts';
import { decodeFrame, encodeControl, encodeFrame, MsgType } from '../src/core/protocol.ts';
import type { InkTransport, TransportConnection, TransportHandlers } from '../src/core/types.ts';
import { json, makeClient, sleep, startServer, waitFor, type TestClient } from './helpers.ts';

const cleanup: (() => Promise<unknown> | void)[] = [];
after(async () => {
  for (const c of cleanup.reverse()) await c();
});

const rect = (x: number) => ({ type: 'rect' as const, color: '#000', width: 2, x, y: 0, w: 10, h: 10 });

/** Transport wrapper whose network can be cut and restored (simulates Wi-Fi loss). */
class FlakyTransport implements InkTransport {
  inner: WebSocketTransport;
  online = true;
  current: TransportConnection | null = null;
  attempts = 0;
  constructor(url: string) {
    this.inner = new WebSocketTransport(url);
  }
  connect(h: TransportHandlers): TransportConnection {
    this.attempts++;
    if (!this.online) {
      setTimeout(() => h.onClose('offline'), 5);
      return { send() {}, close() {} };
    }
    this.current = this.inner.connect(h);
    return this.current;
  }
  cut() {
    this.online = false;
    this.current?.close();
  }
}

async function connectAll(...cs: TestClient[]) {
  await Promise.all(cs.map((c) => c.provider.start()));
  cleanup.push(() => cs.forEach((c) => c.provider.destroy()));
}

test('two headless clients make concurrent edits and converge', async () => {
  const { server, url } = await startServer();
  cleanup.push(() => server.close());
  const a = makeClient(url, 'converge', 'alice');
  const b = makeClient(url, 'converge', 'bob');
  await connectAll(a, b);

  // Concurrent burst from both sides, no waiting in between.
  for (let i = 0; i < 20; i++) {
    a.model.action(() => a.model.create(rect(i * 20)));
    b.model.action(() => b.model.create({ type: 'stroke', color: '#f00', width: 3, points: [i, i, i + 5, i + 5] }));
  }
  await waitFor(() => a.model.size === 40 && b.model.size === 40, 3000, '40 objects on both');
  await waitFor(() => json(a.model) === json(b.model), 2000, 'identical documents');

  // Conflicting edits on the same object: concurrent move vs. delete, and two concurrent moves.
  const [o1, o2] = a.model.list().map((o) => o.id);
  a.model.action(() => a.model.setOffsets(new Map([[o1, { dx: 100, dy: 0 }]])));
  b.model.action(() => b.model.remove([o1]));
  a.model.action(() => a.model.setOffsets(new Map([[o2, { dx: 1, dy: 1 }]])));
  b.model.action(() => b.model.setOffsets(new Map([[o2, { dx: 2, dy: 2 }]])));
  await waitFor(() => !a.model.has(o1) && !b.model.has(o1), 2000, 'delete wins over move');
  await waitFor(() => json(a.model) === json(b.model), 2000, 'converged after conflicts');
  // The server's own copy matches too.
  const serverModel = new InkModel({ doc: server.roomDoc('converge') });
  assert.equal(json(serverModel), json(a.model));
});

test('live in-progress strokes are visible to peers before pen-up', async () => {
  const { server, url } = await startServer();
  cleanup.push(() => server.close());
  const a = makeClient(url, 'live', 'alice');
  const b = makeClient(url, 'live', 'bob');
  await connectAll(a, b);
  a.model.beginAction();
  const id = a.model.create({ type: 'stroke', color: '#000', width: 2, points: [0, 0] });
  for (let i = 1; i <= 5; i++) {
    a.model.appendPoints(id, [i * 10, i * 10]);
    await sleep(15);
  }
  // still "pen down" on A
  await waitFor(() => {
    const o = b.model.get(id);
    return !!o && o.type === 'stroke' && o.points.length === 12;
  }, 2000, 'remote sees growing stroke');
  a.model.endAction();
});

test('per-user undo over the network never reverts other users', async () => {
  const { server, url } = await startServer();
  cleanup.push(() => server.close());
  const a = makeClient(url, 'undo', 'alice');
  const b = makeClient(url, 'undo', 'bob');
  await connectAll(a, b);
  a.model.action(() => a.model.create(rect(0)));
  await waitFor(() => b.model.size === 1);
  b.model.action(() => b.model.create(rect(50)));
  await waitFor(() => a.model.size === 2);
  a.model.action(() => a.model.create(rect(100)));
  await waitFor(() => b.model.size === 3);

  a.model.undo();
  a.model.undo();
  assert.equal(a.model.canUndo(), false);
  await waitFor(() => b.model.size === 1, 2000, 'b sees a\'s undos');
  assert.equal(b.model.list()[0].author, 'bob');
  // b's own undo removes b's object; a's redo brings a's back.
  b.model.undo();
  a.model.redo();
  await waitFor(() => json(a.model) === json(b.model) && a.model.size === 1, 2000, 'converged');
  assert.equal(a.model.list()[0].author, 'alice');
  // Clear is undoable by whoever cleared.
  a.model.action(() => a.model.create(rect(7)));
  await waitFor(() => b.model.size === 2);
  b.model.clear();
  await waitFor(() => a.model.size === 0);
  b.model.undo();
  await waitFor(() => a.model.size === 2 && b.model.size === 2, 2000, 'clear undone');
});

test('reconnect with backoff; offline edits on both sides are merged, nothing lost', async () => {
  const { server, url } = await startServer();
  cleanup.push(() => server.close());
  const flaky = new FlakyTransport(url);
  const model = new InkModel({ author: 'alice' });
  const a: TestClient = {
    model,
    doc: model.doc,
    provider: new InkSyncProvider(model.doc, flaky, { room: 'offline', user: { id: 'alice', name: 'Alice', color: '#111111' }, backoffBaseMs: 20, backoffMaxMs: 100, flushMs: 5 }),
  };
  const b = makeClient(url, 'offline', 'bob');
  await connectAll(a, b);
  const statuses: string[] = [];
  a.provider.on('status', (s) => statuses.push(s));

  a.model.action(() => a.model.create(rect(0)));
  await waitFor(() => b.model.size === 1);

  flaky.cut();
  await waitFor(() => a.provider.status === 'connecting', 2000, 'a notices disconnect');
  // Edits on both sides while partitioned.
  for (let i = 1; i <= 5; i++) a.model.action(() => a.model.create(rect(i * 10)));
  a.model.beginAction();
  const sid = a.model.create({ type: 'stroke', color: '#000', width: 2, points: [1, 1] });
  a.model.appendPoints(sid, [2, 2, 3, 3]);
  a.model.endAction();
  b.model.action(() => b.model.create(rect(999)));
  const firstId = a.model.list()[0].id;
  b.model.action(() => b.model.remove([firstId]));
  await sleep(150);
  assert.equal(b.model.size, 1); // b has not seen a's offline work
  const attemptsWhileOffline = flaky.attempts;
  assert.ok(attemptsWhileOffline >= 2, 'kept retrying while offline');

  flaky.online = true;
  await waitFor(() => a.provider.status === 'connected', 3000, 'a reconnects');
  await waitFor(() => json(a.model) === json(b.model), 3000, 'converged after resync');
  assert.equal(a.model.size, 7); // 5 offline rects + offline stroke + b's rect (first rect deleted by b)
  assert.ok(a.model.list().some((o) => o.type === 'stroke'));
  assert.ok(!a.model.has(firstId));
  assert.deepEqual(statuses.filter((s, i) => s !== statuses[i - 1]).slice(0, 2), ['connecting', 'connected']);
  // Undo still works after reconnect and only affects a's own edits.
  a.model.undo(); // removes the offline stroke
  await waitFor(() => !b.model.has(sid), 2000);
});

test('rooms persist via file storage and clients survive a server restart', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ink-b-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  let srv = await startServer(new FileStorage(dir));
  const port = srv.port;
  const a = makeClient(srv.url, 'persist', 'alice');
  await connectAll(a);
  a.model.action(() => a.model.create(rect(1)));
  a.model.action(() => a.model.create(rect(2)));
  await waitFor(() => srv.server.roomDoc('persist')?.getArray('objects').length === 2);
  await srv.server.close(); // flushes to disk
  assert.deepEqual(await readdir(dir), ['persist.ydoc']);
  await waitFor(() => a.provider.status === 'connecting', 2000, 'client notices server gone');
  a.model.action(() => a.model.create(rect(3))); // edit while the server is down

  srv = await startServer(new FileStorage(dir), port); // same port: client auto-reconnects
  cleanup.push(() => srv.server.close());
  await waitFor(() => a.provider.status === 'connected', 5000, 'client reconnects to restarted server');
  const b = makeClient(srv.url, 'persist', 'bob');
  await connectAll(b);
  await waitFor(() => b.model.size === 3, 3000, 'new client loads persisted + offline edits');
  assert.equal(json(a.model), json(b.model));
});

test('presence: peers appear with names/cursors and disappear on disconnect', async () => {
  const { server, url } = await startServer();
  cleanup.push(() => server.close());
  const a = makeClient(url, 'presence', 'alice');
  const b = makeClient(url, 'presence', 'bob');
  await connectAll(a, b);
  b.provider.setAwareness({ cursor: { x: 10, y: 20 }, tool: 'pen' });
  await waitFor(() => a.provider.peers().some((p) => p.name === 'bob' && p.cursor?.x === 10), 2000, 'a sees bob cursor');
  await waitFor(() => b.provider.peers().some((p) => p.name === 'alice'), 2000, 'b sees alice');
  b.provider.stop();
  await waitFor(() => a.provider.peers().length === 0, 2000, 'bob removed');
});

test('server survives malformed / hostile input and keeps serving others', async () => {
  const { server, url } = await startServer();
  cleanup.push(() => server.close());
  const good = makeClient(url, 'robust', 'good');
  await connectAll(good);

  const raw = (frames: (Uint8Array | string)[]) =>
    new Promise<{ msgs: unknown[]; code: number }>((resolve) => {
      const ws = new WebSocket(url);
      const msgs: unknown[] = [];
      ws.on('open', () => frames.forEach((f) => ws.send(f)));
      ws.on('message', (d: Buffer) => {
        try {
          const f = decodeFrame(new Uint8Array(d));
          msgs.push(f.kind === 'control' ? f.msg : f.kind);
        } catch { msgs.push('undecodable'); }
      });
      ws.on('close', (code) => resolve({ msgs, code }));
      setTimeout(() => ws.close(), 400);
    });

  // 1. garbage before hello → fatal
  let r = await raw([Uint8Array.from([0x42, 1, 2, 3])]);
  assert.ok(r.msgs.some((m) => (m as { type: string }).type === 'error'));
  // 2. invalid room → fatal bad-room
  r = await raw([encodeControl({ type: 'hello', v: 1, room: '../../etc/passwd', clientId: 1, user: { id: 'x', name: 'x', color: '#000' } })]);
  assert.ok(r.msgs.some((m) => (m as { code?: string }).code === 'bad-room'));
  // 3. wrong version
  r = await raw([encodeControl({ type: 'hello', v: 99, room: 'robust', clientId: 1, user: { id: 'x', name: 'x', color: '#000' } })]);
  assert.ok(r.msgs.some((m) => (m as { code?: string }).code === 'version'));
  // 4. joined, then junk: bad json, text frame, corrupt Yjs update, spoofed awareness
  r = await raw([
    encodeControl({ type: 'hello', v: 1, room: 'robust', clientId: 777, user: { id: 'x', name: 'x', color: '#000' } }),
    Uint8Array.from([MsgType.Control, 123, 34]),
    'hello as text',
    Uint8Array.from([MsgType.Update, 1, 200, 200, 200, 200, 200, 1, 2, 3]),
    encodeFrame({ kind: 'awareness', msg: { clientId: 12345, clock: 1, state: { user: { id: 'x', name: 'spoof', color: '#000' } } } }),
    encodeFrame({ kind: 'sync-request', stateVector: new Uint8Array(0) }),
  ]);
  const codes = r.msgs.map((m) => (m as { code?: string }).code).filter(Boolean);
  assert.ok(codes.includes('bad-json'), `codes: ${codes}`);
  assert.ok(codes.includes('bad-frame'));
  assert.ok(codes.includes('bad-update'));
  assert.ok(codes.includes('bad-awareness'));
  assert.ok(r.msgs.includes('sync-response'), 'connection still usable after errors');

  // The good client is unaffected and the room doc is intact.
  good.model.action(() => good.model.create(rect(5)));
  await waitFor(() => server.roomDoc('robust')?.getArray('objects').length === 1, 2000);
  assert.equal(good.provider.status, 'connected');
});
