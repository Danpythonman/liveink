/** Built-in toolbar (rendered inside the component's shadow root). */
import type { Tool } from '../core/types.ts';
import { ICONS } from './icons.ts';

export interface ToolbarState {
  tool: Tool;
  color: string;
  strokeWidth: number;
  canUndo: boolean;
  canRedo: boolean;
  selectionCount: number;
  readonly: boolean;
  penMode: boolean;
}

export interface ToolbarActions {
  setTool(t: Tool): void;
  setColor(c: string): void;
  setWidth(w: number): void;
  undo(): void;
  redo(): void;
  clear(): void;
  deleteSelection(): void;
}

export const PALETTE = ['#1f2328', '#6b7280', '#dc2626', '#ea580c', '#ca8a04', '#16a34a', '#0891b2', '#2563eb', '#7c3aed'];
export const WIDTHS = [2, 4, 8, 14, 24];

const TOOL_META: { tool: Tool; label: string; key: string }[] = [
  { tool: 'select', label: 'Select', key: 'V' },
  { tool: 'pen', label: 'Pen', key: 'P' },
  { tool: 'eraser', label: 'Eraser', key: 'E' },
  { tool: 'line', label: 'Line', key: 'L' },
  { tool: 'rect', label: 'Rectangle', key: 'R' },
  { tool: 'ellipse', label: 'Ellipse', key: 'O' },
  { tool: 'text', label: 'Text', key: 'T' },
];

const h = (tag: string, attrs: Record<string, string> = {}, html = '') => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (html) el.innerHTML = html;
  return el;
};

export class Toolbar {
  readonly el: HTMLElement;
  readonly popover: HTMLElement;
  private toolBtns = new Map<Tool, HTMLButtonElement>();
  private editing: HTMLElement[] = [];
  private undoBtn: HTMLButtonElement;
  private redoBtn: HTMLButtonElement;
  private delBtn: HTMLButtonElement;
  private swatchDot: HTMLElement;
  private colorBtns: HTMLButtonElement[] = [];
  private widthBtns: HTMLButtonElement[] = [];
  private customInput: HTMLInputElement;
  private customBtn: HTMLElement;
  private penBadge: HTMLElement;
  private roBadge: HTMLElement;
  private swatchBtn: HTMLButtonElement;

  private actions: ToolbarActions;

  constructor(actions: ToolbarActions) {
    this.actions = actions;
    this.el = h('div', { class: 'toolbar', part: 'toolbar' });
    const bar = h('div', { class: 'bar', role: 'toolbar', 'aria-label': 'Drawing tools' });
    this.el.append(bar);

    const btn = (label: string, icon: string, onClick: () => void, cls = 'btn icon') => {
      const b = h('button', { class: cls, type: 'button', title: label, 'aria-label': label }, icon) as HTMLButtonElement;
      b.addEventListener('click', onClick);
      return b;
    };
    const sep = () => h('span', { class: 'sep', 'aria-hidden': 'true' });

    for (const m of TOOL_META) {
      const b = btn(`${m.label} (${m.key})`, ICONS[m.tool], () => this.actions.setTool(m.tool));
      b.setAttribute('aria-pressed', 'false');
      this.toolBtns.set(m.tool, b);
      bar.append(b);
      this.editing.push(b);
    }
    const s1 = sep();
    bar.append(s1);

    this.swatchBtn = btn('Color & width', '', () => this.togglePopover(), 'btn swatch-btn');
    const ring = h('span', { class: 'swatch-ring' });
    this.swatchDot = h('span', { class: 'swatch-dot' });
    ring.append(this.swatchDot);
    this.swatchBtn.append(ring, h('span', {}, ICONS.chevron));
    this.swatchBtn.setAttribute('aria-haspopup', 'true');
    this.swatchBtn.setAttribute('aria-expanded', 'false');
    bar.append(this.swatchBtn);
    const s2 = sep();
    bar.append(s2);

    this.undoBtn = btn('Undo (Ctrl+Z)', ICONS.undo, () => this.actions.undo());
    this.redoBtn = btn('Redo (Ctrl+Shift+Z)', ICONS.redo, () => this.actions.redo());
    this.delBtn = btn('Delete selection (Del)', ICONS.trash, () => this.actions.deleteSelection(), 'btn icon danger');
    const clearBtn = btn('Clear canvas', ICONS.clear, () => this.actions.clear(), 'btn icon danger');
    bar.append(this.undoBtn, this.redoBtn, this.delBtn, clearBtn);
    this.editing.push(s1, this.swatchBtn, s2, this.undoBtn, this.redoBtn, this.delBtn, clearBtn);

    this.penBadge = h('span', { class: 'badge', title: 'A stylus was detected: touch input is ignored (palm rejection)' }, `${ICONS.stylus}<span>Pen mode</span>`);
    this.roBadge = h('span', { class: 'badge muted' }, `${ICONS.eye}<span>View only</span>`);
    bar.append(this.penBadge, this.roBadge);

    // ---- popover
    this.popover = h('div', { class: 'popover', role: 'dialog', 'aria-label': 'Color and width' });
    this.popover.hidden = true;
    this.popover.append(h('div', { class: 'pop-label' }, 'Color'));
    const colors = h('div', { class: 'colors' });
    for (const c of PALETTE) {
      const b = h('button', { class: 'color', type: 'button', title: c, 'aria-label': `Color ${c}`, style: `background:${c}` }) as HTMLButtonElement;
      b.dataset.color = c;
      b.addEventListener('click', () => this.actions.setColor(c));
      this.colorBtns.push(b);
      colors.append(b);
    }
    this.customBtn = h('label', { class: 'color custom', title: 'Custom color' });
    this.customInput = h('input', { type: 'color', 'aria-label': 'Custom color' }) as HTMLInputElement;
    this.customInput.addEventListener('input', () => this.actions.setColor(this.customInput.value));
    this.customBtn.append(this.customInput);
    colors.append(this.customBtn);
    this.popover.append(colors, h('div', { class: 'pop-label' }, 'Width'));
    const widths = h('div', { class: 'widths' });
    for (const w of WIDTHS) {
      const b = h('button', { class: 'width', type: 'button', title: `${w}`, 'aria-label': `Width ${w}` }) as HTMLButtonElement;
      const d = Math.min(26, Math.max(3, w * 1.1));
      b.append(h('span', { style: `width:${d}px;height:${d}px` }));
      b.dataset.width = String(w);
      b.addEventListener('click', () => {
        this.actions.setWidth(w);
        this.closePopover();
      });
      this.widthBtns.push(b);
      widths.append(b);
    }
    this.popover.append(widths);
  }

