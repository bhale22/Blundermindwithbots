// Style Fit extras: the "unusual moves" parts, the interactive HTML export and the
// Bot Builder's doppelganger button. Lichess is stood in for by a file of games.
//   node scripts/verify-style-fit-extras.mjs <games.ndjson> [appUrl] [nGames]
// Needs a dev/test server (PORT=3101 node server.js). With 500 games it takes ~10 minutes.
import fs from 'fs';
import { chromium } from 'playwright';
const file = process.argv[2], BASE = process.argv[3] || 'http://localhost:3101/', N = process.argv[4] || '500';
const all = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
let pass = 0, fail = 0;
const check = (ok, label, extra) => { ok ? pass++ : fail++; console.log((ok ? '  ok   ' : '  FAIL ') + label + (ok || extra === undefined ? '' : '  -> ' + JSON.stringify(extra))); };
const browser = await chromium.launch();
const errors = [];
const mk = async (url) => {
  const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1100, height: 1000 } });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(String(e)));
  await page.route('https://lichess.org/api/games/user/**', r => {
    const u = new URL(r.request().url()), until = +u.searchParams.get('until') || Infinity, max = +u.searchParams.get('max');
    const part = all.filter(g => g.createdAt <= until).slice(0, Math.min(max, 300));
    r.fulfill({ status: 200, contentType: 'application/x-ndjson', body: part.map(g => JSON.stringify(g)).join('\n') + '\n' });
  });
  await page.goto(url);
  return page;
};

// 0. without ?stylefit the doppelganger button is hidden in the builder
{
  const page = await mk(BASE);
  await page.waitForTimeout(1500);
  await page.evaluate(() => openBotModal());
  await page.waitForTimeout(2500);
  const vis = await page.evaluate(() => { const b = document.getElementById('botModalFrame').contentDocument.getElementById('qs-doppel-btn'); return b ? !b.hidden : null; });
  check(vis === false, 'no doppelganger button on the ordinary page', vis);
  await page.context().close();
}

// 1. signals do not depend on which moves are in the set (the tail sets reuse them)
const page = await mk(BASE + '?stylefit');
await page.waitForSelector('#sfUser', { timeout: 30000 });
const sigCheck = await page.evaluate(async () => {
  if (!_maiaReady) { await maiaDownloadModel(); const t0 = Date.now(); while (!_maiaReady && Date.now() - t0 < 180000) await new Promise(r => setTimeout(r, 500)); }
  const book = await styleFitBook();
  const r = await styleFitFetchGames('X', 12, 'blitz', '', null, null, []);
  let tails = 0, compared = 0, maxDiff = 0, pOk = true;
  for (const g of r.games) {
    const x = await styleFitRowsForGame(g, book);
    for (const row of x.rows) {
      if (!row.t10) continue;
      tails++;
      const s = Object.values(row.t10.p).reduce((a, v) => a + v, 0);
      if (Math.abs(s - 1) > 1e-9 || row.t10.moves.indexOf(row.played) < 0) pOk = false;
      if (row.t5 && (row.t5.moves.some(m => row.t10.moves.indexOf(m) < 0))) pOk = false;
      row.moves.forEach((m, i) => { const j = row.t10.moves.indexOf(m); if (j < 0) return;
        Object.keys(row.sig).forEach(k => { compared++; maxDiff = Math.max(maxDiff, Math.abs(row.sig[k][i] - row.t10.sig[k][j])); }); });
    }
  }
  return { tails, compared, maxDiff, pOk };
});
console.log(JSON.stringify(sigCheck));
check(sigCheck.pOk, 'tail rows hold the played move, probabilities sum to 1, 5% tail inside 10% tail');
check(sigCheck.compared === 0 || sigCheck.maxDiff < 0.05, 'a move\'s signal is the same whichever set it is scored in', sigCheck);

