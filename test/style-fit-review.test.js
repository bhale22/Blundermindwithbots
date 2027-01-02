// The Style Fit report's openings review and allowed-forks figures
// (src/69-style-fit-review.js).
const { test } = require('node:test');
const assert = require('node:assert');
const R = require('../src/69-style-fit-review.js');

// what the move `uci` from `fen` lets the reply do: [fork, skewer, capture]
function allows(fen, uci) {
  const mover = fen.split(' ')[1] === 'w' ? 1 : -1;
  return R.sfrAllows(R.sfrMake(R.sfrBoard(fen), R.sfrSq(uci), R.sfrSq(uci.slice(2))), mover);
}

test('a knight fork of king and rook is seen, and only when it is allowed', () => {
  const fen = '4k3/8/8/8/1n6/8/6P1/R3K3 w - - 0 1';     // ...Nc2+ hits Ke1 and Ra1
  assert.strictEqual(allows(fen, 'g2g3')[0], true);
  assert.strictEqual(allows(fen, 'a1d1')[0], false);     // no forking square left
});

test('a skewer of queen in front of rook', () => {
  // ...Bg7 looks down the long diagonal: the queen on c3, the rook behind on a1
  const fen = '5bk1/8/8/8/3Q4/8/7P/R5K1 w - - 0 1';
  assert.strictEqual(allows(fen, 'd4c3')[1], true);
  assert.strictEqual(allows(fen, 'd4d2')[1], false);
});

test('a free piece: undefended, or taken by something cheaper', () => {
  const fen = '4k3/8/3p4/8/8/2N5/8/4K3 w - - 0 1';
  assert.strictEqual(allows(fen, 'c3e4')[2], false);
  assert.strictEqual(allows(fen, 'c3d5')[2], false);
  assert.strictEqual(allows('4k3/8/3p4/8/8/2R5/8/4K3 w - - 0 1', 'c3c5')[2], true);     // dxc5
});

test('a position only counts where there was a choice, against Maia\'s odds', () => {
  const fen = '4k3/8/8/8/1n6/8/6P1/R3K3 w - - 0 1';
  const r = R.sfrPosition(fen, 'g2g3', { g2g3: 0.25, a1d1: 0.75 });
  assert.deepStrictEqual(r[0], [1, 0.25]);
  assert.strictEqual(r[1], null);                        // neither move allows a skewer
  const c = R.sfrChances([r, r, null]);
  assert.strictEqual(c[0].n, 2);
  assert.strictEqual(c[0].obs, 2);
  assert.strictEqual(c[0].exp, 0.5);
  assert.ok(c[0].z > 2);
});

test('openings: results, who left, and what the first move off cost', () => {
  const check = (before, after, ply, san) => ({ ply, san, best: 'Nf3', before, after });
  const game = (id, res, cls, checks, fam = 'Italian Game') => ({ id, side: 'w', res, fam, cls, checks });
  const o = R.sfrOpenings([
    game('a', 'w', 'player_left', [check(30, 20, 8, 'h3')]),
    game('b', 'l', 'player_left', [check(30, -300, 8, 'h3'), check(-300, -310, 10, 'a3')]),
    game('c', 'd', 'opp_left', [check(0, -400, 9, 'Bxf7')]),
  ]);
  const row = o.sides.w.rows[0];
  assert.deepStrictEqual(row.wdl, { w: 1, d: 1, l: 1 });
  assert.strictEqual(row.left, 2);                       // not the game the opponent left
  assert.strictEqual(row.median, 170);
  assert.deepStrictEqual([row.lo, row.hi], [10, 330]);
  assert.strictEqual(o.firstMistakes, 1);
  assert.deepStrictEqual(o.mistaken, { n: 2, lost: 1, otherLost: 0 });
  assert.strictEqual(o.worst[0].san, 'Bxf7');
  assert.strictEqual(o.repeated.length, 0);
  assert.ok(R.sfrOpeningsHTML(o).includes('Italian Game'));
  assert.ok(R.sfrOpeningsHTML(o).includes('https://lichess.org/b#8'));
});
