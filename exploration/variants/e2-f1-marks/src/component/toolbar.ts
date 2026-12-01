/** Built-in toolbar (shadow-DOM internal). Pure DOM, no framework. */
import type { EraserMode, Tool } from '../core/types.js';

const svg = (body: string) =>
  `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const ICONS: Record<string, string> = {
  pen: svg('<path d="M4 20l1.2-4.4L16.6 4.2a2 2 0 0 1 2.8 0l.4.4a2 2 0 0 1 0 2.8L8.4 18.8z"/><path d="M14.5 6.3l3.2 3.2"/>'),
  eraser: svg('<path d="M8.5 20H20"/><path d="M4.6 15.4l9.9-9.9a2 2 0 0 1 2.8 0l2.2 2.2a2 2 0 0 1 0 2.8L12 18H7.2z"/><path d="M9 10.9l4.6 4.6"/>'),
  line: svg('<path d="M5 19L19 5"/>'),
  rect: svg('<rect x="4" y="6" width="16" height="12" rx="1.5"/>'),
  ellipse: svg('<ellipse cx="12" cy="12" rx="8.5" ry="6.5"/>'),
  text: svg('<path d="M5 6V4.5h14V6"/><path d="M12 4.5v15"/><path d="M9 19.5h6"/>'),
  select: svg('<path d="M5 3.5l13 6.2-5.6 1.6 3.6 6.1-2.4 1.4-3.6-6.1L6 16.6z"/>'),
  fill: svg('<path d="M10.2 3.6l8.4 8.4-6.9 6.9a2 2 0 0 1-2.8 0l-5.6-5.6a2 2 0 0 1 0-2.8z"/><path d="M8 5.8L5.9 3.7"/><path d="M4.3 11.3h13.9"/><path d="M20.3 15.2s1.6 2.1 1.6 3.2a1.6 1.6 0 0 1-3.2 0c0-1.1 1.6-3.2 1.6-3.2z" fill="currentColor"/>'),
  eraserObject: svg('<path d="M8.5 20H20"/><path d="M4.6 15.4l9.9-9.9a2 2 0 0 1 2.8 0l2.2 2.2a2 2 0 0 1 0 2.8L12 18H7.2z"/><path d="M9 10.9l4.6 4.6"/><path d="M15.5 14.5l5 5M20.5 14.5l-5 5" stroke-width="1.6"/>'),
  page: svg('<path d="M6 3.5h8.5L19 8v12.5H6z"/><path d="M14.5 3.5V8H19"/>'),
  undo: svg('<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
  redo: svg('<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>'),
  trash: svg('<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 12.5A1.5 1.5 0 0 0 8.5 21h7a1.5 1.5 0 0 0 1.5-1.5L18 7"/><path d="M9 7V4.5h6V7"/>'),
  clear: svg('<path d="M3 21h18"/><path d="M6.5 17.5l11-11"/><path d="M6.5 6.5l11 11"/>'),
};

export const PALETTE = ['#1f2328', '#e5484d', '#f76b15', '#f5b400', '#30a46c', '#0090ff', '#8e4ec6', '#ffffff'];
export const WIDTHS = [2, 4, 8, 16];
/** Eraser diameters (logical units) offered while the eraser is active. */
export const ERASER_SIZES = [10, 20, 40, 80];
export const BACKGROUNDS: Array<[string, string]> = [
  ['#ffffff', 'White'],
  ['#fdf6e3', 'Cream'],
  ['#f1f3f5', 'Light grey'],
  ['#e7f5ff', 'Light blue'],
  ['#ebfbee', 'Mint'],
  ['#fff0f6', 'Pink'],
  ['#2b2f36', 'Slate'],
  ['#12372a', 'Chalkboard'],
];

const TOOL_LABELS: Record<Tool, string> = {
  pen: 'Pen (P)',
  eraser: 'Eraser (E) — tap again to switch pixel / object mode',
  line: 'Line (L)',
  rect: 'Rectangle (R)',
  ellipse: 'Ellipse (O)',
  text: 'Text (T)',
  select: 'Select (V)',
  fill: 'Fill / paint bucket (F)',
};

export interface ToolbarState {
  tool: Tool;
  color: string;
  width: number;
  canUndo: boolean;
  canRedo: boolean;
  hasSelection: boolean;
  eraserMode: EraserMode;
  eraserSize: number;
  background: string;
}

export interface ToolbarActions {
  setTool(t: Tool): void;
  setColor(c: string): void;
  setWidth(w: number): void;
  undo(): void;
  redo(): void;
  clear(): void;
  deleteSelection(): void;
  toggleEraserMode(): void;
  setEraserSize(s: number): void;
  setBackground(c: string): void;
}

export class Toolbar {
  readonly el: HTMLDivElement;
  private toolBtns = new Map<Tool, HTMLButtonElement>();
  private colorBtns: HTMLButtonElement[] = [];
  private widthBtns: HTMLButtonElement[] = [];
  private widthGroup: HTMLDivElement;
  private sizeGroup: HTMLDivElement;
  private sizeBtns: HTMLButtonElement[] = [];
  private eraserBadge: HTMLSpanElement;
  private bgBtn: HTMLButtonElement;
  private bgSwatch: HTMLSpanElement;
  private bgCustom: HTMLInputElement;
  private bgBtns: HTMLButtonElement[] = [];
  /** Background colour popover; the host element appends it next to the toolbar (not inside, so it isn't clipped). */
  readonly popover: HTMLDivElement;
  private lastTool: Tool | null = null;
  private custom: HTMLInputElement;
  private undoBtn: HTMLButtonElement;
  private redoBtn: HTMLButtonElement;
  private delBtn: HTMLButtonElement;
  private clearArm: ReturnType<typeof setTimeout> | null = null;

  constructor(actions: ToolbarActions) {
    const el = document.createElement('div');
    el.className = 'toolbar';
    el.setAttribute('role', 'toolbar');
    el.setAttribute('aria-label', 'Drawing tools');
    this.el = el;

    const group = () => {
      const g = document.createElement('div');
      g.className = 'group';
      el.appendChild(g);
      return g;
    };
    const button = (parent: HTMLElement, html: string, title: string, onClick: () => void, cls = '') => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tb ' + cls;
      b.innerHTML = html;
      b.title = title;
      b.setAttribute('aria-label', title);
      b.addEventListener('click', onClick);
      parent.appendChild(b);
      return b;
    };

    const tools = group();
    for (const t of Object.keys(TOOL_LABELS) as Tool[]) {
      // The eraser button doubles as the mode toggle: tapping it while it is active switches
      // between pixel and object erasing.
      const onClick = t === 'eraser' ? () => (this.lastTool === 'eraser' ? actions.toggleEraserMode() : actions.setTool(t)) : () => actions.setTool(t);
      const b = button(tools, ICONS[t]!, TOOL_LABELS[t], onClick, 'tool');
      b.setAttribute('aria-pressed', 'false');
      this.toolBtns.set(t, b);
    }
    this.eraserBadge = document.createElement('span');
    this.eraserBadge.className = 'mode-badge';
    this.toolBtns.get('eraser')!.appendChild(this.eraserBadge);

    const colors = group();
    colors.classList.add('colors');
    for (const c of PALETTE) {
      const b = button(colors, `<span class="swatch" style="background:${c}"></span>`, `Color ${c}`, () => actions.setColor(c), 'color');
      b.dataset.color = c;
      this.colorBtns.push(b);
    }
    const customWrap = document.createElement('label');
    customWrap.className = 'tb color custom';
    customWrap.title = 'Custom color';
    this.custom = document.createElement('input');
    this.custom.type = 'color';
    this.custom.addEventListener('input', () => actions.setColor(this.custom.value));
    customWrap.innerHTML = '<span class="swatch rainbow"></span>';
    customWrap.appendChild(this.custom);
    colors.appendChild(customWrap);

    const widths = group();
    this.widthGroup = widths;
    for (const w of WIDTHS) {
      const d = Math.min(4 + w, 20);
      const b = button(widths, `<span class="dot" style="width:${d}px;height:${d}px"></span>`, `Width ${w}`, () => actions.setWidth(w), 'width');
      b.dataset.width = String(w);
      this.widthBtns.push(b);
    }

    // Eraser sizes replace the stroke widths while the eraser is the active tool.
    const sizes = group();
    sizes.classList.add('sizes');
    this.sizeGroup = sizes;
    for (const sz of ERASER_SIZES) {
      const d = Math.round(8 + (sz / 80) * 18);
      const b = button(sizes, `<span class="ring" style="width:${d}px;height:${d}px"></span>`, `Eraser size ${sz}`, () => actions.setEraserSize(sz), 'width');
      b.dataset.size = String(sz);
      this.sizeBtns.push(b);
    }
    sizes.hidden = true;

    const pageGroup = group();
    this.bgBtn = button(pageGroup, `${ICONS.page}<span class="bg-swatch"></span>`, 'Page background colour', () => this.togglePopover(), 'bg');
    this.bgSwatch = this.bgBtn.querySelector('.bg-swatch') as HTMLSpanElement;
    this.popover = document.createElement('div');
    this.popover.className = 'bg-popover';
    this.popover.hidden = true;
    this.popover.setAttribute('role', 'dialog');
    this.popover.setAttribute('aria-label', 'Page background');
    const title = document.createElement('div');
    title.className = 'pop-title';
    title.textContent = 'Page background';
    const grid = document.createElement('div');
    grid.className = 'pop-grid';
    this.popover.append(title, grid);
    for (const [c, name] of BACKGROUNDS) {
      const b = button(grid, `<span class="swatch" style="background:${c}"></span>`, name, () => {
        actions.setBackground(c);
        this.closePopover();
      }, 'color');
      b.dataset.color = c;
      this.bgBtns.push(b);
    }
    const bgCustomWrap = document.createElement('label');
    bgCustomWrap.className = 'tb color custom';
    bgCustomWrap.title = 'Custom background';
    this.bgCustom = document.createElement('input');
    this.bgCustom.type = 'color';
    this.bgCustom.addEventListener('change', () => actions.setBackground(this.bgCustom.value));
    bgCustomWrap.innerHTML = '<span class="swatch rainbow"></span>';
    bgCustomWrap.appendChild(this.bgCustom);
    grid.appendChild(bgCustomWrap);

    const hist = group();
    this.undoBtn = button(hist, ICONS.undo!, 'Undo (Ctrl+Z)', () => actions.undo());
    this.redoBtn = button(hist, ICONS.redo!, 'Redo (Ctrl+Shift+Z)', () => actions.redo());

    const del = group();
    this.delBtn = button(del, ICONS.trash!, 'Delete selection (Del)', () => actions.deleteSelection());
    const clearBtn = button(
      del,
      ICONS.clear!,
      'Clear canvas (tap twice)',
      () => {
        // Two-tap confirm so a stray palm/tap can't wipe the page (still undoable).
        if (this.clearArm) {
          clearTimeout(this.clearArm);
          this.clearArm = null;
          clearBtn.classList.remove('armed');
          actions.clear();
        } else {
          clearBtn.classList.add('armed');
          this.clearArm = setTimeout(() => {
            this.clearArm = null;
            clearBtn.classList.remove('armed');
          }, 2000);
        }
      },
      'danger',
    );
  }

  private onDocDown = (e: Event) => {
    const path = e.composedPath();
    if (path.includes(this.bgBtn) || path.includes(this.popover)) return;
    this.closePopover();
  };

  private togglePopover() {
    if (!this.popover.hidden) {
      this.closePopover();
      return;
    }
    const host = this.popover.parentElement;
    if (!host) return;
    const hb = host.getBoundingClientRect(), bb = this.bgBtn.getBoundingClientRect();
    this.popover.hidden = false;
    const pw = this.popover.offsetWidth;
    this.popover.style.left = Math.max(8, Math.min(hb.width - pw - 8, bb.left - hb.left + bb.width / 2 - pw / 2)) + 'px';
    this.popover.style.top = bb.bottom - hb.top + 8 + 'px';
    setTimeout(() => document.addEventListener('pointerdown', this.onDocDown, true), 0);
  }

  closePopover() {
    this.popover.hidden = true;
    document.removeEventListener('pointerdown', this.onDocDown, true);
  }

  sync(s: ToolbarState) {
    this.lastTool = s.tool;
    const eraser = s.tool === 'eraser';
    this.widthGroup.hidden = eraser;
    this.sizeGroup.hidden = !eraser;
    for (const b of this.sizeBtns) b.classList.toggle('active', Number(b.dataset.size) === s.eraserSize);
    const eb = this.toolBtns.get('eraser')!;
    const icon = s.eraserMode === 'object' ? ICONS.eraserObject! : ICONS.eraser!;
    if (eb.dataset.mode !== s.eraserMode) {
      eb.dataset.mode = s.eraserMode;
      eb.firstElementChild?.remove();
      eb.insertAdjacentHTML('afterbegin', icon);
      this.eraserBadge.textContent = s.eraserMode === 'object' ? 'obj' : 'px';
      const label = `Eraser (E): ${s.eraserMode === 'object' ? 'whole objects' : 'pixels'} — tap again to switch`;
      eb.title = label;
      eb.setAttribute('aria-label', label);
    }
    this.bgSwatch.style.background = s.background;
    for (const b of this.bgBtns) b.classList.toggle('active', b.dataset.color!.toLowerCase() === s.background.toLowerCase());
    if (/^#[0-9a-f]{6}$/i.test(s.background)) this.bgCustom.value = s.background;
    for (const [t, b] of this.toolBtns) {
      b.classList.toggle('active', t === s.tool);
      b.setAttribute('aria-pressed', String(t === s.tool));
    }
    let matched = false;
    for (const b of this.colorBtns) {
      const on = b.dataset.color!.toLowerCase() === s.color.toLowerCase();
      matched ||= on;
      b.classList.toggle('active', on);
    }
    this.custom.parentElement!.classList.toggle('active', !matched);
    if (/^#[0-9a-f]{6}$/i.test(s.color)) this.custom.value = s.color;
    for (const b of this.widthBtns) {
      b.classList.toggle('active', Number(b.dataset.width) === s.width);
      (b.firstElementChild as HTMLElement).style.background = s.color.toLowerCase() === '#ffffff' ? '#c9cdd4' : s.color;
    }
    this.undoBtn.disabled = !s.canUndo;
    this.redoBtn.disabled = !s.canRedo;
    this.delBtn.disabled = !s.hasSelection;
  }
}
