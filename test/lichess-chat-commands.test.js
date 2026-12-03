// Tests for the Lichess game chat's commands (src/65-lichess-bridge.js) and
// the engine state they set (src/50-bot-engine.js), as Blundermind-M3 uses
// them (Nov 2026): plain Maia that a Lichess opponent can adjust.
//
//   - Which commands a bot takes is its own (the builder's Lichess popup,
//     cfg.lichessCommands). A bot saved before that takes cp, think and temp,
//     so Blundermind-01 is as it was.
//   - think mirror plays at the opponent's pace. Blink on forced moves goes
//     with the bot's own timing only: a fixed time or mirror asked for in the
//     chat turns it off.
//   - degrade on / off switches Curve A only, the rating Maia is called with,
//     on the Regan model for the game's clock. It never runs with a fixed time.
//   - temp on a Maia bot with no personality is Maia's own temperature, 0 to 2
//     (0 = her top move, 1 = her own odds), not Temp's blend.
//
// The parser and the greeting are pure; the rest runs in a vm with the engine
// and the bridge loaded together. The whole flow, against a stand-in Lichess,
// is in scripts/verify-lichess-bridge.mjs.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'src');

function makeCtx() {
  const ctx = {
    console: { log() {}, warn() {}, error: console.error },
    window: {},
    document: { getElementById: () => null, addEventListener() {}, querySelector: () => null },
    location: { search: '', hostname: 'localhost' },
    indActive: () => false,
    setTimeout: (fn) => fn(),
    LC_RATING_BUCKETS: [0, 1000, 1200, 1400, 1600, 1800, 2000, 2200, 2500],
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(SRC, '20-chess-core.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(SRC, '50-bot-engine.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(SRC, '65-lichess-bridge.js'), 'utf8'), ctx);
  // As 10-app-shell.js declares them, for a Maia bot.
  Object.assign(ctx, {
    botTab: 'maia3', botMaiaTempValue: 1, botBlindConviction: false, botConvictionPct: 0,
    botTimeBehavior: 'complexity', botFixedDelayMs: 2000, botBehavBlink: true,
    botPressureCurveA: null, botPressureCurveB: null, clockControl: 'lichess',
    FLOUNDER_ELO_MIN: 600, FLOUNDER_ELO_MAX: 2400, FLOUNDER_ELO_STEP: 25,
  });
  ctx.window._bcpAttractorValues = {};
  ctx.window._bcpPieceValues = {};
  ctx.window._bcpCustomControls = [];
  return ctx;
}

// Blundermind-M3 as built: plain Maia 1500, Complexity timing with blink, no
// premoves, both curves off, matching, and the chat commands it takes.
const M3 = {
  engine: 'maia3', elo: 1500, cpBudget: 100, hardFloorCp: 1000, maia3Temp: 1,
  timingMode: 'complexity', cplxBaseMode: 'clock', behavBlink: true, fixedDelayMs: 2000,
  premoveEnabled: false, pressureOffA: true, pressureOffB: true,
  lichessMatchRating: true, lichessMatchOffset: 0, lichessCommands: ['think', 'temp', 'degrade'],
};

const parse = (ctx, s) => {
  const c = ctx._lbParseCommand(s);
  return c && JSON.parse(JSON.stringify(c));
};

test('think: seconds, auto and mirror', () => {
  const c = makeCtx();
  assert.deepStrictEqual(parse(c, 'think 15 s'), { think: 15 });
  assert.deepStrictEqual(parse(c, 'think auto'), { think: 'auto' });
  assert.deepStrictEqual(parse(c, 'Think Mirror'), { think: 'mirror' });
  assert.deepStrictEqual(parse(c, '"think mirror"'), { think: 'mirror' });
  assert.strictEqual(parse(c, 'think mirrors please'), null);
});

