// The 960 beta network's inputs (Nov 2026). The site builds them in JavaScript
// (40-engines.js: _bm960LiveHistory replays the game record, bm960EncodeFull
// lays out the tokens); the network was trained on the Python encoder in the
// blundermind-960-model project (bm960/tokens.py). A token off by one square
// or one plane still runs and plays plausible moves, only worse, so this pins
// the two together: test/fixtures/bm960-encode.json holds that encoder's exact
// output for real Lichess 960 games (and hand-made corners: en passant legal
// and not, castling rights half lost, king-takes-rook castles, a standard
// game), and every case is replayed here from its start FEN and SAN moves.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'bm960-encode.json'), 'utf8'));

function extractFunction(src, name) {
  const start = src.search(new RegExp('^(async )?function ' + name + '\\(', 'm'));
  if (start < 0) throw new Error('missing ' + name);
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
  return src.slice(start, i + 1);
}

function load() {
  const ctx = { console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', '20-chess-core.js'), 'utf8'), ctx);
  const eng = fs.readFileSync(path.join(ROOT, 'src', '40-engines.js'), 'utf8');
  const fns = ['boardToFen', '_maiaSquare', '_maiaSwapRank', '_maiaSwapCastling', '_maiaFlipFen', '_maiaEncode',
    '_bm960Board', '_bm960Flags', 'bm960EncodeFull', '_bm960LiveHistory', '_bm960LiveClocks']
    .map(n => extractFunction(eng, n)).join('\n\n');
  vm.runInContext(`
    var turn = 'w', castling = { wK: true, wQ: true, bK: true, bQ: true }, epSq = -1;
    var FENS = ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'];
    var gameMovesAlgebraic = [], _gameStartFen = null, _gameStartSans = [];
    var TIME_CONTROLS = { untimed: { time: 0, inc: 0 }, blitz3: { time: 180, inc: 2 } };
    var clockControl = 'untimed', clockTimeW = 0, clockTimeB = 0, clockInc = 0, clockActive = false;
    var _clockAnchorMs = 0, _clockAnchorSec = 0, botStartClockMs = null, _bmPlySpent = [];
  ` + fns, ctx);
  return ctx;
}

const ctx = load();

test('the fixture covers what it says', () => {
  assert.ok(FIX.cases.length >= 40, 'cases: ' + FIX.cases.length);
  assert.ok(FIX.cases.some(c => c.width === 100), 'a width-100 case');
  assert.ok(FIX.cases.some(c => !c.clocks), 'an untimed case');
  assert.ok(FIX.cases.some(c => !c.chess960), 'a standard game');
});

for (const c of FIX.cases) {
  test('tokens match bm960/tokens.py: ' + c.name, () => {
    ctx.setChess960(c.chess960);
    ctx._gameStartFen = c.startFen;
    ctx._gameStartSans = [];
    ctx.gameMovesAlgebraic = c.sans.slice();
    // What the live board would be: the game record's end. The replay must put
    // the globals it borrows back as it found them.
    ctx.turn = 'x'; ctx.castling = { sentinel: true }; ctx.epSq = 99;
    const live = ctx._bm960LiveHistory(c.fen);
    assert.ok(live, 'the record replays to ' + c.fen);
    assert.strictEqual(ctx.turn, 'x');
    assert.strictEqual(ctx.epSq, 99);
    assert.ok(ctx.castling.sentinel);
    assert.strictEqual(live.plies, c.sans.length);
    assert.ok(live.fens.length >= 1 && live.fens.length <= 8);
    const got = ctx.bm960EncodeFull(live.fens, c.clocks, c.width);
    assert.strictEqual(got.length, 64 * c.width);
    const want = new Float32Array(64 * c.width);
    for (const [i, v] of c.nz) want[i] = v;
    let worst = 0, at = -1;
    for (let i = 0; i < got.length; i++) {
      const d = Math.abs(got[i] - want[i]);
      if (d > worst) { worst = d; at = i; }
    }
    assert.ok(worst < 1e-5, `max diff ${worst} at square ${Math.floor(at / c.width)} dim ${at % c.width}`);
  });
}

test('a position the record does not reach gets no history (hypothetical: board only)', () => {
  ctx.setChess960(false);
  ctx._gameStartFen = null;
  ctx.gameMovesAlgebraic = ['e4', 'e5'];
  assert.ok(ctx._bm960LiveHistory('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2'));
  assert.strictEqual(ctx._bm960LiveHistory('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2'), null);
});

test('clocks: the mover\'s time at the start of its turn, the last seven move times, gaps fall back', () => {
  ctx.clockControl = 'blitz3'; ctx.clockInc = 2;
  ctx.turn = 'b'; ctx.clockActive = true; ctx._clockAnchorMs = 1; ctx._clockAnchorSec = 150;
  ctx.clockTimeW = 160; ctx.clockTimeB = 147;
  ctx._bmPlySpent = [undefined, 4, 3, 2, 6, 1, 5, 7, 2, 9];
  let c = ctx._bm960LiveClocks('b', 10);
  assert.deepStrictEqual({ base: c.base, inc: c.inc, own: c.own, opp: c.opp }, { base: 180, inc: 2, own: 150, opp: 160 });
  assert.deepStrictEqual(Array.from(c.recent), [9, 2, 7, 5, 1, 6, 2]);
  // Early on, the first two moves are untimed and count 0, as on Lichess.
  c = ctx._bm960LiveClocks('w', 2);
  assert.deepStrictEqual(Array.from(c.recent), [4, 0]);
  // A move replayed in one go left no time: then no recent times at all.
  ctx._bmPlySpent = [0, 4, 3, undefined, 6];
  assert.strictEqual(ctx._bm960LiveClocks('b', 5).recent, null);
  ctx.clockControl = 'untimed';
  assert.strictEqual(ctx._bm960LiveClocks('b', 5), null);
});
