/**
 * Runs fills in a Web Worker when possible (falls back to the main thread). The worker holds a
 * copy of the boundary ink; each request carries only the objects that changed since the last
 * one (identity diff: InkModel returns the same object instance until it changes).
 */
import { FillEngine, isBoundaryInk, type FillResult } from '../core/fill.js';
import type { InkObject } from '../core/types.js';

export interface FillWorkerRequest {
  type: 'fill';
  id: number;
  width: number;
  height: number;
  reset: boolean;
  upsert: InkObject[];
  remove: string[];
  x: number;
  y: number;
  gap: number;
}
export type FillWorkerResponse =
  | { type: 'result'; id: number; result: FillResult; rasterMs: number }
  | { type: 'error'; id: number; message: string };

export interface FillRun {
  result: FillResult;
  /** Raster (re)build time inside this request, ms (0 when the cache was current). */
  rasterMs: number;
  /** Wall time of the request including transfer, ms. */
  wallMs: number;
  inWorker: boolean;
}

export class FillRunner {
  private worker: Worker | null = null;
  private workerFailed = false;
  private sent = new Map<string, InkObject>();
  private needReset = true;
  private seq = 0;
  private pending = new Map<number, { resolve: (r: FillRun) => void; reject: (e: Error) => void; t0: number }>();
  private engine: FillEngine | null = null;

  constructor(private workerUrl: () => string | URL | null) {}

  get usingWorker(): boolean {
    return !!this.worker && !this.workerFailed;
  }

  private ensureWorker(): Worker | null {
    if (this.workerFailed || typeof Worker === 'undefined') return null;
    if (this.worker) return this.worker;
    const url = this.workerUrl();
    if (!url) return null;
    try {
      const w = new Worker(url);
      w.onmessage = (e: MessageEvent) => {
        const m = e.data as FillWorkerResponse;
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        if (m.type === 'result') p.resolve({ result: m.result, rasterMs: m.rasterMs, wallMs: performance.now() - p.t0, inWorker: true });
        else p.reject(new Error(m.message));
      };
      w.onerror = (ev) => {
        ev.preventDefault?.();
        this.failWorker();
      };
      this.worker = w;
      this.needReset = true;
      return w;
    } catch {
      this.workerFailed = true;
      return null;
    }
  }

  /** The worker could not load (e.g. missing file, CSP): retry pending requests on the main thread. */
  private failWorker() {
    this.workerFailed = true;
    this.worker?.terminate();
    this.worker = null;
    const pend = [...this.pending.values()];
    this.pending.clear();
    for (const p of pend) p.reject(new Error('worker-failed'));
  }

  run(list: readonly InkObject[], width: number, height: number, x: number, y: number, gap: number): Promise<FillRun> {
    const w = this.ensureWorker();
    if (!w) return Promise.resolve(this.runSync(list, width, height, x, y, gap));
    const ink = list.filter(isBoundaryInk);
    const upsert: InkObject[] = [];
    const remove: string[] = [];
    const reset = this.needReset;
    if (reset) this.sent.clear();
    const ids = new Set<string>();
    for (const o of ink) {
      ids.add(o.id);
      if (this.sent.get(o.id) !== o) {
        upsert.push(o);
        this.sent.set(o.id, o);
      }
    }
    for (const id of this.sent.keys()) if (!ids.has(id)) remove.push(id);
    for (const id of remove) this.sent.delete(id);
    this.needReset = false;
    const id = ++this.seq;
    const req: FillWorkerRequest = { type: 'fill', id, width, height, reset, upsert, remove, x, y, gap };
    return new Promise<FillRun>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, t0: performance.now() });
      w.postMessage(req);
    }).catch((err: Error) => {
      if (err.message === 'worker-failed') return this.runSync(list, width, height, x, y, gap);
      throw err;
    });
  }

  private runSync(list: readonly InkObject[], width: number, height: number, x: number, y: number, gap: number): FillRun {
    const t0 = performance.now();
    if (!this.engine || this.engine.width !== width || this.engine.height !== height) this.engine = new FillEngine(width, height);
    const before = this.engine.lastRasterMs;
    this.engine.setObjects(list);
    const rasterMs = this.engine.lastRasterMs !== before ? this.engine.lastRasterMs : 0;
    const result = this.engine.fill(x, y, gap);
    return { result, rasterMs, wallMs: performance.now() - t0, inWorker: false };
  }

  /** Drop cached state (e.g. after switching rooms). */
  reset() {
    this.needReset = true;
    this.sent.clear();
    this.engine = null;
  }

  destroy() {
    this.worker?.terminate();
    this.worker = null;
    this.pending.clear();
  }
}