test('degrade on / off / auto, alone or with the rest', () => {
  const c = makeCtx();
  assert.deepStrictEqual(parse(c, 'degrade on'), { degrade: 'on' });
  assert.deepStrictEqual(parse(c, 'Degrade OFF'), { degrade: 'off' });
  assert.deepStrictEqual(parse(c, 'degrade auto'), { degrade: 'auto' });
  assert.strictEqual(parse(c, 'degrade'), null);
  assert.strictEqual(parse(c, 'degrade maybe'), null);
  assert.deepStrictEqual(parse(c, 'ELO1800 temp0 think mirror degrade on'),
    { elo: 1800, temp: 0, think: 'mirror', degrade: 'on' });
  assert.strictEqual(parse(c, 'degrade on degrade off'), null, 'one of each per line');
});

test('the commands a bot takes: its own list, or cp, think and temp for a bot saved before there was one', () => {
  const c = makeCtx();
  c.window._lastAppliedBotConfig = { lichessMatchRating: true };
  assert.deepStrictEqual([...c._lbCommands()], ['cp', 'think', 'temp']);
  c.window._lastAppliedBotConfig = { lichessMatchRating: true, lichessCommands: ['degrade', 'bogus', 'think', 'temp'] };
  assert.deepStrictEqual([...c._lbCommands()], ['think', 'temp', 'degrade'], 'known names only, in their own order');
  c.window._lastAppliedBotConfig = { lichessMatchRating: true, lichessCommands: [] };
  assert.deepStrictEqual([...c._lbCommands()], [], 'an empty list: the rating only');
  assert.strictEqual(vm.runInContext("_lbOffers('cp')", c), false);
});

test('botWeighsMoves: only a personality that scores moves', () => {
  const c = makeCtx();
  assert.strictEqual(c.botWeighsMoves(), false, 'nothing set');
  c.window._bcpAttractorValues = { pressure: 3, hustle: -2, luck: 1, compwin: 2, tension: 0 };
  assert.strictEqual(c.botWeighsMoves(), false, 'the four traits that never score a move');
  c.window._bcpAttractorValues = { tension: 2 };
  assert.strictEqual(c.botWeighsMoves(), true, 'a trait that scores moves');
  c.window._bcpAttractorValues = {};
  c.window._bcpPieceValues = { knight: 1 };
  assert.strictEqual(c.botWeighsMoves(), true, 'a piece value');
  c.window._bcpPieceValues = {};
  c.window._bcpCustomControls = [{ value: 0 }, { value: 2 }];
  assert.strictEqual(c.botWeighsMoves(), true, 'a custom control');
  c.window._bcpCustomControls = [];
  c.botBlindConviction = true;
  assert.strictEqual(c.botWeighsMoves(), true, 'Blind Conviction');
});

test('Maia\'s temperature from the chat: 0 is her top move, 1 her own odds, on every Maia path', () => {
  const c = makeCtx();
  c.botMaiaTempValue = 1.3;
  assert.strictEqual(c.botMaiaBaseTemp(), 1.3, 'as built');
  c.botChatMaiaTemp = 2.5;
  assert.strictEqual(c.botMaiaBaseTemp(), 2.5, 'the chat\'s comes first');
  c.window._bcpHustlerTempMode = true;
  assert.strictEqual(c.botMaiaBaseTemp(), 2.5, 'ahead of the Hustler\'s phases too');
  c.window._bcpHustlerTempMode = false;
  c.botChatMaiaTemp = 0;
  const probs = { e2e4: 0.2, d2d4: 0.5, g1f3: 0.3 };
  for (let i = 0; i < 50; i++) assert.strictEqual(c.pickFromProbs(probs, 1), 'd2d4', 'temp 0 plays the top move every time');
  c.botChatMaiaTemp = null;
  assert.strictEqual(c.botMaiaBaseTemp(), 1.3, 'none: the bot\'s own again');
});

