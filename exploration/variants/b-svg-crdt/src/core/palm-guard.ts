/**
 * PalmGuard — variant B's "time window" palm rejection. DOM-free (testable).
 *
 * Rules (input-mode "auto"):
 *  1. Until a pen has been seen, a single finger draws.
 *  2. Every pen event (hover with buttons=0, pointerover/enter, down, move) refreshes a
 *     "pen activity window": touch is blocked while the pen is down or hovering and for
 *     `graceMs` after the pen was last seen.
 *  3. Once a pen has been seen, pen mode persists: touch is ignored entirely.
 *  4. Retroactive guard: a touch stroke is *provisional* for its first `retroMs`
 *     (rendered locally, not yet written to the shared document). If the first pen
 *     event arrives inside that window, the touch was almost certainly the palm landing
 *     just before the pen tip and is silently discarded.
 *
 * "any": touch always draws.  "pen-only": touch never draws.  Mouse/pen always draw.
 */
import type { InputMode } from './types.ts';

export interface PointerLike {
  type: string;
  pointerType: string;
  pointerId: number;
  buttons: number;
  button?: number;
  isPrimary?: boolean;
}

export interface Verdict {
  accept: boolean;
  reason: string;
}

export interface PalmGuardOptions {
  /** Touch stays blocked this long after the last pen event (ms). */
  graceMs?: number;
  /** A touch stroke is provisional (cancellable) for this long (ms). */
  retroMs?: number;
}

export class PalmGuard {
  mode: InputMode = 'auto';
  penDetected = false;
  penDown = false;
  penHovering = false;
  lastPenAt = -Infinity;
  readonly graceMs: number;
  readonly retroMs: number;

  constructor(opts: PalmGuardOptions = {}) {
    this.graceMs = opts.graceMs ?? 600;
    this.retroMs = opts.retroMs ?? 300;
  }

  /**
   * Feed EVERY pointer event (including hover/over/leave) here first.
   * Returns true when this event is the first pen event ever seen (pen mode starts).
   */
  observe(e: PointerLike, now: number): boolean {
    if (e.pointerType !== 'pen') return false;
    const first = !this.penDetected;
    this.penDetected = true;
    this.lastPenAt = now;
    switch (e.type) {
      case 'pointerdown':
        this.penDown = true;
        this.penHovering = false;
        break;
      case 'pointerup':
      case 'pointercancel':
        this.penDown = false;
        // After lifting, the pen is typically still hovering (S Pen, Pencil on M2+ iPads).
        this.penHovering = true;
        break;
      case 'pointerleave':
        // (pointerout is ignored: it also fires when moving between child elements.)
        this.penHovering = false;
        if (e.buttons === 0) this.penDown = false;
        break;
      case 'pointerover':
      case 'pointerenter':
      case 'pointermove':
      case 'pointerrawupdate':
        if (e.buttons === 0) {
          this.penHovering = true;
          this.penDown = false;
        } else this.penDown = true;
        break;
    }
    return first;
  }

  /** Pen currently down/hovering, or within the grace period after it was last seen. */
  windowActive(now: number): boolean {
    return this.penDown || this.penHovering || now - this.lastPenAt < this.graceMs;
  }

  /** Should a pointerdown start a gesture? (Single-pointer rules are applied by the caller.) */
  classifyDown(e: PointerLike, now: number): Verdict {
    if (e.pointerType === 'mouse') {
      return e.button === 0 || e.button === undefined
        ? { accept: true, reason: 'mouse' }
        : { accept: false, reason: `mouse button ${e.button} (only primary draws)` };
    }
    if (e.pointerType === 'pen') {
      // Any button combination draws (S Pen side button held, barrel buttons…).
      return { accept: true, reason: e.buttons > 1 ? `pen (buttons=${e.buttons})` : 'pen' };
    }
    // touch (or unknown pointer types, treated like touch)
    if (this.mode === 'any') return { accept: true, reason: 'touch (input-mode any)' };
    if (this.mode === 'pen-only') return { accept: false, reason: 'touch rejected: input-mode pen-only' };
    if (this.penDown) return { accept: false, reason: 'touch rejected: pen is down' };
    if (this.penHovering) return { accept: false, reason: 'touch rejected: pen hovering' };
    if (now - this.lastPenAt < this.graceMs)
      return { accept: false, reason: `touch rejected: ${Math.round(now - this.lastPenAt)}ms after pen (grace ${this.graceMs}ms)` };
    if (this.penDetected) return { accept: false, reason: 'touch rejected: pen mode (pen detected earlier)' };
    return { accept: true, reason: 'touch (no pen seen yet)' };
  }

  /** How long a new touch stroke must stay provisional (0 = commit immediately). */
  provisionalMs(pointerType: string): number {
    if (pointerType === 'pen' || pointerType === 'mouse') return 0;
    return this.mode === 'auto' && !this.penDetected ? this.retroMs : 0;
  }

  /** Forget the pen (e.g. user put the stylus away and wants to draw with fingers). */
  reset() {
    this.penDetected = false;
    this.penDown = false;
    this.penHovering = false;
    this.lastPenAt = -Infinity;
  }
}
