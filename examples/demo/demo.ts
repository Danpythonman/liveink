import { WebSocketTransport, FILL_PARAMS, type InkCanvasElement, type PointerDebugInfo, type PeerInfo, type Tool, type InputMode, type FillInfo, type EraseInfo, type EraserMode, type InkDocument } from '@liveink/canvas';
import { fillPreset } from './fill-preset.js';

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const ink = $<InkCanvasElement>('#ink');
const ink2 = $<InkCanvasElement>('#ink2');

const params = new URLSearchParams(location.search);
const room = (params.get('room') || 'demo').slice(0, 128);
const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

// ------------------------------------------------------------ share link

$('#room-name').textContent = room;
const shareA = $<HTMLAnchorElement>('#share-url');
function setShare(origin: string) {
  const url = `${origin}${location.pathname}?room=${encodeURIComponent(room)}`;
  shareA.href = url;
  shareA.textContent = url.replace(/^https?:\/\//, '');
}
setShare(location.origin);
if (/^(localhost|127\.|\[::1\])/.test(location.hostname)) {
  // Opened on the server machine: show the LAN address so it can be typed on a tablet.
  fetch('/api/info')
    .then((r) => r.json())
    .then((info: { addresses?: string[] }) => {
      const a = info.addresses?.[0];
      if (a) setShare(`${location.protocol}//${a}:${location.port || 80}`);
    })
    .catch(() => {});
}
$('#copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(shareA.href);
    toast('Link copied');
  } catch {
    // Clipboard API needs a secure context; fall back to selecting the text.
    const r = document.createRange();
    r.selectNodeContents(shareA);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(r);
    toast('Select + copy the link');
  }
});

function toast(msg: string) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 1600);
}

// ------------------------------------------------------------ connection + presence