test('temp is Maia\'s temperature only on a Maia bot without a personality', () => {
  const c = makeCtx();
  c.window._lastAppliedBotConfig = M3;
  const isMaia = () => vm.runInContext('_lbTempIsMaia()', c);
  assert.strictEqual(isMaia(), true);
  c.window._bcpPieceValues = { knight: 1 };
  assert.strictEqual(isMaia(), false, 'a personality: Temp\'s blend');
  c.window._bcpPieceValues = {};
  c.botTab = 'sf';
  assert.strictEqual(isMaia(), false, 'Flounder: its own blend');
});

test('think: blink goes with the bot\'s own timing only', () => {
  const c = makeCtx();
  c.window._lastAppliedBotConfig = M3;
  const opp = { id: 'someone' };
  const run = choice => {
    vm.runInContext(choice == null ? 'lbThinkChoices.clear()' : 'lbThinkChoices.set("someone", ' + JSON.stringify(choice) + ')', c);
    const ch = c._lbApplyThinkChoice(opp);
    return { ch, mode: c.botTimeBehavior, ms: c.botFixedDelayMs, blink: c.botBehavBlink };
  };
  assert.deepStrictEqual(run(null), { ch: undefined, mode: 'complexity', ms: 2000, blink: true }, 'as built: Complexity, with blink');
  assert.deepStrictEqual(run(5), { ch: 5, mode: 'fixed', ms: 5000, blink: false }, 'a fixed time: exactly that, no blink');
  assert.deepStrictEqual(run('mirror'), { ch: 'mirror', mode: 'mirror', ms: 2000, blink: false }, 'mirror: their pace, no blink');
  assert.deepStrictEqual(run(null), { ch: undefined, mode: 'complexity', ms: 2000, blink: true }, 'and back');
  // A bot that doesn't take think ignores a choice left from before.
  c.window._lastAppliedBotConfig = Object.assign({}, M3, { lichessCommands: ['temp'] });
  assert.deepStrictEqual(run(5), { ch: undefined, mode: 'complexity', ms: 2000, blink: true });
});

test('degrade: Curve A only, as built unless the opponent asked, and only for a bot that takes it', () => {
  const c = makeCtx();
  const want = (cfg, choice) => {
    c.window._lastAppliedBotConfig = cfg;
    vm.runInContext(choice == null ? 'lbDegradeChoices.clear()' : 'lbDegradeChoices.set("someone", ' + choice + ')', c);
    return c._lbCurveAWanted({ id: 'someone' });
  };
  assert.strictEqual(want(M3, null), false, 'M3 is built with it off');
  assert.strictEqual(want(M3, true), true, 'degrade on');
  const builtOn = Object.assign({}, M3, { pressureOffA: false, ctrlA: [{ x: 200, y: 1500 }, { x: 1, y: 1300 }] });
  assert.strictEqual(want(builtOn, null), true, 'a bot built with Curve A on');
  assert.strictEqual(want(builtOn, false), false, 'degrade off');
  const noDegrade = Object.assign({}, builtOn, { lichessCommands: ['think', 'temp'] });
  assert.strictEqual(want(noDegrade, false), true, 'a bot that doesn\'t take degrade keeps its own');
});

// The greeting, as Ben worded it (Nov 20). Spectators get the first line.
// Its last line (Dec 1): every command is answered, so silence is Lichess's.
const ANSWERS = 'Type "help" or "settings" anytime. I answer every command, so no answer means Lichess didn\'t deliver yours.';
const greet = (c, cfg, at) => {
  c.window._lastAppliedBotConfig = cfg;
  return [...c._lbGreetLines(at)];
};

