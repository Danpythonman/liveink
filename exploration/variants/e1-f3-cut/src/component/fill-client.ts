/**
 * Runs the fill engine in a Web Worker (started from a Blob URL of the bundled worker source) so
 * a slow fill never blocks pen input. Falls back to running on the main thread when workers are
 * unavailable or fail (e.g. a CSP that forbids blob: workers).
 */
import WORKER_SOURCE from 'virtual:fill-worker';
import { FillEngine, type FillResult } from '../core/fill.js';
import type { InkObject } from '../core/types.js';

const isBoundary = (o: InkObject) => o.type !== 'text' && o.type !== 'fill';

export class FillClient {
  private worker: Worker | null = null;
  private engine: FillEngine | null = null;
  private url: string | null = null;
  private seq = 0;
  private pending = new Map<number, { resolve: (r: FillResult) => void; reject: (e: Error) => void; args: [number, number, number, number] }>();

  constructor(private snapshot: () => readonly InkObject[]) {
    try {
      this.url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));
      this.worker = new Worker(this.url);
      this.worker.onmessage = (e: MessageEvent<{ t: string; id: number; result?: FillResult; error?: string }>) => {
        const p = this.pending.get(e.data.id);
        if (!p) return;
        this.pending.delete(e.data.id);
        if (e.data.result) p.resolve(e.data.result);
        else p.reject(new Error(e.data.error || 'fill failed'));
      };
      this.worker.onerror = (e) => {
        e.preventDefault?.();
        this.fallback();
      };
    } catch {
      this.fallback();
    }
  }

  get usingWorker(): boolean {
    return !!this.worker;
  }

  private fallback() {
    if (this.engine) return;
    this.worker?.terminate();
    this.worker = null;
    this.engine = new FillEngine();
    this.engine.setAll(this.snapshot());
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) {
      try {
        p.resolve(this.engine.compute(...p.args));
      } catch (err) {
        p.reject(err as Error);
      }
    }
  }

  reset(list: readonly InkObject[]) {
    const objs = list.filter(isBoundary);
    if (this.worker) this.worker.postMessage({ t: 'reset', objs });
    else this.engine?.setAll(objs);
  }

  /** Mirror a document change (ids from the model's ChangeInfo). */
  apply(changed: Iterable<string>, removed: Iterable<string>, get: (id: string) => InkObject | undefined) {
    const objs: InkObject[] = [];
    const gone: string[] = [...removed];
    for (const id of changed) {
      const o = get(id);
      if (o && isBoundary(o)) objs.push(o);
      else gone.push(id);
    }
    if (this.worker) {
      if (gone.length) this.worker.postMessage({ t: 'remove', ids: gone });
      if (objs.length) this.worker.postMessage({ t: 'upsert', objs });
    } else if (this.engine) {
      for (const id of gone) this.engine.remove(id);
      for (const o of objs) this.engine.upsert(o);
    }
  }

  compute(x: number, y: number, w: number, h: number): Promise<FillResult> {
    if (!this.worker) {
      try {
        return Promise.resolve(this.engine!.compute(x, y, w, h));
      } catch (err) {
        return Promise.reject(err);
      }
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, args: [x, y, w, h] });
      this.worker!.postMessage({ t: 'fill', id, x, y, w, h });
    });
  }

  destroy() {
    this.worker?.terminate();
    this.worker = null;
    if (this.url) URL.revokeObjectURL(this.url);
    for (const p of this.pending.values()) p.reject(new Error('destroyed'));
    this.pending.clear();
  }
}
