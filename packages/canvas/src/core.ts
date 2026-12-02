/**
 * @liveink/canvas/core: the DOM-free parts. Use them in Node, workers, tests or a custom UI:
 * the document model (Yjs), the sync provider and transport, and the fill / erase geometry.
 */
export { InkModel, type ChangeInfo } from './core/model.js';
export { InkSyncProvider } from './core/provider.js';
export { WebSocketTransport } from './core/transport.js';
export type { InkTransport, InkTransportHandlers, WebSocketTransportOptions } from './core/transport.js';
export { planErase, ERASE_PARAMS, type ErasePlan } from './core/erase.js';
export { FillEngine, FILL_PARAMS, pointInRings, ringsArea, type FillResult, type FillTarget } from './core/fill.js';
export { planFill, decideFill, applyFill, fillTap, type FillPlan, type FillDecision } from './core/fill-tool.js';
export * from './core/protocol.js';
export * from './core/types.js';
