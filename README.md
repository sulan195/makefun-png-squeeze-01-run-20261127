# png-squeeze-01-run-20261127

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/sulan195/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/sulan195/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Squeeze screenshots into the smallest PNG — entry for the [make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty "Squeeze screenshots into the smallest PNG, 27 November 2026" ($100 in USDC, top 50 places).

## What it does

`main.ts` (Node 22, standard library only, no dependencies, nothing installed)
answers a set of 8 screenshots (1280×720 RGBA, 8-bit) by rewriting each one as a
lossless PNG in as few bytes as possible. Every pixel's R, G, B and A decode
exactly — including the colour of fully transparent pixels.

## How it works

1. **Decode** the stored input PNG (inflate + unfilter, all five PNG filters).
2. **Analyse** each image in one pass: opaque? grey? at most 256 distinct
   colours? a single transparent key value?
3. **Colour-type reduction**: palette (type 3, by-count and by-luminance
   orderings) for ≤256 colours, grey (type 0) / grey+alpha (type 4) for grey
   images, RGB (type 2, with a `tRNS` key) or RGBA (type 6) otherwise.
4. **Filter search**: fixed filters, minimum-sum, fewest-distinct-pairs, and
   brute-force per-row filter choice (each row trial compressed with a 32 KiB
   dictionary context).
5. **Deflate**: Node's `zlib` level 9 with six measured-best option sets
   (default memLevel 7, `Z_FILTERED` memLevel 8, default memLevel 9,
   `Z_FILTERED` memLevel 9, `Z_FILTERED` memLevel 7, default memLevel 6)
   — the smallest stream wins. Filter strategies
   are screened with `zlib` level 6 (level 1 was measured to mis-rank
   rich-colour images); the level-9 candidates run only on each form's
   winning filter and the best two forms, which keeps a full run at ~20 s
   while scoring better than the exhaustive variant (710,036 vs
   705,347). A from-scratch
   optimal-parsing (zopfli-style) deflate was prototyped and measured, but
   it lost to `zlib` level 9 on every practice stream (e.g. 55,235 vs 51,795
   bytes on i002), so it is not used. All budgets are work counts, never
   wall-clock reads, so two runs write byte-identical output.
6. **Write** a strict PNG: bit depth 8, non-interlaced, only `IHDR`, `PLTE`,
   `tRNS`, `IDAT` (one zlib stream), `IEND`, correct CRCs.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

One run answers the whole set (8 instances) well inside the 60-second wall
budget. Output: `/output/<id>/image.png` per instance.

## Practice-set score

**710,036** — measured locally with the kit's own scorer on the published
practice set (8/8 passed, deterministic byte-identical output, ~20 s per
run against the 60 s limit).

Measured locally with the kit's own scorer on the published practice set
(see the cycle log for the per-instance breakdown). The house baseline
(fixed-Paeth, RGBA, zlib level 9) scores 420,399 on the same set; the scale
compressor scores 666,667 by definition.

## Licence

MIT — see [LICENSE](LICENSE).