test('Blundermind-M3\'s greeting: what it is set to, what can be typed, and what temp does', () => {
  const c = makeCtx();
  const lines = greet(c, M3, { setting: 1500, cp: 100, est: 1500, edge: null });
  assert.deepStrictEqual(lines, [
    'ELO set to 1,500 (using Maia 1500), think auto, temp 1, degrade off',
    'Type in chat to change strength (ELO), Move timing (think), Maia temperature (temp), time-pressure degradation (degrade).',
    "ELO 600-2600, think 0-60s or auto or mirror, degrade on/off, temp 0-2: 0 = Maia's top move, 1 = matches Maia's odds, 2 = wild",
    ANSWERS,
  ]);
  for (const l of lines) assert.ok(l.length <= 140, l.length + ': ' + l);
});

test('M3\'s state line says what runs: degrade is off with a fixed time, whatever was asked', () => {
  const c = makeCtx();
  c.window._lastAppliedBotConfig = M3;
  const at = { setting: 1800, cp: 100, est: 1800, edge: null, think: 'mirror', temp: 0 };
  c.botPressureCurveA = [{ x: 200, y: 1800 }, { x: 1, y: 1600 }];
  c.botTimeBehavior = 'mirror';
  assert.strictEqual(c._lbStateLine(at), 'ELO set to 1,800 (using Maia 1800), think mirror, temp 0, degrade on');
  c.botTimeBehavior = 'fixed';
  assert.strictEqual(c._lbStateLine(Object.assign({}, at, { think: 5 })),
    'ELO set to 1,800 (using Maia 1800), think 5s, temp 0, degrade off');
});

test('a bot saved before the command list greets as it did, with mirror beside think', () => {
  const c = makeCtx();
  c.botBlindConviction = true;
  const cfg = { engine: 'maia3', elo: 2000, cpBudget: 150, lichessMatchRating: true };
  assert.deepStrictEqual(greet(c, cfg, { setting: 2000, cp: 150, est: 2000, edge: null }), [
    'ELO set to 2,000 (using Maia 2000), CP budget 150, think auto, temp 10',
    'Type in chat to change strength (ELO), centipawn budget (cp), Move timing (think), Maia temperature (temp).',
    "ELO 600-2600, cp 0-300, think 0-60s or auto or mirror, Temp 0 (Maia's top move) - 10 (personality driven)",
    ANSWERS,
  ]);
});

test('every greeting fits Lichess\'s 140-character chat line, whatever the bot takes', () => {
  const c = makeCtx();
  const names = ['cp', 'think', 'temp', 'degrade', 'book', 'takeback'];
  const kinds = [
    { botTab: 'maia3', personality: false },
    { botTab: 'maia3', personality: true },
    { botTab: 'sf', personality: true },
  ];
  const long = { setting: 2400, cp: 300, est: 2775, edge: 'high', think: 15.5, temp: 9.9 };
  let seen = 0;
  for (let mask = 0; mask < (1 << names.length); mask++) {
    const cmds = names.filter((_, i) => mask & (1 << i));
    for (const k of kinds) {
      c.botTab = k.botTab;
      c.window._bcpPieceValues = k.personality ? { knight: 1 } : {};
      c.botPressureCurveA = [{ x: 1, y: 600 }, { x: 200, y: 2400 }];
      const cfg = { engine: k.botTab, elo: 2400, cpBudget: 300, lichessMatchRating: true, lichessCommands: cmds,
        lichessStrength: [[600, 600, 300], [600, 850], [2600, 2025], [2600, 2775, 50]] };
      for (const l of greet(c, cfg, long)) { seen++; assert.ok(l.length <= 140, l.length + ': ' + l); }
    }
  }
  assert.ok(seen > 100);
});

// ── book: the opening book (Nov 22) ──────────────────────────────────────────
// Where a bot takes it, the chat decides the bot's book on Lichess: until the
// opponent asks, on in a Chess960 game (the most common move) and off in a
// standard one (on, each move as often as it was played).

const M3B = Object.assign({}, M3, { lichessCommands: ['think', 'temp', 'degrade', 'book'] });