// 2. the doppelganger button inside the builder runs the analysis and fills the builder
await page.evaluate(() => { const m = document.getElementById('sfSpeedModal'); if (m) m.remove(); });
await page.evaluate(() => openBotModal());
await page.waitForTimeout(2500);
const frame = () => page.frames().find(f => f.url().includes('bot-control-panel'));
const shown = await frame().evaluate(() => { const b = document.getElementById('qs-doppel-btn'); return b && !b.hidden; });
check(shown === true, 'the doppelganger button shows next to the Lichess one on a ?stylefit page', shown);
await frame().evaluate(() => document.getElementById('qs-doppel-btn').click());
await page.waitForSelector('#sfUser', { timeout: 10000 });
await page.fill('#sfUser', 'TestUser');
await page.selectOption('#sfGames', N);
await page.click('#sfRun');
await page.waitForSelector('[role=alertdialog], #sfChart svg', { timeout: 30 * 60 * 1000 });
if (await page.$('[role=alertdialog]')) { console.log('short dialog; proceeding'); await page.click('[role=alertdialog] [data-a=proceed]'); await page.waitForSelector('#sfChart svg', { timeout: 30 * 60 * 1000 }); }
const res = await page.evaluate(() => { const r = window._styleFitResult; return { n: r.nGames, rows: r.nPositions, series: r.series.map(s => [s.id, s.n, !!s.fit, s.tail, s.fit ? s.fit.selected : null]) }; });
console.log(JSON.stringify(res));
check(res.series.some(s => s[0] === 'u10') && res.series.some(s => s[0] === 'u5'), 'both unusual-move parts are in the result');
const u10 = res.series.find(s => s[0] === 'u10'), u5 = res.series.find(s => s[0] === 'u5');
check(u10[1] >= u5[1], 'the 10% tail has at least as many moves as the 5% tail', [u10[1], u5[1]]);
const opts = await page.$$eval('#sfBotFrom option', o => o.map(x => x.value));
check(!opts.includes('u10') && !opts.includes('u5') && opts.includes('all'), 'the bot can be made from the other parts, not the tails', opts);
await page.waitForTimeout(3000);   // the builder takes the pushed bot a moment after the note appears
const cfg = await page.evaluate(() => { const f = document.getElementById('botModalFrame'); return f.contentWindow.getBotConfig(); });
console.log('NOTE', await page.textContent('#sfBotNote'), JSON.stringify(Object.keys(cfg.repSlots || {})), JSON.stringify(cfg.openingRepWhite));
check(cfg.engine === 'maia3' && (cfg.repSlots.white || []).length > 0, 'the doppelganger was made in the builder with openings', [cfg.engine, (cfg.repSlots.white || []).length]);
check(!!(await page.$('#sfSpeedModal button:text("Close this window and see the bot")')), 'a close button follows');
// the table row for a tail part shows a dash for temperature
const tempCell = await page.$$eval('#sfParts tr', rows => rows.filter(r => /Unusual moves \(lowest 10%\)/.test(r.textContent)).map(r => r.children[2].textContent));
check(tempCell.length === 1 && tempCell[0] === '\u2014', 'temperature shows a dash for the tail part', tempCell);

// 3. the saved HTML is interactive
const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#sfSaveHtml')]);
const saved = (process.env.TEMP + '\\style-fit-saved-test.html').replace(/\\/g, '/');
await dl.saveAs(saved);
const html = fs.readFileSync(saved, 'utf8');
check(/<script>/.test(html) && /styleFitChartSVG/.test(html), 'the file carries its own chart script');
const view = await browser.newPage();
const verrs = []; view.on('pageerror', e => verrs.push(String(e)));
await view.goto('file:///' + saved.replace(/\\/g, '/'));
const chips = await view.$$eval('#chips button', b => b.length);
check(chips === res.series.length, 'one chip per part in the saved file', [chips, res.series.length]);
const dots = () => view.$$eval('#chart circle', c => c.length);
const d0 = await dots();
const enabled = await view.$$eval('#chips button', b => b.map((x, i) => [i, !x.disabled]).filter(x => x[1] && x[0] > 0).map(x => x[0]));
if (enabled.length) {
  await view.click('#chips button:nth-child(' + (enabled[0] + 1) + ')');
  const d1 = await dots();
  check(d1 > d0, 'clicking a chip in the saved file adds its dots', [d0, d1]);
  await view.click('#chips button:nth-child(' + (enabled[0] + 1) + ')');
  check((await dots()) === d0, 'and removes them again in the saved file');
}
check(verrs.length === 0, 'the saved file runs without errors', verrs);
check(errors.length === 0, 'no page errors', errors.slice(0, 3));
await browser.close();
console.log(pass + ' ok, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
