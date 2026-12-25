// Style Fit fitter (src/69-style-fit-fitter.js): on synthetic games, a planted
// tilt toward one control is found, and a player who plays plain Maia gets none.
const test = require('node:test');
const assert = require('node:assert');
const L = require('../src/69-style-fit-fitter.js');

// Positions with 5 candidate moves; control "grabber" fires on moves 0-1 at random strength.
function make(nGames, perGame, theta, seed) {
  const rng = L.sfRng(seed), rows = [];
  for (let g = 0; g < nGames; g++) for (let q = 0; q < perGame; q++) {
    const moves = ['a', 'b', 'c', 'd', 'e'].map((x, i) => x + g + '_' + q), raw = moves.map(() => rng() + 0.2);
    const tot = raw.reduce((a, b) => a + b, 0), p = {}; moves.forEach((m, i) => { p[m] = raw[i] / tot; });
    const sig = {}; L.SF_FEATS.forEach(f => { sig[f] = moves.map(() => 0); });
    sig.grabber = moves.map((m, i) => (i < 2 ? 0.5 + rng() : 0));
    // the player draws from Maia tilted by exp(theta * signal)
    const w = moves.map((m, i) => p[m] * Math.exp(theta * sig.grabber[i])), wt = w.reduce((a, b) => a + b, 0);
    let u = rng() * wt, c = 0; while (c < 4 && (u -= w[c]) > 0) c++;
    rows.push({ g: 'g' + g, ply: 20 + q, played: moves[c], moves, p, sig });
  }
  return rows;
}

test('finds a planted control', () => {
  const D = L.sfBuild(make(80, 25, 1.5, 1));
  const r = L.sfGreedy(D, { reps: 40, cv: false });
  assert.deepStrictEqual(r.selected.slice(0, 1), ['grabber']);
  assert.ok(r.theta.grabber > 1 && r.theta.grabber < 2, 'weight near 1.5, got ' + r.theta.grabber);
});

test('plain Maia gets no control', () => {
  const D = L.sfBuild(make(80, 25, 0, 2));
  const r = L.sfGreedy(D, { reps: 40, cv: false });
  assert.deepStrictEqual(r.selected, []);
});
