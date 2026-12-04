// Board switch, sidebar order, ghost replies, the remembered bot, and review.
// Needs the server running on :3100 and must be run from the repo root
// (node_modules resolution):
//   node scripts/verify-review-memory.mjs
//
//   1  the board switch is in the header on both boards, and switches them
//   2  the overlay controls are one block; Board settings comes after them
//   3  ghost replies are on screen (desktop) and a panel row + chip (phone),
//      and are remembered across visits
//   4  the last bot played comes back on the next visit — a quick pick, a
//      builder config, and a quick pick on top of a builder config — and the
//      builder iframe shows the same bot
//   5  a finished game opens its review on a phone, Rematch kept on the bar
//   6  a desktop game opens its review by itself, Maia's odds directly under
//      the review controls, the result and Rematch kept (Nov 18 2026, Ben)
//   7  an Expert-board game opens its own review with the odds, and can be
//      reviewed on the Visualization board
//   8  the Expert board's review, odds and overlay-review row sit under the
//      board, and the side column no longer runs long after a game
//   9  bots take a draw unless more than 200 cp ahead — by default, from the
//      builder, and for configs saved under the old default
//  10  offering a draw asks first, from every draw button
//
// Sections 5-7 play a real game against Flounder 600 (one human move, then
// resign), so they need Stockfish, which loads from the CDN.
import { chromium } from 'playwright';

const BASE = 'http://localhost:3100';
let pass = 0, fail = 0;
const ok = (n, c, extra) => { c ? (pass++, console.log('  ✓ ' + n))
                                : (fail++, console.log('  ✗ ' + n + (extra ? '  → ' + extra : ''))); };

const browser = await chromium.launch();
const PHONE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Mobile Safari/537.36';

// One context per scenario. `keep` is localStorage carried in from a previous
// visit — how "the next visit" is simulated without sharing a profile.
async function open({ width = 1440, height = 900, phone = false, shell = 'amateur', keep = null } = {}) {
  const ctx = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 1,
    isMobile: phone, hasTouch: phone, userAgent: phone ? PHONE_UA : undefined,
  });
  await ctx.addInitScript(([shell, keep]) => {
    try {
      if (sessionStorage.getItem('__seeded')) return;   // only before the first load
      sessionStorage.setItem('__seeded', '1');
      localStorage.clear();
      if (keep) Object.keys(keep).forEach(k => localStorage.setItem(k, keep[k]));
      ['bm_bottour', 'bm_tour_pro', 'bm_tour_amateur'].forEach(k => localStorage.setItem(k, '1'));
      localStorage.setItem('bm_shell', shell);
      localStorage.setItem('bm_welcomed', '1');
      localStorage.setItem('bm_landingSeen', '1');
    } catch (e) {}
  }, [shell, keep]);
  const page = await ctx.newPage();
  page.on('dialog', d => d.accept());
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);
  return { ctx, page, errors };
}

const storage = page => page.evaluate(() => {
  const o = {};
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); o[k] = localStorage.getItem(k); }
  return o;
});

// A real finished game: Flounder 600, the human as White, one move each, resign.
async function finishGame(page) {
  await page.evaluate(() => { quickBotPick('600'); botSetPlayerColor('white'); botStart(); });
  await page.waitForTimeout(400);
  await page.evaluate(() => { const m = uciToSq('e2e4'); executeMove(m.from, m.to, null); });
  await page.waitForFunction(() => gameMovesAlgebraic.length >= 2, null, { timeout: 60000 });
  await page.evaluate(() => { resign(); confirmResign(); });
  await page.waitForTimeout(300);
}

console.log('\n1    The board switch is in the header, on both boards');
{
  const { ctx, page, errors } = await open();
  const a = await page.evaluate(() => {
    const t = document.getElementById('shellToggle');
    // The lit half is the bold, filled one.
    const lit = () => [...t.querySelectorAll('.st-seg')]
      .filter(s => +getComputedStyle(s).fontWeight >= 600).map(s => s.textContent.trim());
    const r = { inHeader: !!t.closest('#site-header'), visible: !!t.offsetParent,
                litVis: lit(), pressedVis: t.getAttribute('aria-pressed') };
    t.click();
    r.pro = document.body.classList.contains('pro-mode');
    r.visibleOnPro = !!t.offsetParent;
    r.litPro = lit();
    r.pressedPro = t.getAttribute('aria-pressed');
    r.saved = localStorage.getItem('bm_shell');
    t.click();
    r.back = !document.body.classList.contains('pro-mode');
    return r;
  });
  ok('the switch sits in the site header', a.inHeader);
  ok('it is on screen on the Visualization board', a.visible);
  ok('the lit half names the board you are on', a.litVis.length === 1 && /Visualization/.test(a.litVis[0]),
     JSON.stringify(a.litVis));
  ok('one click goes to the Expert board', a.pro);
  ok('and it is still on screen there', a.visibleOnPro);
  ok('where the lit half says Plain', a.litPro.length === 1 && /Plain/.test(a.litPro[0]), JSON.stringify(a.litPro));
  ok('aria-pressed follows the board', a.pressedVis === 'false' && a.pressedPro === 'true');
  ok('the choice is remembered', a.saved === 'pro');
  ok('and a second click comes back', a.back);
  ok('no page errors', errors.length === 0, errors.join('; '));
  await ctx.close();

  for (const w of [360, 412]) {
    const { ctx, page } = await open({ width: w, height: 800, phone: true });
    const p = await page.evaluate(() => {
      const t = document.getElementById('shellToggle').getBoundingClientRect();
      const tour = document.getElementById('tourBtn').getBoundingClientRect();
      return { right: Math.round(t.right), left: Math.round(t.left), w: innerWidth,
               ownRow: t.top >= tour.bottom - 1, scroll: document.documentElement.scrollWidth };
    });
    ok('phone ' + w + 'px: the switch fits on screen', p.left >= 0 && p.right <= p.w, p.left + '..' + p.right);
    ok('phone ' + w + 'px: it takes its own row under the other three', p.ownRow);
    ok('phone ' + w + 'px: no sideways scroll', p.scroll <= p.w, p.scroll + ' > ' + p.w);
    await ctx.close();
  }
}

