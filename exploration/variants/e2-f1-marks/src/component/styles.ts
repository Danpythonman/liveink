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
.fill-busy {
  position: absolute; z-index: 4; left: 50%; top: 10px; transform: translateX(-50%);
  padding: 4px 12px; border-radius: 999px;
  background: rgba(31, 35, 40, 0.82); color: #fff;
  font: 600 12px/1.4 ui-sans-serif, system-ui, sans-serif;
  pointer-events: none;
  animation: ink-fill-pulse 1s ease-in-out infinite;
}
.fill-busy[hidden] { display: none; }
@keyframes ink-fill-pulse { 50% { opacity: .55; } }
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
:host(:not([toolbar])) .toolbar, :host([readonly]) .toolbar { display: none; }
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
.group[hidden] { display: none; }
.mode-badge {
  position: absolute; right: 3px; bottom: 3px;
  font: 700 8.5px/1 ui-sans-serif, system-ui, sans-serif; letter-spacing: .02em;
  padding: 1.5px 3px; border-radius: 4px;
  background: var(--ink-text); color: var(--ink-surface);
  pointer-events: none;
}
.tb.active .mode-badge { background: var(--ink-accent); color: #fff; }
.ring { border-radius: 50%; display: block; box-shadow: inset 0 0 0 1.6px currentColor; }
.tb.bg .bg-swatch {
  position: absolute; left: 50%; top: 55%; transform: translate(-50%, -50%);
  width: 10px; height: 10px; border-radius: 2px;
  box-shadow: inset 0 0 0 1px rgba(15, 23, 42, .25);
}
.bg-popover {
  position: absolute; z-index: 6;
  padding: 8px 10px 10px;
  background: var(--ink-surface);
  -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px);
  border: 1px solid var(--ink-border);
  border-radius: 14px;
  box-shadow: var(--ink-shadow);
  color: var(--ink-text);
  animation: ink-pop-in .12s ease-out;
}
.bg-popover[hidden] { display: none; }
.pop-title { font: 650 12px/1.3 ui-sans-serif, system-ui, sans-serif; color: var(--ink-muted); margin: 0 2px 6px; }
.pop-grid { display: grid; grid-template-columns: repeat(5, 44px); gap: 2px; }
.pop-grid .tb.color { width: 44px; }
.ink-toast {
  position: absolute; z-index: 5; left: 50%; top: 12px; transform: translateX(-50%);
  padding: 6px 14px; border-radius: 999px;
  background: rgba(31, 35, 40, 0.86); color: #fff;
  font: 600 13px/1.4 ui-sans-serif, system-ui, sans-serif;
  pointer-events: none; white-space: nowrap;
  animation: ink-pop-in .14s ease-out;
}
.ink-toast[hidden] { display: none; }
@keyframes ink-pop-in { from { opacity: 0; transform: translateX(-50%) translateY(-4px); } }
.bg-popover { animation-name: ink-pop-fade; }
@keyframes ink-pop-fade { from { opacity: 0; } }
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
