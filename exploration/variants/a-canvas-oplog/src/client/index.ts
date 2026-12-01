// Public entry point: registers <ink-canvas> and re-exports the API.
import { InkCanvasElement } from './ink-canvas.ts';

export { InkCanvasElement, type PointerDebugInfo } from './ink-canvas.ts';
export { WebSocketTransport, type InkTransport, type TransportStatus } from './transport.ts';
export { InkStore, History, type ConnectionStatus } from './store.ts';
export { InputPolicy } from './input.ts';
export type * from '../shared/model.ts';
export type * from '../shared/protocol.ts';

if (typeof customElements !== 'undefined' && !customElements.get('ink-canvas')) customElements.define('ink-canvas', InkCanvasElement);

declare global {
  interface HTMLElementTagNameMap { 'ink-canvas': InkCanvasElement }
}
