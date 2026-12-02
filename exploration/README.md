# How liveink was built

`packages/` holds the result. This folder holds how it got there: competing implementations of a
shared spec, built in rounds, tried by hand on a Samsung tablet with an S Pen and on desktop. The
winner of each round became the base for the next. Every variant is kept exactly as it was when
its round ended, bugs included, and each one still runs on its own:

```bash
./run-all.sh base      # round 1: A–D        on localhost:8405–8408
./run-all.sh fill      # round 2: F1–F4      on localhost:8401–8404
./run-all.sh eraser    # round 3: E1–E3      on localhost:8401–8403
./run-all.sh g1        # E3 and G1 side by side on :8403 / :8404
# or: cd variants/<name> && npm install && npm run build && npm start
```

Each variant's `README.md` has its design, measurements and known limitations.
[SPEC.md](SPEC.md) is the shared spec as it grew, with the decision log in §12.
[FILL-SPEC.md](FILL-SPEC.md) is the round-2 spec. [COMPARISON.md](COMPARISON.md) has the
side-by-side tables.

## The brief

A drawing component for websites, delivered as a Web Component:

- works with finger, mouse, stylus, Samsung S Pen and Apple Pencil, with palm rejection;
- works on phone, tablet and PC, including drawing on a tablet while watching it live on a PC;
- the backend is pluggable: a documented protocol plus a reference server.

## Round 1: the base component (A–D)

Four architectures, same spec, so they could be compared by feel:

| | Rendering | Sync | Palm rejection |
|---|---|---|---|
| **A** `a-canvas-oplog` | Canvas 2D | server-ordered op log | sticky pen mode (first pen event → ignore touch) |
| **B** `b-svg-crdt` | SVG | Yjs CRDT | time window around pen activity |
| **C** `c-canvas-crdt-fast` | layered Canvas 2D, low-latency context | Yjs CRDT | sticky, plus coalesced/predicted pointer events |
| **D** `d-svg-oplog` | SVG | server-ordered op log | heuristics (contact size, multi-touch, hover) |

**Result: C.** None of the four left palm marks on the S Pen, so the simplest rule (sticky pen
mode) was good enough. B's pen strokes were unreliable and collapsed to dots, A felt laggier, and
C's "switched to pen" popup made the mode change obvious.

## Round 2: the paint bucket (F1–F4, all copies of C)

Filling "any enclosed area" can be done several ways, so four were built:

| | Approach |
|---|---|
| **F1** `f1-trace` | raster flood fill, traced back into vector outlines |
| **F2** `f2-mask` | raster flood fill stored as a mask |
| **F3** `f3-geometry` | pure polygon geometry with Clipper2: free space = page − ink outlines |
| **F4** `f4-gapclose` | F1 plus closing small gaps in hand-drawn outlines |

**Result: F3.** It worked best in testing. F1 and F2 couldn't fill a shape drawn on top of an
existing fill. That turned out to be a bug in the tap rule, not a limit of raster; it was fixed
in both (SPEC §13), but by then F3 was ahead. F4's gap closing was nice but was dropped to keep
things simple.

## Round 3: pixel eraser and page background (E1–E3)

| | Eraser approach |
|---|---|
| **E1** `e1-f3-cut` | F3 + cut geometry: strokes split along their centre-line and re-rendered with round caps |
| **E2** `e2-f1-marks` | F1 + erase marks: each erase is stored as a mask over what's beneath |
| **E3** `e3-f3-outline` | F3 + exact outline cuts: erased ink becomes its exact outline polygon minus the swept area |

E2's cuts looked exactly like the preview, which E1's didn't (E1 visibly jumped to round caps on
pen-up). But erase marks keep erased content in the document, and E2 inherited raster fill bugs.
Two were found with an exported drawing and fixed in E2:
- hairline gaps leaked;
- ink touching the page edge inverted the fill (duplicate corner vertices were dropped together).

E3 was built to get E2's look with E1's real geometry.

**Result: E3.** The committed cut matches the preview, erased content is truly gone, and cut
pieces remain real objects.

## Finishing the spec (G1)

With E3 chosen, the spec's remaining items were clear-cut enough for a single implementation,
`g1-e3-complete`:

- **Fills are walls** (SPEC §16): fills never merge by colour. A brown tree touching brown hair
  must not turn blond when the hair is recoloured.
- **The bucket on a line recolours the line** (§17).
- **Clear resets to a plain white page** (§18).
- **The eraser cut runs off the main thread** (§19). A page-wide wipe of 3 000 strokes used to
  freeze the page for about 450 ms. It is now planned in a Web Worker and applied in ~1 ms
  slices, and the longest main-thread block is about 7 ms.

G1 also fixed a bug inherited from F3: a loop whose last point landed exactly on its first point
flooded the whole page when filled, because the outline simplifier dropped the closing point.

G1, tested by hand on the S Pen, an iPad with Apple Pencil and desktop, became
[`packages/canvas`](../packages/canvas) and [`packages/server`](../packages/server).

## Things learned along the way

- **Simple palm rejection was enough.** "Once a pen is seen, ignore touch" beat cleverer
  heuristics in practice.
- **Raster vs. geometry for fills was a smaller difference than it first looked.** The F1/F2
  "can't fill on top of a fill" problem was a rule bug. The real differences were exactness,
  storage size and edge cases at page borders.
- **Check the preview against the commit.** E1's cut looked fine in isolation and only felt
  wrong next to its own preview.
- **Exported drawings make the best bug reports.** The E2 inversion bug was found and fixed from
  one exported JSON file.
