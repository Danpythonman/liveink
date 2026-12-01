// Demo page wiring for variant D.
import { DEFAULT_PALM_CONFIG, WebSocketTransport, type InkCanvasElement, type PalmConfig, type PointerDebugDetail } from '../client/index.js';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const ink = $('ink') as InkCanvasElement;
const params = new URLSearchParams(location.search);
const room = (params.get('room') || 'demo').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'demo';
const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

const store = {
  get(k: string): string | null {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k: string, v: string) {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* private mode */
    }
  },
};

// ---- room / share / connection
$('room').textContent = room;
$('share').textContent = `${location.origin}${location.pathname}?room=${encodeURIComponent(room)}`;
const nameInput = $<HTMLInputElement>('name');
nameInput.value = params.get('name') || store.get('ink-demo-name') || `User-${Math.floor(Math.random() * 900 + 100)}`;
store.set('ink-demo-name', nameInput.value);

let online = true;
const connect = () => ink.connect(new WebSocketTransport(wsUrl), { room, user: { name: nameInput.value } });
void connect();
nameInput.addEventListener('change', () => {
  store.set('ink-demo-name', nameInput.value);
  if (online) void connect();
});
$('offline').addEventListener('click', () => {
  online = !online;
  if (online) void connect();
  else ink.disconnect();
  $('offline').textContent = online ? 'Go offline' : 'Go online';
});

ink.addEventListener('ink-connection', (e) => {
  const s = (e as CustomEvent).detail.status as string;
  const el = $('status');
  el.textContent = s;
  el.className = `status ${s}`;
});
ink.addEventListener('ink-peers', (e) => {
  const peers = (e as CustomEvent).detail.peers as { name: string; self: boolean }[];
  $('peers').textContent = `${peers.length} peer${peers.length === 1 ? '' : 's'}: ${peers.map((p) => p.name + (p.self ? ' (you)' : '')).join(', ')}`;
});
const showPen = () => ($('pen').textContent = `pen: ${ink.penDetected ? 'DETECTED (touch ignored in auto)' : 'not detected'}`);
ink.addEventListener('ink-pen-detected', showPen);

// ---- export / import
function download(name: string, blob: Blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$('exportJson').addEventListener('click', () =>
  download(`${room}.json`, new Blob([JSON.stringify(ink.toJSON(), null, 1)], { type: 'application/json' })),
);
$('exportSvg').addEventListener('click', () => download(`${room}.svg`, new Blob([ink.exportSVG()], { type: 'image/svg+xml' })));
$('exportPng').addEventListener('click', async () => {
  try {
    download(`${room}.png`, await ink.exportPNG({ scale: 2 }));
  } catch (err) {
    alert(`PNG export failed: ${err}`);
  }
});
const file = $<HTMLInputElement>('importFile');
$('importJson').addEventListener('click', () => file.click());
file.addEventListener('change', async () => {
  const f = file.files?.[0];
  file.value = '';
  if (!f) return;
  try {
    ink.loadJSON(JSON.parse(await f.text()));
  } catch (err) {
    alert(`Import failed: ${(err as Error).message}`);
  }
});

// ---- readonly / input mode
const ro = $<HTMLInputElement>('readonly');
ro.addEventListener('change', () => (ink.readonly = ro.checked));
const mode = $<HTMLSelectElement>('inputMode');
mode.addEventListener('change', () => (ink.inputMode = mode.value as InkCanvasElement['inputMode']));

// ---- headless example: built-in toolbar hidden, custom buttons drive the API
const headless = $('headless');
$<HTMLInputElement>('headlessToggle').addEventListener('change', (e) => {
  const on = (e.target as HTMLInputElement).checked;
  headless.classList.toggle('on', on);
  ink.toggleAttribute('toolbar', !on);
});
headless.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  if (b.dataset.tool) ink.tool = b.dataset.tool as InkCanvasElement['tool'];
  if (b.dataset.color) ink.color = b.dataset.color;
});
const syncHeadless = () => {
  headless.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === ink.tool)));
  $('hWidth').textContent = `${ink.strokeWidth}px`;
  $<HTMLButtonElement>('hUndo').disabled = !ink.canUndo();
  $<HTMLButtonElement>('hRedo').disabled = !ink.canRedo();
};
ink.addEventListener('ink-tool-change', syncHeadless);
ink.addEventListener('ink-history-change', syncHeadless);
$('hThinner').addEventListener('click', () => (ink.strokeWidth = Math.max(1, ink.strokeWidth / 2)));
$('hThicker').addEventListener('click', () => (ink.strokeWidth = Math.min(64, ink.strokeWidth * 2)));
$('hUndo').addEventListener('click', () => ink.undo());
$('hRedo').addEventListener('click', () => ink.redo());
$('hDelete').addEventListener('click', () => ink.deleteSelection());
$('hClear').addEventListener('click', () => ink.clear());
syncHeadless();

