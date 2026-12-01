/** Built-in toolbar (shadow-DOM internal). Pure DOM, no framework. */
import { FILL_GAP_TOLERANCES, type FillGapTolerance, type Tool } from '../core/types.js';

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
  fill: svg('<path d="M11.2 3.6l7.7 7.7a1.4 1.4 0 0 1 0 2l-5.6 5.6a1.4 1.4 0 0 1-2 0l-6.2-6.2a1.4 1.4 0 0 1 0-2z"/><path d="M5.3 11.6h12.4"/><path d="M8.4 2.4l3 3"/><path d="M20.2 15.6s1.6 2.1 1.6 3.1a1.6 1.6 0 0 1-3.2 0c0-1 1.6-3.1 1.6-3.1z" fill="currentColor"/>'),
  undo: svg('<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
  redo: svg('<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>'),
  trash: svg('<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 12.5A1.5 1.5 0 0 0 8.5 21h7a1.5 1.5 0 0 0 1.5-1.5L18 7"/><path d="M9 7V4.5h6V7"/>'),
  clear: svg('<path d="M3 21h18"/><path d="M6.5 17.5l11-11"/><path d="M6.5 6.5l11 11"/>'),
};

export const PALETTE = ['#1f2328', '#e5484d', '#f76b15', '#f5b400', '#30a46c', '#0090ff', '#8e4ec6', '#ffffff'];
export const WIDTHS = [2, 4, 8, 16];

const TOOL_LABELS: Record<Tool, string> = {
  pen: 'Pen (P)',
  eraser: 'Eraser (E)',
  line: 'Line (L)',
  rect: 'Rectangle (R)',
  ellipse: 'Ellipse (O)',
  text: 'Text (T)',
  select: 'Select (V)',
  fill: 'Fill (F)',
};

const GAP_LABEL: Record<FillGapTolerance, string> = { off: 'off', small: 'S', medium: 'M', large: 'L' };
const GAP_TITLE: Record<FillGapTolerance, string> = {
  off: 'Fill gap closing: off (fills leak through any opening)',
  small: 'Fill gap closing: small (seals openings up to ~6 units)',
  medium: 'Fill gap closing: medium (seals openings up to ~10 units)',
  large: 'Fill gap closing: large (seals openings up to ~22 units)',
};

export interface ToolbarState {
  tool: Tool;
  color: string;
  width: number;
  canUndo: boolean;
  canRedo: boolean;
  hasSelection: boolean;
  gap: FillGapTolerance;
}

export interface ToolbarActions {
  setTool(t: Tool): void;
  setColor(c: string): void;
  setWidth(w: number): void;
  undo(): void;
  redo(): void;
  clear(): void;
  deleteSelection(): void;
  setGap(g: FillGapTolerance): void;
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
  private gapBtn: HTMLButtonElement;
  private gap: FillGapTolerance = 'medium';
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
      const b = button(tools, ICONS[t]!, TOOL_LABELS[t], () => actions.setTool(t), 'tool');
      b.setAttribute('aria-pressed', 'false');
      this.toolBtns.set(t, b);
    }
    // Gap tolerance next to the bucket: tap to cycle off → S → M → L.
    this.gapBtn = button(
      tools,
      '<span class="gap-k">gap</span><span class="gap-v"></span>',
      GAP_TITLE.medium,
      () => {
        const i = FILL_GAP_TOLERANCES.indexOf(this.gap);
        actions.setGap(FILL_GAP_TOLERANCES[(i + 1) % FILL_GAP_TOLERANCES.length]!);
      },
      'gap',
    );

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
    for (const w of WIDTHS) {
      const d = Math.min(4 + w, 20);
      const b = button(widths, `<span class="dot" style="width:${d}px;height:${d}px"></span>`, `Width ${w}`, () => actions.setWidth(w), 'width');
      b.dataset.width = String(w);
      this.widthBtns.push(b);
    }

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

  sync(s: ToolbarState) {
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
    this.gap = s.gap;
    (this.gapBtn.querySelector('.gap-v') as HTMLElement).textContent = GAP_LABEL[s.gap];
    this.gapBtn.title = GAP_TITLE[s.gap];
    this.gapBtn.setAttribute('aria-label', GAP_TITLE[s.gap]);
    this.gapBtn.classList.toggle('dim', s.tool !== 'fill');
    this.gapBtn.dataset.gap = s.gap;
    this.undoBtn.disabled = !s.canUndo;
    this.redoBtn.disabled = !s.canRedo;
    this.delBtn.disabled = !s.hasSelection;
  }
}
