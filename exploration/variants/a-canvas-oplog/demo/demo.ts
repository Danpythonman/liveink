import { WebSocketTransport, type InkCanvasElement, type PeerInfo, type PointerDebugInfo, type Tool } from '../src/client/index.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);
const room = (params.get('room') || 'demo').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'demo';
const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/`;

const main = $<InkCanvasElement>('ink');
const headless = $<InkCanvasElement>('inkHeadless');
let active: InkCanvasElement = main;

// ---------------------------------------------------------------- header
$('room').textContent = room;
const share = new URL(location.href);
share.search = `?room=${encodeURIComponent(room)}`;
share.hash = '';
$('share').textContent = share.href;

const storedName = (() => { try { return localStorage.getItem('ink-name'); } catch { return null; } })();
const nameInput = $<HTMLInputElement>('name');
nameInput.value = storedName || `user-${Math.random().toString(36).slice(2, 6)}`;
const userColor = `hsl(${Math.floor(Math.random() * 360)} 70% 45%)`;
const user = () => ({ name: nameInput.value.slice(0, 40) || 'anon', color: userColor });
nameInput.addEventListener('change', () => {
  try { localStorage.setItem('ink-name', nameInput.value); } catch { /* private mode */ }
  connectActive(); // re-join so peers see the new name
});

function connectActive() {
  void active.connect(new WebSocketTransport(wsUrl), { room, user: user() }).catch(() => { /* superseded */ });
}

const statusEl = $('status');
const showStatus = (s: string) => { statusEl.textContent = s; statusEl.className = `status ${s}`; };
const showPeers = (peers: PeerInfo[]) => {
  $('peerCount').textContent = String(peers.length);
  $('peerNames').textContent = peers.length ? `(${peers.map((p) => p.name).join(', ')})` : '';
};
for (const el of [main, headless]) {
  el.addEventListener('ink-connection', (e) => { if (e.currentTarget === active) showStatus((e as CustomEvent).detail.status); });
  el.addEventListener('ink-peers', (e) => { if (e.currentTarget === active) showPeers((e as CustomEvent).detail.peers); });
  el.addEventListener('ink-pen-detected', () => { $('pen').textContent = 'ON (touch ignored in auto mode)'; $('dbgPen').textContent = 'yes'; });
}

// ---------------------------------------------------------------- tabs
function selectTab(headlessTab: boolean) {
  const next = headlessTab ? headless : main;
  if (next === active) return;
  active.disconnect();
  active = next;
  $('tabMain').hidden = headlessTab;
  $('tabHeadless').hidden = !headlessTab;
  $('tabMainBtn').setAttribute('aria-selected', String(!headlessTab));
  $('tabHeadlessBtn').setAttribute('aria-selected', String(headlessTab));
  active.readonly = $<HTMLInputElement>('ro').checked;
  active.inputMode = $<HTMLSelectElement>('mode').value as InkCanvasElement['inputMode'];
  connectActive();
}
$('tabMainBtn').onclick = () => selectTab(false);
$('tabHeadlessBtn').onclick = () => selectTab(true);

// ---------------------------------------------------------------- export / import / modes
function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$('exJson').onclick = () => download(new Blob([JSON.stringify(active.toJSON(), null, 1)], { type: 'application/json' }), `${room}.json`);
$('exSvg').onclick = () => download(new Blob([active.exportSVG()], { type: 'image/svg+xml' }), `${room}.svg`);
$('exPng').onclick = async () => download(await active.exportPNG({ scale: 1 }), `${room}.png`);
$<HTMLInputElement>('imJson').onchange = async (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try { active.loadJSON(JSON.parse(await file.text())); } catch (err) { alert(`Import failed: ${(err as Error).message}`); }
};
$<HTMLInputElement>('ro').onchange = (e) => { active.readonly = (e.target as HTMLInputElement).checked; };
$<HTMLSelectElement>('mode').onchange = (e) => { active.inputMode = (e.target as HTMLSelectElement).value as InkCanvasElement['inputMode']; };

// ---------------------------------------------------------------- headless example
const hbar = $('hbar');
hbar.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  if (b.dataset.tool) headless.tool = b.dataset.tool as Tool;
  if (b.dataset.color) headless.color = b.dataset.color;
  if (b.dataset.width) headless.strokeWidth = Number(b.dataset.width);
});
$('hUndo').onclick = () => headless.undo();
$('hRedo').onclick = () => headless.redo();
$('hDel').onclick = () => headless.deleteSelection();
$('hClear').onclick = () => headless.clear();
const hInfo = () => {
  hbar.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === headless.tool)));
  $<HTMLButtonElement>('hUndo').disabled = !headless.canUndo();
  $<HTMLButtonElement>('hRedo').disabled = !headless.canRedo();
  $('hInfo').textContent = `tool=${headless.tool} color=${headless.color} width=${headless.strokeWidth} objects=${headless.toJSON().objects.length}`;
};
for (const ev of ['ink-tool-change', 'ink-history-change', 'ink-change']) headless.addEventListener(ev, hInfo);
hInfo();

// ---------------------------------------------------------------- debug panel
const dbg = $('debug');
const rows = $('dbgRows');
$<HTMLInputElement>('dbgToggle').onchange = (e) => { dbg.hidden = !(e.target as HTMLInputElement).checked; if (!dbg.hidden) renderLog(); };
interface Row { info: PointerDebugInfo; count: number }
let log: Row[] = [];
let scheduled = false;
const esc = (s: string) => s.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
function onPointer(e: Event) {
  const info = (e as CustomEvent<PointerDebugInfo>).detail;
  const top = log[0];
  // Collapse runs of identical move events so the panel stays readable.
  if (top && info.event === 'pointermove' && top.info.event === 'pointermove' && top.info.pointerId === info.pointerId && top.info.reason === info.reason) {
    top.info = info; top.count++;
  } else {
    log.unshift({ info, count: 1 });
    if (log.length > 40) log.length = 40;
  }
  if (!scheduled && !dbg.hidden) { scheduled = true; requestAnimationFrame(renderLog); }
}
function renderLog() {
  scheduled = false;
  rows.innerHTML = log.map(({ info: i, count }) =>
    `<tr><td>${i.event.replace('pointer', '')}${count > 1 ? ` ×${count}` : ''}</td><td>${i.pointerType}#${i.pointerId}</td><td>${i.pressure.toFixed(2)}</td>` +
    `<td>${Math.round(i.width * 10) / 10}×${Math.round(i.height * 10) / 10}</td><td>${i.buttons}</td><td>${i.isPrimary ? 'y' : 'n'}</td>` +
    `<td class="${i.accepted ? 'ok' : 'no'}">${i.accepted ? 'accepted' : 'rejected'}: ${esc(i.reason)}</td></tr>`).join('');
}
$('dbgClear').onclick = () => { log = []; renderLog(); };
main.addEventListener('ink-pointer', onPointer);
headless.addEventListener('ink-pointer', onPointer);

// Browsers may restore form state on reload; apply it.
main.readonly = $<HTMLInputElement>('ro').checked;
main.inputMode = $<HTMLSelectElement>('mode').value as InkCanvasElement['inputMode'];
dbg.hidden = !$<HTMLInputElement>('dbgToggle').checked;
connectActive();
(window as unknown as { ink: InkCanvasElement }).ink = main; // handy for console experiments
