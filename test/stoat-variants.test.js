// variants/stoat-core.js (rules and model input) against StoatBot's Python, in
// all nine variants. Fixtures: tools/variants/make-fixtures.py.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const core = require('../variants/stoat-core.js');

const games = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'fixtures', 'stoat-variants.json.gz'))));

for (const key of Object.keys(core.VARIANTS)) {
  test(key + ': legal moves, move numbers and model input match the Python', () => {
    let checked = 0;
    for (const g of games.filter((x) => x.variant === key)) {
      const pos = core.newPosition(key, g.fen);
      const history = [pos.clone()];
      const byPly = new Map(g.checks.map((c) => [c.ply, c]));
      for (let ply = 0; ply <= g.moves.length; ply++) {
        const moves = core.legalMoves(pos);
        const c = byPly.get(ply);
        const where = key + ' ' + (g.fen || 'start') + ' after ' + g.moves.slice(0, ply).join(' ');
        if (c) {
          const got = Object.fromEntries(moves.map((m) => [core.uci(m), core.moveIndex(pos, m, moves)]));
          assert.deepStrictEqual(Object.keys(got).sort(), Object.keys(c.moves).sort(), where);
          assert.deepStrictEqual(got, c.moves, where);
          const T = core.tokens(history, key, c.clocks);
          const want = new Float32Array(T.length);
          c.at.forEach((i, n) => { want[i] = c.v[n]; });
          const bad = [];
          for (let i = 0; i < T.length; i++) {
            if (Math.abs(T[i] - want[i]) > 1e-4) bad.push('square ' + Math.floor(i / 133) + ' plane ' + (i % 133) + ': ' + T[i] + ' not ' + want[i]);
          }
          assert.deepStrictEqual(bad.slice(0, 5), [], where);
          checked++;
        }
        if (ply === g.moves.length) break;
        const m = moves.find((x) => core.uci(x) === g.moves[ply]);
        assert.ok(m, g.moves[ply] + ' is legal: ' + where);
        pos.play(m);
        history.push(pos.clone());
      }
      if (g.over) assert.ok(core.result(pos), key + ' game over: ' + g.moves.join(' '));
    }
    assert.ok(checked > 15, 'positions checked: ' + checked);
  });
}

test('the 960 start positions are the standard numbering', () => {
  assert.strictEqual(core.fen960(518).split('/')[0], 'rnbqkbnr');
  assert.strictEqual(core.fen960(0).split('/')[0], 'bbqnnrkr');
  assert.strictEqual(core.fen960(959).split('/')[0], 'rkrnnqbb');
  assert.strictEqual(new Set(Array.from({ length: 960 }, (_, i) => core.fen960(i))).size, 960);
});
