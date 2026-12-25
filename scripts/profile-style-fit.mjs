// Where the Style Fit time goes: Maia calls vs the per-control signal runs.
//   node scripts/profile-style-fit.mjs <games.ndjson> [appUrl] [nGames]
import fs from 'fs';
import { chromium } from 'playwright';
const body = fs.readFileSync(process.argv[2], 'utf8'), APP = (process.argv[3] || 'http://localhost:3100/') + '?stylefit', N = +(process.argv[4] || 3);
const all = body.split('\n').filter(Boolean).map(l => JSON.parse(l));
const browser = await chromium.launch();
const page = await browser.newPage();
page.on('pageerror', e => console.log('pageerror', String(e)));
await page.route('https://lichess.org/api/games/user/**', r => r.fulfill({ status: 200, contentType: 'application/x-ndjson', body: all.map(g => JSON.stringify(g)).join('\n') + '\n' }));
await page.goto(APP);
await page.waitForSelector('#sfUser', { timeout: 30000 });
const out = await page.evaluate(async (N) => {
  const t = { maia: 0, maiaN: 0, sig: 0, sigN: 0 };
  const m0 = window.maia3GetMoveProbs, a0 = window.applyMoveAttractors;
  window.maia3GetMoveProbs = async function () { const s = performance.now(); try { return await m0.apply(this, arguments); } finally { t.maia += performance.now() - s; t.maiaN++; } };
  window.applyMoveAttractors = function () { const s = performance.now(); try { return a0.apply(this, arguments); } finally { t.sig += performance.now() - s; t.sigN++; } };
  if (!_maiaReady) { await maiaDownloadModel(); const t0 = Date.now(); while (!_maiaReady && Date.now() - t0 < 180000) await new Promise(r => setTimeout(r, 500)); }
  const book = await styleFitBook();
  const r = await styleFitFetchGames('X', N, 'blitz', '', null, null, []);
  window._bcpCustomControls = [];
  const G = r.games.slice(0, N);
  const time = async (f) => { const s = performance.now(); const R = await f(); return { R, ms: Math.round(performance.now() - s) }; };
  const seq = (lane) => async () => { const R = []; for (const g of G) R.push((await styleFitRowsForGame(g, book, lane)).rows); return R; };
  const single = await time(async () => { const b0 = window.maia3GetMoveProbsBatch;
    window.maia3GetMoveProbsBatch = async (items) => { const o = []; for (const it of items) o.push(await m0(it.fen, it.elo)); return o; };
    try { return await seq()(); } finally { window.maia3GetMoveProbsBatch = b0; } });
  const batched = await time(seq());
  const lanes = [undefined]; for (let k = 1; k < 4; k++) { const l = await maiaExtraLane(); if (l) lanes.push(l); }
  const pooled = await time(async () => { const R = new Array(G.length); let next = 0;
    await Promise.all(lanes.map(async (lane) => { while (next < G.length) { const i = next++; R[i] = (await styleFitRowsForGame(G[i], book, lane)).rows; } })); return R; });
  lanes.forEach(l => l && maiaLaneClose(l));
  const cmp = (A, B) => { let same = true, maxDiff = 0;
    A.forEach((rows, gi) => { const o = B[gi]; if (rows.length !== o.length) same = false;
      rows.forEach((x, i) => { const y = o[i]; if (!y || x.played !== y.played || x.moves.join() !== y.moves.join()) { same = false; return; }
        x.moves.forEach(m => { maxDiff = Math.max(maxDiff, Math.abs((x.p[m] || 0) - (y.p[m] || 0))); });
        Object.keys(x.sig).forEach(k => x.sig[k].forEach((v, q) => { maxDiff = Math.max(maxDiff, Math.abs(v - y.sig[k][q])); })); }); });
    return { same, maxDiff }; };
  const rows = single.R.reduce((a, b) => a + b.length, 0);
  const res = { games: G.length, rows, singleMs: single.ms, batchedMs: batched.ms, pooledMs: pooled.ms, lanes: lanes.length,
    batchedVsSingle: cmp(batched.R, single.R), pooledVsSingle: cmp(pooled.R, single.R) };
  window.maia3GetMoveProbs = m0; window.applyMoveAttractors = a0;
  return res;
}, N);
console.log(JSON.stringify(out));
await browser.close();
