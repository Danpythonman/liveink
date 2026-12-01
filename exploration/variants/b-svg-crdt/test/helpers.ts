import * as Y from 'yjs';
import { InkServer } from '../server/server.ts';
import { MemoryStorage, type RoomStorage } from '../server/storage.ts';
import { InkModel } from '../src/core/model.ts';
import { InkSyncProvider } from '../src/core/provider.ts';
import { WebSocketTransport } from '../src/core/websocket-transport.ts';

export async function waitFor(cond: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startServer(storage: RoomStorage = new MemoryStorage(), port = 0) {
  const server = new InkServer({ storage, saveDelayMs: 20, unloadDelayMs: 50 });
  const p = await server.listen(port, '127.0.0.1');
  return { server, port: p, url: `ws://127.0.0.1:${p}/ws`, storage };
}

export interface TestClient {
  model: InkModel;
  provider: InkSyncProvider;
  doc: Y.Doc;
}

export function makeClient(url: string, room: string, name: string, model = new InkModel({ author: name })): TestClient {
  const provider = new InkSyncProvider(model.doc, new WebSocketTransport(url), {
    room,
    user: { id: name, name, color: '#123456' },
    backoffBaseMs: 30,
    backoffMaxMs: 200,
    flushMs: 5,
    awarenessMs: 5,
  });
  return { model, provider, doc: model.doc };
}

export const json = (m: InkModel) => JSON.stringify(m.toJSON(100, 100).objects);
