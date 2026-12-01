// Public entry: defines <ink-canvas> and re-exports the API + default transport.
import { InkCanvasElement } from './ink-canvas.js';

export { InkCanvasElement };
export type { PointerDebugDetail } from './ink-canvas.js';
export { WebSocketTransport } from '../core/transport.js';
export type { InkTransport, TransportListener } from '../core/transport.js';
export { DEFAULT_PALM_CONFIG } from '../core/palm.js';
export type { PalmConfig } from '../core/palm.js';
export type * from '../core/types.js';

if (!customElements.get('ink-canvas')) customElements.define('ink-canvas', InkCanvasElement);

declare global {
  interface HTMLElementTagNameMap {
    'ink-canvas': InkCanvasElement;
  }
}
