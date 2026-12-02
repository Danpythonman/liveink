# Ink Canvas Variants — Comparison

Four independent implementations of [SPEC.md](SPEC.md). Each is self-contained in
`variants/<name>/` with its own `README.md` and `PROTOCOL.md`.

## Run

```bash
./run-all.sh base       # A–D on localhost:8405–8408 (the ports in the table below are each variant's own default)
# or individually:
cd variants/<name> && npm install && npm run build && npm start
```

Open the same URL on your PC and your Samsung tablet. Use a new `?room=` name for a clean canvas.

> **Use https for feel testing on the tablet.** Chrome disables `getCoalescedEvents()` on
> plain `http://` LAN origins, so fast strokes get only one point per frame. Variant C has
> `npm run start:https` (port 9103, self-signed cert — accept the warning once).
> A, B and D are http-only, so their stroke fidelity on the tablet is somewhat understated.

## At a glance

| | **A** canvas-oplog | **B** svg-crdt | **C** canvas-crdt-fast | **D** svg-oplog |
|---|---|---|---|---|
| Port | 8101 | 8102 | 8103 (+https 9103) | 8104 |
| Rendering | Canvas 2D, 2 layers | SVG | Layered Canvas 2D, `desynchronized` | SVG |
| Sync | Server-ordered op log | Yjs CRDT | Yjs CRDT | Server-ordered op log |
| Palm strategy | Sticky pen mode | Time window + retroactive cancel of a touch that began ≤300 ms before the first pen | Sticky + coalesced/predicted events | Heuristics: contact size, multi-touch, hover window; **tunable in demo** |
| Scope | Lean | Polished | Polished, feature-rich | Lean |
| Tests | 15 ✓ | 23 ✓ | 21 ✓ | 18 ✓ |
| Remote cursors | – | ✓ | ✓ | – |
| Live remote strokes | ✓ | ✓ | ✓ | ✓ |
| Live remote moves | on release | on release | on release | on release |
| "Reset pen detection" | – (reload) | ✓ | – (reload) | ✓ |
| Same-object conflicts | last write wins (whole object) | per-field merge | per-field merge | last write wins; move lost if other user deletes |
| Notable extras | smallest codebase | export from model, side-button note, 16px text guard | latency stats + per-technique toggles, dark mode, shift-constrain | per-device palm thresholds in localStorage |

All four type-check clean and pass their tests (re-verified). All were smoke-tested
by their builders in headless Chromium/WebKit (and Firefox for B, C and D) with
**synthetic** pointer events only.

## What to try on the Samsung + S Pen

1. **Palm before pen:** rest your palm, then start writing. Does a stray mark appear?
   (B and D are designed to catch this; A and C will show the palm mark until undo.)
2. **Palm while writing:** write a paragraph with your hand resting on the screen.
3. **Hover:** check the debug panel to see whether S Pen hover events arrive at all
   (`pointerType: pen`, `buttons: 0`). If they do, the "pen near" blocking in B and D works.
4. **Side button:** hold it while drawing. All variants should still draw.
5. **Feel/latency:** compare C over https against the others. Toggle C's latency features
   in the debug panel.
6. **Tablet → PC:** draw on the tablet and watch the PC. Then draw on both at once.
7. **Offline:** turn on airplane mode, draw, then turn it off. Everything should merge.

## Not verified anywhere

- Real iPad + Apple Pencil (all Safari-specific handling is from documentation only).
- Real palms / real S Pen hover and `pointercancel` behavior.
- Desktop Safari and Edge.

## Round 2 — paint bucket (all built on C, see [FILL-SPEC.md](FILL-SPEC.md))

Run with `./run-all.sh` (localhost:8401–8404; `./run-all.sh base` puts A–D on 8405–8408).

| | **F1** trace | **F2** mask | **F3** geometry | **F4** gap-close |
|---|---|---|---|---|
| Stored as | vector rings | compressed bitmap | vector rings | vector rings |
| Preset gap loop (4u) | leaks → background | leaks → background | leaks → background | **fills inside** (default M) |
| Edges in big exports | crisp | soft/stair-stepped | crisp, exact | crisp |
| Enclosed fill (desktop) | 12–42 ms | 2–12 ms | 0.3–12 ms | 0.3–4 ms compute |
| Background fill (desktop) | ~70–100 ms | ~20–55 ms | ~50–110 ms | ~40–90 ms |
| Background, 4× throttle (tablet proxy) | ~220–260 ms | ~160–230 ms | est. 300–400 ms on dense pages | ~220–275 ms |
| Runs in Worker | ✓ | – (main thread) | ✓ | ✓ |
| Typical fill size | 0.2–0.7 KB | 0.6 KB (bg 3.5 KB) | 0.2–2 KB | 0.3–1.6 KB (bg ~11 KB) |
| Tests | 35 ✓ | 33 ✓ | 33 ✓ | 35 ✓ |
| Notable | — | 13 MB RAM per full-page fill | ~110 KB gzip bundle (Clipper) | GAP off/S/M/L control; narrow necks < 2g split |

All four: no halo in pixel scans (except faint tint past 1-px lines at DPR 1), recolor,
shape fills, fills under ink, one undo step, sync, SVG/PNG export. A fill being dragged
draws above ink until dropped (F1, F3). None tested on the real tablet yet.

## Suggested next step

After testing, pick a winner per axis (rendering, sync model, palm logic, scope). Then
build the final package by combining them, for example D's tunable heuristics with C's
latency work.
