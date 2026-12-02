import * as awarenessProtocol from 'y-protocols/awareness';
import WS from 'ws';
import { InkModel, InkSyncProvider, WebSocketTransport } from '@liveink/canvas/core';
import type { EphemeralMessage } from '@liveink/canvas/protocol';
import type { ConnectionStatus } from '@liveink/canvas/core';

export interface TestClient {
  model: InkModel;
  awareness: awarenessProtocol.Awareness;
  transport: WebSocketTransport;
  provider: InkSyncProvider;
  statuses: ConnectionStatus[];
  ephemeral: EphemeralMessage[];
  errors: Array<{ code: string; message: string; fatal: boolean }>;
  close(): void;
}

export function makeClient(port: number, room: string, name: string): TestClient {
  const model = new InkModel({ author: name });
  const awareness = new awarenessProtocol.Awareness(model.doc);
  awareness.setLocalState({ user: { id: name, name, color: '#123456' }, cursor: null });
  // Pass `ws` explicitly: Node 20 has no global WebSocket.
  const transport = new WebSocketTransport(`ws://127.0.0.1:${port}/ws`, { minDelayMs: 50, maxDelayMs: 300, WebSocket: WS as unknown as new (url: string) => WebSocket });
  const statuses: ConnectionStatus[] = [];
  const ephemeral: EphemeralMessage[] = [];
  const errors: TestClient['errors'] = [];
  const provider = new InkSyncProvider(
    model.doc,
    awareness,
    transport,
    { room, user: { id: name, name } },
    {
      onStatus: (s) => statuses.push(s),
      onEphemeral: (m) => ephemeral.push(m),
      onError: (e) => errors.push(e),
    },
  );
  return {
    model,
    awareness,
    transport,
    provider,
    statuses,
    ephemeral,
    errors,
    close() {
      provider.destroy();
      awareness.destroy();
      model.destroy();
    },
  };
}

export async function waitFor(cond: () => boolean, ms = 3000, what = 'condition'): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const ids = (m: InkModel) => m.list().map((o) => o.id);
export const snapshot = (m: InkModel) => JSON.stringify(m.toJSON(1600, 1000));

export function stroke(x: number, y: number, color = '#000') {
  return { type: 'stroke' as const, color, width: 4, points: [x, y, x + 10, y + 5, x + 20, y + 3] };
}
