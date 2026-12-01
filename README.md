# ink-canvas

A reusable drawing component for websites, delivered as a Web Component (`<ink-canvas>`):

- **Input:** works with pen, mouse and finger, with palm rejection (Samsung S Pen, Apple Pencil).
- **Live sync:** draw on a tablet and see it on a PC, through a documented protocol and a reference Node server.
- **Tools:** paint bucket, pixel eraser, page background, per-user undo.

> **Status:** the publishable packages (`packages/`) are being extracted from the winning
> variant. Until then, the current candidate is
> [`exploration/variants/g1-e3-complete`](exploration/variants/g1-e3-complete).

## How it was built

This repository keeps the whole exploration, not just the result. Competing variants were built
against a shared spec in rounds, tested by hand on a Samsung tablet with S Pen and on desktop, and
the best one was carried forward each round:

| Round | Variants | Chosen |
|---|---|---|
| 1. Base component | A–D: canvas vs. SVG, op log vs. Yjs CRDT, different palm rejection strategies | **C**: layered canvas, Yjs, sticky pen mode |
| 2. Paint bucket | F1–F4: raster trace, raster mask, pure geometry, gap closing | **F3**: pure polygon geometry |
| 3. Pixel eraser + background | E1–E3: cut geometry, erase marks, exact outline cuts | **E3**: exact outline cuts |
| 4. Spec completion | G1: E3 + fills as walls, bucket recolors ink, clear to white, off-thread erase | release candidate |

Each variant is self-contained and runnable:

```bash
cd exploration && ./run-all.sh g1   # E3 on :8403, G1 on :8404 (see the script for other sets)
```

[`exploration/SPEC.md`](exploration/SPEC.md) is the shared spec, including the decision log.
[`exploration/COMPARISON.md`](exploration/COMPARISON.md) has the round-by-round comparisons.

The commit history follows the rounds. It was assembled after the fact, so commit dates do not
reflect when each round was built.

## License

MIT
