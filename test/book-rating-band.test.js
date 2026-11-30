// The Lichess database's custom band (Nov 26 2026): the Main Line's third
// Database choice, "Lichess DB, custom band", beside Masters and "Lichess DB
// at engine strength". A tester's Chess960 book ran out within a move or two
// at one rating group, and Ben wanted one choice for standard and Chess960
// games alike rather than a row of the 960 book's own. Each end is a Lichess
// explorer group or the engine's own group (null); lcRatingBandParam
// (src/40-engines.js) turns them into the explorer's `ratings`. A fixed end is
// always kept, and the engine's end stretches to meet it. Both null is the
// one group "at engine strength" asks for.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'src');

function makeCtx() {
  const ctx = {
    console: { log() {}, warn() {} }, window: {}, navigator: {},
    document: { getElementById: () => null },
    performance: { now: () => 0 },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 0, clearTimeout() {},
    indActive: () => false,
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(SRC, '20-chess-core.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(SRC, '40-engines.js'), 'utf8'), ctx);
  Object.assign(ctx, {
    chess960: false, _gameStartFen: null, botChatBook: null,
    botOpeningConfig: { source: 'lichess', book960: 'top', ratingFrom: null, ratingTo: null, maxBookDepth: 20 },
    botBookRatingElo: () => 1500, bookMinGames: () => 4,
  });
  return ctx;
}
const band = (c, elo, from, to) => c.lcRatingBandParam(elo, from, to);
const query = (c, cfg) => { Object.assign(c.botOpeningConfig, cfg); return c._openingBookQuery(); };

test('no ends set: the one group the engine is in, exactly as at engine strength', () => {
  const c = makeCtx();
  for (const elo of [600, 999, 1000, 1487, 1599, 1600, 2199, 2200, 2400, 2600]) {
    assert.strictEqual(band(c, elo, null, null), c.lcRatingParam(elo), 'at ' + elo);
  }
  assert.strictEqual(band(c, 2300, null, null), '2200,2500', '2200+ is still 2200 and 2500');
});

test('both ends set: that band, whatever the engine plays at', () => {
  const c = makeCtx();
  assert.strictEqual(band(c, 1500, 1000, 1800), '1000,1200,1400,1600,1800');
  assert.strictEqual(band(c, 2600, 1000, 1800), '1000,1200,1400,1600,1800');
  assert.strictEqual(band(c, 600, 0, 2500), '0,1000,1200,1400,1600,1800,2000,2200,2500', 'every rating');
  assert.strictEqual(band(c, 1500, 1800, 1000), '1000,1200,1400,1600,1800', 'ends the wrong way round: swapped');
  assert.strictEqual(band(c, 1500, 2000, 2000), '2000');
});

test('one end set: the engine\'s group stretches to meet it', () => {
  const c = makeCtx();
  assert.strictEqual(band(c, 1500, null, 2500), '1400,1600,1800,2000,2200,2500', 'the engine\'s group and up');
  assert.strictEqual(band(c, 1500, 1000, null), '1000,1200,1400', 'down to 1000');
  assert.strictEqual(band(c, 1500, 1800, null), '1800', 'a lowest end above the engine: that end is kept');
  assert.strictEqual(band(c, 1500, null, 1200), '1200', 'a highest end below the engine: that end is kept');
  assert.strictEqual(band(c, 2300, 1800, null), '1800,2000,2200,2500', 'up to the top of 2200+');
  assert.strictEqual(band(c, 2300, null, 2200), '2200', 'a highest end of 2200 leaves 2500 out');
});

test('an end that is not a Lichess group counts as the engine\'s', () => {
  const c = makeCtx();
  assert.strictEqual(band(c, 1500, 1500, null), '1400');
  assert.strictEqual(band(c, 1500, '', '1800'), '1400,1600,1800', 'a string from the builder\'s list reads');
  assert.strictEqual(band(c, 1500, undefined, 'x'), '1400');
});

test('standard games: the custom band asks Lichess for it; the other two choices never do', () => {
  const c = makeCtx();
  const ends = { ratingFrom: 1000, ratingTo: 2500 };
  let q = query(c, Object.assign({ source: 'band' }, ends));
  assert.strictEqual(q.src, 'lichess', 'a Lichess choice: Masters is never tried first');
  assert.strictEqual(q.variant, 'standard');
  assert.strictEqual(q.ratings, '1000,1200,1400,1600,1800,2000,2200,2500');
  assert.ok(c.openingCacheKey([]).includes('|1000,1200,1400,1600,1800,2000,2200,2500|'), 'cached by the band');
  q = query(c, Object.assign({ source: 'lichess' }, ends));
  assert.strictEqual(q.ratings, '1400', 'at engine strength: its group, the ends kept but not read');
  q = query(c, Object.assign({ source: 'masters' }, ends));
  assert.strictEqual(q.src, 'masters');
  assert.strictEqual(q.ratings, '1400', 'Masters, and its fallback to Lichess: the engine\'s group');
});

test('Chess960: the same Database decides, and Masters (no 960 games) is the engine\'s group', () => {
  const c = makeCtx();
  c.chess960 = true;
  let q = query(c, { source: 'band', ratingFrom: 1000, ratingTo: 2500 });
  assert.strictEqual(q.variant, 'chess960');
  assert.strictEqual(q.src, 'lichess');
  assert.strictEqual(q.ratings, '1000,1200,1400,1600,1800,2000,2200,2500');
  q = query(c, { source: 'masters' });
  assert.strictEqual(q.src, 'lichess', 'no Masters for 960');
  assert.strictEqual(q.ratings, '1400');
  q = query(c, { source: 'lichess' });
  assert.strictEqual(q.ratings, '1400');
});

test('a matching Lichess bot: a set end stays put, the engine\'s end moves with each challenger', () => {
  const c = makeCtx();
  Object.assign(c.botOpeningConfig, { source: 'band', ratingFrom: null, ratingTo: 2500 });
  c.botBookRatingElo = () => 1100;
  assert.strictEqual(c._openingBookQuery().ratings, '1000,1200,1400,1600,1800,2000,2200,2500');
  c.botBookRatingElo = () => 2100;
  assert.strictEqual(c._openingBookQuery().ratings, '2000,2200,2500');
});

test('a standard book asked for in a Lichess chat takes the custom band too', () => {
  const c = makeCtx();
  c.botChatBookStandard = () => true;
  const q = query(c, { source: 'band', ratingFrom: 1800, ratingTo: null });
  assert.strictEqual(q.src, 'lichess');
  assert.strictEqual(q.ratings, '1800');
});
