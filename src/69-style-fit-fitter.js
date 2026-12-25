// Style Fit (beta) — the fitter. A port of style-fit-work/scripts/stylefit.py,
// kept free of the page so it can be tested in Node against the Python.
//
// The model, per position i with choice set C_i (the moves Maia gives at least
// 0.5% to, plus the move played, plus one lumped "tail" slot for every other
// legal move):
//     score(m) = alpha * ln p_Maia(m) + offset_m + sum_k beta_k * s_mk
//     P(m)     = softmax(score)
// alpha = 1/temperature on Maia; s_mk is control k's signal for move m, read
// from the real engine (applyMoveAttractors, one control at 1); beta_k / alpha
// is the control's effective weight. The tail slot has weight n * (R/n)^alpha
// and no signals.
//
// Controls are chosen one at a time. At each step a score test (clustered by
// game) gives every unused control a z; the largest is taken if it beats a
// threshold simulated from the current model (the 95th percentile of the
// largest |z| when the moves are drawn from the model itself) AND improves
// out-of-fold log-likelihood by more than one standard error (5 folds by
// game). Temperature is held at 1 while choosing (alpha_mode 'fixed1') and
// freed in the final fit, because fitting it first hides control signal.

const SF_TRAITS = ['tension', 'spacecadet', 'fortkx', 'gambito', 'trade', 'structure', 'attacker', 'grabber', 'kingsafety', 'prophylaxis'];
const SF_PIECES = ['pawn', 'knight', 'bishop', 'rook', 'queen', 'king'];
const SF_FEATS = SF_TRAITS.concat(SF_PIECES);
const SF_CANDS = SF_TRAITS.concat(['pawn', 'knight', 'bishop', 'rook', 'queen']);   // king is the piece reference

// rows: [{ g, ply, played, moves:[uci], p:{uci:prob}, sig:{feat:[value per stored move]} }]
function sfBuild(rows, feats, floorPct) {
  feats = feats || SF_FEATS; floorPct = floorPct == null ? 0.5 : floorPct;
  const K = feats.length, pos = [], gid = new Map();
  for (const r of rows) {
    const keep = [];
    r.moves.forEach(function (m, i) { if ((r.p[m] || 0) >= floorPct / 100 || m === r.played) keep.push(i); });
    const n = keep.length + 1;
    const logp = new Float64Array(n), off = new Float64Array(n), S = new Float64Array(n * K), mask = new Uint8Array(n);
    let played = 0;
    keep.forEach(function (j, c) {
      const m = r.moves[j];
      logp[c] = Math.log(Math.max(r.p[m] || 0, 1e-7)); mask[c] = 1;
      for (let k = 0; k < K; k++) S[c * K + k] = r.sig[feats[k]][j];
      if (m === r.played) played = c;
    });
    const stored = new Set(keep.map(function (j) { return r.moves[j]; }));
    let R = 0, nt = 0;
    for (const m in r.p) if (!stored.has(m)) { R += r.p[m]; nt++; }
    if (nt > 0) { const c = keep.length; logp[c] = Math.log(Math.max(R / nt, 1e-9)); off[c] = Math.log(nt); mask[c] = 1; }
    if (!gid.has(r.g)) gid.set(r.g, gid.size);
    pos.push({ n: n, logp: logp, off: off, S: S, mask: mask, played: played, game: gid.get(r.g), ply: r.ply });
  }
  return { pos: pos, K: K, G: gid.size, feats: feats };
}

// A view of some positions, games renumbered 0..G-1.
function sfSubset(D, keep) {
  const map = new Map(), pos = [];
  for (const i of keep) {
    const p = D.pos[i];
    if (!map.has(p.game)) map.set(p.game, map.size);
    pos.push(Object.assign({}, p, { game: map.get(p.game) }));
  }
  return { pos: pos, K: D.K, G: map.size, feats: D.feats };
}