  togglePopover() {
    if (this.popover.hidden) this.openPopover();
    else this.closePopover();
  }
  openPopover() {
    this.popover.hidden = false;
    this.swatchBtn.setAttribute('aria-expanded', 'true');
    // Position under the swatch button (relative to the component root).
    const root = this.el.parentElement;
    if (root) {
      const rb = root.getBoundingClientRect();
      const bb = this.swatchBtn.getBoundingClientRect();
      const half = Math.min(300, rb.width - 16) / 2;
      const cx = Math.min(Math.max(bb.left + bb.width / 2 - rb.left, half + 8), rb.width - half - 8);
      this.popover.style.left = `${cx}px`;
      this.popover.style.top = `${bb.bottom - rb.top + 8}px`;
    }
  }
  closePopover() {
    if (this.popover.hidden) return;
    this.popover.hidden = true;
    this.swatchBtn.setAttribute('aria-expanded', 'false');
  }
  /** Close the popover when a pointerdown happens outside it. */
  handleOutsidePointer(path: EventTarget[]) {
    if (!this.popover.hidden && !path.includes(this.popover) && !path.includes(this.swatchBtn)) this.closePopover();
  }

  update(s: ToolbarState) {
    for (const [t, b] of this.toolBtns) b.setAttribute('aria-pressed', String(t === s.tool));
    this.undoBtn.disabled = !s.canUndo;
    this.redoBtn.disabled = !s.canRedo;
    this.delBtn.hidden = s.selectionCount === 0;
    const d = Math.min(22, Math.max(6, s.strokeWidth * 1.1 + 4));
    this.swatchDot.style.width = `${d}px`;
    this.swatchDot.style.height = `${d}px`;
    this.swatchDot.style.background = s.color;
    let matched = false;
    for (const b of this.colorBtns) {
      const on = b.dataset.color?.toLowerCase() === s.color.toLowerCase();
      matched ||= on;
      b.setAttribute('aria-pressed', String(on));
    }
    this.customBtn.setAttribute('aria-pressed', String(!matched));
    if (!matched && /^#[0-9a-f]{6}$/i.test(s.color)) this.customInput.value = s.color;
    for (const b of this.widthBtns) b.setAttribute('aria-pressed', String(Number(b.dataset.width) === s.strokeWidth));
    for (const e of this.editing) e.hidden = s.readonly || (e === this.delBtn && s.selectionCount === 0);
    this.penBadge.hidden = s.readonly || !s.penMode;
    this.roBadge.hidden = !s.readonly;
    if (s.readonly) this.closePopover();
  }
}
