// Palm rejection policy: "sticky" pen mode. DOM-free so it can be unit tested.
import type { InputMode } from '../shared/model.ts';

export interface PointerLike { pointerId: number; pointerType: string; button: number }
export interface Decision { accept: boolean; reason: string; /** an in-progress touch gesture must be discarded */ cancelActive?: boolean }

export class InputPolicy {
  mode: InputMode = 'auto';
  penDetected = false;
  /** The single pointer currently drawing. */
  active: { id: number; type: string } | null = null;
  private rejected = new Map<number, string>();

  /**
   * Observe any pointer event (including hover). Returns true when this event
   * flipped the session into pen mode. Sticky: never flips back.
   */
  observe(e: PointerLike): boolean {
    if (e.pointerType === 'pen' && !this.penDetected) { this.penDetected = true; return true; }
    return false;
  }

  /** Should an in-progress touch gesture be dropped now (pen mode just engaged)? */
  touchBlocked(): boolean {
    return this.mode === 'pen-only' || (this.mode === 'auto' && this.penDetected);
  }

  down(e: PointerLike): Decision {
    this.observe(e);
    const d = this.decideDown(e);
    if (d.accept) { this.active = { id: e.pointerId, type: e.pointerType }; this.rejected.delete(e.pointerId); }
    else this.rejected.set(e.pointerId, d.reason);
    return d;
  }

  private decideDown(e: PointerLike): Decision {
    if (e.pointerType === 'touch') {
      if (this.mode === 'pen-only') return { accept: false, reason: 'touch ignored: input-mode=pen-only' };
      if (this.mode === 'auto' && this.penDetected) return { accept: false, reason: 'touch ignored: pen mode (pen seen this session)' };
      if (this.active) return { accept: false, reason: 'touch ignored: another pointer is already drawing' };
      return { accept: true, reason: this.mode === 'any' ? 'touch allowed: input-mode=any' : 'touch allowed: no pen seen yet' };
    }
    if (e.pointerType === 'mouse' && e.button !== 0) return { accept: false, reason: 'non-primary mouse button' };
    if (this.active) {
      if (this.active.type === 'touch' && e.pointerType === 'pen') return { accept: true, reason: 'pen takes over; touch gesture discarded', cancelActive: true };
      return { accept: false, reason: 'another pointer is already drawing' };
    }
    // Pens: any `buttons` value (S Pen side button held) still draws.
    return { accept: true, reason: `${e.pointerType} accepted` };
  }

  /** For move/up/cancel: is this the drawing pointer? */
  isActive(e: PointerLike): Decision {
    if (this.active?.id === e.pointerId) return { accept: true, reason: 'active pointer' };
    const r = this.rejected.get(e.pointerId);
    if (r) return { accept: false, reason: r };
    return { accept: false, reason: e.pointerType === 'touch' ? 'not drawing' : 'hover / not pressed' };
  }

  end(e: PointerLike): void {
    if (this.active?.id === e.pointerId) this.active = null;
    this.rejected.delete(e.pointerId);
  }

  reset(): void { this.active = null; this.rejected.clear(); }
}