test('book on / off / auto, alone or with the rest', () => {
  const c = makeCtx();
  assert.deepStrictEqual(parse(c, 'book on'), { book: 'on' });
  assert.deepStrictEqual(parse(c, 'Book OFF'), { book: 'off' });
  assert.deepStrictEqual(parse(c, '"book auto"'), { book: 'auto' });
  assert.strictEqual(parse(c, 'book'), null);
  assert.strictEqual(parse(c, 'bookworm'), null);
  assert.deepStrictEqual(parse(c, 'ELO1800 book on think5s'), { elo: 1800, book: 'on', think: 5 });
  assert.strictEqual(parse(c, 'book on book off'), null, 'one of each per line');
});

test('book: on in Chess960 and off in standard until asked, only on a bot that takes it', () => {
  const c = makeCtx();
  const opp = { id: 'someone' };
  const run = (cfg, g, choice) => {
    c.window._lastAppliedBotConfig = cfg;
    vm.runInContext(choice == null ? 'lbBookChoices.clear()' : 'lbBookChoices.set("someone", ' + choice + ')', c);
    const asked = c._lbApplyBookChoice(opp, g);
    return { asked, book: vm.runInContext('botChatBook', c) };
  };
  assert.deepStrictEqual(run(M3B, { chess960: true }, null), { asked: undefined, book: true }, 'Chess960: on');
  assert.deepStrictEqual(run(M3B, { chess960: false }, null), { asked: undefined, book: false }, 'standard: off');
  assert.deepStrictEqual(run(M3B, { chess960: true }, false), { asked: false, book: false }, 'book off in Chess960');
  assert.deepStrictEqual(run(M3B, { chess960: false }, true), { asked: true, book: true }, 'book on in standard');
  assert.deepStrictEqual(run(M3, { chess960: true }, true), { asked: undefined, book: null }, 'a bot without book plays its own');
  assert.deepStrictEqual(run(M3B, null, true), { asked: undefined, book: null }, 'no game: its own');
});

test('book in the greeting: what it is now, and that it can be typed', () => {
  const c = makeCtx();
  c.window._lastAppliedBotConfig = M3B;
  vm.runInContext('lbBookChoices.clear()', c);
  c._lbApplyBookChoice({ id: 'x' }, { chess960: true });
  const lines = greet(c, M3B, { setting: 1500, cp: 100, est: 1500, edge: null });
  assert.strictEqual(lines[0], 'ELO set to 1,500 (using Maia 1500), think auto, temp 1, degrade off, book on');
  assert.ok(lines.some(l => /opening book \(book\)/.test(l)), lines.join(' | '));
  assert.ok(lines.some(l => /book on\/off/.test(l)), lines.join(' | '));
  for (const l of lines) assert.ok(l.length <= 140, l.length + ': ' + l);
  c._lbApplyBookChoice({ id: 'x' }, { chess960: false });
  assert.match(c._lbStateLine({ setting: 1500, cp: 100, est: 1500, edge: null }), /, book off$/);
});

test('book in a reply says what on means in this game', () => {
  const c = makeCtx();
  const word = g => vm.runInContext('_lbBookWord(' + JSON.stringify(g) + ')', c);
  c.botChatBook = true;
  assert.strictEqual(word({ chess960: true }), 'on (the most common Lichess move)');
  assert.strictEqual(word({ chess960: false }), 'on (Lichess moves, as often as played)');
  c.botChatBook = false;
  assert.strictEqual(word({ chess960: true }), 'off');
});

// ── takebacks: how many the bot accepts (Nov 26) ─────────────────────────────
// Where a bot takes it, the challenger sets the takebacks it accepts in place
// of the builder's Draws & Takebacks row: on (every one), off, or the first N
// of each game; auto gives the bot's own back.

const M3T = Object.assign({}, M3, { lichessCommands: ['think', 'temp', 'degrade', 'takeback'] });