const statusEl = $('#status');
const statusText = $('#status-text');
const labels: Record<string, string> = { disconnected: 'offline', connecting: 'connecting…', connected: 'syncing…', synced: 'live' };
ink.addEventListener('ink-connection', (e) => {
  const d = (e as CustomEvent).detail as { status: string; retryInMs?: number };
  statusEl.dataset.status = d.status;
  statusText.textContent = labels[d.status] + (d.status === 'connecting' && d.retryInMs ? ` (retry ${Math.round(d.retryInMs / 100) / 10}s)` : '');
});
ink.addEventListener('ink-peers', (e) => renderPeers((e as CustomEvent).detail.peers as PeerInfo[]));
function renderPeers(peers: PeerInfo[]) {
  const el = $('#peers');
  el.innerHTML = '';
  for (const p of peers.slice(0, 6)) {
    const d = document.createElement('div');
    d.className = 'peer';
    d.style.background = p.color;
    d.title = p.name;
    d.textContent = p.name
      .split(/\s+/)
      .map((w) => w[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();
    el.appendChild(d);
  }
  const c = document.createElement('span');
  c.className = 'count';
  c.textContent = peers.length === 0 ? 'no one else here' : `${peers.length} other${peers.length > 1 ? 's' : ''} here`;
  el.appendChild(c);
}
renderPeers([]);
ink.addEventListener('ink-error', (e) => toast(`Sync error: ${(e as CustomEvent).detail.message}`));

ink.connect(new WebSocketTransport(wsUrl), { room }).catch((err) => toast(String(err)));

// ------------------------------------------------------------ controls

function download(name: string, blob: Blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
$('#export-json').addEventListener('click', async () => (await ink.whenErased(), download(`ink-${room}-${stamp()}.json`, new Blob([JSON.stringify(ink.toJSON(), null, 1)], { type: 'application/json' }))));
$('#export-svg').addEventListener('click', async () => (await ink.whenErased(), download(`ink-${room}-${stamp()}.svg`, new Blob([ink.exportSVG()], { type: 'image/svg+xml' }))));
$('#export-png').addEventListener('click', async () => (await ink.whenErased(), download(`ink-${room}-${stamp()}.png`, await ink.exportPNG({ scale: 2 }))));
$('#export-history').addEventListener('click', async () => (await ink.whenErased(), download(`ink-${room}-${stamp()}-history.json`, new Blob([JSON.stringify(ink.exportHistory())], { type: 'application/json' }))));
$('#export-gif').addEventListener('click', async () => {
  const btn = $<HTMLButtonElement>('#export-gif');
  btn.disabled = true;
  try {
    const gif = await ink.exportGIF({ speed: 2, maxPause: 500, onProgress: (f) => (btn.textContent = `GIF ${Math.round(f * 100)}%`) });
    const url = URL.createObjectURL(gif);
    $<HTMLImageElement>('#gif-preview').src = url;
    const a = $<HTMLAnchorElement>('#gif-download');
    a.href = url;
    a.download = `ink-${room}-${stamp()}.gif`;
    $<HTMLDialogElement>('#gif-dialog').showModal();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Export GIF';
  }
});
$<HTMLInputElement>('#import-json').addEventListener('change', async (e) => {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  input.value = '';
  if (!f) return;
  try {
    ink.loadJSON(JSON.parse(await f.text()));
    toast(`Imported ${ink.objectCount} objects`);
  } catch (err) {
    toast('Import failed: ' + (err as Error).message);
  }
});
$('#load-fill-test').addEventListener('click', () => {
  ink.loadJSON(fillPreset());
  ink.tool = 'fill';
  toast('Fill test loaded — tap inside each item');
});
$('#load-stress').addEventListener('click', () => {
  ink.loadJSON(stressDoc(3000));
  ink.tool = 'eraser';
  toast('3000 strokes loaded — rub with the eraser');
});

/** N random scribble strokes (30 points, width 4) over the page, deterministic. */
function stressDoc(n: number): InkDocument {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const colors = ['#1f2328', '#e5484d', '#0090ff', '#30a46c', '#8e4ec6'];
  const objects: InkDocument['objects'] = [];
  for (let i = 0; i < n; i++) {
    let x = 40 + rnd() * 1520, y = 40 + rnd() * 920, a = rnd() * Math.PI * 2;
    const points: number[] = [];
    for (let k = 0; k < 30; k++) {
      points.push(Math.round(x * 100) / 100, Math.round(y * 100) / 100);
      a += (rnd() - 0.5) * 0.9;
      x = Math.min(1590, Math.max(10, x + Math.cos(a) * 6));
      y = Math.min(990, Math.max(10, y + Math.sin(a) * 6));
    }
    objects.push({ id: 's' + i.toString(36).padStart(5, '0'), type: 'stroke', author: 'stress', color: colors[i % colors.length]!, z: i + 1, width: 4, points });
  }
  return { format: 'ink-canvas', version: 1, width: 1600, height: 1000, background: ink.background, objects };
}

$<HTMLInputElement>('#readonly').addEventListener('change', (e) => (ink.readonly = (e.target as HTMLInputElement).checked));
const modeSel = $<HTMLSelectElement>('#input-mode');
modeSel.addEventListener('change', () => {
  ink.inputMode = modeSel.value as InputMode;
  ink2.inputMode = modeSel.value as InputMode;
  updatePenBadge();
});
$<HTMLInputElement>('#offline').addEventListener('change', (e) => {
  const t = ink.transport as WebSocketTransport | null;
  if (!t) return;
  if ((e.target as HTMLInputElement).checked) t.pause();
  else t.resume();
});

const penBadge = $('#pen-badge');
function updatePenBadge() {
  penBadge.hidden = !(ink.penDetected && ink.inputMode === 'auto');
  const m = $('#dbg-mode');
  m.textContent = ink.inputMode === 'auto' ? (ink.penDetected ? 'auto · PEN MODE (touch ignored)' : 'auto · no pen yet (touch draws)') : ink.inputMode;
}
ink.addEventListener('ink-pen-detected', () => {
  updatePenBadge();
  toast('Pen detected — touch input is now ignored');
});
updatePenBadge();

// ------------------------------------------------------------ tabs + headless example

let headlessConnected = false;
const hlog = $('#h-log');
function logApi(s: string) {
  const li = document.createElement('li');
  li.textContent = s;
  hlog.prepend(li);
  while (hlog.children.length > 60) hlog.lastElementChild!.remove();
}
document.querySelectorAll<HTMLButtonElement>('.tab').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((x) => {
      x.classList.toggle('active', x === b);
      x.setAttribute('aria-selected', String(x === b));
    });
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + b.dataset.tab));
    if (b.dataset.tab === 'headless' && !headlessConnected) {
      headlessConnected = true;
      const u = ink.userInfo;
      ink2.connect(new WebSocketTransport(wsUrl), { room, user: { id: u.id, name: u.name + ' (headless)', color: u.color } });
    }
  }),
);
const toolBtns = document.querySelectorAll<HTMLButtonElement>('[data-tool]');
const syncTools = () => toolBtns.forEach((b) => b.classList.toggle('active', b.dataset.tool === ink2.tool));
toolBtns.forEach((b) => b.addEventListener('click', () => (ink2.tool = b.dataset.tool as Tool)));
document.querySelectorAll<HTMLButtonElement>('[data-color]').forEach((b) => b.addEventListener('click', () => (ink2.color = b.dataset.color!)));
$<HTMLInputElement>('#h-width').addEventListener('input', (e) => (ink2.strokeWidth = Number((e.target as HTMLInputElement).value)));
const hUndo = $<HTMLButtonElement>('#h-undo'), hRedo = $<HTMLButtonElement>('#h-redo'), hDel = $<HTMLButtonElement>('#h-delete');
hUndo.addEventListener('click', () => ink2.undo());
hRedo.addEventListener('click', () => ink2.redo());
hDel.addEventListener('click', () => ink2.deleteSelection());
$('#h-clear').addEventListener('click', () => ink2.clear());
const hMode = $<HTMLSelectElement>('#h-eraser-mode');
hMode.addEventListener('change', () => (ink2.eraserMode = hMode.value as EraserMode));
$<HTMLInputElement>('#h-eraser-size').addEventListener('input', (e) => (ink2.eraserSize = Number((e.target as HTMLInputElement).value)));
const hBg = $<HTMLInputElement>('#h-bg');
hBg.addEventListener('change', () => ink2.setBackground(hBg.value));
ink2.addEventListener('ink-eraser-change', (e) => {
  const d = (e as CustomEvent).detail;
  hMode.value = d.mode;
  logApi(`ink-eraser-change ${d.mode} ${d.size}`);
});
ink2.addEventListener('ink-background-change', (e) => {
  const d = (e as CustomEvent).detail;
  if (/^#[0-9a-f]{6}$/i.test(d.background)) hBg.value = d.background;
  logApi(`ink-background-change ${d.background} (${d.origin})`);
});
ink2.addEventListener('ink-erase', (e) => {
  const d = (e as CustomEvent).detail as EraseInfo;
  logApi(`ink-erase −${d.removed} +${d.added} ~${d.updated} in ${d.commitMs} ms`);
});
$('#h-svg').addEventListener('click', () => {
  const out = $('#h-svg-out');
  out.hidden = !out.hidden;
  out.textContent = ink2.exportSVG();
});
const syncHist = () => {
  hUndo.disabled = !ink2.canUndo();
  hRedo.disabled = !ink2.canRedo();
  hDel.disabled = ink2.selectedIds.length === 0;
};
ink2.addEventListener('ink-tool-change', (e) => {
  syncTools();
  logApi(`ink-tool-change ${(e as CustomEvent).detail.tool}`);
});
ink2.addEventListener('ink-history-change', (e) => {
  syncHist();
  logApi(`ink-history-change ${JSON.stringify((e as CustomEvent).detail)}`);
});
ink2.addEventListener('ink-selection-change', (e) => {
  syncHist();
  logApi(`ink-selection-change ${(e as CustomEvent).detail.ids.length} selected`);
});
ink2.addEventListener('ink-change', (e) => {
  const d = (e as CustomEvent).detail;
  logApi(`ink-change ${d.origin} +${d.added.length} ~${d.updated.length} -${d.removed.length}`);
});
ink2.addEventListener('ink-connection', (e) => logApi(`ink-connection ${(e as CustomEvent).detail.status}`));
ink2.addEventListener('ink-peers', (e) => logApi(`ink-peers ${(e as CustomEvent).detail.count}`));
syncTools();
syncHist();

// ------------------------------------------------------------ debug panel

const dbg = $('#debug');
const rows = $('#dbg-rows');
const log: PointerDebugInfo[] = [];
const counts = new Map<string, { ok: number; no: number }>();
const lastMoveLogged = new Map<number, { t: number; accepted: boolean }>();
let rowsDirty = false;

$('#toggle-debug').addEventListener('click', () => setDebug(dbg.hasAttribute('hidden')));
$('#dbg-close').addEventListener('click', () => setDebug(false));
$('#dbg-min').addEventListener('click', () => dbg.classList.toggle('min'));
// Drag the panel by its header so it never permanently covers the drawing.
{
  const head = $('#dbg-head');
  let drag: { id: number; dx: number; dy: number } | null = null;
  head.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('button')) return;
    const r = dbg.getBoundingClientRect();
    drag = { id: e.pointerId, dx: e.clientX - r.left, dy: e.clientY - r.top };
    head.setPointerCapture(e.pointerId);
  });
  head.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const x = Math.min(Math.max(0, e.clientX - drag.dx), innerWidth - 80);
    const y = Math.min(Math.max(0, e.clientY - drag.dy), innerHeight - 40);
    Object.assign(dbg.style, { left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
  });
  const end = () => (drag = null);
  head.addEventListener('pointerup', end);
  head.addEventListener('pointercancel', end);
}
$('#dbg-clear').addEventListener('click', () => {
  log.length = 0;
  counts.clear();
  ink.resetStats();
  rowsDirty = true;
});
$('#dbg-reset-pen').addEventListener('click', () => {
  ink.resetPenDetection();
  ink2.resetPenDetection();
  updatePenBadge();
  toast('Pen detection reset — touch draws again until a pen is seen');
});
function setDebug(on: boolean) {
  dbg.hidden = !on;
  ink.pointerDebug = on;
  ink2.pointerDebug = on;
  if (params.get('debug') !== null || on) updateStats();
}
const opt = (id: string, fn: (v: boolean) => void) => $<HTMLInputElement>(id).addEventListener('change', (e) => fn((e.target as HTMLInputElement).checked));
opt('#opt-predict', (v) => (ink.predict = ink2.predict = v));
opt('#opt-coalesce', (v) => (ink.coalesce = ink2.coalesce = v));
opt('#opt-lowlat', (v) => (ink.lowLatency = ink2.lowLatency = v));
opt('#opt-raw', (v) => (ink.rawUpdate = ink2.rawUpdate = v));

