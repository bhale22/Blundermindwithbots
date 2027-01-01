// Voice moves on the real page, from the recognizer's result onward. The
// recognizer itself is not run here (40 MB model, a microphone).
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const { chromium } = require('playwright');
const H = require('./_harness');

describe('voice moves', { concurrency: 1 }, () => {
  let server, browser, page;
  const errs = [];
  before(async () => {
    server = await H.startServer();
    browser = await chromium.launch();
    page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
    page.on('pageerror', (e) => errs.push(e.message));
    await page.addInitScript(() => {
      window.__said = [];
      window.SpeechSynthesisUtterance = function (t) { this.text = t; };
      Object.defineProperty(window, 'speechSynthesis', { value: {
        speak: (u) => { if (u.text.trim()) window.__said.push(u.text); }, cancel() {}, getVoices: () => [], pending: false, speaking: false,
      } });
    });
    await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#cv');
    await page.waitForTimeout(1600);
    await H.dismissLanding(page);
    await page.evaluate(() => { window.__run = _botMakeMoveRun; });
    await page.evaluate(() => { selBlindfold.value = 'on'; selSpeech.value = 'both'; selVoiceDelay.value = '0'; });
  });
  after(async () => { if (browser) await browser.close(); H.stopServer(server); });

  // Stand in for the recognizer: give it the position, then a result.
  const hear = (text) => page.evaluate(async (text) => {
    const key = positionKey(board, turn, castling, epSq);
    if (_voice.key !== key) {
      _voice.key = key; _voice.pending = null;
      _voice.legal = _voiceLegal(); _voice.phrases = voiceAddTake(voiceBuildPhrases(_voice.legal), _voice.legal, lastMoveTo);
    }
    await _voiceHeard({ text, result: [{ conf: 1 }] });
    await new Promise((r) => setTimeout(r, 30));   // a move is read a tick later
    return { said: __said.splice(0), moves: gameMovesAlgebraic.slice() };
  }, text);

  test('the model and library are served', async () => {
    for (const p of ['models/vosk-model-small-en-us-0.15.tar.gz', 'vendor/vosk-browser-0.0.8.js']) {
      const r = await page.request.head(server.baseUrl + p);
      assert.strictEqual(r.status(), 200, p);
    }
  });

  test('a clear move plays; a doubtful one is asked, and can be refused', async () => {
    await page.evaluate(() => { selVoiceMoves.value = 'on'; selVoiceConfirm.value = 'unsure'; });
    let r = await hear('knight f three');
    assert.deepStrictEqual(r.moves, ['Nf3']);
    r = await hear('e five');
    assert.deepStrictEqual(r.said, ['E five?']);
    assert.deepStrictEqual(r.moves, ['Nf3']);
    r = await hear('cancel');
    assert.deepStrictEqual(r.moves, ['Nf3']);
    await hear('e five');
    r = await hear('no');
    assert.match(r.said[0], /\?$/);
    await hear('cancel');
    await hear('echo five');
    assert.deepStrictEqual(await page.evaluate(() => gameMovesAlgebraic), ['Nf3', 'e5']);
  });

  test('"ask before every move" waits for yes', async () => {
    await page.evaluate(() => { resetGame(); selVoiceMoves.value = 'on'; selVoiceConfirm.value = 'always'; });
    let r = await hear('knight f three');
    assert.deepStrictEqual(r.moves, []);
    r = await hear('yes');
    assert.deepStrictEqual(r.moves, ['Nf3']);
  });

  test('"take" recaptures, and a recapture in reply is read as "Take"', async () => {
    await page.evaluate(() => {
      resetGame(); selVoiceMoves.value = 'on'; selVoiceConfirm.value = 'unsure'; selSpeech.value = 'opponent';
      botActive = false;
      for (const [a, b] of [['e2', 'e4'], ['d7', 'd5']]) tryCommit(fileRankToSq(a), fileRankToSq(b));
      __said.length = 0;
    });
    const r = await hear('take');
    assert.strictEqual(r.moves[2], 'exd5');
    await page.evaluate(() => tryCommit(fileRankToSq('d8'), fileRankToSq('d5')));
    await page.waitForTimeout(100);
    assert.ok((await page.evaluate(() => __said)).includes('Take'));
  });

  test('a conditional premove plays only if they play that move', async () => {
    const run = (their) => page.evaluate(async (their) => {
      resetGame(); selVoiceMoves.value = 'on'; selVoiceConfirm.value = 'unsure';
      for (const [a, b] of [['e2', 'e4'], ['d7', 'd5']]) tryCommit(fileRankToSq(a), fileRankToSq(b));
      // Our move made, theirs to come: the lists a premove is heard against.
      tryCommit(fileRankToSq('b1'), fileRankToSq('c3'));
      _voice.pre = _voicePremoveLists(); _voice.pre.ply = gameMovesAlgebraic.length;
      _voiceArm('if d takes e four then knight takes pawn');
      _voice.pre = null;
      tryCommit(fileRankToSq(their[0]), fileRankToSq(their[1]));
      _voicePlayPremove();
      return gameMovesAlgebraic.slice(3);
    }, their);
    assert.deepStrictEqual(await run(['d5', 'e4']), ['dxe4', 'Nxe4']);
    assert.deepStrictEqual(await run(['g8', 'f6']), ['Nf6']);
  });

  test('two knights: asked, then picked by name', async () => {
    await page.evaluate(() => {
      resetGame(); selVoiceMoves.value = 'on'; selVoiceConfirm.value = 'off'; selVoiceDelay.value = '0'; selSpeech.value = 'both'; _voice.key = null;
      for (const [a, b] of [['d2', 'd4'], ['d7', 'd5'], ['g1', 'f3'], ['g8', 'f6']]) tryCommit(fileRankToSq(a), fileRankToSq(b));
      __said.length = 0;
    });
    let r = await hear('knight to d two');
    assert.strictEqual(r.moves.length, 4);
    assert.match(r.said.join(' | '), /Or say which/);   // the reply before it is read too
    r = await hear('b');
    assert.strictEqual(r.moves[4], 'Nbd2');
  });

  test('"king takes" is enough', async () => {
    await page.evaluate(() => {
      resetGame(); selVoiceMoves.value = 'on'; selVoiceConfirm.value = 'off'; selVoiceDelay.value = '0'; _voice.key = null;
      // the knight on f7 is all the king can take
      for (const [a, b] of [['e2', 'e4'], ['e7', 'e5'], ['g1', 'f3'], ['b8', 'c6'], ['f3', 'g5'], ['h7', 'h6'], ['g5', 'f7']]) {
        executeMove(fileRankToSq(a), fileRankToSq(b));
      }
      __said.length = 0;
    });
    const r = await hear('king takes');
    assert.strictEqual(r.moves[7], 'Kxf7');
  });

  test('resign and draw are asked first', async () => {
    await page.evaluate(() => { resetGame(); botActive = true; botPlayerColor = 'white'; _voice.key = null; __said.length = 0; });
    let r = await hear('offer a draw');
    assert.deepStrictEqual(r.said, ['Offer a draw?']);
    r = await hear('no');
    r = await hear('resign');
    assert.deepStrictEqual(r.said, ['Resign the game?']);
    assert.strictEqual(await page.evaluate(() => gameOver), false);
    await hear('yes');
    assert.match(await page.evaluate(() => gameOverMsg), /White resigned/);
    await page.waitForTimeout(100);   // the result is said a tick later
    await page.evaluate(() => { botActive = false; resetGame(); });
  });

  test('a half-understood phrase plays nothing', async () => {
    await page.evaluate(() => { resetGame(); selVoiceMoves.value = 'on'; selVoiceConfirm.value = 'unsure'; selSpeech.value = 'both'; __said.length = 0; });
    const r = await hear('[unk] c four');
    assert.deepStrictEqual(r.moves, []);
    assert.deepStrictEqual(r.said, []);   // chirps, not words
    assert.strictEqual(await page.textContent('#voiceStatus'), 'Didn\'t catch that');
    assert.deepStrictEqual(errs, []);
  });

  test('play after a pause: said first, played later, and it can be changed or stopped', async () => {
    await page.evaluate(() => { resetGame(); botActive = false; selSpeech.value = 'both'; selVoiceMoves.value = 'on'; selVoiceConfirm.value = 'off'; selVoiceDelay.value = '2'; __said.length = 0;
      // only a move sent to another device waits before it is played
      window.__mp = [mpInGame, mpIsMyTurn, mpSendMove];
      mpInGame = () => true; mpIsMyTurn = () => true; mpSendMove = () => {}; });
    let r = await hear('d four');
    assert.deepStrictEqual(r.said, ['D four']);
    assert.deepStrictEqual(r.moves, []);
    r = await hear('no');
    assert.deepStrictEqual(r.said, ['Say the move']);
    await page.waitForTimeout(2500);
    assert.deepStrictEqual(await page.evaluate(() => gameMovesAlgebraic), []);
    await hear('d four');
    r = await hear('e four');   // a correction starts the wait again
    assert.deepStrictEqual(r.moves, []);
    await page.waitForTimeout(2500);
    assert.deepStrictEqual(await page.evaluate(() => gameMovesAlgebraic), ['e4']);
    await page.evaluate(() => { resetGame(); __said.length = 0; });
    await hear('d four');
    r = await hear('yes');
    assert.deepStrictEqual(r.moves, ['d4']);
  });

  test('put the two-player stand-ins back', async () => {
    await page.evaluate(() => { [mpInGame, mpIsMyTurn, mpSendMove] = __mp; });
  });

  test('at once, bot waits: the reply is held, and "no, delta four" changes the move', async () => {
    await page.evaluate(() => {
      resetGame(); selSpeech.value = 'both'; selVoiceMoves.value = 'on'; selVoiceConfirm.value = 'off'; selVoiceDelay.value = '3';
      botActive = true; botPlayerColor = 'white'; _voice.key = null;
      window.__ran = 0; window.__run = _botMakeMoveRun; _botMakeMoveRun = async () => { __ran++; };
      __said.length = 0;
    });
    let r = await hear('d four');
    assert.deepStrictEqual(r.moves, ['d4']);
    assert.deepStrictEqual(r.said, ['D four']);
    await page.waitForTimeout(600);
    assert.strictEqual(await page.evaluate(() => __ran), 0);
    r = await hear('no echo four');
    assert.deepStrictEqual(r.moves, ['e4']);
    r = await hear('no');
    assert.deepStrictEqual(r.moves, []);
    assert.deepStrictEqual(r.said, ['Say the move']);
    await hear('knight f three');
    await page.waitForTimeout(3400);
    assert.strictEqual(await page.evaluate(() => __ran), 1);
    assert.strictEqual(await page.evaluate(() => botTakebacksUsed), 0);
    await page.evaluate(() => { _botMakeMoveRun = __run; botActive = false; selVoiceDelay.value = '3'; resetGame(); });
  });

  test('hidden pieces leave a blank board; Recommended settings brings them back', async () => {
    const shot = () => page.evaluate(() => { render(); return cv.toDataURL(); });
    await page.evaluate(() => { resetGame(); selPieces.value = 'hidden'; saveSpeechPrefs('pieces'); });
    const blank = await shot();
    await page.evaluate(() => { executeMove(52, 36); selSq = 62; });
    assert.strictEqual(await shot(), blank);
    await page.evaluate(() => { selSq = -1; useRecommendedBlindfold(); });
    assert.notStrictEqual(await shot(), blank);
    const got = await page.evaluate(() => [selSpeech, selSpeechRate, selSquareNames, selVoiceMoves, selVoiceConfirm, selVoiceDelay, selVoiceClips, selPieces].map((e) => e.value));
    assert.deepStrictEqual(got, ['both', '1.25', 'plain', 'on', 'off', '3', 'no', 'shown']);
    await page.evaluate(() => { selVoiceMoves.value = 'off'; saveVoicePrefs(); resetGame(); });
  });

  test('the window buttons set the values, and old saved choices carry over', async () => {
    await page.evaluate(() => { openPanel('blindfoldPanel'); });
    await page.click('[data-for=selVoiceConfirm] [data-value=always]');
    assert.strictEqual(await page.isDisabled('[data-for=selVoiceDelay] [data-value="5"]'), true);
    await page.click('[data-for=selVoiceConfirm] [data-value=off]');
    await page.click('[data-for=selVoiceDelay] [data-value="5"]');
    assert.strictEqual(await page.evaluate(() => localStorage.getItem('bm_voiceDelay')), '5');
    const got = await page.evaluate(() => {
      localStorage.setItem('bm_voiceMoves', 'never'); localStorage.setItem('bm_voiceDelay', 'hold3'); _voiceOldPrefs();
      return ['bm_voiceMoves', 'bm_voiceConfirm', 'bm_voiceDelay'].map((k) => localStorage.getItem(k));
    });
    assert.deepStrictEqual(got, ['on', 'off', '3']);
    await page.evaluate(() => closeAllPanels());
    assert.deepStrictEqual(errs, []);
  });

  test('one switch turns it all off and keeps the choices', async () => {
    await page.evaluate(() => { resetGame(); openPanel('blindfoldPanel'); useRecommendedBlindfold(); });
    await page.click('[data-for=selPieces] [data-value=hidden]');
    await page.click('[data-for=selBlindfold] [data-value=off]');
    const state = () => page.evaluate(() => [piecesHidden(), speechMode(), voiceMode(), selPieces.value, selSpeech.value]);
    assert.deepStrictEqual(await state(), [false, 'off', 'off', 'hidden', 'both']);
    await page.click('[data-for=selBlindfold] [data-value=on]');
    assert.deepStrictEqual(await state(), [true, 'both', 'never', 'hidden', 'both']);
    await page.evaluate(() => { useRecommendedBlindfold(); closeAllPanels(); });
  });

  test('a two-player game: moves on your own turn only', async () => {
    const got = await page.evaluate(() => {
      resetGame(); botActive = false;
      const was = [mpInGame, mpIsMyTurn, mpSendMove];
      let mine = true;
      mpInGame = () => true; mpIsMyTurn = () => mine; mpSendMove = () => {};
      const out = [voiceTurnOpen(), _voicePremoveOpen()];
      mine = false;
      out.push(voiceTurnOpen(), _voicePremoveOpen());
      [mpInGame, mpIsMyTurn, mpSendMove] = was;
      return out;
    });
    assert.deepStrictEqual(got, [true, false, false, true]);
    assert.deepStrictEqual(errs, []);
  });

  test('the key opens, and "take take take" is one take', async () => {
    await page.evaluate(() => { openPanel('blindfoldPanel'); });
    assert.strictEqual(await page.isVisible('#bfKey'), false);
    await page.click('#bfKeyBtn');
    assert.strictEqual(await page.isVisible('#bfKey'), true);
    await page.evaluate(() => {
      closeAllPanels(); resetGame(); selVoiceMoves.value = 'on'; selVoiceConfirm.value = 'off'; selVoiceDelay.value = '0';
      executeMove(52, 36); executeMove(11, 27); __said.length = 0;
    });
    const r = await hear('take take take');
    assert.strictEqual(r.moves[2], 'exd5');
  });

  test('offers, results and chat are said; "accept" presses the button', async () => {
    const said = () => page.evaluate(() => __said.splice(0));
    await page.evaluate(() => {
      resetGame(); botActive = false; useRecommendedBlindfold(); selReadChat.value = 'on'; __said.length = 0;
      speechChat('good luck');
      window.__hit = [];
      _botDrawToast('offer', [{ label: 'Accept', fn: () => __hit.push('yes') }, { label: 'Decline', fn: () => __hit.push('no') }]);
      speechOffer('The bot offers a draw');
    });
    assert.deepStrictEqual(await said(), ['Chat: good luck', 'The bot offers a draw. Say accept or decline']);
    let r = await hear('accept');
    assert.deepStrictEqual(r.said, ['Accepted']);
    r = await hear('accept');
    assert.deepStrictEqual(r.said, []);
    assert.deepStrictEqual(await page.evaluate(() => __hit), ['yes']);
  });

  test('a mating move and its result are both said, though the review opens', async () => {
    await page.evaluate(() => {
      resetGame(); selVoiceMoves.value = 'off'; saveVoicePrefs();
      _botMakeMoveRun = async () => {};
      botActive = true; botPlayerColor = 'white';
      executeMove(53, 45); executeMove(12, 28); executeMove(54, 38);
    });
    await page.waitForTimeout(600);
    await page.evaluate(() => { __said.length = 0; executeMove(3, 39); });
    await page.waitForTimeout(900);
    const got = await page.evaluate(() => ({ said: __said.splice(0), review: inReplay }));
    assert.strictEqual(got.review, true);
    assert.match(got.said[0], /checkmate/);
    assert.match(got.said[1], /Black wins/i);
    await page.evaluate(() => { _botMakeMoveRun = __run; botActive = false; exitReplay(); resetGame(); });
    assert.deepStrictEqual(errs, []);
  });

  test('same screen: the next player need not wait, and "no" corrects the move', async () => {
    await page.evaluate(() => {
      botActive = false; useRecommendedBlindfold(); selSpeech.value = 'both'; selVoiceDelay.value = '3';
      openPanel('mpPanel');
    });
    await page.click('#mpPickLocal');
    await page.selectOption('#ssTime', '5-3');
    await page.selectOption('#ssBoard', 'turn');
    await page.click('#ssStartBtn');
    assert.deepStrictEqual(await page.evaluate(() => [sameScreenGame.tc, clockTimeW, clockInc, passTurns, _isLiveGame()]),
      ['5-3', 300, 3, true, true]);
    let r = await hear('e four');
    assert.deepStrictEqual(r.moves, ['e4']);
    r = await hear('e five');   // at once, inside the window
    assert.deepStrictEqual(r.moves, ['e4', 'e5']);
    r = await hear('no c five');
    assert.deepStrictEqual(r.moves, ['e4', 'c5']);
    await page.waitForTimeout(1100);
    r = await hear('no e six');   // corrected again, and the clocks are put back
    assert.deepStrictEqual(r.moves, ['e4', 'e6']);
    assert.strictEqual(await page.evaluate(() => clockTimeB), 303);
    r = await hear('knight f three');
    assert.deepStrictEqual(r.moves, ['e4', 'e6', 'Nf3']);
    await hear('offer a draw');
    await hear('yes');
    await hear('accept');
    assert.strictEqual(await page.evaluate(() => gameOverMsg), 'Draw by agreement ½-½');
    await page.evaluate(() => gameRematch());
    assert.deepStrictEqual(await page.evaluate(() => [sameScreenGame.tc, gameMovesAlgebraic.length, gameOver]), ['5-3', 0, false]);
    await page.evaluate(() => { resetGame(); setPassTurns(false); selVoiceMoves.value = 'off'; saveVoicePrefs(); });
    assert.strictEqual(await page.evaluate(() => sameScreenGame), null);
    assert.deepStrictEqual(errs, []);
  });

  test('castling: "castle" asks which when both are legal, and saved clips say what happened', async () => {
    await page.evaluate(() => {
      resetGame(); botActive = false; selVoiceMoves.value = 'on'; selVoiceConfirm.value = 'off'; selVoiceDelay.value = '0';
      selSpeech.value = 'both'; selVoiceClips.value = 'save'; _voice.key = null;
      for (const [a, b] of [['e2', 'e4'], ['e7', 'e5'], ['g1', 'f3'], ['b8', 'c6'], ['f1', 'c4'], ['g8', 'f6'],
        ['d2', 'd3'], ['d7', 'd6'], ['c1', 'e3'], ['c8', 'e6'], ['b1', 'c3'], ['d8', 'd7'], ['d1', 'd2'], ['h7', 'h6']])
        tryCommit(fileRankToSq(a), fileRankToSq(b));
      __said.length = 0;
    });
    let r = await hear('knight f three');   // already there
    assert.strictEqual(r.moves.length, 14);
    r = await hear('castle');
    assert.strictEqual(r.moves.length, 14);
    assert.match(r.said[0], /Or say which$/);
    r = await hear('queen side');
    assert.strictEqual(r.moves[14], 'O-O-O');
    r = await hear('castle');              // Black, both sides still blocked or legal
    assert.strictEqual(r.moves[15], 'O-O-O');
    const rows = await page.evaluate(async () => {
      const db = await _voiceDb();
      return new Promise((res) => {
        const q = db.transaction('clips').objectStore('clips').getAll();
        q.onsuccess = () => res(q.result.map(({ heard, shown, why, fen, state, played }) => ({ heard, shown, why, fen, state, played })));
      });
    });
    await page.evaluate(() => { selVoiceClips.value = 'no'; });
    const miss = rows.find((x) => x.heard === 'knight f three' && x.played === null);
    assert.strictEqual(miss.why, 'not a legal move here');
    assert.match(miss.shown, /^Heard "|^Didn't catch/);
    assert.strictEqual(miss.state, 'your turn');
    assert.match(miss.fen, / w KQ/);
    assert.ok(rows.some((x) => x.played === 'O-O-O'));
    assert.deepStrictEqual(errs, []);
  });

  test('Announce moves off: nothing is said, and two chirps mean "not understood"', async () => {
    await page.evaluate(() => {
      resetGame(); botActive = false; selVoiceMoves.value = 'on'; selVoiceConfirm.value = 'off'; selVoiceDelay.value = '0';
      selSpeech.value = 'off'; _voice.key = null; __said.length = 0;
      window.__chirps = []; window.__chirp = voiceChirp; voiceChirp = (n) => __chirps.push(n);
    });
    let r = await hear('e four');
    assert.deepStrictEqual([r.moves, r.said, await page.evaluate(() => __chirps)], [['e4'], [], []]);
    r = await hear('[unk] one');
    assert.deepStrictEqual(r.said, []);
    assert.deepStrictEqual(await page.evaluate(() => __chirps), [2]);
    assert.match(await page.textContent('#voiceStatus'), /^(Heard "|Didn't catch)/);
    await page.evaluate(() => { voiceChirp = __chirp; voiceChirp(2); });   // the real one runs
    assert.deepStrictEqual(errs, []);
  });
});