console.log('\n2    The overlays are one block; Board settings comes after them');
{
  // The ghosts and Board settings share one row at every height, with no
  // heading or caption round the ghosts (Ben, Nov 2026). Tall screens used to
  // stack them under a "One move deeper" heading.
  const order = (page) => page.evaluate(() => {
    const top = el => el.getBoundingClientRect().top;
    const grids = [...document.querySelectorAll('#sidebar .ind-grid')];
    const between = (el) => top(el) > top(grids[0]) && top(el) < top(grids[1]);
    const bs = document.getElementById('bs-open');
    const key = document.querySelector('#sidebar .ind-key');
    const ghost = document.getElementById('ib-ghost');
    const utils = document.querySelector('.ind-utils');
    const g = ghost.getBoundingClientRect(), b = bs.getBoundingClientRect();
    return {
      grids: grids.length,
      bsBetween: between(bs), keyBetween: between(key),
      keyAfter: top(key) > top(grids[1]),
      ghostShown: !!ghost.offsetParent && g.bottom <= innerHeight && g.width > 100,
      ghostAfterUtils: top(ghost) > top(utils),
      stacked: b.top >= g.bottom - 1,
      sideBySide: Math.abs(b.top - g.top) < 6 && b.left >= g.right - 1,
      label: ghost.querySelector('.ib-lbl').textContent.trim(),
      labelFits: (() => { const l = ghost.querySelector('.ib-lbl'); return l.scrollWidth <= l.clientWidth + 1; })(),
      depthShown: !!document.getElementById('soloGhostDepth').offsetParent,
      headOrCaption: !!document.querySelector('#sidebar .ghost-head, #sidebar .ghost-cap'),
      ghostLeftPanel: !document.getElementById('boardSettingsPanel').contains(document.getElementById('soloGhostDepth')),
    };
  });
  const { ctx, page, errors } = await open({ width: 1440, height: 960 });
  const s = await order(page);
  ok('two overlay grids', s.grids === 2, String(s.grids));
  ok('Board settings no longer sits between them', !s.bsBetween);
  ok('nor does the state key', !s.keyBetween);
  ok('the state key follows both grids', s.keyAfter);
  ok('ghost replies are on screen without opening anything', s.ghostShown);
  ok('under the overlay utilities', s.ghostAfterUtils);
  ok('tall screen: ghosts and Board settings share a row', s.sideBySide);
  ok('with no heading or caption round the ghosts', !s.headOrCaption);
  ok('the ghost control has left the Board settings panel', s.ghostLeftPanel);
  ok('no page errors', errors.length === 0, errors.join('; '));
  await ctx.close();

  for (const [w, h] of [[1440, 820], [1366, 657], [1280, 600]]) {
    const { ctx, page } = await open({ width: w, height: h });
    const t = await order(page);
    const fit = await page.evaluate(() => ({ over: document.documentElement.scrollHeight - innerHeight }));
    ok(w + 'x' + h + ': ghosts and Board settings share a row', t.sideBySide);
    ok(w + 'x' + h + ': the ghosts keep their full name, unclipped', t.label === '👻 Ghost replies' && t.labelFits,
       t.label);
    ok(w + 'x' + h + ': and their depth picker', t.depthShown);
    ok(w + 'x' + h + ': the page does not scroll', fit.over <= 0, 'over by ' + fit.over);
    await ctx.close();
  }
}