test('takebacks on / off / auto / a number, alone or with the rest', () => {
  const c = makeCtx();
  assert.deepStrictEqual(parse(c, 'takebacks on'), { takeback: 'on' });
  assert.deepStrictEqual(parse(c, 'Takeback OFF'), { takeback: 'off' });
  assert.deepStrictEqual(parse(c, '"takebacks auto"'), { takeback: 'auto' });
  assert.deepStrictEqual(parse(c, 'takebacks 3'), { takeback: 3 });
  assert.deepStrictEqual(parse(c, 'takebacks0'), { takeback: 0 });
  assert.deepStrictEqual(parse(c, 'takebacks 99'), { takeback: 99 });
  assert.strictEqual(parse(c, 'takebacks 100'), null, 'two digits at most');
  assert.strictEqual(parse(c, 'takebacks'), null);
  assert.strictEqual(parse(c, 'takeback please'), null, 'a request in words is not a command');
  assert.deepStrictEqual(parse(c, 'ELO1500 takebacks 2 think5s'), { elo: 1500, takeback: 2, think: 5 });
  assert.strictEqual(parse(c, 'takebacks on takebacks off'), null, 'one of each per line');
});

test('takebacks: the challenger\'s choice on a matching bot that takes it, else the builder\'s', () => {
  const c = makeCtx();
  c.botTakebackLimit = 3;
  const g = { opponent: { id: 'someone' } };
  const run = (cfg, choice) => {
    c.window._lastAppliedBotConfig = cfg;
    vm.runInContext(choice == null ? 'lbTakebackChoices.clear()' : 'lbTakebackChoices.set("someone", ' + choice + ')', c);
    return c._lbTakebackLimit(g);
  };
  assert.strictEqual(run(M3T, null), 3, 'nothing asked: the builder\'s');
  assert.strictEqual(run(M3T, -1), -1, 'on: every one');
  assert.strictEqual(run(M3T, 0), 0, 'off: none');
  assert.strictEqual(run(M3T, 5), 5);
  assert.strictEqual(run(M3, 0), 3, 'a bot without the tick keeps the builder\'s');
  assert.strictEqual(run(Object.assign({}, M3T, { lichessMatchRating: false }), 0), 3, 'nor does a bot that doesn\'t match');
  assert.strictEqual(c._lbTakebackLimit(null), 3, 'no game: the builder\'s');
});

test('takebacks in the greeting: what it is now, and what can be typed', () => {
  const c = makeCtx();
  c.botTakebackLimit = -1;
  const lines = greet(c, M3T, { setting: 1500, cp: 100, est: 1500, edge: null });
  assert.strictEqual(lines[0], 'ELO set to 1,500 (using Maia 1500), think auto, temp 1, degrade off, takebacks on');
  assert.ok(lines.some(l => /takebacks allowed \(takebacks\)/.test(l)), lines.join(' | '));
  assert.ok(lines.some(l => /takebacks on\/off or 1-99/.test(l)), lines.join(' | '));
  for (const l of lines) assert.ok(l.length <= 140, l.length + ': ' + l);
  const state = at => c._lbStateLine(Object.assign({ setting: 1500, cp: 100, est: 1500, edge: null }, at));
  assert.match(state({ takebacks: 0 }), /, takebacks off$/);
  assert.match(state({ takebacks: 3 }), /, takebacks 3 a game$/);
  c.window._lastAppliedBotConfig = M3;
  assert.doesNotMatch(state({ takebacks: 3 }), /takebacks/, 'not on a bot that doesn\'t take it');
});

// ── Every line answered (Dec 1) ──────────────────────────────────────────────
// A player typed "time 1", "degrade on" and more to a bot and heard nothing,
// and could not tell a line the bot didn't understand from one Lichess never
// passed on (a muted account, or its spam filter). Now: time and speed mean
// think; "help" and "settings" answer; anything else but small talk gets "not
// understood"; and a player's first command is followed by the spam-filter tip.

