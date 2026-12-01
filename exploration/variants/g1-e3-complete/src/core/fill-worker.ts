/**
 * Web Worker entry for the fill engine and (SPEC §19) the pixel-eraser cut (bundled as a string
 * into ink-canvas.js and started from a Blob URL, so the component stays a single file). Keeps a
 * mirror of the document, pre-builds fill outlines while idle, and answers fill and erase
 * requests. Requests are answered in order, against the mirror as of the request: the main
 * thread posts every document change before the request that follows it.
 *
 * Messages in:  {t:'reset', objs} | {t:'upsert', objs} | {t:'remove', ids}
 *             | {t:'fill', id, x, y, w, h, target} | {t:'erase', id, pts, r}
 * Messages out: {t:'fill', id, result} | {t:'erase', id, plan} | {t, id, error}
 */
import { FillEngine, type FillTarget } from './fill.js';
import { planErase } from './erase.js';
import type { InkObject } from './types.js';

type In =
  | { t: 'reset'; objs: InkObject[] }
  | { t: 'upsert'; objs: InkObject[] }
  | { t: 'remove'; ids: string[] }
  | { t: 'fill'; id: number; x: number; y: number; w: number; h: number; target?: FillTarget | null }
  | { t: 'erase'; id: number; pts: number[]; r: number; zCut?: number };

const engine = new FillEngine();
/** Every object of the document (the eraser also needs text). */
const doc = new Map<string, InkObject>();
let ordered: InkObject[] | null = null;
const list = () => (ordered ??= [...doc.values()].sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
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
      doc.clear();
      for (const o of m.objs) doc.set(o.id, o);
      ordered = null;
      engine.setAll(m.objs);
      warmSoon();
      break;
    case 'upsert':
      for (const o of m.objs) {
        doc.set(o.id, o);
        engine.upsert(o);
      }
      ordered = null;
      warmSoon();
      break;
    case 'remove':
      for (const id of m.ids) {
        doc.delete(id);
        engine.remove(id);
      }
      ordered = null;
      break;
    case 'fill': {
      let result;
      try {
        result = engine.compute(m.x, m.y, m.w, m.h, m.target ?? null);
      } catch (err) {
        scope.postMessage({ t: 'fill', id: m.id, error: String(err) });
        return;
      }
      scope.postMessage({ t: 'fill', id: m.id, result });
      break;
    }
    case 'erase': {
      let plan;
      try {
        // Only objects that existed at pen-up (z ≤ zCut) are cut; newer ink is kept.
        const l = list();
        plan = planErase(m.zCut === undefined ? l : l.filter((o) => o.z <= m.zCut!), m.pts, m.r);
      } catch (err) {
        scope.postMessage({ t: 'erase', id: m.id, error: String(err) });
        return;
      }
      scope.postMessage({ t: 'erase', id: m.id, plan });
      break;
    }
  }
};
