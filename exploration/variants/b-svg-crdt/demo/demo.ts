/** Demo page wiring for variant B. */
import { WebSocketTransport, type InkCanvasElement, type PointerDebugInfo, type Peer, type Tool } from '../src/index.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ------------------------------------------------------------------ room & user
const params = new URLSearchParams(location.search);
const room = (params.get('room') || 'demo').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'demo';
const NAMES = ['Otter', 'Heron', 'Lynx', 'Panda', 'Koala', 'Falcon', 'Badger', 'Gecko', 'Marten', 'Puffin', 'Ibis', 'Fox'];
const ADJ = ['Teal', 'Amber', 'Coral', 'Indigo', 'Jade', 'Ruby', 'Saffron', 'Slate', 'Violet', 'Olive'];
const COLORS = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#14b8a6', '#06b6d4', '#3b82f6', '#6366f1', '#a855f7', '#ec4899'];
const pick = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)];
const store = {
  get(k: string) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k: string, v: string) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
let userName = store.get('ink-demo-name') || `${pick(ADJ)} ${pick(NAMES)}`;
const userColor = store.get('ink-demo-color') || pick(COLORS);
store.set('ink-demo-name', userName);
store.set('ink-demo-color', userColor);

$('room-name').textContent = room;
const shareUrl = new URL(location.href);
shareUrl.search = `?room=${encodeURIComponent(room)}`;
shareUrl.hash = '';
$('share-url').textContent = shareUrl.toString();
// If opened via localhost, show the LAN URL instead so it can be typed on a tablet.
if (/^(localhost|127\.|\[::1\])/.test(location.hostname)) {
  fetch('/api/info')
    .then((r) => r.json())
    .then((info: { lan?: string[]; port?: number }) => {
      if (info.lan?.length) $('share-url').textContent = `http://${info.lan[0]}:${location.port || info.port}/?room=${encodeURIComponent(room)}`;
    })
    .catch(() => {});
}
$('copy-url').addEventListener('click', async () => {
  const text = $('share-url').textContent ?? '';
  try {
    await navigator.clipboard.writeText(text); // secure contexts only
  } catch {
    // Plain http on a LAN: fall back to selecting the text.
    const r = document.createRange();
    r.selectNodeContents($('share-url'));
    const sel = getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    try { document.execCommand('copy'); } catch { /* ignore */ }
  }
  toast('Link copied');
});

const meName = $<HTMLInputElement>('me-name');
meName.value = userName;
$('me-dot').style.background = userColor;

// ------------------------------------------------------------------ main canvas
await customElements.whenDefined('ink-canvas');
const ink = $<InkCanvasElement>('ink');
const headless = $<InkCanvasElement>('ink-headless');
const user = () => ({ id: store.get('ink-canvas-user-id') ?? undefined, name: userName, color: userColor });
ink.color = '#1f2328';

function connect(el: InkCanvasElement) {
  el.connect(WebSocketTransport.forPage('/ws'), { room, user: user() }).catch((e) => {
    if (String(e?.message) !== 'disconnected') toast(`Connection failed: ${e?.message ?? e}`);
  });
}
connect(ink);

meName.addEventListener('change', () => {
  userName = meName.value.trim().slice(0, 32) || userName;
  meName.value = userName;
  store.set('ink-demo-name', userName);
  connect(ink); // reconnect with the new name (same room → document and undo history are kept)
  if (headlessConnected) connect(headless);
});

const statusEl = $('status');
const STATUS_TEXT: Record<string, string> = { connected: 'Live', connecting: 'Connecting…', disconnected: 'Offline' };
ink.addEventListener('ink-connection', (e) => {
  const { status } = (e as CustomEvent).detail;
  statusEl.dataset.status = status;
  statusEl.querySelector('span')!.textContent = STATUS_TEXT[status] ?? status;
});
ink.addEventListener('ink-peers', (e) => renderPeers((e as CustomEvent<{ peers: Peer[] }>).detail.peers));
ink.addEventListener('ink-error', (e) => console.warn('[ink-error]', (e as CustomEvent).detail));

function renderPeers(peers: Peer[]) {
  const el = $('peers');
  el.replaceChildren();
  for (const p of peers.slice(0, 6)) {
    const a = document.createElement('span');
    a.className = 'avatar';
    a.style.background = p.color;
    a.title = p.name;
    a.textContent = p.name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
    el.append(a);
  }
  const c = document.createElement('span');
  c.className = 'count';
  c.textContent = peers.length === 0 ? 'Only you' : `${peers.length} other${peers.length === 1 ? '' : 's'} online`;
  el.append(c);
}
renderPeers([]);