test('time and speed mean think', () => {
  const c = makeCtx();
  assert.deepStrictEqual(parse(c, 'time 1'), { think: 1 });
  assert.deepStrictEqual(parse(c, 'Speed 5s'), { think: 5 });
  assert.deepStrictEqual(parse(c, 'time 2.5 seconds'), { think: 2.5 });
  assert.deepStrictEqual(parse(c, 'time auto'), { think: 'auto' });
  assert.deepStrictEqual(parse(c, 'speed mirror'), { think: 'mirror' });
  assert.deepStrictEqual(parse(c, 'ELO1500 time 3'), { elo: 1500, think: 3 });
  assert.strictEqual(parse(c, 'think 2 time 3'), null, 'one think time per line');
  assert.strictEqual(parse(c, 'time'), null);
});

test('what a line is: a command, help, settings, small talk, or not understood', () => {
  const c = makeCtx();
  const read = s => { const r = c._lbReadChat(s); return r && JSON.parse(JSON.stringify(r)); };
  assert.deepStrictEqual(read('elo 2000'), { cmd: { elo: 2000 } });
  assert.deepStrictEqual(read('time 1'), { cmd: { think: 1 } });
  for (const s of ['help', 'Help', '"Help"', 'HELP!', 'help?', '/help', 'commands'])
    assert.deepStrictEqual(read(s), { help: true }, s);
  for (const s of ['settings', 'Settings', '"Settings"', 'setting', 'settings?'])
    assert.deepStrictEqual(read(s), { settings: true }, s);
  // Lichess's one-click lines, and the usual courtesies: no answer.
  for (const s of ['Hello', 'Good luck', 'Have fun!', 'You too!', 'Good game', 'Well played', 'Thank you',
    "I've got to go", 'I’ve got to go', 'Bye!', 'gg', 'GG WP', 'glhf', 'gl hf', 'ty', 'thanks!', 'lol', 'oops', 'nice move',
    ':)', '!!!', '\u{1F44D}', '  '])
    assert.strictEqual(read(s), null, s);
  for (const s of ['Help me Kelpdog!!!!', 'temp 12 please', 'I am 1500 elo lol', 'what can I type', '1500', 'degrade maybe'])
    assert.deepStrictEqual(read(s), { unknown: s }, s);
});

test('every line the bot can send fits Lichess\'s 140 characters', () => {
  const c = makeCtx();
  for (const k of ['LB_NOT_UNDERSTOOD', 'LB_NO_COMMANDS', 'LB_FLOOD_TIP', 'LB_GREET_ANSWERS']) {
    const t = vm.runInContext(k, c);
    assert.ok(t.length <= 140, k + ' ' + t.length + ': ' + t);
  }
  assert.strictEqual(vm.runInContext('LB_FLOOD_TIP', c),
    'Tip: Lichess\'s spam filter drops a line unless 2+ characters differ from your last 2. No reply to "ELO 1300"? Try "1300elo", or vice versa.');
  assert.strictEqual(vm.runInContext('LB_NOT_UNDERSTOOD', c),
    'Chat command received, not understood. Type "Help" for list of commands, or "Settings" for current settings.');
});

// The answers, with the bridge's posting, the command itself and the rating
// stubbed: what is said, in order.
const chatRig = (cfg) => {
  const c = makeCtx();
  c.window._lastAppliedBotConfig = cfg;
  const said = [], logged = [];
  c._lbSay = (g, t, room) => said.push((room === 'spectator' ? 'S: ' : '') + t);
  c.lbLog = t => logged.push(t);
  c._lbChatCommand = (g, cmd) => said.push('reply ' + JSON.stringify(JSON.parse(JSON.stringify(cmd))));
  c._lbApplyMatchedRating = () => ({ setting: 1500, cp: 100, est: 1500, edge: null });
  const g = { id: 'g1', boardReady: true, chatAt: 0, chatHeld: null, chatTimer: null,
              opponent: { id: 'wolf', name: 'Wolf', rating: 1700 } };
  const type = (text, who = 'wolf', room = 'player') => {
    g.chatAt = 0;   // past the cooldown each time
    c._lbOnChatLine(g, { type: 'chatLine', room, username: who, text });
  };
  return { c, g, said, logged, type };
};