console.log('\n3    Ghost replies: desktop control, phone row and chip, remembered');
{
  // Desktop: switch on at a depth, come back, still on.
  const { ctx, page } = await open();
  await page.evaluate(() => { ghostToggle(); const s = document.getElementById('soloGhostDepth'); s.value = '12'; ghostDepthChanged(); });
  const keep = await storage(page);
  await ctx.close();
  const { ctx: c2, page: p2 } = await open({ keep });
  const back = await p2.evaluate(() => ({ v: document.getElementById('soloGhostDepth').value,
    on: document.getElementById('ib-ghost').classList.contains('on') }));
  ok('desktop: ghosts stay on at the chosen depth across a visit', back.v === '12' && back.on, JSON.stringify(back));
  await p2.evaluate(() => ghostToggle());
  const keepOff = await storage(p2);
  await c2.close();
  const { ctx: c3, page: p3 } = await open({ keep: keepOff });
  ok('desktop: and stay off once switched off',
     await p3.evaluate(() => document.getElementById('soloGhostDepth').value === '0'));
  await c3.close();

  // Phone: the panel row cycles off → beside board → exploring → off.
  const { ctx: c4, page: p4, errors } = await open({ width: 412, height: 915, phone: true });
  const cyc = await p4.evaluate(() => {
    visPanelOpen();
    const row = () => document.querySelector('#vis-ghost .vis-row');
    const chip = () => document.getElementById('pin-ghost');
    const snap = () => ({ st: visState('ghost'), chip: !!chip(), on: ghostIsOn(),
                          chipCls: chip() ? chip().className : '', word: row().querySelector('.vis-st').textContent });
    const out = [snap()];
    row().click(); out.push(snap());
    row().click(); out.push(snap());
    row().click(); out.push(snap());
    return out;
  });
  ok('phone: the ghost row is in the board-vision panel', await p4.evaluate(() => !!document.getElementById('vis-ghost')));
  ok('phone: starts off, no chip', cyc[0].st === 0 && !cyc[0].chip && !cyc[0].on, JSON.stringify(cyc[0]));
  ok('phone: one tap puts a chip beside the board, ghosts still off',
     cyc[1].st === 1 && cyc[1].chip && !cyc[1].on && /beside/.test(cyc[1].word), JSON.stringify(cyc[1]));
  ok('phone: a second tap switches them on (chip half-filled)',
     cyc[2].st === 2 && cyc[2].on && /\bpre\b/.test(cyc[2].chipCls) && /explor/.test(cyc[2].word), JSON.stringify(cyc[2]));
  ok('phone: a third tap takes them off the board entirely', cyc[3].st === 0 && !cyc[3].chip && !cyc[3].on,
     JSON.stringify(cyc[3]));
  const chipTap = await p4.evaluate(() => {
    const row = document.querySelector('#vis-ghost .vis-row');
    row.click(); row.click();                     // on, with a chip
    visPanelClose();
    document.getElementById('pin-ghost').click();  // chip: off, chip stays
    const a = { on: ghostIsOn(), chip: !!document.getElementById('pin-ghost') };
    document.getElementById('pin-ghost').click();  // and on again
    a.onAgain = ghostIsOn();
    // The panel's picker chooses the depth.
    visPanelOpen();
    const sel = document.querySelector('#vis-ghost select');
    sel.value = 'maia'; sel.dispatchEvent(new Event('change'));
    a.depth = document.getElementById('soloGhostDepth').value;
    a.hasOff = [...sel.options].some(o => o.value === '0');
    visPanelClose();
    return a;
  });
  ok('phone: the chip switches ghosts off and stays beside the board', !chipTap.on && chipTap.chip, JSON.stringify(chipTap));
  ok('phone: and on again', chipTap.onAgain);
  ok('phone: the panel picker sets the engine and depth', chipTap.depth === 'maia', chipTap.depth);
  ok('phone: the picker carries depths only (on/off is the row)', !chipTap.hasOff);
  const keepPhone = await storage(p4);
  ok('no page errors', errors.length === 0, errors.join('; '));
  await c4.close();
  const { ctx: c5, page: p5 } = await open({ width: 412, height: 915, phone: true, keep: keepPhone });
  const after = await p5.evaluate(() => ({ chip: !!document.getElementById('pin-ghost'), on: ghostIsOn(),
    depth: document.getElementById('soloGhostDepth').value }));
  ok('phone: chip and ghosts come back on the next visit', after.chip && after.on && after.depth === 'maia',
     JSON.stringify(after));
  const cleared = await p5.evaluate(() => { visClearAll(); return { chip: !!document.getElementById('pin-ghost'), on: ghostIsOn() }; });
  ok('phone: Clear all takes the ghosts off too', !cleared.chip && !cleared.on, JSON.stringify(cleared));
  await c5.close();
}

