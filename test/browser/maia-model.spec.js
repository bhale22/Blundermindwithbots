// The Maia 3 network file, end to end (Dec 2026).
//
// Maia 3 now ships as maia3-int8.onnx: its weights stored at 8 bits, 23.4 MB
// instead of the 45.7 MB float16 maia3_simplified.onnx, rebuilt to float16
// when the session loads (tools/maia-compress/). This drives the real page in
// a real browser with the site's own ONNX runtime:
//   - a browser with nothing stored downloads the new file, and Maia's move
//     probabilities match the float16 original's (computed in Python from the
//     old file, below) to within 0.01;
//   - a browser that already stored the float16 file keeps running it and
//     downloads nothing, whether its copy is in the Cache API or only in
//     IndexedDB (the worker must not delete it as stale);
//   - once the new file is stored, the older copy is deleted.
// Downloads are counted by the server's own tally (/api/model-stats), which
// sees requests from the worker that page.route might not.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const { chromium } = require('playwright');
const H = require('./_harness');

const NEW_URL = '/models/maia3-int8.onnx';
const OLD_URL = '/models/maia3_simplified.onnx';

// Python onnxruntime on the float16 maia3_simplified.onnx, both ratings 1500
// (the site sends the opponent's rating = the bot's own).
const FLOAT16 = [
  { fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    p: { e2e4: 0.6164, d2d4: 0.2651, c2c4: 0.0337 } },
  { fen: 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4',
    p: { h5f7: 0.7062, h5f3: 0.1527, h5d1: 0.0488 } },
  { fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2',
    p: { b8c6: 0.6009, d7d6: 0.2077, g8f6: 0.1012 } },
];

