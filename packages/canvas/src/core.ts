/**
 * @liveink/canvas/core: the DOM-free parts. Use them in Node, workers, tests or a custom UI:
 * the document model (Yjs), the sync provider and transport, the fill / erase geometry, and
 * drawing-history replay.
 */
export { InkModel, HISTORY_LIMIT, type ChangeInfo } from './core/model.js';
export { HistoryReplay, normalizeHistory, applyEntry, type HistoryEntry, type HistoryAction, type InkHistory, type ReplayOptions, type ReplayFrame } from './core/history.js';
export { InkSyncProvider } from './core/provider.js';
export { WebSocketTransport } from './core/transport.js';
export type { InkTransport, InkTransportHandlers, WebSocketTransportOptions } from './core/transport.js';
export { planErase, ERASE_PARAMS, type ErasePlan } from './core/erase.js';
export { FillEngine, FILL_PARAMS, pointInRings, ringsArea, type FillResult, type FillTarget } from './core/fill.js';
export { planFill, decideFill, applyFill, fillTap, type FillPlan, type FillDecision } from './core/fill-tool.js';
export * from './core/protocol.js';
export * from './core/types.js';
