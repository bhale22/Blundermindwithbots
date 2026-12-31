// Optimize (Dec 2026), in the browser with the real Maia 3 and Stockfish: the
// builder's dropdown and rule, the pick, book moves left alone, and a live game.
//
// Run with the dev server up on :3100:
//   node scripts/verify-optimize.mjs
import { chromium } from 'playwright';

let pass = 0, fail = 0;
const ok = (label, cond, detail) => {
  if (cond) { pass++; console.log('  ok   ' + label); }
  else { fail++; console.log('  FAIL ' + label + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
};

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });

console.log('\n1   The builder');
{
  const panel = await ctx.newPage();
  const errs = [];
  panel.on('pageerror', e => errs.push(e.message));
  await panel.goto('http://localhost:3100/bot-control-panel.html', { waitUntil: 'networkidle' });
  await panel.waitForTimeout(600);
  const r = await panel.evaluate(() => {
    const off = getBotConfig().optimizePct;
    const btn = document.querySelector('#optimize-row .opt-on');
    btn.click();
    const saved = getBotConfig().optimizePct;
    setOptimize(undefined);           // a bot saved before Optimize
    const old = getBotConfig().optimizePct;
    setOptimize(7);                   // a value the list does not offer
    const odd = getBotConfig().optimizePct;
    const meta = ruMeta('strength:optimize');
    const listed = _ruGroups().some(g => g[1].includes('strength:optimize'));
    setOptimize(0); btn.click(); onOptimizeSlider(5);
    const slid = getBotConfig().optimizePct;
    const mirrored = document.getElementById('r-optimize-mirror').value;
    onOptimizeSwitch(false);
    const switched = getBotConfig().optimizePct;
    onOptimizeSwitch(true);
    const back = getBotConfig().optimizePct;
    return { slid, mirrored, switched, back, off, saved, old, odd, meta: meta && [meta.name, meta.fmt(0), meta.fmt(10)], listed };
  });
  ok('off by default', r.off === 0, r.off);
  ok('On saves 10% with the bot', r.saved === 10, r.saved);
  ok('the slider reaches 1% and both copies follow', r.slid === 1 && r.mirrored === '5', [r.slid, r.mirrored]);
  ok('Off saves 0 and On brings the value back', r.switched === 0 && r.back === 1, [r.switched, r.back]);
  ok('a bot without the field loads as off', r.old === 0, r.old);
  ok('an unlisted value is kept', r.odd === 7, r.odd);
  ok('it can be added as a rule', r.listed && r.meta && r.meta[1] === 'Off' && r.meta[2] === '10%+ moves', r.meta);
  await panel.evaluate(() => setOptimize(10));
  const row = panel.locator('#optimize-row');
  if (await row.isVisible()) await row.screenshot({ path: process.env.SHOT || 'optimize-row.png' });
  ok('no page errors in the builder', errs.length === 0, errs);
  await panel.close();
}

