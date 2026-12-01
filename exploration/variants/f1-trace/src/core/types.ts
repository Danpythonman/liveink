/** Shared document / API types for <ink-canvas> (variant F1: C + paint bucket). */

export type Tool = 'pen' | 'eraser' | 'line' | 'rect' | 'ellipse' | 'text' | 'select' | 'fill';
export type InputMode = 'auto' | 'any' | 'pen-only';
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
  /** Interior fill colour (rect/ellipse only), set by the paint bucket. Absent = unfilled. */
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
 * A paint-bucket fill: a static vector region with holes, traced from a raster flood fill.
 * `rings` are closed polygons (flat [x0,y0,x1,y1,…], logical units, implicitly closed),
 * painted together with the **even-odd** fill rule (first ring = outer contour, others = holes,
 * though renderers must not rely on the order). Fills render beneath all ink.
 */
export interface FillObject extends BaseObject {
  type: 'fill';
  rings: number[][];
}

/** Objects that are "ink" (strokes, shapes, text) as opposed to fills. */
export type InkMark = StrokeObject | ShapeObject | TextObject;
export type InkObject = InkMark | FillObject;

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
