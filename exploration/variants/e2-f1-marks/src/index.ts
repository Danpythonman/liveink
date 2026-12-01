/** Library entry: importing this module registers <ink-canvas>. */
import { InkCanvasElement, defineInkCanvas } from './component/ink-canvas.js';

export { InkCanvasElement, defineInkCanvas };
export type { PointerDebugInfo, FillInfo } from './component/ink-canvas.js';
export { FillEngine, FILL_DEFAULTS } from './core/fill.js';
export type { FillOptions, FillRegion, FillStats } from './core/fill.js';
export { performFill, planFill, commitFill } from './core/fill-tool.js';
export type { FillResult, FillOutcome } from './core/fill-tool.js';
export { fillTestDocument, FILL_PROBES } from './core/fill-preset.js';
export { MaskIndex, planMove, orphanMarks } from './core/erase.js';
export { WebSocketTransport } from './core/transport.js';
export type { InkTransport, InkTransportHandlers, WebSocketTransportOptions } from './core/transport.js';
export { InkModel } from './core/model.js';
export { InkSyncProvider } from './core/provider.js';
export { MsgType, PROTOCOL_VERSION } from './core/protocol.js';
export * from './core/types.js';

defineInkCanvas();
