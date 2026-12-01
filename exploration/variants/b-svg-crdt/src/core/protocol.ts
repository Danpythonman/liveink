/**
 * Wire protocol for ink-canvas variant B ("ink-y/1").
 *
 * Every WebSocket message is ONE binary frame:  [type: u8][payload ...]
 * See PROTOCOL.md for the normative description. This module is shared by the
 * browser client and the Node reference server and is DOM/Node agnostic.
 */

export const PROTOCOL_VERSION = 1;

export const MsgType = {
  /** UTF-8 JSON control message (hello / welcome / error / ping / pong). */
  Control: 0x01,
  /** C→S: client's Yjs state vector. */
  SyncRequest: 0x02,
  /** S→C: varuint(svLen) + server state vector + Yjs update (what the client is missing). */
  SyncResponse: 0x03,
  /** C↔S: a Yjs (v1) update. */
  Update: 0x04,
  /** C↔S: UTF-8 JSON awareness (presence) message. */
  Awareness: 0x05,
} as const;

export const LIMITS = {
  /** Hard cap on any single frame. */
  maxFrameBytes: 8 * 1024 * 1024,
  /** Cap on control frames. */
  maxControlBytes: 16 * 1024,
  /** Cap on awareness frames. */
  maxAwarenessBytes: 16 * 1024,
  /** Room ids: 1..64 of [A-Za-z0-9_-]. */
  roomPattern: /^[A-Za-z0-9_-]{1,64}$/,
};

export interface PeerUser {
  id: string;
  name: string;
  color: string;
}

export interface HelloMessage {
  type: 'hello';
  v: number;
  room: string;
  /** Yjs clientID of the client's Y.Doc (also used as the awareness key). */
  clientId: number;
  user: PeerUser;
}
export interface WelcomeMessage {
  type: 'welcome';
  v: number;
  room: string;
  /** Number of OTHER connections currently in the room. */
  peers: number;
}
export interface ErrorMessage {
  type: 'error';
  code: ErrorCode;
  message: string;
  /** If true the server closes the connection right after sending this. */
  fatal?: boolean;
}
export interface PingMessage { type: 'ping'; t?: number }
export interface PongMessage { type: 'pong'; t?: number }

export type ControlMessage = HelloMessage | WelcomeMessage | ErrorMessage | PingMessage | PongMessage;

export type ErrorCode =
  | 'bad-frame'
  | 'bad-json'
  | 'bad-hello'
  | 'bad-room'
  | 'version'
  | 'not-joined'
  | 'too-large'
  | 'rate-limited'
  | 'bad-update'
  | 'bad-awareness'
  | 'room-full'
  | 'server-error';

/** Presence state. `null` state = peer left. */
export interface AwarenessState {
  user: PeerUser;
  /** Cursor in logical page units, or null when not over the page. */
  cursor?: { x: number; y: number } | null;
  tool?: string;
  color?: string;
  drawing?: boolean;
  [k: string]: unknown;
}
export interface AwarenessMessage {
  clientId: number;
  /** Monotonic per-client counter; receivers drop messages with clock <= last seen. */
  clock: number;
  state: AwarenessState | null;
}

export type Frame =
  | { kind: 'control'; msg: ControlMessage }
  | { kind: 'sync-request'; stateVector: Uint8Array }
  | { kind: 'sync-response'; stateVector: Uint8Array; update: Uint8Array }
  | { kind: 'update'; update: Uint8Array }
  | { kind: 'awareness'; msg: AwarenessMessage };

export class ProtocolError extends Error {
  code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

// ---- varuint (unsigned LEB128, same as lib0/Yjs) ----
export function writeVarUint(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0) throw new RangeError('varuint must be a non-negative integer');
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Uint8Array.from(out);
}
export function readVarUint(buf: Uint8Array, pos: number): [value: number, next: number] {
  let num = 0;
  let mult = 1;
  for (let i = 0; i < 8; i++) {
    if (pos >= buf.length) throw new ProtocolError('bad-frame', 'truncated varuint');
    const b = buf[pos++];
    num += (b & 0x7f) * mult;
    if (b < 0x80) return [num, pos];
    mult *= 128;
  }
  throw new ProtocolError('bad-frame', 'varuint too long');
}

