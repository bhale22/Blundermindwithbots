// "next 10+5" (src/66-lichess-next.js): what in a chat line counts as asking
// for the next game. The flow is in scripts/verify-lichess-bridge.mjs.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = {};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', '66-lichess-next.js'), 'utf8'), ctx);
const read = t => JSON.parse(JSON.stringify(ctx.lbqRead(t)));

test('clear requests carry what they spell out', () => {
  for (const [text, ask] of [
    ['next', {}], ['Next!', {}], ['next 15 + 3', { secs: 900, inc: 3 }], ['next game 10+5', { secs: 600, inc: 5 }],
    ['next 10+2 rated', { secs: 600, inc: 2, rated: true }], ['@Blundermind-01 next 5 min', { secs: 300, inc: 0 }],
    ['next 3+2 960', { secs: 180, inc: 2, chess960: true }],
    ['next 15+0 casual, ELO 1800, temp 1, think 0', { secs: 900, inc: 0, rated: false, settings: 'elo 1800 temp 1 think 0' }],
  ]) assert.deepStrictEqual(read(text), { kind: 'next', ask }, text);
});
test('loose phrasing is asked about, other talk is left alone', () => {
  for (const text of ['next game?', 'Next game bot?', 'challenge', 'start game', 'can I challenge you'])
    assert.deepStrictEqual(read(text), { kind: 'loose' }, text);
  for (const text of ['good game', 'the next move is crazy', 'elo 900', 'what a challenge that position was, wow'])
    assert.strictEqual(read(text), null, text);
  assert.deepStrictEqual(read('10+5'), { kind: 'answer', ask: { secs: 600, inc: 5 } });
  assert.deepStrictEqual(read('cancel'), { kind: 'cancel' });
});

test('settings asked with a request are kept when its game starts, only those the bot takes', () => {
  const kept = vm.runInContext(`
    var lbRatingChoices = new Map(), lbBudgetChoices = new Map(), lbThinkChoices = new Map(), lbTempChoices = new Map();
    var LB_THINK_MAX_S = 60, _lbMatching = () => true, _lbOffers = k => k === 'think', _lbTempMax = () => 2;
    lbqSettings.set('g1', { id: 'bob', cmd: { elo: 1100, think: 5, temp: 1 } });
    lbqStarting('g1');
    JSON.stringify([lbRatingChoices.get('bob'), lbThinkChoices.get('bob'), lbTempChoices.has('bob'), lbqSettings.size])`, ctx);
  assert.deepStrictEqual(JSON.parse(kept), [1100, 5, false, 0]);
});
