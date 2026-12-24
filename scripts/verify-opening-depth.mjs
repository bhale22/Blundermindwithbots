// Builder checks for opening depth and per-line shares (bot-control-panel.html).
//   node scripts/verify-opening-depth.mjs [appUrl]   (dev server up; default http://localhost:3100/)
import { chromium } from 'playwright';
const APP = (process.argv[2] || 'http://localhost:3100/') + 'bot-control-panel.html';
let pass = 0, fail = 0;
const check = (ok, label, extra) => { ok ? pass++ : fail++; console.log((ok ? '  ok   ' : '  FAIL ') + label + (ok || extra === undefined ? '' : '  -> ' + JSON.stringify(extra))); };
const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 1300, height: 1100 } });
const errs = []; p.on('pageerror', e => errs.push(String(e)));
await p.goto(APP); await p.waitForTimeout(2500);
await p.evaluate(() => {
  ['Italian Game: Evans Gambit', 'Italian Game: Giuoco Pianissimo', 'Italian Game: Two Knights Defense', 'Italian Game: Giuoco Piano', 'Scotch Game']
    .forEach(n => { const r = ECO_DATA.find(x => x.n === n); if (r) _repSetTick('white', r, true); });
  setOpStage('white', 'rep', true); repUi.white.active = 'Italian Game'; renderRepSlots('white');
});
await p.click('text=Opening Behavior'); await p.waitForTimeout(500);
const det = '#rep-slots-list-white .rep-detail';
// 1. each ticked line shows a share (inputs for the bot's own choices, a note otherwise)
const nIn = await p.$$eval(det + ' .rep-lpct input', e => e.length), nNote = await p.$$eval(det + ' .rep-lfixed', e => e.length);
check(nIn === 2 && nNote === 2, 'the two lines the bot chooses between have a share box; the other two have a note', [nIn, nNote]);
// 2. typing a share for the first box (Pianissimo, C50, listed before Evans, C51) moves the split; Evans takes the rest
await p.fill(det + ' .rep-lpct input >> nth=0', '80'); await p.dispatchEvent(det + ' .rep-lpct input >> nth=0', 'change');
const f1 = await p.evaluate(() => JSON.stringify(repSlots.white.find(s => s.fam === 'Italian Game').fork));
check(/"d3":80/.test(f1) && /"b4":20/.test(f1), 'a line\'s share sets the split at the bot\'s choice', f1);
// 3. the depth dropdown
await p.selectOption(det + ' .rep-depth select', 'range');
await p.fill(det + ' .rep-depth input[data-end=min]', '4'); await p.fill(det + ' .rep-depth input[data-end=max]', '2');
const dep = await p.evaluate(() => repSlots.white.find(s => s.fam === 'Italian Game').depth);
check(dep && dep.min === 2 && dep.max === 2 || dep && dep.min <= dep.max, 'min never exceeds max', dep);
await p.fill(det + ' .rep-depth input[data-end=min]', '3'); await p.fill(det + ' .rep-depth input[data-end=max]', '5');
// 4. saved in the config, and read back
const cfg = await p.evaluate(() => getBotConfig());
const it = cfg.repSlots.white.find(s => s.fam === 'Italian Game');
check(it && it.depth && it.depth.min === 3 && it.depth.max === 5, 'depth is in the saved config', it && it.depth);
check(!cfg.repSlots.white.find(s => s.fam === 'Scotch Game').depth, 'a slot with no depth carries none');
await p.evaluate(c => applyBotConfig(c), JSON.parse(JSON.stringify(cfg)));
const back = await p.evaluate(() => (repSlots.white.find(s => s.fam === 'Italian Game') || {}).depth);
check(back && back.min === 3 && back.max === 5, 'and comes back when the bot is loaded', back);
// 5. a fitted distribution survives the round trip and is shown
await p.evaluate(() => { const s = repSlots.white.find(x => x.fam === 'Italian Game'); s.depth = { dist: { '3': 0.4, '5': 0.2, end: 0.4 } }; repUi.white.active = 'Italian Game'; renderRepSlots('white'); });
const txt = await p.textContent(det + ' .rep-depth');
check(/40% after 3/.test(txt) && /40% to the end/.test(txt), 'a fitted distribution reads in words', txt.slice(0, 160));
const cfg2 = await p.evaluate(() => getBotConfig());
check(JSON.stringify(cfg2.repSlots.white.find(s => s.fam === 'Italian Game').depth.dist) === JSON.stringify({ '3': 0.4, '5': 0.2, end: 0.4 }), 'and is saved unchanged');
await p.screenshot({ path: process.env.SHOT || 'depth.png' });
check(errs.length === 0, 'no page errors', errs.slice(0, 3));
await b.close();
console.log(pass + ' ok, ' + fail + ' failed'); process.exit(fail ? 1 : 0);
