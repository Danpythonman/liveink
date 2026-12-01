/**
 * Web Worker entry for the fill engine (bundled as a string into ink-canvas.js and started from
 * a Blob URL, so the component stays a single file). Keeps a mirror of the boundary objects,
 * pre-builds their outlines while idle, and answers fill requests.
 *
 * Messages in:  {t:'reset', objs} | {t:'upsert', objs} | {t:'remove', ids} | {t:'fill', id, x, y, w, h}
 * Messages out: {t:'fill', id, result}
 */
import { FillEngine } from './fill.js';
import type { InkObject } from './types.js';

type In =
  | { t: 'reset'; objs: InkObject[] }
  | { t: 'upsert'; objs: InkObject[] }
  | { t: 'remove'; ids: string[] }
  | { t: 'fill'; id: number; x: number; y: number; w: number; h: number };

const engine = new FillEngine();
const scope = self as unknown as { onmessage: ((e: MessageEvent<In>) => void) | null; postMessage(m: unknown): void };
let warming: ReturnType<typeof setTimeout> | null = null;

function warmSoon() {
  if (warming) return;
  warming = setTimeout(function step() {
    warming = null;
    if (!engine.warm(10)) warming = setTimeout(step, 0);
  }, 30);
}

scope.onmessage = (e) => {
  const m = e.data;
  switch (m.t) {
    case 'reset':
      engine.setAll(m.objs);
      warmSoon();
      break;
    case 'upsert':
      for (const o of m.objs) engine.upsert(o);
      warmSoon();
      break;
    case 'remove':
      for (const id of m.ids) engine.remove(id);
      break;
    case 'fill': {
      let result;
      try {
        result = engine.compute(m.x, m.y, m.w, m.h);
      } catch (err) {
        scope.postMessage({ t: 'fill', id: m.id, error: String(err) });
        return;
      }
      scope.postMessage({ t: 'fill', id: m.id, result });
      break;
    }
  }
};