document.addEventListener('ink-pointer', (e) => {
  const d = (e as CustomEvent).detail as PointerDebugInfo;
  const isMove = d.type === 'pointermove';
  if (isMove) {
    const lm = lastMoveLogged.get(d.pointerId);
    if (lm && d.timeStamp - lm.t < 50 && lm.accepted === d.accepted) return;
    lastMoveLogged.set(d.pointerId, { t: d.timeStamp, accepted: d.accepted });
  } else {
    const c = counts.get(d.pointerType) ?? { ok: 0, no: 0 };
    if (d.type === 'pointerdown') {
      if (d.accepted) c.ok++;
      else c.no++;
      counts.set(d.pointerType, c);
    }
  }
  log.unshift(d);
  if (log.length > 60) log.length = 60;
  rowsDirty = true;
  if (d.type === 'pointerdown' && d.pointerType === 'pen') updatePenBadge();
});

function renderRows() {
  if (rowsDirty && !dbg.hidden) {
    rowsDirty = false;
    const f = (n: number) => (Math.round(n * 100) / 100).toString();
    rows.innerHTML = log
      .map(
        (d) =>
          `<tr><td>${d.type.replace('pointer', '')}</td><td>${d.pointerType}</td><td>${d.pointerId}</td><td>${f(d.pressure)}</td><td>${f(d.width)}×${f(d.height)}</td><td>${d.buttons}</td><td>${d.isPrimary ? 'Y' : 'n'}</td><td>${d.coalesced}/${d.predicted}</td><td class="reason ${d.accepted ? 'ok' : 'no'}">${d.accepted ? '✓' : '✗'} ${d.reason}</td></tr>`,
      )
      .join('');
    $('#dbg-counts').textContent =
      'pointerdown accepted/rejected: ' + ([...counts].map(([k, v]) => `${k} ${v.ok}/${v.no}`).join(' · ') || '–');
  }
  requestAnimationFrame(renderRows);
}
requestAnimationFrame(renderRows);

