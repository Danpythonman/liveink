/** Public data types shared by the component, model, provider and server. */

export type Tool = 'pen' | 'eraser' | 'line' | 'rect' | 'ellipse' | 'text' | 'select';
export const TOOLS: readonly Tool[] = ['select', 'pen', 'eraser', 'line', 'rect', 'ellipse', 'text'];
export type InputMode = 'auto' | 'any' | 'pen-only';
export const INPUT_MODES: readonly InputMode[] = ['auto', 'any', 'pen-only'];

interface BaseObject {
  /** Stable unique id (random, 16 base36 chars). */
  id: string;
  /** Author (user id) that created the object. */
  author: string;
  /** CSS color. */
  color: string;
  /** Stroke width in logical units. */
  width: number;
}
export interface StrokeObject extends BaseObject {
  type: 'stroke';
  /** Flat list of points [x0, y0, x1, y1, ...] in logical units. */
  points: number[];
}
export interface LineObject extends BaseObject {
  type: 'line';
  x1: number; y1: number; x2: number; y2: number;
}
export interface BoxObject extends BaseObject {
  type: 'rect' | 'ellipse';
  /** Top-left corner and (non-negative) size of the bounding box. */
  x: number; y: number; w: number; h: number;
}
export interface TextObject extends BaseObject {
  type: 'text';
  /** Top-left corner of the text box. */
  x: number; y: number;
  /** Text content; "\n" separates lines. */
  text: string;
  fontSize: number;
}
export type InkObject = StrokeObject | LineObject | BoxObject | TextObject;
export type InkObjectType = InkObject['type'];

/** JSON save format (see README). Coordinates are absolute logical units. */
export interface InkDocument {
  format: 'ink-canvas';
  version: 1;
  width: number;
  height: number;
  objects: InkObject[];
}

export interface Rect { x: number; y: number; w: number; h: number }

// ---------------------------------------------------------------------------
// Transport: a dumb, reconnectable message pipe. The sync logic (protocol,
// resync, backoff) lives in InkSyncProvider so any transport gets it for free.
// ---------------------------------------------------------------------------

export interface TransportHandlers {
  onOpen(): void;
  onMessage(data: Uint8Array): void;
  onClose(reason?: string): void;
}
export interface TransportConnection {
  send(data: Uint8Array): void;
  close(): void;
}
export interface InkTransport {
  /** Start ONE connection attempt. Must eventually call onOpen or onClose. */
  connect(handlers: TransportHandlers): TransportConnection;
}

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected';

export interface Peer {
  clientId: number;
  id: string;
  name: string;
  color: string;
  tool?: string;
  cursor?: { x: number; y: number } | null;
}

export interface ConnectOptions {
  room: string;
  user?: { id?: string; name?: string; color?: string };
}