console.log('\n4    The last bot played comes back on the next visit');
{
  // A quick pick, a colour and a clock.
  const { ctx, page, errors } = await open();
  ok('a first visit starts on Flounder 600',
     await page.evaluate(() => document.getElementById('quickBotSel').value === '600'));
  await page.evaluate(() => {
    quickBotPick('1200'); botSetPlayerColor('black'); quickBotSetTime('5+0'); botStart();
  });
  await page.waitForTimeout(300);
  await page.evaluate(() => { botStop(); });
  const keep = await storage(page);
  ok('starting a game records the bot', !!keep.bm_lastBot);
  ok('no page errors', errors.length === 0, errors.join('; '));
  await ctx.close();
  const { ctx: c2, page: p2, errors: e2 } = await open({ keep });
  const q = await p2.evaluate(() => ({
    sel: document.getElementById('quickBotSel').value, elo: flounderSliderElo(), tab: botTab,
    color: document.getElementById('quickBotColor').value, time: document.getElementById('quickBotTime').value,
    tc: botSelectedTC, secs: TIME_CONTROLS[botSelectedTC] && TIME_CONTROLS[botSelectedTC].time,
  }));
  ok('the opponent is Flounder 1200 again, not 600', q.sel === '1200' && q.elo === 1200 && q.tab === 'sf', JSON.stringify(q));
  ok('playing as Black again', q.color === 'black', q.color);
  ok('at 5 minutes again', q.time === '5+0' && q.tc === 'custom' && q.secs === 300, JSON.stringify(q));
  ok('no page errors', e2.length === 0, e2.join('; '));

  // A builder config: the builder's own format, from the builder's own code.
  const built = await p2.evaluate(async () => {
    const f = document.getElementById('botModalFrame');
    for (let i = 0; i < 40 && typeof f.contentWindow.getBotConfig !== 'function'; i++) await new Promise(r => setTimeout(r, 100));
    const cfg = f.contentWindow.getBotConfig();
    cfg.engine = 'stockfish'; cfg.elo = 1700; cfg.flounderElo = 1700;
    cfg.cpBudget = 150; cfg.attractorValues = { attacker: 4 };
    cfg.botName = 'Memory Test';
    botApplyPanelConfig(cfg, true);
    botStart();
    return { elo: flounderSliderElo(), budget: window._bcpCpBudget };
  });
  await p2.waitForTimeout(300);
  await p2.evaluate(() => botStop());
  const keep2 = await storage(p2);
  await c2.close();
  const { ctx: c3, page: p3, errors: e3 } = await open({ keep: keep2 });
  const b = await p3.evaluate(() => ({
    elo: flounderSliderElo(), tab: botTab, budget: window._bcpCpBudget,
    attacker: (window._bcpAttractorValues || {}).attacker,
    name: document.getElementById('botNameInput').value,
    label: document.getElementById('quickBotSel').selectedOptions[0].textContent,
    hasCfg: !!window._lastAppliedBotConfig,
  }));
  ok('the builder bot is back: Flounder 1700', b.elo === 1700 && b.tab === 'sf', JSON.stringify(b));
  ok('with its personality', b.budget === 150 && b.attacker === 4, JSON.stringify(b));
  ok('and its name, which the picker shows', b.name === 'Memory Test' && b.label === 'Memory Test', JSON.stringify(b));
  ok('as the applied builder config (so Save bot still works)', b.hasCfg);
  // The builder shows the same bot when it is opened.
  await p3.evaluate(() => openBotModal());
  await p3.waitForTimeout(700);
  const panel = await p3.evaluate(() => {
    const c = document.getElementById('botModalFrame').contentWindow.getBotConfig();
    return { elo: c.flounderElo != null ? c.flounderElo : c.elo, engine: c.engine, budget: c.cpBudget };
  });
  ok('the builder opens on that bot, not on Flounder 600',
     panel.elo === 1700 && /stockfish|lcsf/.test(panel.engine), JSON.stringify(panel));
  ok('with its budget', panel.budget === 150, JSON.stringify(panel));
  await p3.evaluate(() => closeBotModal());
  // A quick pick on top of the builder bot keeps the personality and the pick.
  await p3.evaluate(() => { quickBotPick('800'); botStart(); });
  await p3.waitForTimeout(300);
  await p3.evaluate(() => botStop());
  const keep3 = await storage(p3);
  ok('no page errors', e3.length === 0, e3.join('; '));
  await c3.close();
  const { ctx: c4, page: p4 } = await open({ keep: keep3 });
  const c = await p4.evaluate(() => ({ elo: flounderSliderElo(), budget: window._bcpCpBudget }));
  ok('a quick pick on top of a builder bot: the new rating, the same personality',
     c.elo === 800 && c.budget === 150, JSON.stringify(c));
  await c4.close();
}

// Where things sit, top to bottom, while a review is up.
const reviewLayout = page => page.evaluate(() => {
  const box = id => { const el = document.getElementById(id); if (!el || !el.offsetParent) return null;
    const b = el.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom),
      left: Math.round(b.left), width: Math.round(b.width) }; };
  return {
    inReplay, atEnd: replayIdx === replayMoves.length, expanded: _distExpanded,
    cls: document.body.classList.contains('dist-review'),
    board: box('board-canvas-wrap'), controls: box('replayControls'), odds: box('distPanel'),
    oddsBody: box('distBody'), result: document.getElementById('replayResult').textContent,
    rematch: !!document.getElementById('replayRematchBtn').offsetParent,
    vh: innerHeight, over: document.documentElement.scrollHeight - innerHeight,
  };
});
const under = (a, b) => !!a && !!b && b.top >= a.bottom - 1;