describe('Maia 3 network file', { concurrency: 1 }, () => {
  let server, browser;
  const errs = [];

  before(async () => {
    server = await H.startServer();
    browser = await chromium.launch();
  });

  after(async () => {
    if (browser) await browser.close();
    H.stopServer(server);
  });

  const downloads = async () => {
    const s = await (await fetch(server.baseUrl + 'api/model-stats')).json();
    return s.completed + s.partial + s.aborted;
  };

  // A fresh browser profile. `seed` runs on /credits (same origin, none of the
  // app's code) so the storage is in place before anything can start Maia.
  async function open(seed, arg) {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errs.push(e.message));
    if (seed) {
      await page.goto(server.baseUrl + 'credits', { waitUntil: 'domcontentloaded' });
      await page.evaluate(seed, arg);
      await page.waitForTimeout(500);   // the tally counts a download when its socket closes
    }
    const before = await downloads();
    await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#cv');
    await page.evaluate(() => { if (typeof maiaInit === 'function') maiaInit(); });
    return { ctx, page, before };
  }

  // The new file's bytes, stored under whatever URL / version a test names.
  const putInCache = async ({ cacheName, url, from }) => {
    const buf = await (await fetch(from)).arrayBuffer();
    const c = await caches.open(cacheName);
    await c.put(url, new Response(buf, { headers: { 'Content-Type': 'application/octet-stream' } }));
  };

  test('the server sends the 8-bit file, and the float16 one is gone', async () => {
    const head = (u) => fetch(server.baseUrl + u.slice(1), { method: 'HEAD' });
    const r = await head(NEW_URL);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('content-length'), '23375653');
    assert.strictEqual((await head(OLD_URL)).status, 404);
  });

  test('with nothing stored, it downloads the 8-bit file and plays the float16 network\'s moves', async () => {
    const { ctx, page, before } = await open();
    await page.waitForFunction(() => _maiaStatus === 'no-cache', null, { timeout: 30000 });
    await page.evaluate(() => maiaDownloadModel());
    await page.waitForFunction(() => _maiaReady === true, null, { timeout: 120000 });
    assert.strictEqual(await page.evaluate(() => _maiaRunningVersion), '3-int8');
    assert.strictEqual(await downloads() - before, 1, 'one download');
    const stored = await page.evaluate(async (u) => {
      const c = await caches.open('maia-model-3-int8');
      return !!(await c.match(u));
    }, NEW_URL);
    assert.ok(stored, 'stored under the new version');
    for (const pos of FLOAT16) {
      const got = await page.evaluate((fen) => maia3GetMoveProbs(fen, 1500), pos.fen);
      assert.ok(got, 'probabilities for ' + pos.fen);
      for (const [uci, p] of Object.entries(pos.p)) {
        assert.ok(Math.abs(got[uci] - p) < 0.01, `${pos.fen} ${uci}: ${got[uci]} vs float16 ${p}`);
      }
      const total = Object.values(got).reduce((a, b) => a + b, 0);
      assert.ok(Math.abs(total - 1) < 1e-4, 'sums to 1');
    }
    await ctx.close();
  });

  test('a stored float16 copy keeps running, and nothing is downloaded', async () => {
    const { ctx, page, before } = await open(putInCache, { cacheName: 'maia-model-3', url: OLD_URL, from: NEW_URL });
    await page.waitForFunction(() => _maiaReady === true, null, { timeout: 60000 });
    assert.strictEqual(await page.evaluate(() => _maiaRunningVersion), '3');
    assert.strictEqual(await downloads() - before, 0, 'no download');
    // (Looking a cache up opens it, so 'maia-model-3-int8' may exist, empty.)
    const has = await page.evaluate(async ([o, n]) => ({
      old: !!(await (await caches.open('maia-model-3')).match(o)),
      new: !!(await (await caches.open('maia-model-3-int8')).match(n)),
    }), [OLD_URL, NEW_URL]);
    assert.deepStrictEqual(has, { old: true, new: false });
    const got = await page.evaluate((fen) => maia3GetMoveProbs(fen, 1500), FLOAT16[0].fen);
    assert.ok(got && got.e2e4 > 0.5, 'Maia answers from the stored copy');
    await ctx.close();
  });

  test('a float16 copy only in IndexedDB is kept too, not deleted as stale', async () => {
    const seedIdb = async ({ url, from }) => {
      const buf = await (await fetch(from)).arrayBuffer();
      await new Promise((resolve, reject) => {
        const req = indexedDB.open('MaiaModels', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('models', { keyPath: 'id' });
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const tx = req.result.transaction(['models'], 'readwrite');
          tx.objectStore('models').put({ id: 'maia-rapid-model', url, version: '3', data: buf, timestamp: Date.now(), size: buf.byteLength });
          tx.oncomplete = () => { req.result.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
      });
    };
    const { ctx, page, before } = await open(seedIdb, { url: OLD_URL, from: NEW_URL });
    await page.waitForFunction(() => _maiaReady === true, null, { timeout: 60000 });
    assert.strictEqual(await page.evaluate(() => _maiaRunningVersion), '3');
    assert.strictEqual(await downloads() - before, 0, 'no download');
    const entry = await page.evaluate(() => new Promise((resolve) => {
      const req = indexedDB.open('MaiaModels', 1);
      req.onsuccess = () => {
        const g = req.result.transaction(['models'], 'readonly').objectStore('models').get('maia-rapid-model');
        g.onsuccess = () => resolve(g.result ? g.result.version : null);
      };
    }));
    assert.strictEqual(entry, '3', 'the IndexedDB copy is still there');
    await ctx.close();
  });

  test('once the 8-bit file is stored, the float16 copy is deleted', async () => {
    const both = async ({ from, oldUrl }) => {
      const buf = await (await fetch(from)).arrayBuffer();
      await (await caches.open('maia-model-3')).put(oldUrl, new Response(buf));
      await (await caches.open('maia-model-3-int8')).put(from, new Response(buf));
    };
    const { ctx, page } = await open(both, { from: NEW_URL, oldUrl: OLD_URL });
    await page.waitForFunction(() => _maiaReady === true, null, { timeout: 60000 });
    assert.strictEqual(await page.evaluate(() => _maiaRunningVersion), '3-int8');
    await page.waitForFunction(async () => !(await caches.has('maia-model-3')), null, { timeout: 10000 });
    await ctx.close();
  });

  test('no page errors', () => {
    assert.deepStrictEqual(errs, []);
  });
});
