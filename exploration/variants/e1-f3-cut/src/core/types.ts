/** Shared document / API types for <ink-canvas> (variant C). */

export type Tool = 'pen' | 'eraser' | 'line' | 'rect' | 'ellipse' | 'text' | 'select' | 'fill';
export type InputMode = 'auto' | 'any' | 'pen-only';
/** E1: 'pixel' cuts the swept area out of objects; 'object' deletes whole objects. */
export type EraserMode = 'pixel' | 'object';
export const ERASER_MODES: readonly EraserMode[] = ['pixel', 'object'];
/** Default page background colour. */
export const DEFAULT_BACKGROUND = '#ffffff';
export type ShapeKind = 'line' | 'rect' | 'ellipse';

export const TOOLS: readonly Tool[] = ['pen', 'eraser', 'line', 'rect', 'ellipse', 'text', 'select', 'fill'];
export const INPUT_MODES: readonly InputMode[] = ['auto', 'any', 'pen-only'];

interface BaseObject {
  /** Stable unique id (random, 16+ chars). */
  id: string;
  /** Author id (the `user.id` given to connect(), or a per-browser random id). */
  author: string;
  /** CSS color. */
  color: string;
  /** Paint order; ties broken by id. */
  z: number;
}

export interface StrokeObject extends BaseObject {
  type: 'stroke';
  width: number;
  /** Flat list of logical coordinates: [x0, y0, x1, y1, ...]. */
  points: number[];
}

export interface ShapeObject extends BaseObject {
  type: ShapeKind;
  width: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Interior fill colour (rect / ellipse only; absent = unfilled). Set by the fill tool. */
  fill?: string;
}

export interface TextObject extends BaseObject {
  type: 'text';
  /** Top-left of the first line, logical units. */
  x: number;
  y: number;
  text: string;
  fontSize: number;
}

/**
 * Paint-bucket fill (variant F3): a static vector region. Rings are flat logical coordinates
 * [x0, y0, x1, y1, ...] (implicitly closed), painted with the even-odd rule. Fills render
 * beneath all ink; among fills, higher z paints on top.
 */
export interface FillObject extends BaseObject {
  type: 'fill';
  rings: number[][];
}

export type InkObject = StrokeObject | ShapeObject | TextObject | FillObject;

export interface InkDocument {
  format: 'ink-canvas';
  version: 1;
  width: number;
  height: number;
  /** Page background colour (E1, SPEC §15). Optional on import; missing = default white. */
  background?: string;
  objects: InkObject[];
}

export interface PeerInfo {
  /** Yjs/awareness client id (unique per connected tab). */
  clientId: number;
  id: string;
  name: string;
  color: string;
}

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'synced';

export interface UserInfo {
  id?: string;
  name?: string;
  color?: string;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