// ------------------------------------------------------------ fill debug

const P = FILL_PARAMS;
$('#fl-params').textContent =
  `resolution 1/${P.scale} unit · outline = width/2 + ${P.gapEps} (gaps < ~${(2 * P.gapEps).toFixed(1)} sealed) · curve tol ${P.curveTol} · ` +
  `arc tol ${P.arcTol} · tuck ${P.tuck} · simplify ${P.simplify} · window ${P.windowStart}×${P.windowGrowth}ⁿ · tiles ${P.tile} · fill-rule ${P.fillRule}`;
function showFill(f: FillInfo) {
  $('#fl-ms').textContent = `${f.ms.toFixed(1)} ms`;
  $('#fl-compute').textContent = f.computeMs ? `${f.computeMs.toFixed(1)} ms` : '– (fast path)';
  $('#fl-outcome').textContent = f.outcome + (f.detail ? ` · ${f.detail}` : '');
  $('#fl-edge').textContent = f.outcome === 'new' || f.outcome === 'shape' ? (f.touchedEdge ? 'yes' : 'no') : '–';
  $('#fl-size').textContent = f.bytes ? `${(f.bytes / 1024).toFixed(1)} KiB (JSON)` : '–';
  $('#fl-verts').textContent = f.rings ? `${f.rings} / ${f.vertices}` : '–';
  $('#fl-win').textContent = f.windows ? `${f.windows} / ${f.objectsConsidered}` : '–';
  $('#fl-worker').textContent = f.worker ? 'Web Worker' : 'main thread';
}
ink.addEventListener('ink-fill', (e) => showFill((e as CustomEvent).detail as FillInfo));
function showErase(d: EraseInfo) {
  $('#er-commit').textContent = `${d.commitMs.toFixed(1)} ms (${d.planMs.toFixed(1)} ms)`;
  $('#er-cut').textContent = `${d.strokesCut} / ${d.shapesCut} / ${d.inkshapesCut} / ${d.fillsCut} / ${d.textsDeleted}`;
  $('#er-shapes').textContent = `${d.inkshapesAdded} / ${d.outlineVertices}`;
  $('#er-edits').textContent = `${d.removed} / ${d.added} / ${d.updated}`;
  $('#er-cand').textContent = `${d.candidates} / ${d.pathPoints}`;
}
ink.addEventListener('ink-erase', (e) => showErase((e as CustomEvent).detail as EraseInfo));

