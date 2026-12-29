// What the board says aloud for a move (src/32-speech.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = vm.createContext({ console });
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', '32-speech.js'), 'utf8'), ctx);
const say = (san, style) => ctx.speechText(san, style);

test('pawn and piece moves', () => {
  assert.strictEqual(say('e4'), 'E 4');
  assert.strictEqual(say('a3'), 'ay 3');
  assert.strictEqual(say('Nf3'), 'Knight F 3');
  assert.strictEqual(say('exd5'), 'E takes D 5');
  assert.strictEqual(say('Qxf7#'), 'Queen takes F 7, checkmate');
});

test('disambiguation, castling, promotion, check', () => {
  assert.strictEqual(say('Nbd2'), 'Knight from B to D 2');
  assert.strictEqual(say('R1e2'), 'Rook from 1 to E 2');
  assert.strictEqual(say('Raxd1+'), 'Rook from ay takes D 1, check');
  assert.strictEqual(say('O-O'), 'Castles kingside');
  assert.strictEqual(say('O-O-O+'), 'Castles queenside, check');
  assert.strictEqual(say('bxa8=N'), 'B takes ay 8, promotes to knight');
});

test('square name styles', () => {
  assert.strictEqual(say('Bxc4', 'nato'), 'Bishop takes charlie 4');
  assert.strictEqual(say('Bxc4', 'anna'), 'Bishop takes cesar 4');
});

test('results lose the score and symbols', () => {
  assert.strictEqual(ctx.speechResultText('Stalemate — Draw! ½-½'), 'Stalemate. Draw!');
  assert.strictEqual(ctx.speechResultText('Checkmate — Black wins! ♛'), 'Checkmate. Black wins!');
});

test('the natural-sounding voice outranks the old desktop one', () => {
  const score = (name) => ctx.speechVoiceScore({ name, lang: 'en-US' });
  assert.ok(score('Microsoft Aria Online (Natural) - English (United States)') > score('Google US English'));
  assert.ok(score('Google US English') > score('Microsoft David - English (United States)'));
});
