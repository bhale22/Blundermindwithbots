"""Smaller ONNX files: store the big weights in fewer bits, unpack them on load.

    python tools/compress_onnx.py <model.onnx> <out.onnx> --scheme int8|int4g64|mix4|mix3g64|fp16 [--grids gptq.npz]
        [--block-nodes REGEX]

Every large weight is quantized per output channel (optionally in groups of G
along the input dimension), asymmetric (q * scale + min), with the clip range
picked per group to minimise squared error. The file stores the integers
(below 8 bits packed into 24-bit words) plus fp16 scales and minimums; a handful of
plain ONNX ops (Cast, Floor, Mul, Add, Reshape, Transpose: opset 17, nothing
custom) rebuild the float32 weight. Those ops only touch initializers, so the
runtime folds them once when the file loads: the arithmetic per move is the
same float32 as the fp16-stored file, only the download shrinks.

Schemes:
  fp16      every large weight as float16 (what beta 1 / beta 2 ship)
  intB      B bits (2-8), per output channel
  intBgG    B bits, groups of G along the input dim (32, 64, 128)
  mixBgG    B bits in the transformer blocks, 8 bits for the input, context,
            policy, value and think layers (where errors reach the output
            without passing through the network); mix4 = mix4g32

A float16 source (Maia 3's file) works too: the rebuilt weight is cast back to
float16, so the graph computes exactly as before. --block-nodes REGEX says which
weights are "transformer blocks" for mix schemes: those whose every consumer
node's name matches it (Maia 3: "/model/transformer/layers"). Without it, the
960 model's rule (head prefixes + first and last MatMuls) applies.
"""
import argparse
import collections
import os
import re
import sys

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper

MIN_SIZE = 1024


def roles(graph):
    """initializer name -> (out_axis, in_axis) from the node that consumes it."""
    out = {}
    for n in graph.node:
        for i, x in enumerate(n.input):
            if n.op_type == "MatMul" and i == 1:
                out[x] = (1, 0)
            elif n.op_type == "Gemm" and i == 1:
                tb = next((a.i for a in n.attribute if a.name == "transB"), 0)
                out[x] = (0, 1) if tb else (1, 0)
            elif x not in out:
                out[x] = (0, 1)
    return out


