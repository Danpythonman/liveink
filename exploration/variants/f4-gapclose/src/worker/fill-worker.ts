/**
 * Web Worker entry (bundled to dist/public/ink-fill-worker.js): runs the FillEngine off the
 * main thread so a slow fill never blocks pen input. It keeps a mirror of the boundary ink that
 * the main thread updates by diff (upsert / remove), so the raster cache stays incremental.
 */
import { FillEngine } from '../core/fill.js';
import type { InkObject } from '../core/types.js';
import type { FillWorkerRequest, FillWorkerResponse } from '../component/fill-runner.js';

let engine: FillEngine | null = null;
const mirror = new Map<string, InkObject>();

const ctx = self as unknown as { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown): void };
ctx.onmessage = (e: MessageEvent) => {
  const m = e.data as FillWorkerRequest;
  if (!m || m.type !== 'fill') return;
  try {
    if (!engine || engine.width !== m.width || engine.height !== m.height) engine = new FillEngine(m.width, m.height);
    if (m.reset) mirror.clear();
    for (const id of m.remove) mirror.delete(id);
    for (const o of m.upsert) mirror.set(o.id, o);
    engine.setObjects([...mirror.values()]);
    const result = engine.fill(m.x, m.y, m.gap);
    const res: FillWorkerResponse = { type: 'result', id: m.id, result, rasterMs: engine.lastRasterMs };
    ctx.postMessage(res);
  } catch (err) {
    ctx.postMessage({ type: 'error', id: m.id, message: String((err as Error)?.message ?? err) } satisfies FillWorkerResponse);
  }
};
