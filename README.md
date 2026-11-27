[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Zikri167/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Zikri167/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)

# makefun-png-squeeze-01-run-20261127

A lossless PNG re-encoder that squeezes 1280x720 screenshots into the smallest
possible PNG. It decodes each stored RGBA screenshot, picks the best colour
type (palette, grey, grey+alpha, RGB or RGBA), chooses the best PNG filter per
row, and deflates with zlib level 9 — all in pure Node.js stdlib, deterministic
and offline.

## Run it

```sh
node main.ts
```

It reads `/input/<id>/image.png` and writes `/output/<id>/image.png`. Override
with `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR`:

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Built with [make.fun](https://make.fun/?ref=63s6rw9w).