console.log('\n5    A finished game opens its review on a phone');
{
  const { ctx, page, errors } = await open({ width: 412, height: 915, phone: true });
  ok('no Review on the bar before a game', await page.evaluate(() =>
    getComputedStyle(document.getElementById('pbReview')).display === 'none'));
  await finishGame(page);
  const rv = await reviewLayout(page);
  const bar = await page.evaluate(() => {
    const vis = id => { const el = document.getElementById(id); return !!el.offsetParent && getComputedStyle(el).display !== 'none'; };
    return { review: vis('pbReview'), rematch: vis('pbRematch'), resign: vis('pbResign') };
  });
  ok('the review opens by itself when the game ends, at the final position', rv.inReplay && rv.atEnd && !!rv.controls, JSON.stringify(rv));
  ok('saying how the game ended', /resigned/.test(rv.result), rv.result);
  ok('the game bar keeps Rematch, in place of Resign', bar.rematch && !bar.resign, JSON.stringify(bar));
  ok('and has no Review button while reviewing', !bar.review);
  ok('Maia’s odds are open, directly under the review controls', rv.expanded && rv.cls && under(rv.controls, rv.odds) &&
     rv.odds.top - rv.controls.bottom <= 12, JSON.stringify([rv.controls, rv.odds]));
  ok('as wide as the controls', Math.abs(rv.odds.width - rv.controls.width) <= 2, rv.odds.width + ' vs ' + rv.controls.width);
  ok('no page errors', errors.length === 0, errors.join('; '));
  await ctx.close();
}

console.log('\n6    A desktop game opens its review, with the odds under the controls');
{
  const { ctx, page, errors } = await open();
  await finishGame(page);
  const rv = await reviewLayout(page);
  ok('the review opens by itself when the game ends', rv.inReplay && rv.atEnd, JSON.stringify(rv));
  ok('saying how the game ended, with Rematch beside the controls', /resigned/.test(rv.result) && rv.rematch, rv.result);
  ok('Maia’s odds open, directly under the review controls', rv.expanded && under(rv.controls, rv.odds) &&
     rv.odds.top - rv.controls.bottom <= 12, JSON.stringify([rv.controls, rv.odds]));
  ok('the board’s width, like the controls', Math.abs(rv.odds.width - rv.controls.width) <= 2 &&
     Math.abs(rv.odds.width - rv.board.width) <= 4, JSON.stringify([rv.board, rv.controls, rv.odds]));
  ok('the board makes room: the odds are above the fold and the page does not scroll',
     rv.oddsBody.bottom <= rv.vh && rv.over <= 0, JSON.stringify([rv.oddsBody, rv.vh, rv.over]));
  // Stepping back keeps everything where it is.
  await page.evaluate(() => replayStep(-1));
  await page.waitForTimeout(300);
  const st = await reviewLayout(page);
  ok('stepping back a move moves nothing', JSON.stringify([st.board, st.controls, st.odds]) ===
     JSON.stringify([rv.board, rv.controls, rv.odds]), JSON.stringify([st.odds, rv.odds]));
  ok('a .pgn saved from the review keeps the result', await page.evaluate(() => _pgnResultToken()) === '0-1');
  // Rematch from the review plays the same bot again.
  await page.evaluate(() => document.getElementById('replayRematchBtn').click());
  await page.waitForTimeout(600);
  const rm = await page.evaluate(() => ({ inReplay, botActive, gameOver, moves: gameMovesAlgebraic.length,
    cls: document.body.classList.contains('dist-review'),
    controls: getComputedStyle(document.getElementById('replayControls')).display }));
  ok('Rematch leaves the review and starts the bot again', !rm.inReplay && rm.botActive && !rm.gameOver &&
     rm.controls === 'none' && !rm.cls, JSON.stringify(rm));
  await page.evaluate(() => { resign(); confirmResign(); });
  await page.waitForTimeout(300);
  await page.evaluate(() => exitReplay());
  await page.waitForTimeout(200);
  const ex = await page.evaluate(() => ({ cls: document.body.classList.contains('dist-review'), expanded: _distExpanded,
    order: getComputedStyle(document.getElementById('distPanel')).order }));
  ok('leaving the review puts the panel back in its place', !ex.cls && ex.order === '10', JSON.stringify(ex));
  ok('closed again, as it was before', !ex.expanded);
  ok('no page errors', errors.length === 0, errors.join('; '));
  await ctx.close();
}

