/** Shared document / API types for <ink-canvas> (variant C). */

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
  /** rect/ellipse only: interior fill colour (set by the paint bucket). Absent = unfilled. */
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
 * Paint-bucket fill (variant F2): a 1-bit raster mask cropped to its bounding box.
 * Pixel (i, j) of the mask covers logical [x + i/res, x + (i+1)/res) × [y + j/res, y + (j+1)/res).
 * `mask` = deflate-raw( row-major RLE of the mw×mh bitmap, LEB128 varint run lengths,
 * alternating 0-run / 1-run per row, each row starting with a (possibly empty) 0-run ).
 * In memory and in Yjs it is a Uint8Array; in JSON export it is a base64 string.
 */
export interface FillObject extends BaseObject {
  type: 'fill';
  /** Logical position of the mask's top-left corner. */
  x: number;
  y: number;
  /** Mask pixels per logical unit. */
  res: number;
  /** Mask size in pixels. */
  mw: number;
  mh: number;
  /** Compressed mask (see above). */
  mask: Uint8Array | string;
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