function updateStats() {
  if (dbg.hidden) return;
  const s = ink.getStats();
  const ms = (x: { avg: number; p95: number; n: number }) => (x.n ? `${x.avg.toFixed(1)} / ${x.p95.toFixed(1)} ms` : '–');
  $('#st-draw').textContent = ms(s.inputToDraw);
  $('#st-present').textContent = ms(s.inputToPresent);
  $('#st-frame').textContent = s.frameInterval.n ? `${s.frameInterval.avg.toFixed(1)} ms (${Math.round(1000 / s.frameInterval.avg)} fps)` : '–';
  $('#st-eps').textContent = String(s.eventsPerSecond);
  $('#st-coal').textContent = s.coalescedPerEvent.n ? `${s.coalescedPerEvent.avg.toFixed(2)} (max ${s.coalescedPerEvent.max})` : '–';
  $('#st-render').textContent = `${s.staticRenderMs.avg.toFixed(1)} / ${s.liveRenderMs.avg.toFixed(2)} ms`;
  $('#st-rtt').textContent = s.rtt >= 0 ? `${s.rtt} ms` : '–';
  $('#st-objs').textContent = String(s.objects);
  $('#er-mode').textContent = `${s.eraser.mode} · ${s.eraser.size}`;
  $('#er-mask').textContent = s.eraseMaskMs.n ? `${s.eraseMaskMs.avg.toFixed(2)} / ${s.eraseMaskMs.p95.toFixed(2)} ms` : '–';
  $('#er-bg').textContent = s.background;
  const feats: Array<[string, boolean]> = [
    ['getCoalescedEvents' + (!s.features.coalesced && !isSecureContext ? ' (needs https)' : ''), s.features.coalesced],
    ['getPredictedEvents', s.features.predicted],
    ['desynchronized canvas', s.features.desynchronized],
    ['pointerrawupdate' + (s.features.rawUpdate && !s.features.rawUpdateActive ? ' (needs https)' : ''), !!s.features.rawUpdateActive],
  ];
  $('#dbg-features').innerHTML =
    feats.map(([n, on]) => `<span class="feat ${on ? 'on' : ''}">${on ? '●' : '○'} ${n}</span>`).join('') +
    `<span class="feat on">dpr ${s.dpr.toFixed(2)} · scale ${s.scale}</span>`;
  updatePenBadge();
}
setInterval(updateStats, 500);
if (params.get('debug') !== null) setDebug(true);

// Expose for console experiments.
Object.assign(window, { ink, ink2 });
