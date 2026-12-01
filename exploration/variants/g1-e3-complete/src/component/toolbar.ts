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
  fill: svg('<path d="M4.6 11.4l6.2-6.2 7.6 7.6-6.2 6.2a1.6 1.6 0 0 1-2.3 0l-5.3-5.3a1.6 1.6 0 0 1 0-2.3z"/><path d="M8.2 7.8L5.7 5.3"/><path d="M4.4 12.6h14"/><path d="M20.2 15.2s1.6 2.1 1.6 3.2a1.6 1.6 0 0 1-3.2 0c0-1.1 1.6-3.2 1.6-3.2z"/>'),
  undo: svg('<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
  redo: svg('<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>'),
  trash: svg('<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 12.5A1.5 1.5 0 0 0 8.5 21h7a1.5 1.5 0 0 0 1.5-1.5L18 7"/><path d="M9 7V4.5h6V7"/>'),
  clear: svg('<path d="M3 21h18"/><path d="M6.5 17.5l11-11"/><path d="M6.5 6.5l11 11"/>'),
  page: svg('<path d="M6 3.5h8.5L19 8v12.5H6z"/><path d="M14.5 3.5V8H19"/>'),
};

/** Small badges on the eraser button: pixel mode (rubbed-out crumbs) / object mode (whole object). */
const ERASER_BADGE: Record<EraserMode, string> = {
  pixel: '<svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><circle cx="2.2" cy="7.8" r="1.4"/><circle cx="5.2" cy="5.2" r="1.4"/><circle cx="8" cy="2.4" r="1.4"/></svg>',
  object: '<svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><rect x="1.2" y="1.2" width="7.6" height="7.6" rx="1.5"/></svg>',
};

export const BACKGROUNDS = ['#ffffff', '#f7f3ea', '#fff8d6', '#eaf3ff', '#eaf7ee', '#fdecf2', '#e9ecef', '#1f2328', '#1d3b2f'];
export const ERASER_SIZE_CHOICES = [10, 20, 40, 80];

export const PALETTE = ['#1f2328', '#e5484d', '#f76b15', '#f5b400', '#30a46c', '#0090ff', '#8e4ec6', '#ffffff'];
export const WIDTHS = [2, 4, 8, 16];

const TOOL_LABELS: Record<Tool, string> = {
  pen: 'Pen (P)',
  eraser: 'Eraser (E)',
  line: 'Line (L)',
  rect: 'Rectangle (R)',
  ellipse: 'Ellipse (O)',
  text: 'Text (T)',
  fill: 'Fill (F)',
  select: 'Select (V)',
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
  setEraserSize(n: number): void;
  setBackground(c: string): void;
}