// ---- palm rejection tuning (persisted per device)
const palmFields: { key: keyof PalmConfig; label: string; hint: string }[] = [
  { key: 'stickyPenMode', label: 'Sticky pen mode', hint: 'spec rule; turn off only to experiment' },
  { key: 'sizeFilter', label: 'Contact-size filter', hint: '' },
  { key: 'maxContactSize', label: 'Max finger size (px)', hint: 'touch w/h above this = palm' },
  { key: 'minReportedSize', label: 'Size unreported ≤ (px)', hint: 'browsers often report 0 or 1' },
  { key: 'secondContactWindowMs', label: '2nd-contact cancel window (ms)', hint: '0 = off' },
  { key: 'hoverBlockMs', label: 'Pen-near block (ms)', hint: 'after last pen hover/move; 0 = off' },
];
let palm: PalmConfig = { ...DEFAULT_PALM_CONFIG };
try {
  palm = { ...palm, ...JSON.parse(store.get('ink-demo-palm') || '{}') };
} catch {
  /* ignore */
}
ink.palmConfig = palm;
const palmBox = $('palm');
for (const f of palmFields) {
  const label = document.createElement('label');
  const input = document.createElement('input');
  const v = palm[f.key];
  if (typeof v === 'boolean') {
    input.type = 'checkbox';
    input.checked = v;
  } else {
    input.type = 'number';
    input.min = '0';
    input.value = String(v);
  }
  input.addEventListener('change', () => {
    const val = input.type === 'checkbox' ? input.checked : Number(input.value);
    palm = { ...palm, [f.key]: val };
    ink.palmConfig = palm;
    store.set('ink-demo-palm', JSON.stringify(palm));
  });
  label.append(input, ` ${f.label}`);
  if (f.hint) label.title = f.hint;
  palmBox.append(label);
}
const resetPalm = document.createElement('button');
resetPalm.textContent = 'Defaults';
resetPalm.addEventListener('click', () => {
  store.set('ink-demo-palm', '{}');
  location.reload();
});
palmBox.append(resetPalm);

// ---- debug panel
const log = $('log');
const showMoves = $<HTMLInputElement>('dbgMoves');
const showHover = $<HTMLInputElement>('dbgHover');
const panel = $<HTMLDetailsElement>('debugPanel');
const MAX_ROWS = 60;
let queued: PointerDebugDetail[] = [];
let raf = 0;
ink.addEventListener('ink-pointer', (e) => {
  if (!panel.open) return;
  const d = (e as CustomEvent<PointerDebugDetail>).detail;
  if (d.phase === 'move' && !showMoves.checked) return;
  if (d.phase === 'hover' && !showHover.checked) return;
  queued.push(d);
  if (!raf)
    raf = requestAnimationFrame(() => {
      raf = 0;
      const rows = queued.slice(-MAX_ROWS);
      queued = [];
      for (const r of rows) {
        const tr = document.createElement('tr');
        tr.className = r.phase === 'stroke-cancel' ? 'cancel no' : r.accepted ? 'ok' : 'no';
        const t = new Date(r.time);
        const cells = [
          `${t.toLocaleTimeString([], { hour12: false })}.${String(t.getMilliseconds()).padStart(3, '0')}`,
          r.phase,
          r.pointerType,
          String(r.pointerId),
          r.pressure.toFixed(2),
          `${+r.width.toFixed(1)}×${+r.height.toFixed(1)}`,
          String(r.buttons),
          r.isPrimary ? 'yes' : 'no',
          r.accepted ? 'accepted' : 'rejected',
          r.reason,
        ];
        cells.forEach((c, i) => {
          const td = document.createElement('td');
          td.textContent = c;
          if (i === 8) td.className = 'res';
          tr.append(td);
        });
        log.prepend(tr);
      }
      while (log.children.length > MAX_ROWS) log.lastElementChild!.remove();
      showPen();
    });
});
$('dbgClear').addEventListener('click', () => (log.textContent = ''));
$('resetPen').addEventListener('click', () => {
  ink.resetPenDetection();
  showPen();
});
