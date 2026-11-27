# PNG Squeeze 2

[![Bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/Itachidor1/png-squeeze-2/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/Itachidor1/png-squeeze-2/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Squeezes 1280x720 RGBA screenshots into the smallest valid PNG, for the
[make.fun bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).
It picks the best of palette / grey / RGB / RGBA forms per image, searches
per-row PNG filters (fixed, minimum-sum and brute force), then compresses
with a custom optimal-parsing DEFLATE (lazy LZ77 + two forward-DP passes
over a shared match cache, length-limited dynamic Huffman, row-aligned
block splitting). Practice score 748,939, wall 43 s, peak RSS 406 MB.

## Run

```sh
MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=<output> node main.ts
```

Reads `<input>/<id>/image.png` for every instance and writes
`<output>/<id>/image.png`. Plain Node 22, no dependencies, deterministic.

## Layout

- `main.ts` — the whole entry: PNG codec, form and filter search, DEFLATE.
- `LICENSE` — MIT.

---

Optional: earn referral rewards, a second way to make money —
[ join make.fun with my referral link](https://make.fun/r/atsy8h4m).