// ------------------------------------------------------------------ export / import
function download(name: string, blob: Blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
$('export-json').addEventListener('click', () =>
  download(`ink-${room}-${stamp()}.json`, new Blob([JSON.stringify(ink.toJSON(), null, 2)], { type: 'application/json' })),
);
$('export-svg').addEventListener('click', () => download(`ink-${room}-${stamp()}.svg`, new Blob([ink.exportSVG()], { type: 'image/svg+xml' })));
$('export-png').addEventListener('click', async () => {
  try {
    download(`ink-${room}-${stamp()}.png`, await ink.exportPNG({ scale: 2 }));
  } catch (e) {
    toast(`PNG export failed: ${(e as Error).message}`);
  }
});
$<HTMLInputElement>('import-file').addEventListener('change', async (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try {
    ink.loadJSON(JSON.parse(await file.text()));
    toast(`Imported ${ink.toJSON().objects.length} objects`);
  } catch (err) {
    toast(`Import failed: ${(err as Error).message}`);
  }
});

// ------------------------------------------------------------------ readonly / input mode
$<HTMLInputElement>('readonly').addEventListener('change', (e) => (ink.readonly = (e.target as HTMLInputElement).checked));
const modeSel = $<HTMLSelectElement>('input-mode');
modeSel.addEventListener('change', () => {
  ink.inputMode = modeSel.value;
  headless.inputMode = modeSel.value;
  updatePenPill();
});
const penPill = $('pen-state');
function updatePenPill() {
  const s = ink.penState;
  penPill.textContent = s.penDetected ? (s.mode === 'auto' ? 'pen mode: touch ignored' : 'pen detected') : 'no pen yet';
  penPill.classList.toggle('muted', !s.penDetected);
}
ink.addEventListener('ink-pen-detected', (e) => {
  updatePenPill();
  const n = (e as CustomEvent).detail.discardedTouchStrokes;
  toast(n ? `Pen detected — discarded ${n} palm touch${n > 1 ? 'es' : ''}` : 'Pen detected — touch input is now ignored');
});
$('reset-pen').addEventListener('click', () => {
  ink.resetPenDetection();
  headless.resetPenDetection();
  updatePenPill();
  toast('Pen detection reset — fingers draw again');
});

// ------------------------------------------------------------------ debug panel
const dbg = $('debug');
const dbgToggle = $<HTMLInputElement>('debug-toggle');
const rows = $('dbg-rows');
const showMoves = $<HTMLInputElement>('dbg-moves');
const showHover = $<HTMLInputElement>('dbg-hover');
const counts = { accepted: 0, rejected: 0 };
let log: PointerDebugInfo[] = [];
let renderQueued = false;
function setDebug(on: boolean) {
  dbg.hidden = !on;
  dbgToggle.checked = on;
  ink.debugPointer = on;
  headless.debugPointer = on;
  store.set('ink-demo-debug', on ? '1' : '0');
}
dbgToggle.addEventListener('change', () => setDebug(dbgToggle.checked));
$('dbg-close').addEventListener('click', () => setDebug(false));
$('dbg-clear').addEventListener('click', () => {
  log = [];
  counts.accepted = counts.rejected = 0;
  queueRender();
});
const onDebug = (e: Event) => {
  const d = (e as CustomEvent<PointerDebugInfo>).detail;
  if (d.type === 'pointerdown') {
    if (d.accepted) counts.accepted++;
    else counts.rejected++;
  }
  const isMove = d.type === 'pointermove';
  if (isMove && !showMoves.checked && d.accepted !== false) return;
  if (d.accepted === null && !isMove && !showHover.checked) return;
  if (isMove && d.accepted === null && !showHover.checked) return;
  log.push(d);
  if (log.length > 60) log.splice(0, log.length - 60);
  queueRender();
};
ink.addEventListener('ink-pointer-debug', onDebug);
headless.addEventListener('ink-pointer-debug', onDebug);
function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(renderDebug);
}
function renderDebug() {
  renderQueued = false;
  $('dbg-counts').textContent = `downs: ${counts.accepted} accepted · ${counts.rejected} rejected`;
  const s = ink.penState;
  const kv = (k: string, v: unknown) => `<span class="kv">${k}: <b>${v}</b></span>`;
  $('dbg-pen').innerHTML =
    kv('mode', s.mode) + kv('penDetected', s.penDetected) + kv('penDown', s.penDown) + kv('penHovering', s.penHovering) +
    kv('since pen', s.msSinceLastPen === null ? '–' : `${s.msSinceLastPen}ms`) + kv('touch window', s.windowActive ? 'BLOCKING' : 'open') +
    kv('grace', `${s.graceMs}ms`) + kv('retro', `${s.retroMs}ms`);
  const frag = document.createDocumentFragment();
  for (let i = log.length - 1; i >= 0; i--) {
    const d = log[i];
    const tr = document.createElement('tr');
    tr.className = d.accepted === true ? 'ok' : d.accepted === false ? 'no' : 'info';
    const cells = [
      String(d.time % 100000),
      d.type.replace('pointer', ''),
      `<span class="t-${d.pointerType}">${d.pointerType}</span>`,
      String(d.pointerId),
      d.pressure.toFixed(2),
      `${round1(d.width)}×${round1(d.height)}`,
      String(d.buttons),
      d.isPrimary ? 'y' : 'n',
      d.accepted === true ? 'ACCEPT' : d.accepted === false ? 'REJECT' : '·',
      escapeHtml(d.reason),
    ];
    tr.innerHTML = cells.map((c, j) => `<td class="${j === 8 ? 'verdict' : j === 9 ? 'reason' : ''}">${c}</td>`).join('');
    frag.append(tr);
  }
  rows.replaceChildren(frag);
}
const round1 = (v: number) => Math.round(v * 10) / 10;
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
setInterval(() => !dbg.hidden && queueRender(), 250);
setDebug(store.get('ink-demo-debug') === '1' || params.has('debug'));