function withType(type: number, ...parts: Uint8Array[]): Uint8Array {
  let len = 1;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  out[0] = type;
  let o = 1;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function encodeFrame(frame: Frame): Uint8Array {
  switch (frame.kind) {
    case 'control':
      return withType(MsgType.Control, enc.encode(JSON.stringify(frame.msg)));
    case 'sync-request':
      return withType(MsgType.SyncRequest, frame.stateVector);
    case 'sync-response':
      return withType(MsgType.SyncResponse, writeVarUint(frame.stateVector.length), frame.stateVector, frame.update);
    case 'update':
      return withType(MsgType.Update, frame.update);
    case 'awareness':
      return withType(MsgType.Awareness, enc.encode(JSON.stringify(frame.msg)));
  }
}

export const encodeControl = (msg: ControlMessage) => encodeFrame({ kind: 'control', msg });

function parseJson(bytes: Uint8Array, limit: number): unknown {
  if (bytes.length > limit) throw new ProtocolError('too-large', `JSON payload exceeds ${limit} bytes`);
  let text: string;
  try {
    text = dec.decode(bytes);
  } catch {
    throw new ProtocolError('bad-json', 'payload is not valid UTF-8');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ProtocolError('bad-json', 'payload is not valid JSON');
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validates a peer user record; returns a sanitized copy or throws. */
export function sanitizeUser(u: unknown): PeerUser {
  if (!isObj(u)) throw new ProtocolError('bad-hello', 'user must be an object');
  const str = (v: unknown, max: number, fallback: string) =>
    typeof v === 'string' && v.length > 0 ? v.slice(0, max) : fallback;
  return {
    id: str(u.id, 64, 'anonymous'),
    name: str(u.name, 48, 'Anonymous'),
    color: typeof u.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(u.color) ? u.color : '#64748b',
  };
}

function validateControl(v: unknown): ControlMessage {
  if (!isObj(v) || typeof v.type !== 'string') throw new ProtocolError('bad-json', 'control message needs a string "type"');
  switch (v.type) {
    case 'hello': {
      if (typeof v.v !== 'number') throw new ProtocolError('bad-hello', 'hello.v missing');
      if (typeof v.room !== 'string') throw new ProtocolError('bad-hello', 'hello.room missing');
      if (typeof v.clientId !== 'number' || !Number.isSafeInteger(v.clientId) || v.clientId < 0)
        throw new ProtocolError('bad-hello', 'hello.clientId must be a non-negative safe integer');
      return { type: 'hello', v: v.v, room: v.room, clientId: v.clientId, user: sanitizeUser(v.user) };
    }
    case 'welcome':
      return { type: 'welcome', v: Number(v.v), room: String(v.room), peers: Number(v.peers) || 0 };
    case 'error':
      return { type: 'error', code: String(v.code) as ErrorCode, message: String(v.message ?? ''), fatal: !!v.fatal };
    case 'ping':
    case 'pong':
      return { type: v.type, t: typeof v.t === 'number' ? v.t : undefined };
    default:
      throw new ProtocolError('bad-json', `unknown control type "${String(v.type).slice(0, 32)}"`);
  }
}

function validateAwareness(v: unknown): AwarenessMessage {
  if (!isObj(v)) throw new ProtocolError('bad-awareness', 'awareness must be an object');
  const { clientId, clock, state } = v;
  if (typeof clientId !== 'number' || !Number.isSafeInteger(clientId) || clientId < 0)
    throw new ProtocolError('bad-awareness', 'awareness.clientId invalid');
  if (typeof clock !== 'number' || !Number.isSafeInteger(clock) || clock < 0)
    throw new ProtocolError('bad-awareness', 'awareness.clock invalid');
  if (state === null) return { clientId, clock, state: null };
  if (!isObj(state)) throw new ProtocolError('bad-awareness', 'awareness.state must be an object or null');
  const out: AwarenessState = { ...state, user: sanitizeUser(state.user) };
  if (out.cursor != null) {
    const c = out.cursor as unknown;
    if (!isObj(c) || typeof c.x !== 'number' || typeof c.y !== 'number' || !isFinite(c.x) || !isFinite(c.y))
      out.cursor = null;
  }
  return { clientId, clock, state: out };
}

/** Decodes and validates a frame. Throws ProtocolError for anything malformed. */
export function decodeFrame(data: Uint8Array): Frame {
  if (!(data instanceof Uint8Array) || data.length < 1) throw new ProtocolError('bad-frame', 'empty frame');
  if (data.length > LIMITS.maxFrameBytes) throw new ProtocolError('too-large', 'frame too large');
  const type = data[0];
  const body = data.subarray(1);
  switch (type) {
    case MsgType.Control:
      return { kind: 'control', msg: validateControl(parseJson(body, LIMITS.maxControlBytes)) };
    case MsgType.SyncRequest:
      return { kind: 'sync-request', stateVector: body };
    case MsgType.SyncResponse: {
      const [svLen, p] = readVarUint(body, 0);
      if (p + svLen > body.length) throw new ProtocolError('bad-frame', 'state vector length exceeds frame');
      return { kind: 'sync-response', stateVector: body.subarray(p, p + svLen), update: body.subarray(p + svLen) };
    }
    case MsgType.Update:
      if (body.length === 0) throw new ProtocolError('bad-update', 'empty update');
      return { kind: 'update', update: body };
    case MsgType.Awareness:
      return { kind: 'awareness', msg: validateAwareness(parseJson(body, LIMITS.maxAwarenessBytes)) };
    default:
      throw new ProtocolError('bad-frame', `unknown frame type 0x${type.toString(16)}`);
  }
}