console.log('\n7    An Expert-board game: its own review with the odds, or on the Visualization board');
{
  const { ctx, page, errors } = await open({ shell: 'pro' });
  ok('the Expert board shows no odds while playing', await page.evaluate(() =>
    getComputedStyle(document.getElementById('distPanel')).display === 'none'));
  await finishGame(page);
  const rv = await reviewLayout(page);
  ok('the Expert board opens its own review when the game ends',
     await page.evaluate(() => document.body.classList.contains('pro-mode')) && rv.inReplay && rv.atEnd, JSON.stringify(rv));
  ok('with Maia’s odds open under the review controls', rv.expanded && rv.cls && under(rv.controls, rv.odds), JSON.stringify([rv.controls, rv.odds]));
  ok('the page does not scroll', rv.over <= 0, 'over by ' + rv.over);
  // A piece picked up on the board in the review, then ◀: the pieces step too.
  // The pick-up previews on a copy of the board, and that copy used to stay
  // on screen while the move counter and the odds moved on (Dec 2026, Ben).
  {
    const shot = () => page.evaluate(() => {
      const c = document.getElementById('cv');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let h = 0; for (let i = 0; i < d.length; i += 97) h = (h * 31 + d[i]) | 0;
      return { h, idx: replayIdx, preview: !!previewBoard };
    });
    const box = await page.locator('#cv').boundingBox();
    await page.mouse.click(box.x + 6.5 * box.width / 8, box.y + 7.5 * box.height / 8);   // White's g1 knight
    await page.waitForTimeout(200);
    const s0 = await shot();
    await page.locator('#replayControls .replay-btn', { hasText: '◀' }).click();
    await page.waitForTimeout(300);
    const s1 = await shot();
    ok('a piece picked up in the review does not freeze the board: ◀ still moves the pieces',
       s1.idx === s0.idx - 1 && s1.h !== s0.h && !s1.preview, JSON.stringify([s0, s1]));
    await page.evaluate(() => replayGo(-1));
  }
  const b = await page.evaluate(() => {
    const el = document.getElementById('proReviewVisBtn');
    return { shown: !!el.offsetParent, text: el.textContent };
  });
  ok('and offers the same review on the Visualization board', b.shown && /overlays/.test(b.text), b.text);
  await page.evaluate(() => document.getElementById('proReviewVisBtn').click());
  await page.waitForTimeout(500);
  const r = await page.evaluate(() => ({
    pro: document.body.classList.contains('pro-mode'), inReplay, expanded: _distExpanded,
    cls: document.body.classList.contains('dist-review'),
    human: _distReviewCtx && _distReviewCtx.human, atEnd: replayIdx === replayMoves.length,
  }));
  ok('it switches to the Visualization board', !r.pro);
  ok('still in review, at the final position', r.inReplay && r.atEnd, JSON.stringify(r));
  ok('with the odds open under the controls there too', r.expanded && r.cls, JSON.stringify(r));
  ok('knowing which side the reviewer played', r.human === 'w', String(r.human));
  ok('with the Visualization board’s overlays back on (the Expert board used to wipe them)',
     await page.evaluate(() => IND.threats.pre && IND.counts.pre && IND.unprotected.pre));
  await ctx.close();

  // Stepping on the Expert board, then flipping the header switch, carries
  // the review across at the same move, with the odds reading it.
  const { ctx: c2, page: p2 } = await open({ shell: 'pro' });
  await finishGame(p2);
  await p2.evaluate(() => rebuildToReplayIdx(1));
  await p2.evaluate(() => document.getElementById('shellToggle').click());
  await p2.waitForTimeout(400);
  const f = await p2.evaluate(() => ({ inReplay, idx: replayIdx, expanded: _distExpanded,
    snap: !!_distPreMove, cls: document.body.classList.contains('dist-review') }));
  ok('the header switch carries an Expert-board review across, at the same move',
     f.inReplay && f.idx === 1, JSON.stringify(f));
  ok('and the odds have the position to read', f.snap && f.expanded && f.cls, JSON.stringify(f));
  ok('no page errors', errors.length === 0, errors.join('; '));
  await c2.close();
}

console.log('\n8    Expert board after a game: review controls, odds, then the overlay review, under the board');
for (const [w, h] of [[1440, 900], [1366, 657]]) {
  const { ctx, page, errors } = await open({ width: w, height: h, shell: 'pro' });
  // The side column's content, not its box: the box stretches to the board
  // column, which is taller in a review (controls, odds, row).
  const sideContent = () => page.evaluate(() => {
    const side = document.getElementById('proSide');
    const kids = [...side.children].filter(c => c.offsetParent);
    return Math.round(Math.max(...kids.map(c => c.getBoundingClientRect().bottom)) - side.getBoundingClientRect().top);
  });
  const before = await sideContent();
  await finishGame(page);
  const rv = await reviewLayout(page);
  const sideAfter = await sideContent();
  const r = await page.evaluate(() => {
    const row = document.getElementById('proPostGame');
    const rr = row.getBoundingClientRect();
    const side = document.getElementById('proSide');
    return {
      shown: getComputedStyle(row).display !== 'none', top: Math.round(rr.top), left: Math.round(rr.left), width: Math.round(rr.width),
      vis: !!document.getElementById('proReviewVisBtn').offsetParent,
      review: !!document.getElementById('proReviewBtn').offsetParent,
      rematch: !!document.getElementById('proRematchBtn').offsetParent,
      notInSide: ['proRematchBtn', 'proReviewBtn', 'proReviewVisBtn'].every(id => !side.contains(document.getElementById(id))),
      sideH: Math.round(side.scrollHeight),
    };
  });
  ok(w + 'x' + h + ': the review controls sit directly under the board', under(rv.board, rv.controls) &&
     Math.abs(rv.controls.left - rv.board.left) < 3, JSON.stringify([rv.board, rv.controls]));
  ok(w + 'x' + h + ': then the odds', under(rv.controls, rv.odds), JSON.stringify([rv.controls, rv.odds]));
  ok(w + 'x' + h + ': then the row, offering only the overlay review (Rematch is with the controls)',
     r.shown && r.vis && !r.review && !r.rematch && rv.rematch && r.top >= rv.odds.bottom - 1, JSON.stringify(r));
  ok(w + 'x' + h + ': none of them in the side column', r.notInSide);
  ok(w + 'x' + h + ': the side column grows by no more than a line after a game', sideAfter - before <= 60,
     before + ' → ' + sideAfter);
  ok(w + 'x' + h + ': the page does not scroll', rv.over <= 0, 'over by ' + rv.over);
  ok('no page errors', errors.length === 0, errors.join('; '));
  await ctx.close();
}
{
  // The Visualization board never shows the Expert row.
  const { ctx, page } = await open();
  await finishGame(page);
  ok('the Visualization board does not show the Expert row',
     await page.evaluate(() => getComputedStyle(document.getElementById('proPostGame')).display === 'none'));
  await ctx.close();
  // Phone, Expert board: under your clock, the review (with the result), the
  // odds, the row, then the move list.
  const { ctx: c2, page: p2 } = await open({ width: 412, height: 915, phone: true, shell: 'pro' });
  await finishGame(p2);
  const ph = await p2.evaluate(() => {
    const y = id => document.getElementById(id).getBoundingClientRect().top;
    return { clock: y('proPlayerBottom'), controls: y('replayControls'), odds: y('distPanel'), row: y('proPostGame'),
             notes: y('proNotationCard'), result: document.getElementById('replayResult').textContent,
             over: document.documentElement.scrollWidth - innerWidth };
  });
  ok('phone, Expert board: your clock, the review and its result, the odds, the row, then the move list',
     ph.clock < ph.controls && ph.controls < ph.odds && ph.odds < ph.row && ph.row < ph.notes && /resigned/.test(ph.result),
     JSON.stringify(ph));
  ok('phone, Expert board: no sideways scroll', ph.over <= 0, String(ph.over));
  await c2.close();
}


