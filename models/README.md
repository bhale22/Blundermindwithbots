# models/

- `maia3-int8.onnx` — the **Maia 3** network from CSSLab, University of
  Toronto (https://github.com/CSSLab/maia3, AGPL-3.0), exported to ONNX with
  PyTorch 2.11 and run through onnx-simplifier for in-browser inference via
  ONNX Runtime Web, then (Dec 2026) its weights stored at 8 bits instead of
  float16: ~23 MB instead of ~46 MB, the same moves (99.4% the same top move,
  top-1 accuracy unchanged; how, and the numbers: `tools/maia-compress/`).
  Downloaded on demand and cached client-side (see `maia-worker.js`; browsers
  that stored the float16 `maia3_simplified.onnx` before keep using that copy).
  The move-index vocabulary lives in `data/all_moves_maia3.json` /
  `data/all_moves_maia3_reversed.json`.

The conversion is distributed under AGPL-3.0, same as upstream. Credit and
citations: `/credits` and `THIRD_PARTY_NOTICES.md`.
