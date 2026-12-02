/**
 * @liveink/canvas: importing this module registers the `<ink-canvas>` custom element.
 * For Node / headless use without the element, import `@liveink/canvas/core`.
 */
import { InkCanvasElement, defineInkCanvas } from './component/ink-canvas.js';

export { InkCanvasElement, defineInkCanvas };
export type { PointerDebugInfo, FillInfo, EraseInfo } from './component/ink-canvas.js';
export { historyToGIF, type GifOptions } from './component/gif.js';
export * from './core.js';

defineInkCanvas();
