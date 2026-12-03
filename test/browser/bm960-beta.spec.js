// The "960 (beta)" engine card, end to end (Nov 2026).
//
// The card is the Maia engine with another network behind it: its own model
// file, its own worker, its own download and cache entry (maia-worker.js keys
// both stores by model version), and in a live game its own, wider inputs:
// the last 8 positions and both clocks (bm960GetMoveProbs). The unit test
// test/bm960-encode.test.js pins those inputs to the encoder the network was
// trained on; this drives the real page: choosing the card loads the beta by
// itself (no download button, Dec 2026) and never Maia 3, the saved config
// names the network, and a timed Chess960 game against the bot is played by
// the beta with the full inputs.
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
    const ok = await page.evaluate(() => fetch('/models/bm960-beta2.onnx', { method: 'HEAD' }).then(r => r.status));
    assert.strictEqual(ok, 200);
    const no = await page.evaluate(() => fetch('/models/other.onnx', { method: 'HEAD' }).then(r => r.status));
    assert.strictEqual(no, 404);
  });

  test('the server gzips the ONNX runtime for browsers that ask, and only for them', async () => {
    const http = require('http');
    const get = (headers) => new Promise((resolve, reject) => {
      http.get(server.baseUrl + 'ort/ort-wasm-simd-threaded.wasm', { headers }, (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve({ status: r.statusCode, h: r.headers, body: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
    const raw = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'ort', 'ort-wasm-simd-threaded.wasm'));
    const gz = await get({ 'accept-encoding': 'gzip, deflate, br' });
    assert.strictEqual(gz.status, 200);
    assert.strictEqual(gz.h['content-encoding'], 'gzip');
    assert.strictEqual(gz.h['content-type'], 'application/wasm');
    assert.ok(gz.body.length < raw.length / 2, 'gzipped size ' + gz.body.length);
    assert.ok(require('zlib').gunzipSync(gz.body).equals(raw), 'unzips to the file');
    const again = await get({ 'accept-encoding': 'gzip', 'if-none-match': gz.h.etag });
    assert.strictEqual(again.status, 304);
    const plain = await get({});
    assert.strictEqual(plain.h['content-encoding'], undefined);
    assert.ok(plain.body.equals(raw), 'no gzip asked, the file as it is');
  });

  test('the 960 card loads its own network by itself, with no download button', async () => {
    await page.evaluate(() => openBotModal());
    frame = await (await page.waitForSelector('#botModalFrame')).contentFrame();
    await frame.waitForFunction(() => typeof selEngineCard === 'function' && typeof bcpBetaSetStatus === 'function');
    // Nothing has asked for the beta yet, so nothing has fetched it.
    assert.strictEqual(await page.evaluate(() => _bm960.worker === null && _bm960.status === 'idle'), true);
    // A copy of an older beta, as a returning visitor would have: storing the
    // new one must delete it (maia-worker.js dropOtherVersions).
    await page.evaluate(async () => {
      const c = await caches.open('maia-model-bm960-beta1');
      await c.put('/models/bm960-beta1.onnx', new Response('old'));
    });
    await frame.evaluate(() => selEngineCard(document.querySelector('#engine-mode-grid .mcard[data-engine="bm960"]')));
    // While it loads: the beta's overlay (not Maia 3's), and a button nobody
    // has to press (disabled, showing progress).
    await frame.waitForFunction(() => _bcpBetaStatus === 'downloading' || _bcpBetaReady, null, { timeout: 15000 });
    const during = await frame.evaluate(() => ({
      base: baseEngine, engine: currentEngine, status: engineStatusName(),
      maia: getComputedStyle(document.getElementById('bcp-speedo-overlay')).display,
      btnDisabled: document.querySelector('.bcp-beta-dl-btn').disabled,
      btnSaysDownload: /download/i.test(document.querySelector('.bcp-beta-dl-btn').textContent),
      net: getBotConfig().maiaNet,
    }));
    assert.deepStrictEqual(during, {
      base: 'bm960', engine: 'maia3', status: '960 beta · ' + (await frame.evaluate(() => currentElo)),
      maia: 'none', btnDisabled: true, btnSaysDownload: false, net: 'bm960',
    });
    await page.waitForFunction(() => _bm960.ready, null, { timeout: 60000 });
    await frame.waitForFunction(() => _bcpBetaReady, null, { timeout: 5000 });
    const afterDl = await frame.evaluate(() => ({
      beta: getComputedStyle(document.getElementById('bcp-speedo-overlay-beta')).display,
      txt: document.querySelector('.bcp-beta-status-txt').textContent.trim(),
    }));
    assert.deepStrictEqual(afterDl, { beta: 'none', txt: '✓ Network ready' });
    await page.waitForFunction(async () => !(await caches.has('maia-model-bm960-beta1')), null, { timeout: 5000 });
    // Its own cache entry; Maia 3's stays empty (never downloaded here: its
    // worker's storage check opens, and so creates, the cache, and no more).
    const stored = await page.evaluate(async () => {
      const n = async (name) => (await self.caches.has(name)) ? (await (await self.caches.open(name)).keys()).length : 0;
      return { beta: await n('maia-model-bm960-beta2'), maia3: await n('maia-model-3') };
    });
    assert.deepStrictEqual(stored, { beta: 1, maia3: 0 });
    assert.strictEqual(await page.evaluate(() => _maiaReady), false);
  });

  test('if the load fails, the card says so and offers a retry', async () => {
    // Fresh storage, and a model address that is not there.
    const c2 = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
    const p2 = await c2.newPage();
    try {
      await p2.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
      await p2.waitForSelector('#cv');
      await p2.waitForTimeout(1500);
      await H.dismissLanding(p2);
      await p2.evaluate(() => { BM960_MODEL_URL = '/models/bm960-missing.onnx'; openBotModal(); });
      const f2 = await (await p2.waitForSelector('#botModalFrame')).contentFrame();
      await f2.waitForFunction(() => typeof selEngineCard === 'function' && typeof bcpBetaSetStatus === 'function');
      await f2.evaluate(() => selEngineCard(document.querySelector('#engine-mode-grid .mcard[data-engine="bm960"]')));
      await f2.waitForFunction(() => _bcpBetaStatus === 'error', null, { timeout: 15000 });
      const shown = await f2.evaluate(() => ({
        btn: document.querySelector('.bcp-beta-dl-btn').textContent.trim(),
        enabled: !document.querySelector('.bcp-beta-dl-btn').disabled,
        txt: document.querySelector('.bcp-beta-status-txt').textContent.trim(),
      }));
      assert.deepStrictEqual(shown, { btn: 'Retry download', enabled: true,
        txt: '✗ Could not load the network — check the connection and retry' });
      // Retry fetches again (and fails again here, with nothing left hanging).
      await p2.evaluate(() => {
        window._seen = [];
        const orig = _bm960PushStatus;
        _bm960PushStatus = function () { window._seen.push(_bm960.status); orig(); };
      });
      await f2.evaluate(() => bcpBetaDownload());
      await p2.waitForFunction(() => window._seen.includes('downloading') && _bm960.status === 'error' && !_bm960.fetching,
        null, { timeout: 15000 });
    } finally {
      await c2.close();
    }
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