export class Toolbar {
  readonly el: HTMLDivElement;
  private toolBtns = new Map<Tool, HTMLButtonElement>();
  private colorBtns: HTMLButtonElement[] = [];
  private widthBtns: HTMLButtonElement[] = [];
  private custom: HTMLInputElement;
  private undoBtn: HTMLButtonElement;
  private redoBtn: HTMLButtonElement;
  private delBtn: HTMLButtonElement;
  private clearArm: ReturnType<typeof setTimeout> | null = null;
  /** Background colour popover (appended by the element next to the toolbar, outside its scroll box). */
  readonly popover: HTMLDivElement;
  private bgBtn: HTMLButtonElement;
  private bgSwatch: HTMLSpanElement;
  private bgCustom: HTMLInputElement;
  private bgBtns: HTMLButtonElement[] = [];
  private eraserBadge: HTMLSpanElement;
  private widthGroup: HTMLDivElement;
  private sizeGroup: HTMLDivElement;
  private sizeBtns: HTMLButtonElement[] = [];
  private state: ToolbarState | null = null;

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
      // Tapping the active eraser toggles pixel ↔ object mode (SPEC §14).
      const onClick = t === 'eraser' ? () => (this.state?.tool === 'eraser' ? actions.toggleEraserMode() : actions.setTool(t)) : () => actions.setTool(t);
      const b = button(tools, ICONS[t]!, TOOL_LABELS[t], onClick, 'tool');
      b.setAttribute('aria-pressed', 'false');
      this.toolBtns.set(t, b);
    }
    this.eraserBadge = document.createElement('span');
    this.eraserBadge.className = 'badge';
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
    // Eraser sizes replace the widths while the eraser is active.
    const sizes = group();
    sizes.classList.add('sizes');
    this.sizeGroup = sizes;
    ERASER_SIZE_CHOICES.forEach((n, i) => {
      const d = [8, 13, 19, 26][i]!;
      const b = button(sizes, `<span class="ring" style="width:${d}px;height:${d}px"></span>`, `Eraser size ${n}`, () => actions.setEraserSize(n), 'width');
      b.dataset.size = String(n);
      this.sizeBtns.push(b);
    });

    // Page background colour.
    const page = group();
    this.bgBtn = button(page, ICONS.page!, 'Page background colour', () => this.togglePopover(), 'bg');
    this.bgSwatch = document.createElement('span');
    this.bgSwatch.className = 'bg-swatch';
    this.bgBtn.appendChild(this.bgSwatch);
    this.bgBtn.setAttribute('aria-haspopup', 'true');
    this.bgBtn.setAttribute('aria-expanded', 'false');
    const pop = document.createElement('div');
    pop.className = 'popover';
    pop.hidden = true;
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'Page background colour');
    pop.innerHTML = '<div class="pop-title">Page background</div>';
    const grid = document.createElement('div');
    grid.className = 'pop-grid';
    pop.appendChild(grid);
    for (const c of BACKGROUNDS) {
      const b = button(grid, `<span class="swatch" style="background:${c}"></span>`, `Background ${c}`, () => {
        actions.setBackground(c);
        this.closePopover();
      }, 'color');
      b.dataset.color = c;
      this.bgBtns.push(b);
    }
    const bgCustomWrap = document.createElement('label');
    bgCustomWrap.className = 'tb color custom';
    bgCustomWrap.title = 'Custom background colour';
    bgCustomWrap.innerHTML = '<span class="swatch rainbow"></span>';
    this.bgCustom = document.createElement('input');
    this.bgCustom.type = 'color';
    this.bgCustom.addEventListener('change', () => actions.setBackground(this.bgCustom.value));
    bgCustomWrap.appendChild(this.bgCustom);
    grid.appendChild(bgCustomWrap);
    this.popover = pop;
    this.popover.addEventListener('pointerdown', (e) => e.stopPropagation());
    document.addEventListener('pointerdown', this.onDocPointer, true);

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

  private onDocPointer = (e: PointerEvent) => {
    if (this.popover.hidden) return;
    const path = e.composedPath();
    if (path.includes(this.popover) || path.includes(this.bgBtn)) return;
    this.closePopover();
  };

  private togglePopover() {
    if (!this.popover.hidden) return this.closePopover();
    const host = this.popover.parentElement;
    this.popover.hidden = false;
    this.bgBtn.setAttribute('aria-expanded', 'true');
    if (host) {
      const hr = host.getBoundingClientRect(), br = this.bgBtn.getBoundingClientRect();
      const pw = this.popover.offsetWidth;
      const left = Math.max(8, Math.min(hr.width - pw - 8, br.left - hr.left + br.width / 2 - pw / 2));
      this.popover.style.left = left + 'px';
      this.popover.style.top = br.bottom - hr.top + 6 + 'px';
    }
  }

  closePopover() {
    this.popover.hidden = true;
    this.bgBtn.setAttribute('aria-expanded', 'false');
  }

  sync(s: ToolbarState) {
    this.state = s;
    const er = s.tool === 'eraser';
    this.eraserBadge.innerHTML = ERASER_BADGE[s.eraserMode];
    this.eraserBadge.dataset.mode = s.eraserMode;
    const eb = this.toolBtns.get('eraser')!;
    const et = `Eraser (E): ${s.eraserMode} mode${er ? ' (tap again to switch)' : ''}`;
    eb.title = et;
    eb.setAttribute('aria-label', et);
    this.widthGroup.hidden = er;
    this.sizeGroup.hidden = !er;
    for (const b of this.sizeBtns) b.classList.toggle('active', Number(b.dataset.size) === s.eraserSize);
    this.bgSwatch.style.background = s.background === 'transparent' ? '#ffffff' : s.background;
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