// ------------------------------------------------------------------ tabs + headless example
let headlessConnected = false;
function selectTab(which: 'main' | 'headless') {
  $('tab-main').setAttribute('aria-selected', String(which === 'main'));
  $('tab-headless').setAttribute('aria-selected', String(which === 'headless'));
  $('panel-main').hidden = which !== 'main';
  $('panel-headless').hidden = which !== 'headless';
  if (which === 'headless' && !headlessConnected) {
    headlessConnected = true;
    connect(headless);
  }
  history.replaceState(null, '', which === 'headless' ? '#headless' : location.pathname + location.search);
}
$('tab-main').addEventListener('click', () => selectTab('main'));
$('tab-headless').addEventListener('click', () => selectTab('headless'));
if (location.hash === '#headless') selectTab('headless');

const hTools = $('h-tools');
const toolButtons = new Map<Tool, HTMLButtonElement>();
for (const [tool, label] of [['pen', 'Pen'], ['eraser', 'Eraser'], ['line', 'Line'], ['rect', 'Rect'], ['ellipse', 'Ellipse'], ['text', 'Text'], ['select', 'Select']] as [Tool, string][]) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.addEventListener('click', () => (headless.tool = tool));
  toolButtons.set(tool, b);
  hTools.append(b);
}
const hColors = $('h-colors');
const colorButtons: HTMLButtonElement[] = [];
for (const c of ['#111827', '#dc2626', '#2563eb', '#16a34a', '#f59e0b']) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'swatch';
  b.title = c;
  b.dataset.color = c;
  b.innerHTML = `<span style="background:${c}"></span>`;
  b.addEventListener('click', () => (headless.color = c));
  colorButtons.push(b);
  hColors.append(b);
}
const hWidth = $<HTMLInputElement>('h-width');
hWidth.addEventListener('input', () => {
  headless.strokeWidth = Number(hWidth.value);
});
function syncHeadlessUI() {
  for (const [t, b] of toolButtons) b.setAttribute('aria-pressed', String(headless.tool === t));
  for (const b of colorButtons) b.setAttribute('aria-pressed', String(b.dataset.color === headless.color));
  hWidth.value = String(headless.strokeWidth);
  $('h-width-out').textContent = String(headless.strokeWidth);
}
headless.color = '#111827';
syncHeadlessUI();
headless.addEventListener('ink-tool-change', syncHeadlessUI);
headless.addEventListener('ink-history-change', (e) => {
  const { canUndo, canRedo } = (e as CustomEvent).detail;
  $<HTMLButtonElement>('h-undo').disabled = !canUndo;
  $<HTMLButtonElement>('h-redo').disabled = !canRedo;
});
headless.addEventListener('ink-change', () => ($('h-info').textContent = `${headless.toJSON().objects.length} objects`));
headless.addEventListener('ink-selection-change', (e) => {
  $<HTMLButtonElement>('h-delete').disabled = (e as CustomEvent).detail.ids.length === 0;
});
$<HTMLButtonElement>('h-delete').disabled = true;
$('h-undo').addEventListener('click', () => headless.undo());
$('h-redo').addEventListener('click', () => headless.redo());
$('h-delete').addEventListener('click', () => headless.deleteSelection());
$('h-clear').addEventListener('click', () => headless.clear());

// ------------------------------------------------------------------ toast
let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(text: string) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

// Expose for console experiments.
Object.assign(globalThis, { ink, headless });
