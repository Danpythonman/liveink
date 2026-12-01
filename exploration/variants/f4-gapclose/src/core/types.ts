/** Shared document / API types for <ink-canvas> (variant C). */

export type Tool = 'pen' | 'eraser' | 'line' | 'rect' | 'ellipse' | 'text' | 'select' | 'fill';
export type InputMode = 'auto' | 'any' | 'pen-only';
export type ShapeKind = 'line' | 'rect' | 'ellipse';

export const TOOLS: readonly Tool[] = ['pen', 'eraser', 'line', 'rect', 'ellipse', 'text', 'select', 'fill'];

/** Gap-closing tolerance of the fill tool (see FILL_GAP_UNITS in core/fill.ts). */
export type FillGapTolerance = 'off' | 'small' | 'medium' | 'large';
export const FILL_GAP_TOLERANCES: readonly FillGapTolerance[] = ['off', 'small', 'medium', 'large'];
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
  /** Interior fill colour (rect/ellipse only, set by the fill tool). Absent = unfilled. */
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
 * A paint-bucket fill: a static vector region. `rings` are closed polygons (flat
 * [x0, y0, x1, y1, ...], logical units, implicit closing edge), painted together with the
 * even-odd rule: the first ring is the outer boundary, the others are holes (any orientation).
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
