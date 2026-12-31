// Stoat's inputs. The site builds them in JavaScript (40-engines.js:
// _stoatLiveHistory replays the game record, stoatEncodeFull lays out the
// tokens); the network was trained on a Python encoder. A token off by one
// square or plane still plays plausible moves, only worse, so this pins the two
// together: test/fixtures/stoat-encode.json holds the Python output (StoatBot's
// stoatbot/encode.py) for standard and Chess960 games.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'stoat-encode.json'), 'utf8'));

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
    '_stoatBoard', '_stoatFlags', 'stoatEncodeFull', '_stoatLiveHistory']
    .map(n => extractFunction(eng, n)).join('\n\n');
  vm.runInContext(`
    var turn = 'w', castling = { wK: true, wQ: true, bK: true, bQ: true }, epSq = -1;
    var FENS = ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'];
    var gameMovesAlgebraic = [], _gameStartFen = null, _gameStartSans = [], STOAT_WIDTH = 133;
  ` + fns, ctx);
  return ctx;
}

const ctx = load();

test('the fixture covers what it says', () => {
  assert.ok(FIX.cases.length >= 40, 'cases: ' + FIX.cases.length);
  assert.ok(FIX.cases.some(c => !c.clocks), 'an untimed case');
  assert.ok(FIX.cases.some(c => c.chess960), 'a Chess960 game');
});

for (const c of FIX.cases) {
  test('tokens match the Python encoder: ' + c.name, () => {
    ctx.setChess960(c.chess960);
    ctx._gameStartFen = c.startFen;
    ctx.gameMovesAlgebraic = c.sans.slice();
    const live = ctx._stoatLiveHistory(c.fen);
    assert.ok(live, 'the record replays to ' + c.fen);
    const got = ctx.stoatEncodeFull(live.fens, c.clocks, c.chess960);
    const want = new Float32Array(64 * 133);
    for (const [i, v] of c.nz) want[i] = v;
    let worst = 0, at = -1;
    for (let i = 0; i < got.length; i++) {
      const d = Math.abs(got[i] - want[i]);
      if (d > worst) { worst = d; at = i; }
    }
    assert.strictEqual(got.length, want.length);
    assert.ok(worst < 1e-5, `max diff ${worst} at square ${Math.floor(at / 133)} dim ${at % 133}`);
  });
}
