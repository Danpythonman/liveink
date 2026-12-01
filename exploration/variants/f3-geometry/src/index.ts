/** Library entry: importing this module registers <ink-canvas>. */
import { InkCanvasElement, defineInkCanvas } from './component/ink-canvas.js';

export { InkCanvasElement, defineInkCanvas };
export type { PointerDebugInfo, FillInfo } from './component/ink-canvas.js';
export { FillEngine, FILL_PARAMS, type FillResult } from './core/fill.js';
export { WebSocketTransport } from './core/transport.js';
export type { InkTransport, InkTransportHandlers, WebSocketTransportOptions } from './core/transport.js';
export { InkModel } from './core/model.js';
export { InkSyncProvider } from './core/provider.js';
export { MsgType, PROTOCOL_VERSION } from './core/protocol.js';
export * from './core/types.js';

defineInkCanvas();
