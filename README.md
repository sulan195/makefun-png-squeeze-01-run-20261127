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
   alongside a bounded optimal-parse (zopfli-style) DEFLATE encoder. The
   optimal-parse encoder was built by Gemini 4 Carbon in the recorded build
   session from a Muse-written specification, inlined into `main.ts`, and
   verified by Muse with byte-exact `inflateSync` roundtrips on all 8
   practice streams. At chainLimit 64 it beats `zlib` level-9 best-of-6 on
   7 of 8 practice streams; it loses only on i005 flat, where `zlib` still
   wins and is kept. It runs only on the best-screened form, and the
   smallest of the `zlib` candidates and the optimal-parse stream wins.
   V5 (28 Nov 2026): the dynamic-cost DP pass runs ONCE (a 2nd iteration was
   measured at +~2,200 pts for +~5 s CPU and dropped), the super-chunk cap
   is back to 1 MB, chainLimit is 128, and the level-9 candidate list is
   trimmed to the two options that ever win on the practice set (12 calls:
   {memLevel 7, Z_FILTERED} wins 1, {memLevel 6} wins 11). V4 (iter 2x,
   chunk 4 MB) scored 735,925 locally but TIMED OUT on the server's
   grader — the server's CPU is slower than this VM's (V3's 35 s passed,
   V4's 45 s failed) — so V5 trades ~4,100 points for CPU margin: ~32 s
   of CPU per run, peak RSS ~308 MiB, both comfortably inside the
   60 s / 512 MiB sandbox.
   Filter strategies are screened with `zlib` level 6 (level 1 was measured
   to mis-rank rich-colour images); the level-9 candidates run only on each
   form's winning filter and the best two forms. All budgets are work
   counts, never wall-clock reads, so two runs write byte-identical output.
   Two correctness fixes in this revision: `decodePng` now honours the
   `tRNS` transparent key for colour types 0 and 2 (previously alpha was
   forced to 255), and the main loop checks `isDirectory()` and skips a
   failing instance with `try/catch` instead of aborting the whole set.
6. **Write** a strict PNG: bit depth 8, non-interlaced, only `IHDR`, `PLTE`,
   `tRNS`, `IDAT` (one zlib stream), `IEND`, correct CRCs.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

One run answers the whole set (8 instances) in roughly 32 seconds of CPU
locally, inside the 60-second wall budget. Output: `/output/<id>/image.png`
per instance.

## Practice-set score

**731,783** (was 727,815) — measured locally with the kit's own scorer on
the published practice set. Per-instance points (×1000): i001 735.1,
i002 734.8, i003 725.4, i004 740.3, i005 745.5, i006 722.0,
i007 720.8, i008 730.5. 8/8 passed, deterministic byte-identical output,
verified with the kit's `grade-local` runner (two executions reproduced byte
for byte; flag `wall_budget_over_half` — each run uses over half the
60-second wall budget).

The house baseline (fixed-Paeth, RGBA, zlib level 9) scores 420,399 on the
same set; the scale compressor scores 666,667 by definition.

## Licence

MIT — see [LICENSE](LICENSE).
