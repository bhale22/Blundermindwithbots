// The "960 (beta)" engine card, end to end (Nov 2026).
//
// The card is the Maia engine with another network behind it: its own model
// file, its own worker, its own download and cache entry (maia-worker.js keys
// both stores by model version), and in a live game its own, wider inputs:
// the last 8 positions and both clocks (bm960GetMoveProbs). The unit test
// test/bm960-encode.test.js pins those inputs to the encoder the network was
// trained on; this drives the real page: the panel asks for the beta's
// download and not Maia 3's, the saved config names the network, and a timed
// Chess960 game against the bot is played by the beta with the full inputs.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const { chromium } = require('playwright');
const H = require('./_harness');

describe('960 beta network', { concurrency: 1 }, () => {
  let server, browser, ctx, page, frame;
  const errs = [];

  before(async () => {
    server = await H.startServer();
    browser = await chromium.launch();
    ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
    page = await ctx.newPage();
    page.on('pageerror', (e) => errs.push(e.message));
    await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => { try { localStorage.clear(); } catch (e) {} });
    await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#cv');
    await page.waitForTimeout(2500);
    await H.dismissLanding(page);
  });

  after(async () => {
    if (browser) await browser.close();
    H.stopServer(server);
  });

  test('the server sends the beta model, and nothing else under that name', async () => {
    const ok = await page.evaluate(() => fetch('/models/bm960-beta1.onnx', { method: 'HEAD' }).then(r => r.status));
    assert.strictEqual(ok, 200);
    const no = await page.evaluate(() => fetch('/models/other.onnx', { method: 'HEAD' }).then(r => r.status));
    assert.strictEqual(no, 404);
  });

  test('the 960 card asks for its own network, then downloads it', async () => {
    await page.evaluate(() => openBotModal());
    frame = await (await page.waitForSelector('#botModalFrame')).contentFrame();
    await frame.waitForFunction(() => typeof selEngineCard === 'function' && typeof bcpBetaSetStatus === 'function');
    await frame.evaluate(() => selEngineCard(document.querySelector('#engine-mode-grid .mcard[data-engine="bm960"]')));
    // The card starts the beta's worker; with nothing stored it reports no-cache.
    await frame.waitForFunction(() => _bcpBetaStatus === 'no-cache', null, { timeout: 15000 });
    const before = await frame.evaluate(() => ({
      base: baseEngine, engine: currentEngine, status: engineStatusName(),
      beta: getComputedStyle(document.getElementById('bcp-speedo-overlay-beta')).display,
      maia: getComputedStyle(document.getElementById('bcp-speedo-overlay')).display,
      btn: document.querySelector('.bcp-beta-dl-btn').textContent.trim(),
      net: getBotConfig().maiaNet,
    }));
    assert.deepStrictEqual(before, {
      base: 'bm960', engine: 'maia3', status: '960 beta · ' + (await frame.evaluate(() => currentElo)),
      beta: 'flex', maia: 'none', btn: 'Download (~14.5 MB)', net: 'bm960',
    });
    await frame.evaluate(() => bcpBetaDownload());
    await page.waitForFunction(() => _bm960.ready, null, { timeout: 60000 });
    await frame.waitForFunction(() => _bcpBetaReady, null, { timeout: 5000 });
    const afterDl = await frame.evaluate(() => ({
      beta: getComputedStyle(document.getElementById('bcp-speedo-overlay-beta')).display,
      txt: document.querySelector('.bcp-beta-status-txt').textContent.trim(),
    }));
    assert.deepStrictEqual(afterDl, { beta: 'none', txt: '✓ Network ready' });
    // Its own cache entry; Maia 3's stays empty (never downloaded here: its
    // worker's storage check opens, and so creates, the cache, and no more).
    const stored = await page.evaluate(async () => {
      const n = async (name) => (await self.caches.has(name)) ? (await (await self.caches.open(name)).keys()).length : 0;
      return { beta: await n('maia-model-bm960-beta1'), maia3: await n('maia-model-3') };
    });
    assert.deepStrictEqual(stored, { beta: 1, maia3: 0 });
    assert.strictEqual(await page.evaluate(() => _maiaReady), false);
  });

  test('a timed Chess960 game: the bot plays the beta, with history and clocks', async () => {
    const cfg = await frame.evaluate(() => getBotConfig());
    await page.evaluate((c) => {
      botApplyPanelConfig(Object.assign({}, c), true);
      botSetVariant('chess960');
      botSetPlayerColor('white');
      botSetTC('blitz3');
      botSetTimeBehavior('instant');
      botStart();
    }, cfg);
    await page.waitForTimeout(1000);
    assert.strictEqual(await page.evaluate(() => botMaiaNet), 'bm960');
    assert.ok(await page.evaluate(() => botActive && chess960), 'a 960 bot game is on');
    const sources = [];
    for (let i = 0; i < 5; i++) {
      const n = await page.evaluate(() => {
        const ms = allLegalMoves(board, turn, epSq, castling);
        const m = ms[Math.floor(Math.random() * ms.length)];
        executeMove(m.from, m.to, 'Q');
        return gameMovesAlgebraic.length;
      });
      await page.waitForFunction((k) => gameMovesAlgebraic.length === k + 1 && !botThinking, n, { timeout: 20000 });
      sources.push(await page.evaluate(() => lastBotMoveSource));
      if (await page.evaluate(() => gameOver)) break;
    }
    assert.ok(sources.length >= 3, 'moves played: ' + sources.length);
    for (const s of sources) assert.strictEqual(s, '960β full');
    // The moves it was given times for: every timed move after the first.
    const spent = await page.evaluate(() => _bmPlySpent.slice());
    assert.ok(spent.length >= 2 * sources.length - 1, 'move times: ' + JSON.stringify(spent));
    assert.deepStrictEqual(errs, []);
  });
});
