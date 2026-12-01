/**
 * Web Worker entry for the paint bucket: runs FillEngine.compute() off the main thread so a
 * large trace never blocks pen input. Bundled to dist/public/ink-fill-worker.js.
 *
 * Messages in:  { t: 'ink', objs: InkObject[] }   (sent only when the boundary ink changed)
 *               { t: 'fill-opts', opts: FillOptions }    (non-default resolution/tolerances)
 *               { t: 'fill', req: number, pageW, pageH, x, y }
 * Messages out: { t: 'fill', req, region: FillRegion | null } | { t: 'error', req, message }
 */
import { FillEngine, type FillOptions } from './fill.js';
import type { InkObject } from './types.js';

let engine = new FillEngine();
let objs: InkObject[] = [];
const scope = self as unknown as { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown): void };

scope.onmessage = (e: MessageEvent) => {
  const m = e.data as { t: string; req?: number; objs?: InkObject[]; pageW?: number; pageH?: number; x?: number; y?: number; opts?: FillOptions };
  if (m.t === 'ink' && Array.isArray(m.objs)) {
    objs = m.objs; // new identities ⇒ the engine re-rasterizes on the next fill
    return;
  }
  if (m.t === 'fill-opts' && m.opts) {
    engine = new FillEngine(m.opts);
    return;
  }
  if (m.t === 'fill') {
    try {
      const region = engine.compute(objs, m.pageW!, m.pageH!, m.x!, m.y!);
      scope.postMessage({ t: 'fill', req: m.req, region });
    } catch (err) {
      scope.postMessage({ t: 'error', req: m.req, message: String((err as Error)?.message ?? err) });
    }
  }
};
