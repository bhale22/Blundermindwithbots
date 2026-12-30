// Spoken moves and hidden pieces on the real page. Speech is stubbed: the test
// records what would be said.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const { chromium } = require('playwright');
const H = require('./_harness');

describe('spoken moves', { concurrency: 1 }, () => {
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
        speak: (u) => { if (u.text.trim()) window.__said.push(u.text); }, cancel() {}, pending: false, speaking: false,
      } });
    });
    await page.goto(server.baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#cv');
    await page.waitForTimeout(1600);
    await H.dismissLanding(page);
    await page.evaluate(() => { selBlindfold.value = 'on'; });
  });
  after(async () => { if (browser) await browser.close(); H.stopServer(server); });

  const set = (id, v) => page.evaluate(([id, v]) => {
    const el = document.getElementById(id); el.value = v; el.onchange();
  }, [id, v]);
  const play = async (from, to) => {
    await page.evaluate(([f, t]) => tryCommit(fileRankToSq(f), fileRankToSq(t)), [from, to]);
    await page.waitForTimeout(50);
  };
  const said = () => page.evaluate(() => window.__said.splice(0));
  // Distinct colours in the middle of a square: few on an empty one (the board
  // texture), many where a piece stands.
  const inked = (file, rank) => page.evaluate(([f, r]) => {
    const cv = document.getElementById('cv'), s = cv.width / 8;
    const d = cv.getContext('2d').getImageData((f + 0.3) * s, (8 - r + 0.3) * s, s * 0.4, s * 0.4).data;
    const seen = new Set();
    for (let i = 0; i < d.length; i += 4) seen.add((d[i] >> 4) + ',' + (d[i + 1] >> 4) + ',' + (d[i + 2] >> 4));
    return seen.size;
  }, [file, rank]);

  test('off by default', async () => {
    await play('e2', 'e4');
    assert.deepStrictEqual(await said(), []);
    assert.strictEqual(await page.isVisible('#speechRepeatBtn'), false);
  });

  test('reads moves, repeats on the button and on R', async () => {
    await set('selSpeech', 'both');
    await said();
    await play('e7', 'e5');
    assert.deepStrictEqual(await said(), ['E 5']);
    assert.strictEqual(await page.isVisible('#speechRepeatBtn'), true);
    await page.click('#speechRepeatBtn');
    await page.keyboard.press('r');
    assert.deepStrictEqual(await said(), ['E 5', 'E 5']);
  });

  test('hidden pieces are not drawn, and come back when the game ends', async () => {
    assert.ok(await inked(4, 1) > 3, 'king drawn while shown');
    await set('selPieces', 'hidden');
    assert.ok(await inked(4, 1) <= 3, 'king gone');
    await said();
    await play('f1', 'c4'); await play('b8', 'c6');
    await play('d1', 'h5'); await play('g8', 'f6');
    await play('h5', 'f7');
    await page.waitForTimeout(600);
    const all = await said();
    assert.ok(all.includes('Queen takes F 7, checkmate'), all.join(' | '));
    assert.ok(all.some((t) => /White wins/.test(t)), all.join(' | '));
    assert.ok(await inked(4, 1) > 3, 'king back after mate');
  });

  test('the choices survive a reload', async () => {
    await set('selSquareNames', 'nato');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#cv');
    await page.waitForTimeout(1200);
    assert.deepStrictEqual(await page.evaluate(() => [selSpeech.value, selSquareNames.value, selPieces.value]),
      ['both', 'nato', 'hidden']);
    assert.deepStrictEqual(errs, []);
  });
});
