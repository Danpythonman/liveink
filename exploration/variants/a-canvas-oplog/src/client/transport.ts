import type { ClientMsg, ServerMsg } from '../shared/protocol.ts';

export type TransportStatus = 'connecting' | 'open' | 'closed';

/**
 * Message-level transport the component depends on. A host can supply its own
 * implementation (e.g. over a different socket library) as long as it delivers the
 * PROTOCOL.md messages. `open` -> status 'open' means the component (re)sends `hello`.
 */
export interface InkTransport {
  open(): void;
  close(): void;
  /** Returns false if the message could not be sent (not connected). */
  send(msg: ClientMsg): boolean;
  onmessage: ((msg: ServerMsg) => void) | null;
  onstatus: ((status: TransportStatus) => void) | null;
}

export interface WebSocketTransportOptions { minDelay?: number; maxDelay?: number; pingInterval?: number; deadAfter?: number }

/** Default transport: WebSocket with exponential-backoff reconnect and an app-level heartbeat. */
export class WebSocketTransport implements InkTransport {
  onmessage: ((msg: ServerMsg) => void) | null = null;
  onstatus: ((status: TransportStatus) => void) | null = null;
  private ws: WebSocket | null = null;
  private wanted = false;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private lastRx = 0;
  private opts: Required<WebSocketTransportOptions>;
  private url: string;

  constructor(url: string, opts: WebSocketTransportOptions = {}) {
    this.url = url;
    this.opts = { minDelay: 500, maxDelay: 10000, pingInterval: 15000, deadAfter: 40000, ...opts };
    if (typeof window !== 'undefined') {
      // Mobile browsers often freeze sockets in the background; retry promptly when back.
      const kick = () => { if (this.wanted && !this.ws) { clearTimeout(this.retryTimer); this.attempt = 0; this.connectNow(); } };
      window.addEventListener('online', kick);
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { this.checkAlive(); kick(); } });
    }
  }

  open(): void {
    if (this.wanted) return;
    this.wanted = true;
    this.attempt = 0;
    this.connectNow();
  }

  close(): void {
    this.wanted = false;
    clearTimeout(this.retryTimer);
    this.teardown();
    this.onstatus?.('closed');
  }

  send(msg: ClientMsg): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private connectNow(): void {
    this.teardown();
    this.onstatus?.('connecting');
    let ws: WebSocket;
    try { ws = new WebSocket(this.url); } catch { this.scheduleRetry(); return; }
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.lastRx = Date.now();
      this.pingTimer = setInterval(() => { this.send({ type: 'ping' }); this.checkAlive(); }, this.opts.pingInterval);
      this.onstatus?.('open');
    };
    ws.onmessage = (ev) => {
      this.lastRx = Date.now();
      let msg: ServerMsg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg && typeof msg === 'object') this.onmessage?.(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.teardown();
      if (this.wanted) { this.onstatus?.('closed'); this.scheduleRetry(); }
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  private checkAlive(): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && Date.now() - this.lastRx > this.opts.deadAfter) {
      const ws = this.ws;
      this.teardown();
      try { ws.close(); } catch { /* ignore */ }
      this.onstatus?.('closed');
      this.scheduleRetry();
    }
  }

  private scheduleRetry(): void {
    if (!this.wanted) return;
    clearTimeout(this.retryTimer);
    const base = Math.min(this.opts.maxDelay, this.opts.minDelay * 2 ** this.attempt++);
    this.retryTimer = setTimeout(() => this.connectNow(), base * (0.75 + Math.random() * 0.5));
  }

  private teardown(): void {
    clearInterval(this.pingTimer);
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) { try { ws.close(); } catch { /* ignore */ } }
    }
  }
}