console.log('\n9    Bots take a draw unless more than 200 cp ahead');
{
  const { ctx, page, errors } = await open();
  const d = await page.evaluate(async () => {
    const f = document.getElementById('botModalFrame');
    for (let i = 0; i < 40 && typeof f.contentWindow.getBotConfig !== 'function'; i++) await new Promise(r => setTimeout(r, 100));
    const w = f.contentWindow;
    const cfg = w.getBotConfig();
    const out = { start: [botAcceptDraws, botDrawAcceptMargin],
                  builder: [cfg.acceptDraws, cfg.drawAcceptMarginCp, cfg.drawDefaults] };
    // An old config on the old untouched default: off, 50 cp, no marker.
    const old = Object.assign({}, cfg, { acceptDraws: false, drawAcceptMarginCp: 50 });
    delete old.drawDefaults;
    botApplyPanelConfig(old, true);
    out.oldDefault = [botAcceptDraws, botDrawAcceptMargin];
    w.applyBotConfig(old);
    out.oldInBuilder = [w.document.getElementById('cb-draw-accept').checked, +w.document.getElementById('r-draw-margin').value];
    // An old config that chose its margin keeps it.
    const chosen = Object.assign({}, old, { acceptDraws: true, drawAcceptMarginCp: 120 });
    botApplyPanelConfig(chosen, true);
    out.oldChosen = [botAcceptDraws, botDrawAcceptMargin];
    // A new config that switched accepting off keeps it off.
    botApplyPanelConfig(Object.assign({}, cfg, { acceptDraws: false, drawAcceptMarginCp: 200, drawDefaults: 2 }), true);
    out.newOff = botAcceptDraws;
    // The Drawmeister takes one from further ahead than anyone.
    w._applyPersonality('drawmeister');
    out.drawmeister = +w.document.getElementById('r-draw-margin').value;
    return out;
  });
  ok('a fresh page: bots accept draws, up to 200 cp ahead', d.start[0] === true && d.start[1] === 200, JSON.stringify(d.start));
  ok('the builder starts the same way, and marks it', d.builder[0] === true && d.builder[1] === 200 && d.builder[2] === 2,
     JSON.stringify(d.builder));
  ok('an old bot on the old default (off, 50 cp) gets the new one', d.oldDefault[0] === true && d.oldDefault[1] === 200,
     JSON.stringify(d.oldDefault));
  ok('and the builder shows it that way', d.oldInBuilder[0] === true && d.oldInBuilder[1] === 200, JSON.stringify(d.oldInBuilder));
  ok('an old bot whose margin was chosen keeps it', d.oldChosen[0] === true && d.oldChosen[1] === 120, JSON.stringify(d.oldChosen));
  ok('a new bot set to refuse draws still refuses', d.newOff === false);
  ok('the Drawmeister accepts from up to 300 cp ahead', d.drawmeister === 300, String(d.drawmeister));

  // The decision itself, either side of the line, on the bot's perceived eval.
  const decide = async (adv) => {
    await page.evaluate((adv) => {
      const c = document.getElementById('botModalFrame').contentWindow.getBotConfig();
      botApplyPanelConfig(Object.assign(c, { acceptDraws: true, drawAcceptMarginCp: 200, drawDefaults: 2, tcTime: 0 }), true);
      botStart();
      window.botPerceivedAdvantageCp = async () => adv;
      window.botEvalAdvantageCp = async () => adv;
    }, adv);
    await page.waitForTimeout(300);
    // A bot mid-move defers the offer (retries in 1.5 s), so offer once it has
    // moved — otherwise the result is read before the decision is made.
    await page.waitForFunction(() => !botThinking, null, { timeout: 15000 });
    await page.evaluate(() => botConsiderDrawOffer());
    await page.waitForFunction(() => !_botDrawConsidering, null, { timeout: 10000 });
    return page.evaluate(() => ({ over: gameOver, msg: gameOverMsg }));
  };
  const at150 = await decide(150);
  ok('150 cp ahead: the bot takes the draw', at150.over && /draw|½/i.test(at150.msg), JSON.stringify(at150));
  const at250 = await decide(250);
  ok('250 cp ahead: it plays on', !at250.over, JSON.stringify(at250));
  const atMinus = await decide(-300);
  ok('behind: it takes the draw', atMinus.over, JSON.stringify(atMinus));
  ok('no page errors', errors.length === 0, errors.join('; '));
  await ctx.close();
}