const page = await ctx.newPage();
const errs = [], logs = [];
page.on('pageerror', e => errs.push(e.message));
page.on('console', m => logs.push(m.text()));
page.on('dialog', d => d.accept());
await page.goto('http://localhost:3100/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1600);
await page.evaluate(() => { try { bmWelcomeDismiss(); } catch (e) {} });
await page.evaluate(async () => { if (!sfReady) await sfInit(); if (!_maiaReady) await maiaDownloadModel(); });
await page.waitForFunction(() => typeof _maiaReady !== 'undefined' && _maiaReady, { timeout: 900000 });

console.log('\n2   The pick');
{
  const r = await page.evaluate(async () => {
    const FEN = 'r1bq1rk1/pp3ppp/2nbpn2/3p4/2PP4/2N1PN2/PP3PPP/R1BQKB1R w KQ - 0 8';
    const probs = await maia3GetMoveProbs(FEN, 1500);
    window._bcpAttractorValues = {}; window._bcpPieceValues = {}; window._bcpCustomControls = [];
    botMinProbPct = 0; botDayLower = 0; botDayUpper = 100; botBadDayMode = false;
    botOptimizePct = 5;
    const list = Object.keys(probs).filter(m => probs[m] >= 0.05);
    const evals = await sfEvalMoves(FEN, list, 10);
    const best = Math.max(...list.map(m => evals[m]));
    lastBotMoveSource = 'Maia3';
    const picked = await botOptimizeMove(FEN, probs);
    const viaPipeline = await _botPickFromProbsOnce(FEN, probs, 1.0);
    // A book move is not optimized: temperature 0 with no personality is the top move.
    const top = Object.keys(probs).sort((a, b) => probs[b] - probs[a])[0];
    const rare = Object.keys(probs).sort((a, b) => probs[a] - probs[b])[0];
    lastBotMoveSource = 'LC Explorer';
    botConvictionPct = 100;
    const book = await _botPickFromProbsOnce(FEN, probs, 1.0);
    botConvictionPct = 0;
    botOptimizePct = 100;
    lastBotMoveSource = 'Maia3';
    const none = await botOptimizeMove(FEN, probs);
    botOptimizePct = 0;
    return { n: list.length, picked, viaPipeline, loss: best - evals[picked], book, top, none, rare };
  });
  ok('it plays Stockfish\'s best of the ' + r.n + ' moves at 5% or more (' + r.picked + ')', r.picked && r.loss <= 15, r);
  ok('the normal move pipeline uses it', !!r.viaPipeline, r);
  ok('a book move is left to the book', r.book === r.top, r);
  ok('with no move likely enough it plays the most popular', r.none === r.top, r);
}

async function playGame(cfg, plies) {
  logs.length = 0;
  return page.evaluate(async ([cfg, plies]) => {
    botApplyPanelConfig(Object.assign({
      engine: 'maia3', elo: 1500, timingMode: 'instant', color: 'black', tcTime: 0, tcInc: 0,
      cpBudget: 150, convictionPct: 0, attractorValues: {}, pieceValues: {},
    }, cfg), true);
    botColorPref = 'white';
    botSelectedTC = 'untimed';
    const real = botOptimizeMove;
    let picks = 0, failed = 0, seen = [];
    window.botOptimizeMove = async (...a) => {
      seen.push(botOptimizePct);
      const m = await real(...a);
      if (m) picks++; else failed++;
      return m;
    };
    botStart();
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const t0 = Date.now();
    while (gameMovesAlgebraic.length < plies && !gameOver && Date.now() - t0 < 120000) {
      if (turn === 'w' && !botThinking) {
        const all = allLegalMoves(board, turn, epSq, castling);
        if (!all.length) break;
        const mv = all[Math.floor(Math.random() * all.length)];
        executeMove(mv.from, mv.to, null);
      }
      await sleep(150);
    }
    window.botOptimizeMove = real;
    return { plies: gameMovesAlgebraic.length, picks, failed, seen, after: botOptimizePct };
  }, [cfg, plies]);
}

console.log('\n3   A game with Optimize 10%');
{
  const g = await playGame({ optimizePct: 10 }, 12);
  ok('every bot move came from Optimize (' + g.picks + ')', g.plies >= 12 && g.picks >= 5 && g.failed === 0, g);
}

console.log('\n4   A game with Optimize only as an opening rule');
{
  const g = await playGame({ customControls: [
    { id: 'o', metric: 'strength:optimize', phase: 'opening', result: 'any', pressure: 'any', value: 20 } ] }, 10);
  ok('the rule turns it on for the move (' + g.picks + ' picks)', g.picks >= 4 && g.seen.every(v => v === 20), g);
  ok('and it is off again afterwards', g.after === 0, g.after);
}

console.log('\n5   A game with Optimize off');
{
  const g = await playGame({}, 8);
  ok('it is never asked', g.plies >= 8 && g.seen.length === 0, g);
}

ok('no page errors', errs.length === 0, errs);
console.log('\n' + pass + ' passed, ' + fail + ' failed');
await browser.close();
process.exit(fail ? 1 : 0);
