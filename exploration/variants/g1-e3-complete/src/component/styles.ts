export const STYLES = /* css */ `
:host {
  --ink-accent: #5b5bd6;
  --ink-accent-soft: rgba(91, 91, 214, 0.14);
  --ink-surface: rgba(255, 255, 255, 0.92);
  --ink-border: rgba(15, 23, 42, 0.10);
  --ink-text: #1f2328;
  --ink-muted: #6b7280;
  --ink-stage: #eef0f4;
  --ink-shadow: 0 1px 2px rgba(15, 23, 42, .06), 0 8px 24px rgba(15, 23, 42, .08);
  display: block;
  position: relative;
  aspect-ratio: var(--ink-aspect, 16 / 10);
  min-height: 160px;
  outline: none;
  contain: layout paint;
  -webkit-tap-highlight-color: transparent;
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
.wrap {
  position: absolute; inset: 0;
  display: flex; flex-direction: column;
  background: var(--ink-stage);
  border-radius: inherit;
  overflow: hidden;
}
.stage {
  position: relative; flex: 1 1 auto; min-height: 0;
  display: flex; align-items: center; justify-content: center;
  overflow: hidden;
}
.page {
  position: relative; flex: none;
  box-shadow: var(--ink-shadow);
  border-radius: 2px;
  overflow: hidden;
  background: #fff;
}
canvas {
  position: absolute; left: 0; top: 0;
  width: 100%; height: 100%;
  display: block;
}
canvas.live {
  touch-action: none;
  user-select: none; -webkit-user-select: none;
  -webkit-touch-callout: none;
  -webkit-user-drag: none;
}
:host([readonly]) canvas.live { touch-action: manipulation; cursor: default !important; }
textarea.editor {
  position: absolute; z-index: 3;
  margin: 0; padding: 0; border: 0;
  background: rgba(91, 91, 214, 0.04);
  box-shadow: 0 0 0 1.5px var(--ink-accent);
  border-radius: 2px;
  outline: none; resize: none; overflow: hidden;
  white-space: pre; word-wrap: normal;
  line-height: 1.25;
  transform-origin: 0 0;
  caret-color: var(--ink-accent);
  -webkit-user-select: text; user-select: text;
  touch-action: auto;
}
.toolbar {
  flex: none;
  display: flex; flex-wrap: nowrap; align-items: center; gap: 6px;
  padding: 6px 8px;
  margin: 8px auto 0;
  max-width: calc(100% - 16px);
  overflow-x: auto; overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  scrollbar-width: none;
  background: var(--ink-surface);
  -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px);
  border: 1px solid var(--ink-border);
  border-radius: 14px;
  box-shadow: var(--ink-shadow);
  touch-action: pan-x;
  user-select: none; -webkit-user-select: none; -webkit-touch-callout: none;
  box-sizing: border-box;
}
.toolbar::-webkit-scrollbar { display: none; }
:host(:not([toolbar])) .toolbar, :host([readonly]) .toolbar, :host(:not([toolbar])) .popover, :host([readonly]) .popover { display: none; }
.group { display: flex; gap: 2px; align-items: center; flex: none; }
.group + .group { padding-left: 6px; border-left: 1px solid var(--ink-border); }
.tb {
  appearance: none; -webkit-appearance: none;
  width: 44px; height: 44px; flex: none;
  display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: 10px;
  background: transparent; color: var(--ink-text);
  cursor: pointer; padding: 0; position: relative;
  transition: background-color .12s ease, color .12s ease, transform .08s ease;
  touch-action: manipulation;
}
.tb:hover { background: rgba(15, 23, 42, 0.06); }
.tb:active { transform: scale(0.94); }
.tb.active { background: var(--ink-accent-soft); color: var(--ink-accent); }
.tb:disabled { opacity: .32; cursor: default; background: transparent; transform: none; }
.tb:focus-visible { outline: 2px solid var(--ink-accent); outline-offset: -2px; }
.tb.color { width: 36px; }
.swatch {
  width: 22px; height: 22px; border-radius: 50%;
  box-shadow: inset 0 0 0 1px rgba(15, 23, 42, .18);
  transition: transform .12s ease;
}
.tb.color.active { background: transparent; }
.tb.color.active .swatch { transform: scale(1.12); box-shadow: 0 0 0 2px #fff, 0 0 0 4px var(--ink-accent); }
.swatch.rainbow { background: conic-gradient(#e5484d, #f5b400, #30a46c, #0090ff, #8e4ec6, #e5484d); }
.tb.custom input { position: absolute; inset: 0; opacity: 0; width: 100%; height: 100%; cursor: pointer; border: 0; padding: 0; }
.dot { border-radius: 50%; background: currentColor; display: block; }
.tb.danger.armed { background: #e5484d; color: #fff; }
/* Status popup (fill feedback, "Filling…"): same look as the demo's pen-mode toast. */
.popup {
  position: absolute; left: 50%; bottom: 16px; z-index: 5;
  transform: translateX(-50%) translateY(6px);
  background: #1f2328; color: #fff;
  padding: 8px 14px; border-radius: 10px;
  font-weight: 600; font-size: 14px; white-space: nowrap;
  box-shadow: 0 8px 24px rgba(0,0,0,.25);
  pointer-events: none; opacity: 0;
  transition: opacity .12s ease, transform .12s ease;
}
.popup.show { opacity: 1; transform: translateX(-50%) translateY(0); }
/* E1: eraser mode badge, eraser sizes, page background control + popover. */
.tb .badge {
  position: absolute; right: 3px; bottom: 3px;
  width: 14px; height: 14px; border-radius: 5px;
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--ink-surface); color: currentColor; fill: currentColor;
  box-shadow: 0 0 0 1px var(--ink-border);
}
.tb .badge svg { display: block; }
.group[hidden] { display: none; }
.ring { border-radius: 50%; border: 2px solid currentColor; box-sizing: border-box; display: block; }
.tb.bg .bg-swatch {
  position: absolute; left: 50%; top: 50%; width: 9px; height: 9px; margin: -1px 0 0 -5px;
  border-radius: 2px; box-shadow: inset 0 0 0 1px rgba(15, 23, 42, .25);
}
.popover {
  position: absolute; z-index: 6;
  background: var(--ink-surface);
  -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px);
  border: 1px solid var(--ink-border); border-radius: 12px;
  box-shadow: var(--ink-shadow);
  padding: 8px; color: var(--ink-text);
  user-select: none; -webkit-user-select: none;
}
.popover[hidden] { display: none; }
.pop-title { font-size: 12px; font-weight: 600; color: var(--ink-muted); margin: 0 4px 6px; }
.pop-grid { display: grid; grid-template-columns: repeat(5, 44px); gap: 2px; }
.pop-grid .tb.color { width: 44px; }
.pop-grid .swatch { width: 26px; height: 26px; border-radius: 7px; }
@media (prefers-color-scheme: dark) {
  :host {
    --ink-surface: rgba(30, 32, 38, 0.92);
    --ink-border: rgba(255, 255, 255, 0.10);
    --ink-text: #e6e8eb;
    --ink-stage: #17181c;
    --ink-accent: #8d8dff;
    --ink-accent-soft: rgba(141, 141, 255, 0.18);
  }
  .tb:hover { background: rgba(255, 255, 255, 0.08); }
}
`;
