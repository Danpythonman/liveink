/** Default transport: one binary WebSocket per connection attempt. Works in browsers and Node ≥ 22. */
import type { InkTransport, TransportConnection, TransportHandlers } from './types.ts';

export class WebSocketTransport implements InkTransport {
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }

  /** ws(s)://<current host>/ws — convenient default for pages served by the reference server. */
  static forPage(path = '/ws'): WebSocketTransport {
    const loc = globalThis.location;
    const proto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
    return new WebSocketTransport(`${proto}//${loc.host}${path}`);
  }

  connect(h: TransportHandlers): TransportConnection {
    let ws: WebSocket;
    let done = false;
    const close = (reason?: string) => {
      if (done) return;
      done = true;
      h.onClose(reason);
    };
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      // Report asynchronously so callers always see consistent ordering.
      setTimeout(() => close(String((e as Error).message)), 0);
      return { send() {}, close() {} };
    }
    ws.binaryType = 'arraybuffer';
    // Connection attempt timeout (some mobile networks hang instead of refusing).
    const openTimer = setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) {
        try { ws.close(); } catch { /* ignore */ }
        close('connect timeout');
      }
    }, 8000);
    ws.onopen = () => {
      clearTimeout(openTimer);
      h.onOpen();
    };
    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) h.onMessage(new Uint8Array(ev.data));
      // Text frames are not part of the protocol; ignore.
    };
    ws.onclose = (ev) => {
      clearTimeout(openTimer);
      close(ev.reason || `code ${ev.code}`);
    };
    ws.onerror = () => {
      /* a close event always follows */
    };
    return {
      send(data) {
        if (ws.readyState === WebSocket.OPEN) ws.send(data);
      },
      close() {
        clearTimeout(openTimer);
        try { ws.close(1000, 'client closing'); } catch { /* ignore */ }
        close('closed by client');
      },
    };
  }
}
