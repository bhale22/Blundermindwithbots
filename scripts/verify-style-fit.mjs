// End-to-end check of the Style Fit beta (src/69-style-fit*.js) in a real browser,
// with Lichess stood in for by a file of games (ndjson, as /api/games/user sends it).
//   node scripts/verify-style-fit.mjs <games.ndjson> [appUrl]
// Needs the dev server up (default http://localhost:3100/ ; it must have been
// started after src/69-style-fit.js was added). Takes a few minutes.
import fs from 'fs';
import { chromium } from 'playwright';

const file = process.argv[2], APP = (process.argv[3] || 'http://localhost:3100/') + '?stylefit';
const body = fs.readFileSync(file, 'utf8');
let pass = 0, fail = 0;
const check = (ok, label, extra) => { ok ? pass++ : fail++; console.log((ok ? '  ok   ' : '  FAIL ') + label + (ok || extra === undefined ? '' : '  -> ' + JSON.stringify(extra))); };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
await page.route('https://lichess.org/api/games/user/**', r => r.fulfill({ status: 200, contentType: 'application/x-ndjson', body }));
await page.goto(APP);
await page.waitForSelector('#sfUser', { timeout: 30000 });
await page.fill('#sfUser', 'TestUser');
await page.selectOption('#sfGames', '150');
await page.click('#sfRun');
await page.waitForSelector('#sfChart svg', { timeout: 20 * 60 * 1000 });
const res = await page.evaluate(() => {
  const r = window._styleFitResult;
  return { n: r.nGames, rows: r.nPositions, series: r.series.map(s => [s.id, s.n, !!s.fit, s.fit ? s.fit.selected : null]),
    fam: r.openings.w.fams.slice(0, 3).map(f => f.fam), nAn: r.nAnalysed, nClk: r.nClocks };
});
console.log(JSON.stringify(res));
check(res.rows > 300, 'enough moves after the book', res.rows);
check(res.series[0][2], 'the all-moves part was fitted');
check(res.series.some(s => s[0] === 'o' && s[1] > 0), 'there are out-of-book opening moves');
check(res.nClk > 0 && res.series.some(s => s[0] === 'tp' && s[1] > 0), 'time-trouble moves found', res.series);
check(res.fam.length > 0 && !res.fam.includes('(unclassified)'), 'opening families named', res.fam);
// the chips toggle the chart
const dots = () => page.$$eval('#sfChart circle', c => c.length);
const d0 = await dots();
await page.click('#sfChips button:nth-child(3)');
const d1 = await dots();
check(d1 > d0, 'a chip adds its dots to the chart', [d0, d1]);
await page.click('#sfChips button:nth-child(3)');
check((await dots()) === d0, 'and removes them again');
// make the bot from the part of the game that kept controls, and read it back out of the builder
const from = res.series.find(s => s[3] && s[3].length) ;
await page.selectOption('#sfBotFrom', from ? from[0] : 'all');
await page.screenshot({ path: (process.env.SHOT || 'stylefit.png').replace('.png', '-report.png') });
await page.click('#sfBotGo');
await page.waitForTimeout(2500);
const note = await page.textContent('#sfBotNote');
console.log(note);
check(/Opened: Maia 3 at/.test(note), 'the bot note names the settings', note);
const cfg = await page.evaluate(() => { const f = document.getElementById('botModalFrame'); return f && f.contentWindow.getBotConfig ? f.contentWindow.getBotConfig() : null; });
check(cfg && cfg.engine === 'maia3' && cfg.customControls.length === 0, 'the builder holds a Maia 3 bot with no custom rules', cfg && [cfg.engine, cfg.customControls.length]);
const vals = Object.assign({}, cfg && cfg.attractorValues, cfg && cfg.pieceValues);
const sumAbs = Object.values(vals).reduce((a, v) => a + Math.abs(v), 0);
console.log('builder:', JSON.stringify({ elo: cfg && cfg.elo, temp: cfg && cfg.maia3Temp, budget: cfg && cfg.cpBudget, floor: cfg && cfg.hardFloorCp, nonzero: Object.entries(vals).filter(e => e[1]) }));
check(from ? sumAbs > 0 && cfg.cpBudget > 0 && cfg.cpBudget <= 300 : true, 'controls and a budget arrived', [sumAbs, cfg && cfg.cpBudget]);
await page.screenshot({ path: process.env.SHOT || 'stylefit.png', fullPage: false });
check(errors.length === 0, 'no page errors', errors.slice(0, 3));
await browser.close();
console.log(pass + ' ok, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