// Softmax over one position's scores (masked slots are -Infinity).
function sfProbs(p, alpha, beta, idx, out) {
  const n = p.n, K = p.S.length / n;   // K: stride
  let mx = -Infinity;
  for (let c = 0; c < n; c++) {
    if (!p.mask[c]) { out[c] = -Infinity; continue; }
    let s = alpha * p.logp[c] + p.off[c];
    for (let q = 0; q < idx.length; q++) s += beta[q] * p.S[c * K + idx[q]];
    out[c] = s; if (s > mx) mx = s;
  }
  let z = 0;
  for (let c = 0; c < n; c++) { out[c] = p.mask[c] ? Math.exp(out[c] - mx) : 0; z += out[c]; }
  for (let c = 0; c < n; c++) out[c] /= z;
  return Math.log(z) + mx;   // log-normaliser
}

function sfSolve(A, b, d) {   // Gaussian elimination, A is d x d row-major (copied)
  const M = A.slice(), x = b.slice();
  for (let i = 0; i < d; i++) {
    let piv = i;
    for (let r = i + 1; r < d; r++) if (Math.abs(M[r * d + i]) > Math.abs(M[piv * d + i])) piv = r;
    if (Math.abs(M[piv * d + i]) < 1e-12) return null;
    if (piv !== i) { for (let c = 0; c < d; c++) { const t = M[i * d + c]; M[i * d + c] = M[piv * d + c]; M[piv * d + c] = t; } const t = x[i]; x[i] = x[piv]; x[piv] = t; }
    for (let r = i + 1; r < d; r++) {
      const f = M[r * d + i] / M[i * d + i];
      for (let c = i; c < d; c++) M[r * d + c] -= f * M[i * d + c];
      x[r] -= f * x[i];
    }
  }
  for (let i = d - 1; i >= 0; i--) {
    let s = x[i];
    for (let c = i + 1; c < d; c++) s -= M[i * d + c] * x[c];
    x[i] = s / M[i * d + i];
  }
  return x;
}

// Maximum likelihood by damped Newton: params [alpha, beta_idx...]. fixAlpha
// (a number) holds alpha there. Returns { alpha, beta }.
function sfFit(D, idx, fixAlpha, ridge) {
  ridge = ridge == null ? 1e-3 : ridge;
  const k = idx.length, d = 1 + k, K = D.K, free = fixAlpha == null || fixAlpha === false;
  let th = [free ? 1 : fixAlpha].concat(new Array(k).fill(0));
  const pr = new Float64Array(64);
  function evalAt(t) {   // negative log-lik, gradient, Hessian
    let f = 0; const g = new Float64Array(d), H = new Float64Array(d * d);
    const beta = t.slice(1), F = new Float64Array(d), EF = new Float64Array(d), EFF = new Float64Array(d * d);
    for (const p of D.pos) {
      const lz = sfProbs(p, t[0], beta, idx, pr), n = p.n;
      let sp = t[0] * p.logp[p.played] + p.off[p.played];
      for (let q = 0; q < k; q++) sp += beta[q] * p.S[p.played * K + idx[q]];
      f -= sp - lz;
      EF.fill(0); EFF.fill(0);
      for (let c = 0; c < n; c++) {
        if (!p.mask[c] || pr[c] === 0) continue;
        F[0] = p.logp[c]; for (let q = 0; q < k; q++) F[1 + q] = p.S[c * K + idx[q]];
        for (let a = 0; a < d; a++) { EF[a] += pr[c] * F[a]; for (let b = a; b < d; b++) EFF[a * d + b] += pr[c] * F[a] * F[b]; }
      }
      const Fp = [p.logp[p.played]]; for (let q = 0; q < k; q++) Fp.push(p.S[p.played * K + idx[q]]);
      for (let a = 0; a < d; a++) {
        g[a] -= Fp[a] - EF[a];
        for (let b = a; b < d; b++) H[a * d + b] += EFF[a * d + b] - EF[a] * EF[b];
      }
    }
    for (let a = 0; a < d; a++) for (let b = 0; b < a; b++) H[a * d + b] = H[b * d + a];
    for (let q = 1; q < d; q++) { f += 0.5 * ridge * t[q] * t[q]; g[q] += ridge * t[q]; H[q * d + q] += ridge; }
    return { f: f, g: g, H: H };
  }
  const clamp = function (t) {
    t[0] = free ? Math.min(10, Math.max(0.05, t[0])) : t[0];
    for (let q = 1; q < d; q++) t[q] = Math.min(30, Math.max(-30, t[q]));
    return t;
  };
  let cur = evalAt(th);
  for (let it = 0; it < 40; it++) {
    // The held alpha takes no step: its row and column are left out.
    const act = []; for (let a = free ? 0 : 1; a < d; a++) act.push(a);
    const m = act.length; if (!m) break;
    const A = new Array(m * m), b = new Array(m);
    for (let i = 0; i < m; i++) { b[i] = cur.g[act[i]]; for (let j = 0; j < m; j++) A[i * m + j] = cur.H[act[i] * d + act[j]]; }
    for (let i = 0; i < m; i++) A[i * m + i] += 1e-6;
    const stp = sfSolve(A, b, m); if (!stp) break;
    let a0 = 1, nxt = null, nc = null;
    for (let ls = 0; ls < 20; ls++) {
      nxt = th.slice(); act.forEach(function (ai, i) { nxt[ai] -= a0 * stp[i]; }); clamp(nxt);
      nc = evalAt(nxt);
      if (nc.f <= cur.f + 1e-12) break;
      a0 /= 2; nxt = null;
    }
    if (!nxt) break;
    const dec = cur.f - nc.f;
    th = nxt; cur = nc;
    if (dec < 1e-7) break;
  }
  return { alpha: th[0], beta: th.slice(1) };
}

