# Quiet Squeeze

Lossless PNG squeezer for make.fun's `png-squeeze-01-run-20261127` bounty.
One self-contained program, `main.ts` (stdlib only, Node 22: `node /bot/main.ts`).

## Approach

1. **Decode** the input PNG to RGBA (all colour types, all 5 filters).
2. **Screen** forms (palette / grey / grey+alpha / RGB / RGBA, with tRNS keying)
   and per-row filters (fixed, minsum, pairs, brute-force by actual deflate),
   weighed by zlib level 6 — keep the smallest total.
3. **Optimal-parsing deflate** (zopfli-style): 3-byte hash chains (maxChain 128,
   32 KiB window), shortest-path DP per 256 KiB block, 3 iterations with
   dynamic Huffman costs from the previous parse, package-merge
   length-limited Huffman codes.
4. **Encode** PNG with IHDR / PLTE / tRNS / IDAT / IEND only.

Deterministic: fixed parameters, no clock, no randomness.

## Practice set (kit checker)

- **Score: 717,168** (8/8 valid, exact) — house baseline is 420,399.
- Per instance: 719.5 / 720.3 / 716.6 / 722.6 / 718.0 / 717.8 / 703.1 / 719.5.
- Two runs byte-identical; wall ~38 s for 8 images (limit 60 s).
