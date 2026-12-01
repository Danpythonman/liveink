/**
 * Runs the fill engine and (SPEC §19) the pixel-eraser cut in a Web Worker (started from a Blob
 * URL of the bundled worker source), so neither a slow fill nor a big erase blocks pen input.
 * Falls back to running on the main thread when workers are unavailable or fail (e.g. a CSP that
 * forbids blob: workers).
 */
import WORKER_SOURCE from 'virtual:fill-worker';
import { FillEngine, type FillResult, type FillTarget } from '../core/fill.js';
import { planErase, type ErasePlan } from '../core/erase.js';
import type { InkObject } from '../core/types.js';

type Job =
  | { kind: 'fill'; resolve: (r: FillResult) => void; reject: (e: Error) => void; args: [number, number, number, number, FillTarget | null] }
  | { kind: 'erase'; resolve: (r: ErasePlan) => void; reject: (e: Error) => void; args: [number[], number, number | undefined] };

export class FillClient {
  private worker: Worker | null = null;
  private engine: FillEngine | null = null;
  private url: string | null = null;
  private seq = 0;
  private pending = new Map<number, Job>();

  constructor(private snapshot: () => readonly InkObject[]) {
    try {
      this.url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));
      this.worker = new Worker(this.url);
      this.worker.onmessage = (e: MessageEvent<{ t: string; id: number; result?: FillResult; plan?: ErasePlan; error?: string }>) => {
        const p = this.pending.get(e.data.id);
        if (!p) return;
        this.pending.delete(e.data.id);
        if (e.data.error !== undefined) p.reject(new Error(e.data.error || 'worker job failed'));
        else if (p.kind === 'fill') p.resolve(e.data.result!);
        else p.resolve(e.data.plan!);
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

  private run(p: Job) {
    try {
      if (p.kind === 'fill') p.resolve(this.engine!.compute(...p.args));
      else {
        const [pts, r, zCut] = p.args;
        const l = this.snapshot();
        p.resolve(planErase(zCut === undefined ? l : l.filter((o) => o.z <= zCut), pts, r));
      }
    } catch (err) {
      p.reject(err as Error);
    }
  }

  private fallback() {
    if (this.engine) return;
    this.worker?.terminate();
    this.worker = null;
    this.engine = new FillEngine();
    this.engine.setAll(this.snapshot());
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) this.run(p);
  }

  /** Mirror the whole document (fill walls need fills; the eraser also needs text). */
  reset(list: readonly InkObject[]) {
    const objs = [...list];
    if (this.worker) this.worker.postMessage({ t: 'reset', objs });
    else this.engine?.setAll(objs);
  }

  /** Mirror a document change (ids from the model's ChangeInfo). */
  apply(changed: Iterable<string>, removed: Iterable<string>, get: (id: string) => InkObject | undefined) {
    const objs: InkObject[] = [];
    const gone: string[] = [...removed];
    for (const id of changed) {
      const o = get(id);
      if (o) objs.push(o);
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

  private submit<T>(kind: Job['kind'], args: Job['args'], msg: Record<string, unknown>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const job = { kind, resolve, reject, args } as Job;
      if (!this.worker) {
        this.run(job);
        return;
      }
      const id = ++this.seq;
      this.pending.set(id, job);
      this.worker.postMessage({ ...msg, id });
    });
  }

  compute(x: number, y: number, w: number, h: number, target: FillTarget | null = null): Promise<FillResult> {
    return this.submit('fill', [x, y, w, h, target], { t: 'fill', x, y, w, h, target });
  }

  /**
   * SPEC §19: plan a pixel erase off the main thread, against the document as of this call.
   * Only objects with z ≤ `zCut` (those that existed at pen-up) are cut.
   */
  erase(pts: number[], r: number, zCut?: number): Promise<ErasePlan> {
    return this.submit('erase', [pts, r, zCut], { t: 'erase', pts, r, zCut });
  }

  destroy() {
    this.worker?.terminate();
    this.worker = null;
    if (this.url) URL.revokeObjectURL(this.url);
    for (const p of this.pending.values()) p.reject(new Error('destroyed'));
    this.pending.clear();
  }
}
