/**
 * Wire framing for variant C (see PROTOCOL.md).
 *
 * Every WebSocket message is ONE binary frame:  [type: u8][payload: bytes...]
 * JSON payloads are UTF-8 encoded JSON objects. Yjs payloads are the raw
 * Yjs v1 binary encodings (state vector / update) and y-protocols awareness updates.
 */

export const PROTOCOL_VERSION = 1;

export const MsgType = {
  /** C→S  JSON {v, room, user:{id,name,color}} — must be the first frame. */
  HELLO: 0x00,
  /** S→C  JSON {v, room, serverTime} — sent after HELLO is accepted. */
  WELCOME: 0x01,
  /** C↔S  arbitrary payload, answered with PONG echoing the same payload. */
  PING: 0x02,
  PONG: 0x03,
  /** C↔S  Yjs state vector (Y.encodeStateVector). Receiver replies SYNC_STEP2. */
  SYNC_STEP1: 0x10,
  /** C↔S  Yjs update containing everything the peer lacks (Y.encodeStateAsUpdate(doc, sv)). */
  SYNC_STEP2: 0x11,
  /** C↔S  Incremental Yjs update. */
  UPDATE: 0x12,
  /** C↔S  y-protocols awareness update (encodeAwarenessUpdate). */
  AWARENESS: 0x20,
  /** C↔S  JSON ephemeral message, relayed verbatim to other room members, never stored. */
  EPHEMERAL: 0x30,
  /** S→C  JSON {code, message, fatal} */
  ERROR: 0x7f,
} as const;

export type MsgTypeValue = (typeof MsgType)[keyof typeof MsgType];

export const LIMITS = {
  /** Hard cap on any frame (enforced by the server's WebSocket maxPayload). */
  maxFrameBytes: 16 * 1024 * 1024,
  maxJsonBytes: 64 * 1024,
  maxRoomLength: 128,
  maxNameLength: 64,
  /** Frames per second per connection before the server starts dropping/closing. */
  maxFramesPerSecond: 600,
} as const;

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

export function frame(type: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.length + 1);
  out[0] = type;
  out.set(payload, 1);
  return out;
}

export function jsonFrame(type: number, value: unknown): Uint8Array {
  return frame(type, enc.encode(JSON.stringify(value)));
}

export interface Frame {
  type: number;
  payload: Uint8Array;
}

export function parseFrame(data: Uint8Array): Frame | null {
  if (data.length < 1) return null;
  return { type: data[0]!, payload: data.subarray(1) };
}

/** Parse a JSON payload; returns null for invalid UTF-8/JSON, non-objects or oversize payloads. */
export function parseJson(payload: Uint8Array, maxBytes: number = LIMITS.maxJsonBytes): Record<string, unknown> | null {
  if (payload.length > maxBytes) return null;
  try {
    const v: unknown = JSON.parse(dec.decode(payload));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    return null;
  } catch {
    return null;
  }
}

export function isValidRoom(room: unknown): room is string {
  return typeof room === 'string' && room.length >= 1 && room.length <= LIMITS.maxRoomLength && !/[\u0000-\u001f]/.test(room);
}

// ---- Ephemeral message shapes (relayed verbatim by the server) ----

/** Live in-progress stroke/shape. `c` = sender's awareness clientId. */
export interface LiveMessage {
  k: 'live';
  c: number;
  id: string;
  tool: 'pen' | 'line' | 'rect' | 'ellipse';
  color: string;
  width: number;
  /** For pen: points appended since the previous message (flat), starting at index `from`. For shapes: [x1,y1,x2,y2]. */
  pts: number[];
  from: number;
}

/** In-progress stroke finished (committed or cancelled). */
export interface LiveEndMessage {
  k: 'live-end';
  c: number;
  id: string;
}

/**
 * E1: in-progress pixel-eraser gesture. `pts` = centre-line points appended since the previous
 * message, starting at flat index `from`; `r` = eraser radius (logical units). Receivers mask the
 * swept area in their preview until `live-end` with the same id arrives (sent right after the
 * UPDATE that commits the cut). Sent ~30 Hz, at least once a second while the gesture lasts.
 */
export interface EraseMessage {
  k: 'erase';
  c: number;
  id: string;
  r: number;
  pts: number[];
  from: number;
}

export type EphemeralMessage = LiveMessage | LiveEndMessage | EraseMessage;
