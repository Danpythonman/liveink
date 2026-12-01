// Heuristic palm rejection (variant D). Pure logic, DOM-free, unit-tested.
//
// Rules, in evaluation order for a touch pointerdown in `auto` mode:
//   1. pen currently down                         -> reject
//   2. pen seen within `hoverBlockMs` (hover/move) -> reject ("pen near")
//   3. pen mode (a pen was ever seen)              -> reject  [the spec's required rule]
//   4. non-primary / additional simultaneous touch -> reject; may cancel a just-started stroke
//   5. contact geometry larger than threshold     -> reject
// While a touch stroke is in progress, a contact that grows past the size threshold
// cancels the stroke. Mouse and pen are always accepted (pen with any buttons).
import type { InputMode } from './types.js';

export interface PalmConfig {
  /** Reject touches whose reported width/height exceeds `maxContactSize` (CSS px). */
  sizeFilter: boolean;
  maxContactSize: number;
  /** width/height at or below this are treated as "not reported" (many browsers report 0 or 1). */
  minReportedSize: number;
  /** Cancel a just-started touch stroke when a second contact arrives within this window (ms). 0 = off. */
  secondContactWindowMs: number;
  /** Block touches while the pen was seen (hovering/drawing) within this many ms. 0 = off. */
  hoverBlockMs: number;
  /** Spec rule: once any pen event has been seen, touch is ignored. Disable only for experiments. */
  stickyPenMode: boolean;
}

export const DEFAULT_PALM_CONFIG: PalmConfig = {
  sizeFilter: true,
  maxContactSize: 40,
  minReportedSize: 1,
  secondContactWindowMs: 250,
  hoverBlockMs: 500,
  stickyPenMode: true,
};

/** The subset of PointerEvent fields the filter looks at. */
export interface PointerInfo {
  pointerId: number;
  pointerType: string;
  button: number;
  buttons: number;
  isPrimary: boolean;
  width: number;
  height: number;
  timeStamp: number;
}

export interface Decision {
  accept: boolean;
  reason: string;
  /** If set, the currently active stroke should be cancelled, for this reason. */
  cancelActive?: string;
  /** True when this event flipped the filter into pen mode. */
  penDetectedNow?: boolean;
}

export class PalmFilter {
  config: PalmConfig = { ...DEFAULT_PALM_CONFIG };
  mode: InputMode = 'auto';
  readonly = false;
  penDetected = false;
  private lastPenTime = -Infinity;
  private penDown = new Set<number>();
  private touches = new Map<number, { start: number }>();
  private drawingTouch: { id: number; start: number } | null = null;

  resetPenDetection(): void {
    this.penDetected = false;
    this.lastPenTime = -Infinity;
  }

  private seePen(e: PointerInfo): boolean {
    this.lastPenTime = e.timeStamp;
    if (this.penDetected) return false;
    this.penDetected = true;
    return true;
  }

  private sizeInfo(e: PointerInfo): { reported: boolean; large: boolean; text: string } {
    const s = Math.max(e.width || 0, e.height || 0);
    const reported = s > this.config.minReportedSize;
    const text = `${round1(e.width)}x${round1(e.height)}`;
    return { reported, large: reported && s > this.config.maxContactSize, text };
  }

  down(e: PointerInfo): Decision {
    if (e.pointerType === 'pen') {
      const penDetectedNow = this.seePen(e);
      this.penDown.add(e.pointerId);
      if (this.readonly) return { accept: false, reason: 'readonly', penDetectedNow };
      const d: Decision = { accept: true, reason: 'pen', penDetectedNow };
      if (this.drawingTouch) {
        d.cancelActive = 'pen arrived during touch stroke';
        this.drawingTouch = null;
      }
      return d;
    }
    if (e.pointerType !== 'touch') {
      // mouse (or unknown types, treated like mouse)
      if (this.readonly) return { accept: false, reason: 'readonly' };
      if (e.button !== 0) return { accept: false, reason: `mouse button ${e.button} ignored` };
      return { accept: true, reason: e.pointerType || 'mouse' };
    }

    // ---- touch ----
    const now = e.timeStamp;
    if (e.isPrimary) this.touches.clear(); // primary => no other touches are down; drop stale entries
    const othersDown = this.touches.size;
    this.touches.set(e.pointerId, { start: now });
    if (this.readonly) return { accept: false, reason: 'readonly' };
    if (this.mode === 'pen-only') return { accept: false, reason: 'input-mode=pen-only' };

    const size = this.sizeInfo(e);
    const heuristics = this.mode === 'auto';

    if (heuristics) {
      if (this.penDown.size) return { accept: false, reason: 'pen is down' };
      const since = now - this.lastPenTime;
      if (this.config.hoverBlockMs > 0 && since < this.config.hoverBlockMs)
        return { accept: false, reason: `pen near (seen ${Math.round(since)}ms ago)` };
      if (this.config.stickyPenMode && this.penDetected) return { accept: false, reason: 'pen mode: touch ignored' };
    }

    // Spec: only one finger draws; additional contacts are ignored (all modes).
    if (!e.isPrimary || othersDown > 0 || this.drawingTouch) {
      const d: Decision = { accept: false, reason: `additional touch (${othersDown + 1} contacts${size.reported ? ', ' + size.text : ''})` };
      const active = this.drawingTouch;
      const win = this.config.secondContactWindowMs;
      if (heuristics && active && win > 0 && now - active.start < win && (size.large || !size.reported)) {
        d.cancelActive = `second ${size.large ? 'large ' : ''}contact ${Math.round(now - active.start)}ms after stroke start`;
        this.drawingTouch = null;
      }
      return d;
    }

    if (heuristics && this.config.sizeFilter) {
      if (size.large) return { accept: false, reason: `contact too large (${size.text} > ${this.config.maxContactSize})` };
    }
    this.drawingTouch = { id: e.pointerId, start: now };
    const how = !heuristics ? 'touch (input-mode=any)' : size.reported ? `touch (${size.text})` : 'touch (size not reported)';
    return { accept: true, reason: how };
  }

  /** pointermove for the pointer that is currently drawing. */
  move(e: PointerInfo): Decision {
    if (e.pointerType === 'pen') {
      this.lastPenTime = e.timeStamp;
      return { accept: true, reason: 'pen' };
    }
    if (e.pointerType === 'touch' && this.mode === 'auto' && this.config.sizeFilter) {
      const size = this.sizeInfo(e);
      if (size.large && this.drawingTouch?.id === e.pointerId) {
        this.drawingTouch = null;
        return { accept: false, reason: `contact grew to ${size.text}`, cancelActive: `contact grew to ${size.text}` };
      }
    }
    return { accept: true, reason: e.pointerType };
  }

  /** Pen pointermove while not drawing (hover / proximity, buttons usually 0). */
  hover(e: PointerInfo): Decision {
    const penDetectedNow = this.seePen(e);
    return { accept: false, reason: 'pen hover', penDetectedNow };
  }

  /** pointerup / pointercancel (idempotent). */
  up(e: PointerInfo): void {
    if (e.pointerType === 'pen') {
      this.penDown.delete(e.pointerId);
      this.lastPenTime = e.timeStamp;
    }
    this.touches.delete(e.pointerId);
    if (this.drawingTouch?.id === e.pointerId) this.drawingTouch = null;
  }
}

function round1(v: number): number {
  return Math.round((v || 0) * 10) / 10;
}
