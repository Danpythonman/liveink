/**
 * Transport abstraction: a reconnecting, ordered, binary message pipe.
 * The sync provider speaks the framing from protocol.ts over it, so a host
 * site can plug in any backend (its own WebSocket server, a relay, WebRTC, ...).
 */

export interface InkTransportHandlers {
  /** Called every time a (re)connection is established. */
  onOpen(): void;
  onMessage(data: Uint8Array): void;
  /** Called when the connection drops. `willReconnect` tells whether the transport retries. */
  onClose(info: { reason: string; willReconnect: boolean; retryInMs?: number }): void;
}

export interface InkTransport {
  /** Begin connecting; keep reconnecting until stop(). */
  start(handlers: InkTransportHandlers): void;
  /** Send one frame. Returns false if not currently open (frame dropped). */
  send(data: Uint8Array): boolean;
  /** Close permanently. */
  stop(): void;
  readonly isOpen: boolean;
  /** Optional: drop the current connection and reconnect immediately. */
  reconnectNow?(): void;
}

export interface WebSocketTransportOptions {
  minDelayMs?: number;
  maxDelayMs?: number;
  factor?: number;
  /**
   * WebSocket implementation (default: the global one in browsers and Node ≥ 22). On Node 20,
   * pass the `ws` package: `new WebSocketTransport(url, { WebSocket })` after `import WebSocket from 'ws'`.
   */
  WebSocket?: new (url: string) => WebSocket;
}

/** Default transport: browser (or Node ≥ 22 global) WebSocket with exponential backoff + jitter. */
export class WebSocketTransport implements InkTransport {
  readonly url: string;
  private ws: WebSocket | null = null;
  private handlers: InkTransportHandlers | null = null;
  private stopped = true;
  private paused = false;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private opts: Required<Omit<WebSocketTransportOptions, 'WebSocket'>>;
  private Impl: (new (url: string) => WebSocket) | undefined;
  private cleanupGlobal: (() => void) | null = null;

  constructor(url: string, opts: WebSocketTransportOptions = {}) {
    this.url = url;
    const { WebSocket: impl, ...rest } = opts;
    this.opts = { minDelayMs: 400, maxDelayMs: 10_000, factor: 1.8, ...rest };
    this.Impl = impl ?? (typeof WebSocket !== 'undefined' ? WebSocket : undefined);
    if (!this.Impl) throw new Error('WebSocketTransport: no WebSocket implementation available (Node < 22?). Pass one: new WebSocketTransport(url, { WebSocket }) with `import WebSocket from "ws"`.');
  }

  get isOpen(): boolean {
    return !!this.ws && this.ws.readyState === 1;
  }

  start(handlers: InkTransportHandlers): void {
    this.handlers = handlers;
    this.stopped = false;
    this.attempt = 0;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const wake = () => {
        if (!this.isOpen && !this.paused && !this.stopped) this.reconnectNow();
      };
      const vis = () => {
        if (document.visibilityState === 'visible') wake();
      };
      window.addEventListener('online', wake);
      document.addEventListener('visibilitychange', vis);
      this.cleanupGlobal = () => {
        window.removeEventListener('online', wake);
        document.removeEventListener('visibilitychange', vis);
      };
    }
    this.connect();
  }

  send(data: Uint8Array): boolean {
    if (!this.isOpen) return false;
    this.ws!.send(data as Uint8Array<ArrayBuffer>);
    return true;
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
    this.cleanupGlobal?.();
    this.cleanupGlobal = null;
    this.dropSocket('stopped', false);
  }

  /** Simulate going offline (closes socket, no reconnect) — used by the demo and tests. */
  pause(): void {
    this.paused = true;
    this.clearTimer();
    this.dropSocket('paused', false);
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.attempt = 0;
    if (!this.stopped) this.connect();
  }

  get isPaused(): boolean {
    return this.paused;
  }

  reconnectNow(): void {
    if (this.stopped || this.paused) return;
    this.clearTimer();
    this.attempt = 0;
    if (this.ws) this.dropSocket('reconnect', true);
    this.connect();
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private dropSocket(reason: string, willReconnect: boolean) {
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    ws.onopen = ws.onclose = ws.onmessage = ws.onerror = null;
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    this.handlers?.onClose({ reason, willReconnect });
  }

  private connect() {
    if (this.stopped || this.paused || this.ws) return;
    let ws: WebSocket;
    try {
      ws = new this.Impl!(this.url);
    } catch (e) {
      this.scheduleReconnect(String(e));
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.handlers?.onOpen();
    };
    ws.onmessage = (ev: MessageEvent) => {
      const d = ev.data;
      if (d instanceof ArrayBuffer) this.handlers?.onMessage(new Uint8Array(d));
    };
    ws.onclose = (ev: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.scheduleReconnect(ev.reason || `closed (${ev.code})`);
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private scheduleReconnect(reason: string) {
    if (this.stopped || this.paused) {
      this.handlers?.onClose({ reason, willReconnect: false });
      return;
    }
    const base = Math.min(this.opts.maxDelayMs, this.opts.minDelayMs * Math.pow(this.opts.factor, this.attempt++));
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    this.handlers?.onClose({ reason, willReconnect: true, retryInMs: delay });
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }
}
