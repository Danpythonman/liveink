// Pluggable transport. The sync engine only needs a reconnecting, ordered,
// message-oriented pipe for protocol messages (see PROTOCOL.md).
import type { ClientMessage, ServerMessage } from './types.js';

export interface TransportListener {
  /** A (re)connection is established; the engine will send `join`. */
  onOpen(): void;
  onMessage(msg: ServerMessage): void;
  /** Connection lost; the transport is expected to retry on its own until stop(). */
  onClose(reason: string): void;
}

export interface InkTransport {
  start(listener: TransportListener): void;
  /** Returns false if the message could not be sent (not connected). */
  send(msg: ClientMessage): boolean;
  stop(): void;
}

// Minimal view of browser globals, so this file also compiles/runs under Node (tests).
interface EventTargetish {
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
}
const env = globalThis as unknown as { window?: EventTargetish; document?: EventTargetish & { visibilityState: string } };

export interface WebSocketTransportOptions {
  minDelayMs?: number;
  maxDelayMs?: number;
  /** Close and reconnect if nothing was received for this long. */
  idleTimeoutMs?: number;
  pingIntervalMs?: number;
}

/** Default transport: JSON text frames over a WebSocket with exponential-backoff reconnect. */
export class WebSocketTransport implements InkTransport {
  private ws: WebSocket | null = null;
  private listener: TransportListener | null = null;
  private stopped = true;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastRx = 0;
  private opts: Required<WebSocketTransportOptions>;

  constructor(readonly url: string, opts: WebSocketTransportOptions = {}) {
    this.opts = { minDelayMs: 500, maxDelayMs: 10000, idleTimeoutMs: 45000, pingIntervalMs: 15000, ...opts };
  }

  start(listener: TransportListener): void {
    this.listener = listener;
    this.stopped = false;
    this.attempt = 0;
    env.window?.addEventListener('online', this.retryNow);
    env.document?.addEventListener('visibilitychange', this.retryNow);
    this.open();
  }

  stop(): void {
    this.stopped = true;
    env.window?.removeEventListener('online', this.retryNow);
    env.document?.removeEventListener('visibilitychange', this.retryNow);
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  send(msg: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  /** Simulate a network drop (used by tests and the demo): closes the socket, auto-reconnect follows. */
  drop(): void {
    this.ws?.close();
  }

  private retryNow = () => {
    if (this.stopped || this.ws) return;
    if (env.document?.visibilityState === 'hidden') return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.open();
  };

  private open(): void {
    if (this.stopped) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (err) {
      this.scheduleRetry(String(err));
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.lastRx = Date.now();
      this.pingTimer = setInterval(() => {
        if (Date.now() - this.lastRx > this.opts.idleTimeoutMs) ws.close();
        else this.send({ t: 'ping' });
      }, this.opts.pingIntervalMs);
      this.listener?.onOpen();
    };
    ws.onmessage = (ev) => {
      this.lastRx = Date.now();
      let msg: ServerMessage;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch {
        return;
      }
      this.listener?.onMessage(msg);
    };
    ws.onerror = () => {
      /* onclose follows */
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearTimers();
      this.listener?.onClose(`closed (${ev.code})`);
      this.scheduleRetry(`closed (${ev.code})`);
    };
  }

  private scheduleRetry(_reason: string): void {
    if (this.stopped) return;
    const base = Math.min(this.opts.maxDelayMs, this.opts.minDelayMs * 2 ** this.attempt++);
    const delay = base / 2 + Math.random() * (base / 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, delay);
  }

  private clearTimers(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.retryTimer = this.pingTimer = null;
  }
}
