# maia-compress

How `models/maia3-int8.onnx` is made from the Maia 3 ONNX file
(`models/maia3_simplified.onnx` up to commit 9984a04, still in git history):

    python tools/maia-compress/compress_onnx.py maia3_simplified.onnx maia3-int8.onnx --scheme int8

Needs Python with `numpy` and `onnx`. The output is byte-for-byte reproducible:

| file | bytes | sha256 |
|---|---|---|
| `maia3_simplified.onnx` (input) | 45,683,686 | `405bf76c15727dad8728b352c06a8f3c1b80fb2760e8d666b32485c63d75b856` |
| `maia3-int8.onnx` (output) | 23,375,653 | `b30cc89daeab75db9ff84b55b754bcf434d209a5ac6a2e523571bda500726afb` |

What it does: every weight matrix (22.6M of the network's 22.7M numbers) is
stored as 8-bit integers with a float16 scale and offset per output channel,
chosen to keep the rounding error as small as possible. A few standard ONNX
operations in the file turn those back into the float16 weights. They act on
stored values only, so ONNX Runtime evaluates them once when the session
loads, and from then on the network runs exactly like a float16 file holding
the rounded weights. Nothing about the architecture, inputs or outputs changes.

What it costs, against the float16 file, on 40,439 positions from 500 Lichess
standard blitz games (Sep 2026, ratings 600-2400, after Maia 3's training data):

- top-1 match with the move played: 54.72% vs 54.73% (change -0.01 +/- 0.03)
- the same top move in 99.4% of positions; mean KL divergence 0.0001 nats
- Stockfish (60k nodes, every legal move priced, 1,200 positions): the win
  chance its moves give away is unchanged (top move, and sampled at
  temperature 1 and 2.3)
- in the site's ONNX Runtime Web 1.23 (wasm): same speed, same load time

The script can also store 4-bit or mixed-precision weights; those cost
measurable accuracy on Maia 3 and are not used. This modified copy of Maia 3
is distributed under AGPL-3.0, like the original (see THIRD_PARTY_NOTICES.md).
