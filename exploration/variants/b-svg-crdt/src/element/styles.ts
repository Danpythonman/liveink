export const STYLES = /* css */ `
:host {
  --ink-accent: #4f46e5;
  --ink-accent-soft: rgba(79, 70, 229, 0.12);
  --ink-stage: #e9ebf0;
  --ink-paper: #ffffff;
  --ink-chrome: rgba(255, 255, 255, 0.94);
  --ink-chrome-border: rgba(15, 23, 42, 0.08);
  --ink-chrome-text: #1f2937;
  --ink-chrome-muted: #6b7280;
  --ink-hover: rgba(15, 23, 42, 0.06);
  --ink-danger: #dc2626;
  --ink-radius: 14px;
  --ink-font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  display: block;
  position: relative;
  min-height: 120px;
  contain: layout paint;
  font-family: var(--ink-font);
  color: var(--ink-chrome-text);
  -webkit-tap-highlight-color: transparent;
}
@media (prefers-color-scheme: dark) {
  :host {
    --ink-stage: #15171c;
    --ink-chrome: rgba(32, 35, 42, 0.94);
    --ink-chrome-border: rgba(255, 255, 255, 0.09);
    --ink-chrome-text: #e5e7eb;
    --ink-chrome-muted: #9ca3af;
    --ink-hover: rgba(255, 255, 255, 0.08);
    --ink-accent: #818cf8;
    --ink-accent-soft: rgba(129, 140, 248, 0.18);
  }
}
:host([hidden]) { display: none; }
[hidden] { display: none !important; }
* { box-sizing: border-box; }

.root {
  position: absolute; inset: 0;
  display: flex; flex-direction: column;
  background: var(--ink-stage);
  border-radius: inherit;
  overflow: hidden;
}

/* ---------------------------------------------------------------- toolbar */
.toolbar {
  flex: none;
  display: flex; align-items: center; justify-content: center;
  padding: 8px 8px 0;
  pointer-events: none;
}
.toolbar[hidden] { display: none; }
.bar {
  pointer-events: auto;
  display: flex; align-items: center; gap: 2px;
  max-width: 100%;
  overflow-x: auto; overflow-y: hidden;
  scrollbar-width: none;
  touch-action: pan-x;
  padding: 4px;
  background: var(--ink-chrome);
  border: 1px solid var(--ink-chrome-border);
  border-radius: var(--ink-radius);
  box-shadow: 0 1px 2px rgba(15,23,42,.06), 0 6px 20px rgba(15,23,42,.08);
  -webkit-backdrop-filter: saturate(1.4) blur(10px);
  backdrop-filter: saturate(1.4) blur(10px);
  user-select: none; -webkit-user-select: none;
}
.bar::-webkit-scrollbar { display: none; }
.sep { flex: none; width: 1px; height: 26px; margin: 0 4px; background: var(--ink-chrome-border); }
.btn {
  flex: none;
  position: relative;
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  min-width: 44px; height: 44px; padding: 0 10px;
  border: 0; border-radius: 10px;
  background: transparent; color: var(--ink-chrome-text);
  font: 500 13px/1 var(--ink-font);
  cursor: pointer;
  transition: background-color .15s ease, color .15s ease, transform .12s ease, opacity .15s ease;
  touch-action: manipulation;
}
@media (hover: hover) { .btn:hover { background: var(--ink-hover); } }
.btn:active { transform: scale(0.94); }
.btn:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: 1px; }
.btn[aria-pressed="true"] { background: var(--ink-accent-soft); color: var(--ink-accent); }
.btn:disabled { opacity: .32; cursor: default; transform: none; background: transparent; }
@media (hover: hover) { .btn.danger:hover:not(:disabled) { color: var(--ink-danger); background: rgba(220,38,38,.08); } }
.btn.danger:active:not(:disabled) { color: var(--ink-danger); background: rgba(220,38,38,.08); }
.btn.icon { padding: 0; width: 44px; }
.btn[hidden] { display: none; }
.swatch-btn { padding: 0 8px 0 10px; }
.swatch-dot {
  display: inline-block; border-radius: 50%;
  box-shadow: 0 0 0 2px var(--ink-chrome), 0 0 0 3px var(--ink-chrome-border);
  transition: width .15s ease, height .15s ease;
}
.swatch-ring { width: 26px; height: 26px; display: inline-flex; align-items: center; justify-content: center; }
.badge {
  flex: none;
  display: inline-flex; align-items: center; gap: 5px;
  height: 28px; padding: 0 10px; margin: 0 4px;
  border-radius: 999px;
  font: 600 12px/1 var(--ink-font);
  color: var(--ink-accent); background: var(--ink-accent-soft);
  white-space: nowrap;
  animation: ink-pop .25s ease;
}
.badge[hidden] { display: none; }
.badge.muted { color: var(--ink-chrome-muted); background: var(--ink-hover); }

/* palette popover */
.popover {
  position: absolute; z-index: 20;
  top: 60px; left: 50%;
  width: min(300px, calc(100% - 16px));
  padding: 14px;
  background: var(--ink-chrome);
  border: 1px solid var(--ink-chrome-border);
  border-radius: var(--ink-radius);
  box-shadow: 0 12px 40px rgba(15,23,42,.18);
  -webkit-backdrop-filter: saturate(1.4) blur(12px);
  backdrop-filter: saturate(1.4) blur(12px);
  transform-origin: top center;
  transform: translateX(-50%);
  animation: ink-pop-in .16s ease;
  user-select: none; -webkit-user-select: none;
}
.popover[hidden] { display: none; }
.pop-label { font: 600 11px/1 var(--ink-font); letter-spacing: .06em; text-transform: uppercase; color: var(--ink-chrome-muted); margin: 2px 2px 10px; }
.colors { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; margin-bottom: 14px; }
.color {
  height: 44px; border-radius: 10px; border: 0; cursor: pointer; position: relative;
  box-shadow: inset 0 0 0 1px rgba(0,0,0,.12);
  transition: transform .12s ease;
}
.color:active { transform: scale(.92); }
.color[aria-pressed="true"]::after {
  content: ""; position: absolute; inset: -3px; border-radius: 13px;
  box-shadow: 0 0 0 2px var(--ink-accent);
}
.color.custom { background: conic-gradient(#ef4444, #f59e0b, #84cc16, #06b6d4, #6366f1, #d946ef, #ef4444); overflow: hidden; }
.color.custom input { position: absolute; inset: 0; opacity: 0; width: 100%; height: 100%; cursor: pointer; border: 0; padding: 0; }
.widths { display: flex; gap: 6px; }
.width {
  flex: 1; height: 44px; border-radius: 10px; border: 0; cursor: pointer;
  background: var(--ink-hover); display: flex; align-items: center; justify-content: center;
  transition: background-color .15s ease;
}
.width[aria-pressed="true"] { background: var(--ink-accent-soft); box-shadow: inset 0 0 0 2px var(--ink-accent); }
.width span { display: block; border-radius: 50%; background: var(--ink-chrome-text); }

/* ------------------------------------------------------------------ stage */
.stage {
  position: relative; flex: 1 1 auto; min-height: 0;
  display: flex; align-items: center; justify-content: center;
  overflow: hidden;
  touch-action: none;
  user-select: none; -webkit-user-select: none;
  -webkit-touch-callout: none;
}
.page {
  position: relative; flex: none;
  background: var(--ink-paper);
  border-radius: 6px;
  box-shadow: 0 0 0 1px rgba(15,23,42,.06), 0 2px 6px rgba(15,23,42,.06), 0 12px 32px rgba(15,23,42,.08);
  touch-action: none;
  user-select: none; -webkit-user-select: none;
  -webkit-touch-callout: none;
  -webkit-user-drag: none;
}
svg.surface {
  position: absolute; inset: 0; width: 100%; height: 100%;
  display: block; overflow: hidden; border-radius: 6px;
  touch-action: none;
  user-select: none; -webkit-user-select: none;
  -webkit-touch-callout: none;
  outline: none;
}
svg.surface text { white-space: pre; }
.page[data-tool="pen"], .page[data-tool="line"], .page[data-tool="rect"], .page[data-tool="ellipse"] { cursor: crosshair; }
.page[data-tool="text"] { cursor: text; }
.page[data-tool="eraser"] { cursor: none; }
.page[data-tool="select"] { cursor: default; }
.page[data-tool="select"][data-hover="object"] { cursor: move; }
.page[data-readonly] { cursor: default; }

.selection-box { fill: var(--ink-accent-soft); fill-opacity: .35; stroke: var(--ink-accent); stroke-width: 1.5; stroke-dasharray: 5 4; vector-effect: non-scaling-stroke; animation: ink-fade .15s ease; }
.selection-item { fill: none; stroke: var(--ink-accent); stroke-width: 1; stroke-opacity: .55; vector-effect: non-scaling-stroke; }
.lasso { fill: var(--ink-accent-soft); stroke: var(--ink-accent); stroke-width: 1.5; stroke-dasharray: 4 4; vector-effect: non-scaling-stroke; }
.eraser-cursor { fill: rgba(255,255,255,.55); stroke: #6b7280; stroke-width: 1.2; vector-effect: non-scaling-stroke; pointer-events: none; }
.eraser-cursor.active { stroke: var(--ink-danger); }
.pending { opacity: .9; }
.cursor { transition: transform 90ms linear; pointer-events: none; }
.cursor-label { font: 600 11px/1 var(--ink-font); fill: #fff; }

textarea.text-editor {
  position: absolute; z-index: 5;
  margin: 0; padding: 0; border: 0;
  background: transparent;
  font-family: var(--ink-font);
  line-height: 1.25;
  white-space: pre; overflow: hidden; resize: none;
  outline: 1.5px dashed var(--ink-accent); outline-offset: 4px;
  border-radius: 2px;
  transform-origin: 0 0;
  caret-color: var(--ink-accent);
  user-select: text; -webkit-user-select: text;
  touch-action: manipulation;
  min-width: 4px;
}

/* ------------------------------------------------------------------ toast */
.toast {
  position: absolute; left: 50%; bottom: 16px; z-index: 30;
  display: flex; align-items: center; gap: 10px;
  padding: 6px 6px 6px 14px;
  background: #111827; color: #f9fafb;
  border-radius: 12px;
  font: 500 13px/1 var(--ink-font);
  box-shadow: 0 10px 30px rgba(0,0,0,.25);
  transform: translate(-50%, 0);
  animation: ink-toast-in .2s ease;
}
.toast[hidden] { display: none; }
.toast button {
  height: 34px; padding: 0 12px; border: 0; border-radius: 8px;
  background: rgba(255,255,255,.12); color: #c7d2fe; font: 600 13px/1 var(--ink-font); cursor: pointer;
}

@keyframes ink-pop { from { transform: scale(.85); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes ink-pop-in { from { transform: translateX(-50%) scale(.96) translateY(-4px); opacity: 0; } to { transform: translateX(-50%); opacity: 1; } }
@keyframes ink-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes ink-toast-in { from { transform: translate(-50%, 10px); opacity: 0; } to { transform: translate(-50%, 0); opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
}
`;
