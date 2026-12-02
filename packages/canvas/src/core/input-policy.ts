/**
 * Sticky palm-rejection policy (DOM-free so it can be unit-tested).
 *
 *  - input-mode "auto": fingers draw until the first pen event of any kind (hover, down, move)
 *    is seen; from then on (sticky for this page session) touch is ignored entirely.
 *  - "any": touch always draws.  "pen-only": touch never draws (mouse still works).
 *  - Only one pointer draws at a time. A pen arriving while a finger is drawing cancels the
 *    finger stroke (it was almost certainly the palm landing first) and takes over.
 *  - Pens draw regardless of `buttons` (S Pen side button held, eraser end ...).
 *  - Mouse: primary button only.
 */
import type { InputMode } from './types.js';

export interface PointerLike {
  pointerId: number;
  pointerType: string;
  button: number;
  buttons: number;
  isPrimary: boolean;
}

export interface Decision {
  accept: boolean;
  reason: string;
  /** The currently active (touch) gesture must be cancelled before starting this one. */
  cancelActive?: boolean;
}

export class InputPolicy {
  mode: InputMode = 'auto';
  penDetected = false;
  active: { id: number; type: string } | null = null;

  constructor(private onPenDetected?: () => void) {}

  /** Feed EVERY pointer event (incl. hover). Returns true when pen mode was just entered. */
  observe(e: Pick<PointerLike, 'pointerType'>): boolean {
    if (e.pointerType === 'pen' && !this.penDetected) {
      this.penDetected = true;
      this.onPenDetected?.();
      return true;
    }
    return false;
  }

  /** Should touch currently be ignored? */
  touchBlocked(): string | null {
    if (this.mode === 'pen-only') return 'touch ignored (input-mode=pen-only)';
    if (this.mode === 'auto' && this.penDetected) return 'touch ignored (pen mode active)';
    return null;
  }

  decideDown(e: PointerLike): Decision {
    const type = e.pointerType || 'mouse';
    if (type === 'touch') {
      const blocked = this.touchBlocked();
      if (blocked) return { accept: false, reason: blocked };
      if (this.active) return { accept: false, reason: `another pointer is drawing (${this.active.type})` };
      if (!e.isPrimary) return { accept: false, reason: 'secondary touch (multi-touch ignored)' };
      return { accept: true, reason: 'touch' };
    }
    if (type === 'pen') {
      if (this.active && this.active.type === 'touch') return { accept: true, reason: 'pen (cancels palm/touch stroke)', cancelActive: true };
      if (this.active) return { accept: false, reason: `another pointer is drawing (${this.active.type})` };
      return { accept: true, reason: e.buttons > 1 ? `pen (buttons=${e.buttons})` : 'pen' };
    }
    // mouse or unknown
    if (e.button !== 0) return { accept: false, reason: `mouse button ${e.button} ignored` };
    if (this.active) return { accept: false, reason: `another pointer is drawing (${this.active.type})` };
    return { accept: true, reason: type };
  }

  begin(e: PointerLike) {
    this.active = { id: e.pointerId, type: e.pointerType || 'mouse' };
  }

  isActive(pointerId: number): boolean {
    return !!this.active && this.active.id === pointerId;
  }

  end() {
    this.active = null;
  }

  reset() {
    this.penDetected = false;
    this.active = null;
  }
}
