/** Public entry point: `import { WebSocketTransport } from './ink-canvas.js'` also registers <ink-canvas>. */
import { defineInkCanvas, InkCanvasElement } from './element/ink-canvas.ts';

export { InkCanvasElement, defineInkCanvas };
export type { PointerDebugInfo } from './element/ink-canvas.ts';
export { WebSocketTransport } from './core/websocket-transport.ts';
export { InkSyncProvider } from './core/provider.ts';
export { InkModel } from './core/model.ts';
export { PalmGuard } from './core/palm-guard.ts';
export * from './core/types.ts';
export { PROTOCOL_VERSION } from './core/protocol.ts';

defineInkCanvas();