console.log('\n10   Offering a draw asks first');
for (const where of ['desktop', 'phone', 'expert']) {
  const opts = where === 'phone' ? { width: 412, height: 915, phone: true }
             : where === 'expert' ? { shell: 'pro' } : {};
  const { ctx, page, errors } = await open(opts);
  await page.evaluate(() => {
    quickBotPick('600'); botSetPlayerColor('white'); botStart();
    // Count offers that actually reach the bot, rather than letting it decide.
    window.__offers = 0;
    window.botConsiderDrawOffer = async () => { window.__offers++; };
  });
  await page.waitForTimeout(400);
  const sel = where === 'phone' ? '#pbDraw' : where === 'expert' ? '#proDrawBtn' : '#gameActions .draw-btn';
  await page.click(sel);
  await page.waitForTimeout(150);
  const asked = await page.evaluate(() => {
    const o = document.getElementById('drawOverlay');
    const b = document.getElementById('board-canvas-wrap').getBoundingClientRect();
    const r = o ? o.getBoundingClientRect() : null;
    return { shown: !!o && getComputedStyle(o).display !== 'none', offers: window.__offers,
             overBoard: !!r && Math.abs(r.width - b.width) < 3 && Math.abs(r.top - b.top) < 3,
             text: o ? o.textContent : '' };
  });
  ok(where + ': the draw button asks before offering', asked.shown && asked.offers === 0, JSON.stringify(asked));
  ok(where + ': over the board, like Resign', asked.overBoard);
  ok(where + ': and says what it will do', /Offer a draw\?/.test(asked.text) && /Cancel/.test(asked.text), asked.text);
  await page.click('#drawOverlay button:last-child');   // Cancel
  await page.waitForTimeout(150);
  const cancelled = await page.evaluate(() => ({ gone: getComputedStyle(document.getElementById('drawOverlay')).display === 'none',
                                                 offers: window.__offers, live: !gameOver }));
  ok(where + ': Cancel closes it and offers nothing', cancelled.gone && cancelled.offers === 0 && cancelled.live, JSON.stringify(cancelled));
  await page.click(sel);
  await page.waitForTimeout(150);
  await page.click('#drawOverlay button:first-child');  // Yes
  await page.waitForTimeout(150);
  const sent = await page.evaluate(() => ({ gone: getComputedStyle(document.getElementById('drawOverlay')).display === 'none',
                                            offers: window.__offers }));
  ok(where + ': Yes makes the offer, once', sent.gone && sent.offers === 1, JSON.stringify(sent));
  // A game that ends while the question is up takes the question with it.
  await page.click(sel);
  await page.waitForTimeout(150);
  await page.evaluate(() => { gameOver = true; gameOverMsg = 'test'; updatePlayerBoxes(); showRematchBtn(true); });
  await page.waitForTimeout(150);
  ok(where + ': the question goes when the game ends under it',
     await page.evaluate(() => getComputedStyle(document.getElementById('drawOverlay')).display === 'none'));
  ok(where + ': no page errors', errors.length === 0, errors.join('; '));
  await ctx.close();
}
{
  // Resign kept its confirm through the shared overlay, and the two never stack.
  const { ctx, page } = await open();
  await page.evaluate(() => { quickBotPick('600'); botSetPlayerColor('white'); botStart(); });
  await page.waitForTimeout(400);
  const r = await page.evaluate(() => {
    offerDraw();
    resign();
    const vis = id => { const e = document.getElementById(id); return !!e && getComputedStyle(e).display !== 'none'; };
    const out = { draw: vis('drawOverlay'), resign: vis('resignOverlay'), live: !gameOver };
    document.querySelector('#resignOverlay button:first-child').click();
    out.resigned = gameOver && /resigned/.test(gameOverMsg);
    return out;
  });
  ok('Resign still asks first, and replaces an open draw question', !r.draw && r.resign && r.live, JSON.stringify(r));
  ok('and Yes still resigns', r.resigned);
  await ctx.close();
}

await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