test('a matching bot answers help, settings and lines it doesn\'t understand, and stays quiet for small talk', () => {
  const { c, said, logged, type } = chatRig(M3);
  type('help');
  const help = [...c._lbHelpLines()];
  assert.ok(help.length >= 2, help.join(' | '));
  assert.deepStrictEqual(said.splice(0), help);
  type('settings');
  assert.deepStrictEqual(said.splice(0), ['ELO set to 1,500 (using Maia 1500), think auto, temp 1, degrade off']);
  type('Help me Kelpdog!!!!');
  assert.deepStrictEqual(said.splice(0), [vm.runInContext('LB_NOT_UNDERSTOOD', c)]);
  assert.ok(logged.some(l => /Wolf \(1700\) in the chat, not a command: Help me Kelpdog!!!!/.test(l)), logged.join(' | '));
  type('gg');
  type('Good luck');
  assert.deepStrictEqual(said.splice(0), [], 'small talk: nothing');
  type('help', 'someoneelse');
  type('help', 'wolf', 'spectator');
  assert.deepStrictEqual(said.splice(0), [], 'only the opponent, in the player chat');
});

test('the spam-filter tip follows each opponent\'s first command, once', () => {
  const { c, g, said, type } = chatRig(M3);
  const TIP = vm.runInContext('LB_FLOOD_TIP', c);
  type('elo 1200');
  assert.deepStrictEqual(said.splice(0), ['reply {"elo":1200}', TIP]);
  type('time 1');
  assert.deepStrictEqual(said.splice(0), ['reply {"think":1}'], 'not again');
  g.opponent = { id: 'other', name: 'Other', rating: 1500 };
  type('help', 'other');
  assert.deepStrictEqual(said.splice(0), [...c._lbHelpLines()], 'help is no command: no tip');
  type('1300elo', 'other');
  assert.deepStrictEqual(said.splice(0), ['reply {"elo":1300}', TIP], 'a new opponent gets it');
});

test('inside the cooldown: held as one, and "not understood" only when nothing else was asked', () => {
  const { c, g, said } = chatRig(M3);
  let fire = null;
  c.setTimeout = fn => { fire = fn; return 1; };
  c._rigGame = g;
  vm.runInContext('lbGame = _rigGame', c);   // a `let` in the bridge, not a property
  const now = (text) => c._lbOnChatLine(g, { type: 'chatLine', room: 'player', username: 'wolf', text });
  g.chatAt = Date.now();   // just answered something
  now('what is this');
  now('elo 1400');
  now('settings');
  assert.deepStrictEqual(said, [], 'nothing yet');
  fire();
  assert.deepStrictEqual(said.splice(0), ['reply {"elo":1400}',
    'ELO set to 1,500 (using Maia 1500), think auto, temp 1, degrade off', vm.runInContext('LB_FLOOD_TIP', c)]);
  g.chatAt = Date.now();
  now('blah');
  now('blah blah');
  fire();
  assert.deepStrictEqual(said.splice(0), [vm.runInContext('LB_NOT_UNDERSTOOD', c)], 'a burst of junk: one answer');
});

test('a bot that takes no commands says so to everything but small talk', () => {
  const { said, type } = chatRig(Object.assign({}, M3, { lichessMatchRating: false }));
  type('elo 1500');
  assert.deepStrictEqual(said.splice(0), ['This bot\'s rating can\'t be changed.']);
  for (const s of ['help', 'settings', 'what now']) type(s);
  assert.deepStrictEqual(said.splice(0), Array(3).fill('This bot\'s settings can\'t be changed in the chat.'));
  type('gg');
  assert.deepStrictEqual(said.splice(0), []);
});
