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

/**
 * E3: ink that the pixel eraser has cut, stored as its exact outline polygon (the stroke's
 * centre-line offset by width/2 with round caps/joins, minus the eraser's swept area). One
 * object per connected piece: its outer ring(s) plus their holes, flat logical coordinates,
 * implicitly closed, painted as a filled area with the **even-odd** rule (the rings of one piece
 * never cross, so non-zero gives the same result). Renders in the ink layer like a stroke.
 */
export interface InkShapeObject extends BaseObject {
  type: 'inkshape';
  rings: number[][];
  /**
   * Width of the stroke/outline it was cut from (informational: it cannot be changed, the shape
   * is already an area). Used as the stroke width by the bucket's tuck rule.
   */
  width: number;
}

export type InkObject = StrokeObject | ShapeObject | TextObject | FillObject | InkShapeObject;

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