// Score-test z per feature (game-clustered) at the current model; also the
// expectation E and probabilities P per position, for the null simulation.
function sfScoreTest(D, alpha, beta, idx) {
  const K = D.K, Ug = new Array(D.G); for (let g = 0; g < D.G; g++) Ug[g] = new Float64Array(K);
  const pr = new Float64Array(64), Es = [], Ps = [];
  for (const p of D.pos) {
    sfProbs(p, alpha, beta, idx, pr);
    const E = new Float64Array(K);
    for (let c = 0; c < p.n; c++) if (pr[c] > 0) for (let k = 0; k < K; k++) E[k] += pr[c] * p.S[c * K + k];
    const u = Ug[p.game];
    for (let k = 0; k < K; k++) u[k] += p.S[p.played * K + k] - E[k];
    Es.push(E); Ps.push(Float64Array.from(pr.subarray(0, p.n)));
  }
  const z = new Float64Array(K);
  for (let k = 0; k < K; k++) {
    let s = 0, q = 0; for (let g = 0; g < D.G; g++) { s += Ug[g][k]; q += Ug[g][k] * Ug[g][k]; }
    z[k] = q > 0 ? s / Math.sqrt(q) : 0;
  }
  return { z: z, E: Es, P: Ps };
}

function sfRng(seed) {   // mulberry32
  let s = seed >>> 0;
  return function () { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// The 95th percentile of max |z| over the candidates when the played moves are
// drawn from the current model.
function sfSimZcrit(D, st, cand, rng, reps) {
  const K = D.K, mx = [];
  for (let r = 0; r < reps; r++) {
    const Ug = new Array(D.G); for (let g = 0; g < D.G; g++) Ug[g] = new Float64Array(K);
    D.pos.forEach(function (p, i) {
      const P = st.P[i]; let u = rng(), c = 0;
      while (c < p.n - 1 && (u -= P[c]) > 0) c++;
      const E = st.E[i], ug = Ug[p.game];
      for (const k of cand) ug[k] += p.S[c * K + k] - E[k];
    });
    let best = 0;
    for (const k of cand) { let s = 0, q = 0; for (let g = 0; g < D.G; g++) { s += Ug[g][k]; q += Ug[g][k] * Ug[g][k]; } if (q > 0) best = Math.max(best, Math.abs(s) / Math.sqrt(q)); }
    mx.push(best);
  }
  mx.sort(function (a, b) { return a - b; });
  return mx[Math.min(mx.length - 1, Math.floor(0.95 * mx.length))];
}

function sfLogLiks(D, alpha, beta, idx) {
  const pr = new Float64Array(64), K = D.K, out = new Float64Array(D.pos.length);
  D.pos.forEach(function (p, i) {
    const lz = sfProbs(p, alpha, beta, idx, pr);
    let s = alpha * p.logp[p.played] + p.off[p.played];
    for (let q = 0; q < idx.length; q++) s += beta[q] * p.S[p.played * K + idx[q]];
    out[i] = s - lz;
  });
  return out;
}

// Out-of-fold log-likelihood gain (nats) of idxNew over idxOld and its SE.
function sfCvGain(D, idxOld, idxNew, fixAlpha, rng) {
  const folds = 5, foldOf = new Int32Array(D.G);
  const order = Array.from({ length: D.G }, function (_, i) { return i; });
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; }
  order.forEach(function (g, i) { foldOf[g] = i % folds; });
  const d = new Float64Array(D.pos.length);
  for (let f = 0; f < folds; f++) {
    const tr = [], te = [];
    D.pos.forEach(function (p, i) { (foldOf[p.game] === f ? te : tr).push(i); });
    if (!tr.length || !te.length) continue;
    const Dtr = sfSubset(D, tr), Dte = sfSubset(D, te);
    const m0 = sfFit(Dtr, idxOld, fixAlpha), m1 = sfFit(Dtr, idxNew, fixAlpha);
    const l0 = sfLogLiks(Dte, m0.alpha, m0.beta, idxOld), l1 = sfLogLiks(Dte, m1.alpha, m1.beta, idxNew);
    te.forEach(function (i, q) { d[i] = l1[q] - l0[q]; });
  }
  const dg = new Float64Array(D.G); D.pos.forEach(function (p, i) { dg[p.game] += d[i]; });
  let tot = 0, mean = 0; for (let i = 0; i < d.length; i++) tot += d[i];
  for (let g = 0; g < D.G; g++) mean += dg[g]; mean /= D.G;
  let v = 0; for (let g = 0; g < D.G; g++) v += (dg[g] - mean) * (dg[g] - mean); v /= Math.max(1, D.G - 1);
  return { gain: tot, se: Math.sqrt(D.G * v) };
}

// Greedy selection. opts: { cands, reps, maxSteps, cv, seed, onStep(rec) }.
// Resolves the same shape as the Python: { z0, steps, selected, alpha, beta, stop }.
function sfGreedy(D, opts) {
  opts = opts || {};
  const cands = (opts.cands || SF_CANDS).map(function (c) { return D.feats.indexOf(c); });
  const rng = sfRng(opts.seed == null ? 7 : opts.seed), reps = opts.reps || 100, maxSteps = opts.maxSteps || 8;
  const cv = opts.cv !== false;
  let active = [], m = sfFit(D, active, 1), out = { steps: [], z0: null, stop: null };
  for (let step = 0; step < maxSteps; step++) {
    const st = sfScoreTest(D, m.alpha, m.beta, active);
    const rem = cands.filter(function (j) { return active.indexOf(j) < 0; });
    if (!rem.length) { out.stop = 'no controls left'; break; }
    if (step === 0) { out.z0 = {}; cands.forEach(function (j) { out.z0[D.feats[j]] = st.z[j]; }); }
    const zc = sfSimZcrit(D, st, rem, rng, reps);
    let j = rem[0]; rem.forEach(function (q) { if (Math.abs(st.z[q]) > Math.abs(st.z[j])) j = q; });
    const rec = { feat: D.feats[j], z: st.z[j], zcrit: zc };
    if (Math.abs(st.z[j]) < zc) { out.stop = 'z below null threshold'; out.nextBest = rec; break; }
    const nw = active.concat([j]);
    if (cv) {
      const g = sfCvGain(D, active, nw, 1, rng);
      rec.cvGain = g.gain; rec.cvSe = g.se;
      if (g.gain <= g.se) { out.stop = 'no held-out gain'; out.nextBest = rec; break; }
    }
    active = nw; m = sfFit(D, active, 1);
    out.steps.push(rec);
    if (opts.onStep) opts.onStep(rec);
  }
  if (!out.stop) out.stop = 'max steps';
  m = sfFit(D, active);   // temperature freed for the final fit
  out.selected = active.map(function (a) { return D.feats[a]; });
  out.alpha = m.alpha;
  out.beta = {}; active.forEach(function (a, q) { out.beta[D.feats[a]] = m.beta[q]; });
  out.theta = {}; active.forEach(function (a, q) { out.theta[D.feats[a]] = m.beta[q] / m.alpha; });
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { sfBuild, sfSubset, sfFit, sfScoreTest, sfGreedy, sfCvGain, SF_FEATS, SF_CANDS, sfRng };
}
