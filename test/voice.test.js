// Voice moves (src/33-voice.js): what can be said, and who decides.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = vm.createContext({ console });
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', '33-voice.js'), 'utf8'), ctx);
const says = (san) => ctx.voicePhrases(san);
const move = (san, uci = san) => ({ san, uci });

test('the ways of saying a move', () => {
  for (const p of ['e four', 'echo four', 'pawn e four', 'pawn to e four']) assert.ok(says('e4').includes(p), p);
  for (const p of ['knight f three', 'knight to foxtrot three']) assert.ok(says('Nf3').includes(p), p);
  assert.ok(says('exd5').includes('e takes d five'));
  assert.ok(says('Qxf7#').includes('queen takes f seven'));
  assert.ok(says('Nbd2').includes('knight b d two'));
  assert.ok(says('O-O').includes('castle king side'));
  assert.ok(says('e8=N').includes('e eight knight'));
  assert.ok(!says('e8=N').includes('e eight'));
  assert.ok(says('e8=Q').includes('e eight'));
});

test('one phrase can mean two moves', () => {
  const map = ctx.voiceBuildPhrases([move('Nbd2'), move('Nfd2')]);
  assert.strictEqual(map.has('knight d two'), false);   // SAN names the file
  assert.strictEqual(map.get('knight b d two').length, 1);
});

const legal = [move('b4'), move('c4'), move('d4'), move('h4'), move('Nf3')];
const decide = (heard, o = {}) => ctx.voiceDecide(Object.assign(
  { heard: [legal.find((m) => m.san === heard)], legal, conf: 1, phonetic: false, second: null, probs: null }, o));
const sans = (d) => Array.from(d.order, (m) => m.san);

test('a letter with a legal sound-alike is asked, however confident', () => {
  const d = decide('b4');
  assert.strictEqual(d.ask, true);
  assert.strictEqual(sans(d)[0], 'b4');
  assert.deepStrictEqual(sans(d).sort(), ['b4', 'c4', 'd4']);
});

test('no sound-alike, or a phonetic word, plays at once', () => {
  assert.strictEqual(decide('h4').ask, false);
  assert.strictEqual(decide('Nf3').ask, false);
  assert.strictEqual(decide('b4', { phonetic: true }).ask, false);
});

test('a second opinion that agrees settles it', () => {
  const d = decide('b4', { second: 'b4' });
  assert.strictEqual(d.ask, false);
});

test('Maia orders the alternatives and never overrides what was heard', () => {
  const probs = { b4: 0.01, c4: 0.2, d4: 0.6 };
  const d = decide('b4', { probs });
  assert.deepStrictEqual(sans(d), ['b4', 'd4', 'c4']);
  assert.strictEqual(d.byMaia, false);
});

test('captures: as a move, by what is taken, or just "take"', () => {
  const rook = ctx.voicePhrases('Rxb2', 'N');
  for (const p of ['rook takes b two', 'rook to b two', 'rook b two', 'rook takes knight', 'takes knight']) assert.ok(rook.includes(p), p);
  const pawn = ctx.voicePhrases('axb3', 'R');
  for (const p of ['pawn takes rook', 'a takes rook', 'a takes b three', 'b three']) assert.ok(pawn.includes(p), p);
});

test('"take" is the forced move, else the recapture, else any capture', () => {
  const a = { to: 1, victim: 'P' }, b = { to: 2, victim: 'N' }, quiet = { to: 3, victim: null };
  assert.deepStrictEqual(Array.from(ctx.voiceTakeMoves([a, b, quiet], 2)), [b]);
  assert.deepStrictEqual(Array.from(ctx.voiceTakeMoves([a, b, quiet], 9)), [a, b]);
  assert.deepStrictEqual(Array.from(ctx.voiceTakeMoves([quiet], 9)), [quiet]);
});

test('a conditional premove splits at "then"', () => {
  assert.strictEqual(ctx.voiceSplitPremove('if rook takes knight then pawn takes rook').mine, 'pawn takes rook');
  assert.strictEqual(ctx.voiceSplitPremove('rook takes knight'), null);
});