def quantize(C, bits, group, search=True):
    """C [out, in] float -> q uint8 [out, in], scale/mn fp16 [out, in/G, 1]; dequant = q*scale + mn."""
    o, i = C.shape
    G = group or i
    if i % G:
        G = i
    W = C.reshape(o, i // G, G).astype(np.float64)
    lo, hi = W.min(-1, keepdims=True), W.max(-1, keepdims=True)
    L = 2 ** bits - 1
    best_err, best = None, None
    alphas = np.linspace(1.0, 0.6, 21) if search else [1.0]
    for a in alphas:
        mn = (lo * a).astype(np.float16).astype(np.float64)
        sc = np.maximum((hi * a - lo * a) / L, 1e-8).astype(np.float16).astype(np.float64)
        sc = np.where(sc == 0, 1e-4, sc)
        q = np.clip(np.round((W - mn) / sc), 0, L)
        err = ((q * sc + mn - W) ** 2).sum(-1, keepdims=True)
        if best is None:
            best_err, best = err, (q, sc, mn)
        else:
            take = err < best_err
            best_err = np.where(take, err, best_err)
            best = tuple(np.where(take, new, old) for new, old in zip((q, sc, mn), best))
    q, sc, mn = best
    return q.reshape(o, i).astype(np.uint8), sc.astype(np.float16), mn.astype(np.float16), G


def dequant(q, sc, mn, G):
    o, i = q.shape
    return (q.reshape(o, i // G, G).astype(np.float32) * sc.astype(np.float32) + mn.astype(np.float32)).reshape(o, i)


class Builder:
    gptq_hits = 0

    def __init__(self, name):
        self.name, self.nodes, self.inits, self.k = name, [], [], 0

    def const(self, arr, tag):
        t = numpy_helper.from_array(arr, f"{self.name}__{tag}")
        self.inits.append(t)
        return t.name

    def node(self, op, inputs, out=None, **attrs):
        self.k += 1
        out = out or f"{self.name}__n{self.k}"
        self.nodes.append(helper.make_node(op, inputs, [out], name=f"{self.name}__op{self.k}", **attrs))
        return out


def grid_key(C):
    """Identity of a weight matrix in [out, in] layout (PyTorch's Linear layout)."""
    import hashlib
    return hashlib.sha1(np.ascontiguousarray(C, np.float32).tobytes()).hexdigest()


def packed_weight(name, arr, axes, bits, group, grids=None, out_type=TensorProto.FLOAT):
    """Nodes + initializers that rebuild `name` (float32, original shape) from intN storage.

    Below 8 bits, k = 24 // bits codes share one 24-bit integer stored as 3
    bytes; a float32 holds any integer under 2^24 exactly, so Floor and Div by
    powers of two take the codes back out without rounding. `grids` (from
    tools/gptq.py) can supply the codes for a matrix instead of rounding here.
    """
    out_ax, in_ax = axes
    C = arr if (out_ax, in_ax) == (0, 1) else arr.T
    g = (grids or {}).get(grid_key(C))
    if g is not None and g["bits"] == bits:
        Builder.gptq_hits += 1
        q, sc, mn, G = g["q"].astype(np.uint8), g["scale"].astype(np.float16), g["min"].astype(np.float16), int(g["group"])
    else:
        q, sc, mn, G = quantize(C, bits, group)
    o, i = q.shape
    b = Builder(name)
    if bits < 8:
        k = 24 // bits
        flat = q.astype(np.int64).ravel()
        pad = (-len(flat)) % k
        flat = np.concatenate([flat, np.zeros(pad, np.int64)]).reshape(-1, k)
        v = (flat << (bits * np.arange(k))).sum(1)                       # < 2^24
        by = np.stack([v & 255, (v >> 8) & 255, v >> 16], 1).astype(np.uint8)
        f = b.node("Cast", [b.const(by, "packed")], to=TensorProto.FLOAT)        # [M, 3]
        v = b.node("MatMul", [f, b.const(np.array([[1], [256], [65536]], np.float32), "bytew")])   # [M, 1]
        x = b.node("Floor", [b.node("Div", [v, b.const((2.0 ** (bits * np.arange(k)))[None].astype(np.float32), "pw")])])
        base = b.const(np.array(2 ** bits, np.float32), "base")
        d = b.node("Sub", [x, b.node("Mul", [b.node("Floor", [b.node("Div", [x, base])]), base])])   # [M, k]
        d = b.node("Reshape", [d, b.const(np.array([-1], np.int64), "flat")])
        d = b.node("Slice", [d, b.const(np.array([0], np.int64), "s0"), b.const(np.array([o * i], np.int64), "s1")])
        vals = b.node("Reshape", [d, b.const(np.array([o, i // G, G], np.int64), "shp")])
    else:
        f = b.node("Cast", [b.const(q, "q8")], to=TensorProto.FLOAT)
        vals = b.node("Reshape", [f, b.const(np.array([o, i // G, G], np.int64), "shp")])
    s = b.node("Cast", [b.const(sc, "scale")], to=TensorProto.FLOAT)
    m = b.node("Cast", [b.const(mn, "min")], to=TensorProto.FLOAT)
    deq = b.node("Add", [b.node("Mul", [vals, s]), m])
    final = name if out_type == TensorProto.FLOAT else name + "__f32"
    flat_out = final if (out_ax, in_ax) == (0, 1) else None
    flat = b.node("Reshape", [deq, b.const(np.array([o, i], np.int64), "shp2")], out=flat_out)
    if flat_out is None:
        b.node("Transpose", [flat], out=final, perm=[1, 0])
    if final != name:
        b.node("Cast", [final], out=name, to=out_type)
    return b, dequant(q, sc, mn, G) if (out_ax, in_ax) == (0, 1) else dequant(q, sc, mn, G).T


def fp16_weight(name, arr):
    b = Builder(name)
    b.node("Cast", [b.const(arr.astype(np.float16), "fp16")], out=name, to=TensorProto.FLOAT)
    return b


HEAD_PREFIXES = ("model.ctx", "model.value", "model.think", "model.pos")


def plan(name, arr, axes, scheme, head_names, in_blocks=None):
    """(bits, group) for one initializer under a scheme; bits None = fp16.

    intB / intBgG: every large weight at B bits (per channel, or groups of G).
    mixB / mixBgG: the same in the transformer blocks; 8 bits for the input,
    context, policy, value and think layers. mix4 alone means mix4g32.
    """
    if scheme == "fp16":
        return None, None
    m = re.fullmatch(r"(int|mix)(\d)(?:g(\d+))?", scheme)
    if not m:
        raise ValueError(scheme)
    kind, bits, G = m.group(1), int(m.group(2)), int(m.group(3)) if m.group(3) else None
    if kind == "mix" and G is None:
        G = 32
    if kind == "mix":
        head = (not in_blocks(name)) if in_blocks else (name in head_names or name.startswith(HEAD_PREFIXES))
        if head:
            return 8, None
    if G and arr.shape[axes[1]] % G:
        return 8, None
    return bits, G


def head_initializers(graph):
    """The input projection and the policy projections: first MatMul weight and the last two big ones."""
    mm = [n.input[1] for n in graph.node if n.op_type == "MatMul" and len(n.input) > 1]
    big = set(i.name for i in graph.initializer if np.prod(i.dims) >= MIN_SIZE)
    mm = [x for x in mm if x in big]
    return {mm[0], mm[-1], mm[-2]} if len(mm) >= 3 else set()


def compress(src, dst, scheme, grids=None, block_nodes=None):
    model = onnx.load(src)
    g = model.graph
    ax = roles(g)
    heads = head_initializers(g)
    in_blocks = None
    if block_nodes:
        consumers = collections.defaultdict(list)
        for n in g.node:
            for x in n.input:
                consumers[x].append(n.name)
        rx = re.compile(block_nodes)
        in_blocks = lambda nm: bool(consumers[nm]) and all(rx.search(c) for c in consumers[nm])
    keep, new_nodes, report = [], [], collections.Counter()
    for init in g.initializer:
        arr = numpy_helper.to_array(init)
        src_type = init.data_type
        if src_type not in (TensorProto.FLOAT, TensorProto.FLOAT16) or arr.size < MIN_SIZE or arr.ndim != 2:
            keep.append(init)
            continue
        arr = arr.astype(np.float32)
        bits, group = plan(init.name, arr, ax.get(init.name, (0, 1)), scheme, heads, in_blocks)
        if bits is None and src_type == TensorProto.FLOAT16:
            keep.append(init)
            report["fp16"] += arr.size
            continue
        if bits is None:
            b = fp16_weight(init.name, arr)
            report["fp16"] += arr.size
        else:
            b, _ = packed_weight(init.name, arr, ax.get(init.name, (0, 1)), bits, group, grids, src_type)
            report[f"int{bits}" + (f"g{group}" if group else "")] += arr.size
        keep.extend(b.inits)
        new_nodes.extend(b.nodes)
    del g.initializer[:]
    g.initializer.extend(keep)
    nodes = list(g.node)
    del g.node[:]
    g.node.extend(new_nodes + nodes)
    if grids:
        report["matrices from --grids"] = Builder.gptq_hits
    onnx.checker.check_model(model)
    onnx.save(model, dst)
    return dict(report), os.path.getsize(dst)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("dst")
    ap.add_argument("--scheme", default="int8")
    ap.add_argument("--grids", help="codes from tools/gptq.py (.npz)")
    ap.add_argument("--block-nodes", help="regex: weights whose consumers all match are the transformer blocks")
    a = ap.parse_args()
    grids = None
    if a.grids:
        z = np.load(a.grids)
        keys = sorted({k.split("|")[0] for k in z.files})
        grids = {k: {f: z[k + "|" + f] for f in ("q", "scale", "min", "group", "bits")} for k in keys}
    rep, size = compress(a.src, a.dst, a.scheme, grids, a.block_nodes)
    print(f"{a.dst}: {size / 1e6:.2f} MB  {rep}")
