import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeFrame, encodeFrame, encodeControl, MsgType, ProtocolError, readVarUint, writeVarUint } from '../src/core/protocol.ts';

test('varuint round-trips', () => {
  for (const n of [0, 1, 127, 128, 300, 16383, 16384, 2 ** 31, 2 ** 40]) {
    const b = writeVarUint(n);
    assert.equal(readVarUint(b, 0)[0], n);
  }
});

test('frames round-trip', () => {
  const hello = encodeControl({ type: 'hello', v: 1, room: 'r', clientId: 42, user: { id: 'u', name: 'N', color: '#fff' } });
  assert.equal(hello[0], MsgType.Control);
  const f = decodeFrame(hello);
  assert.equal(f.kind, 'control');
  assert.deepEqual(f.kind === 'control' && f.msg, { type: 'hello', v: 1, room: 'r', clientId: 42, user: { id: 'u', name: 'N', color: '#fff' } });

  const sv = Uint8Array.from([1, 2, 3]);
  const up = Uint8Array.from([9, 8, 7, 6]);
  const r = decodeFrame(encodeFrame({ kind: 'sync-response', stateVector: sv, update: up }));
  assert.ok(r.kind === 'sync-response');
  assert.deepEqual([...r.stateVector], [1, 2, 3]);
  assert.deepEqual([...r.update], [9, 8, 7, 6]);

  const a = decodeFrame(encodeFrame({ kind: 'awareness', msg: { clientId: 5, clock: 2, state: { user: { id: 'a', name: 'A', color: '#000' }, cursor: { x: 1, y: 2 } } } }));
  assert.ok(a.kind === 'awareness');
  assert.deepEqual(a.msg.state?.cursor, { x: 1, y: 2 });
});

test('malformed frames are rejected with ProtocolError', () => {
  const bad: Uint8Array[] = [
    new Uint8Array(0),
    Uint8Array.from([0x99, 1, 2]),
    Uint8Array.from([MsgType.Control, ...new TextEncoder().encode('{not json')]),
    Uint8Array.from([MsgType.Control, ...new TextEncoder().encode('{"type":"hello","v":1}')]),
    Uint8Array.from([MsgType.Control, 0xff, 0xfe]),
    Uint8Array.from([MsgType.SyncResponse, 0x80]),
    Uint8Array.from([MsgType.SyncResponse, 10, 1]),
    Uint8Array.from([MsgType.Update]),
    Uint8Array.from([MsgType.Awareness, ...new TextEncoder().encode('{"clientId":-1,"clock":0,"state":null}')]),
  ];
  for (const b of bad) assert.throws(() => decodeFrame(b), ProtocolError);
});

test('user fields are sanitized', () => {
  const f = decodeFrame(encodeControl({ type: 'hello', v: 1, room: 'r', clientId: 1, user: { id: 'x'.repeat(500), name: '', color: 'javascript:alert(1)' } }));
  assert.ok(f.kind === 'control' && f.msg.type === 'hello');
  assert.equal(f.msg.user.id.length, 64);
  assert.equal(f.msg.user.name, 'Anonymous');
  assert.equal(f.msg.user.color, '#64748b');
});