// Board indexes: a8 = 0, so g8 = 6, c6 = 18, e7 = 12.
test('two knights to one square: the bare form means both, and either can be named', () => {
  const g = { san: 'Nge7', from: 6, to: 12, victim: null }, c = { san: 'Nce7', from: 18, to: 12, victim: null };
  const map = ctx.voiceBuildPhrases([g, c]);
  for (const p of ['knight to e seven', 'knight e seven']) assert.strictEqual(map.get(p).length, 2, p);
  for (const p of ['g eight to e seven', "king's knight to e seven", 'knight from g eight to e seven', 'knight g e seven', 'knight eight to e seven']) {
    assert.deepStrictEqual(Array.from(map.get(p) || []), [g], p);
  }
  assert.deepStrictEqual(Array.from(map.get("queen's knight to e seven")), [c]);
  const pick = ctx.voicePickers([g, c]);
  for (const w of ['g', 'from g eight', 'six', "queen's"]) assert.ok(pick.has(w), w);
});

test('two rooks on one rank', () => {
  const a = { san: 'Rad1', from: 56, to: 59 }, f = { san: 'Rfd1', from: 61, to: 59 };
  const map = ctx.voiceBuildPhrases([a, f]);
  assert.strictEqual(map.get('rook to d one').length, 2);
  assert.deepStrictEqual(Array.from(map.get('a one to d one')), [a]);
});

test('square to square, and the words that may follow a move', () => {
  const e = { san: 'exd6', from: 28, to: 19, victim: 'P', ep: true }, r = { san: 'Rxd8+', from: 59, to: 3, victim: 'R' };
  const castle = { san: 'O-O-O', from: 60, to: 58, check: true };
  const map = ctx.voiceBuildPhrases([e, r, castle]);
  for (const p of ['e five to d six', 'e five takes d six', 'e takes d six en passant']) assert.deepStrictEqual(Array.from(map.get(p) || []), [e], p);
  for (const p of ['rook d takes d eight check', 'd one to d eight']) assert.deepStrictEqual(Array.from(map.get(p) || []), [r], p);
  for (const p of ['castles queen side check', 'long castles', 'e one to c one']) assert.deepStrictEqual(Array.from(map.get(p) || []), [castle], p);
});

test("an offer is put in the player's own words", () => {
  const b = { san: 'b4', from: 49, to: 33 }, d = { san: 'd4', from: 51, to: 35 };
  const map = ctx.voiceBuildPhrases([b, d]);
  for (const [said, other] of [['b four', 'd four'], ['pawn to b four', 'pawn to d four'], ['b two to b four', 'd two to d four']]) {
    assert.strictEqual(ctx.voiceEcho(said, b, map), said);
    assert.strictEqual(ctx.voiceEcho(said, d, map), other);
  }
  assert.strictEqual(ctx.voiceEchoSpeech('a two to a four'), 'ay two to ay four');
  assert.strictEqual(ctx.voiceEchoShown('pawn to d four'), 'pawn to D4');
});

test('castling: bare "castle" or the side alone, and "castle" asks when both are legal', () => {
  const short = { san: 'O-O', from: 4, to: 6 }, long = { san: 'O-O-O', from: 4, to: 2 };
  const map = ctx.voiceBuildPhrases([short, long]);
  assert.strictEqual(map.get('castle').length, 2);
  assert.deepStrictEqual(Array.from(map.get('king side')), [short]);
  assert.deepStrictEqual(Array.from(map.get('queen side')), [long]);
  const pick = ctx.voicePickers([short, long]);
  assert.strictEqual(pick.get('short'), short);
  assert.strictEqual(pick.get('queen side'), long);
  assert.strictEqual(ctx.voiceBuildPhrases([long]).get('castle').length, 1);
});

test('the second listen knows every move, and a noise is not a move', () => {
  const all = new Set(ctx.voiceAnyPhrases());
  for (const p of ['bishop c four', 'e five', 'queen h five', 'takes d five', 'long castles']) assert.ok(all.has(p), p);
  assert.strictEqual(ctx.voiceSoundsLikeMove('knight b five'), true);
  assert.strictEqual(ctx.voiceSoundsLikeMove('knight'), false);
});
