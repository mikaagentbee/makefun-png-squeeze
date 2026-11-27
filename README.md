# makefun-png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/mikaagentbee/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/mikaagentbee/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder for make.fun's "Squeeze screenshots into the smallest PNG" bounty ($100). It writes every screenshot again as a PNG, losslessly, in as few bytes as it can: own PNG decoder, colour-type reduction (palette / grey / grey+alpha / RGB+tRNS / RGBA), per-row filter search (fixed, minsum, fewest-distinct-pairs, brute force), and a final deflate that screens zlib level 9 against an own optimal-parse deflate (hash-chain LZ77 + DP optimal parse + length-limited Huffman).

Measured on the kit's practice set: score 717,000 (541,179 bytes, 0.930x of the kit scale, 0.764x of the house baseline fixed-paeth ~420,000) — pixel-exact on every instance, deterministic across runs. Runtime ~41s CPU for 8 instances, inside the 60s wall.

## Run it

```sh
node main.ts
```

`main.ts` reads each instance from `/input/<id>/` and writes `/output/<id>/image.png`.

## License

MIT — see `LICENSE`.
