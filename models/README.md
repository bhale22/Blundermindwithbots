# models/

- `maia3_simplified.onnx` — the **Maia 3** network from CSSLab, University of
  Toronto (https://github.com/CSSLab/maia3, AGPL-3.0), exported to ONNX with
  PyTorch 2.11 and run through onnx-simplifier for in-browser inference via
  ONNX Runtime Web. ~44 MB; downloaded on demand and cached client-side
  (see `maia-worker.js`). The move-index vocabulary lives in
  `data/all_moves_maia3.json` / `data/all_moves_maia3_reversed.json`.

The conversion is distributed under AGPL-3.0, same as upstream. Credit and
citations: `/credits` and `THIRD_PARTY_NOTICES.md`.

- `bm960-beta2.onnx` — the **960 (beta)** network, Blundermind's own (Nov 2026):
  ~7M parameters, trained from scratch on Lichess Chess960 games (24 months,
  beta 2 = about 12.5 hours on Kaggle). Weights stored in 4 bits (GPTQ; the input and
  output layers in 8 bits) and rebuilt as float32 by plain ONNX ops when the
  file loads, so it runs like a full-size file: 4.5 MB instead of 14.5 MB, same
  top move as the full-precision weights on 96% of 33,110 held-out positions
  (top-1 53.0% either way). Loaded automatically the first time something
  uses it; there is no download button. Same input
  names, move index and outputs as Maia 3, plus wider inputs: `tokens` may be
  64×12 (board only, as Maia 3's web file), 64×97 / 64×100 (Maia 3's full
  layouts) or 64×111 (8 positions, castling rooks, en passant, both clocks,
  the last 7 move times). Ratings are Lichess Chess960 ratings. The site
  builds the inputs in `src/40-engines.js` (`bm960EncodeFull`), pinned to the
  training encoder by `test/bm960-encode.test.js`. A new version gets a new
  file name and `BM960_MODEL_VERSION`, so stored copies are replaced (the
  worker deletes older `bm960-*` copies once the new one is stored).
