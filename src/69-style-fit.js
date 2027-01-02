// Style Fit (beta) — "How fast is my computer?" (Dec 2026, Ben).
//
// Style Fit reads a Lichess player's games and fits the Bot Builder's controls
// to them (design + results: the Style Fit project brief). The slow part is
// Maia 3 on every position of every game, so before anyone starts, this times
// it here, on their own machine, and says how long 150, 250 or 500 games will
// take. 150 games is the point where a profile is usable; 500 is stable.
//
// BETA: opened from the Bot Builder's "Create a player doppelganger" button
// (openStyleFit), or with ?stylefit on the page address.
//
// How the estimate is made: Maia 3 is timed on STYLEFIT_BENCH_FENS (a real
// spread of middlegame positions), taking the median of the timed runs after
// two warm-ups. Each position then also needs the control signals; measured
// in-page at 50–240 ms, median about 120, so that is added as a fixed figure
// rather than timed (it needs a game to run against). Positions per game are
// the player's own moves, about 30 in blitz (the 1,000-game runs gave 17,000
// to 33,000 positions). The estimate is for the browser; a native run is
// several times faster, which is why a server option is discussed.
const STYLEFIT_BENCH_FENS = [
  "r1bqk2r/pp2pp2/2np2pb/2p4p/4P2P/2NPQN2/PPP1BPP1/2KR3R w kq - 0 1",
  "r2qkr2/pp2p1b1/2npb1p1/2pN2Pp/2P1P2P/3PQ3/PP2B1P1/2KR3R w q - 0 1",
  "r3kr2/pp2p1b1/2np2p1/2pP2Pp/2P3PP/1P1PQ3/P1R1B3/q1K4R w q - 0 1",
  "r3kr2/p3p1b1/2ppQ1p1/2p3PP/2P4q/1P1P4/P1R1B3/4K3 w q - 0 1",
  "r2qk2r/pp1nbpp1/2pp1nb1/4p1p1/2B1P3/2NPBN1P/PPPQ1P2/2KR3R w kq - 0 1",
  "r2q1rk1/pp2bpp1/2pp2b1/4P1Nn/2B1P2P/2N1Q3/PPP2P2/2KR3R w - - 0 1",
  "r3r1k1/p4Np1/2pP1b2/qp2Pb1n/2B2P1P/2N2Q2/PPP5/2KR3R w - b6 0 1",
  "r2r2k1/p2P2p1/2p2n2/qp4N1/5P1P/2N2Q2/PPP5/2KR3R w - - 0 1",
  "3r4/p2P3k/5p2/qp6/5P1P/2N5/PPP5/2KR3R w - - 0 1",
  "2kr2r1/ppp1qp1p/3p4/4P3/4n3/2P5/PP2B1PP/RN1Q1RK1 b - - 0 1",
  "1k3rr1/pppRqp1p/8/6n1/4p1B1/N1P5/PP2Q1PP/5RK1 b - - 0 1",
  "r3k2r/ppp1nppp/3qb3/4N3/2B2P2/P1nP4/1PPQ2PP/R3K2R w KQkq - 0 1",
  "2kr1b1r/ppp1pppp/8/4Pq2/4p3/1P2P3/PBP1QPPP/R4RK1 b - - 0 1",
  "2kr3r/pppq1ppp/2np1b2/4p2b/Q1B1P3/2PPBN1P/PP3PP1/R3K2R b KQ - 0 1",
  "2kr3r/2p2p1p/2pp1b2/4p1pb/4P3/2PPBN1P/PP3PP1/R3K2R b KQ - 0 1",
  "2kr3r/2p2p2/2ppbb2/4p3/P3P2p/2PPBP2/1P1NK1P1/R6R b - a3 0 1",
  "3r3r/2p2p2/k1ppbb2/P3p3/1P2P3/2PPBP2/3NK3/R6R b - b3 0 1",
  "5r1r/2p1b3/k1p1b3/P3p3/1P2Pp2/2PP1N2/4KB2/5R1R b - - 0 1",
  "8/2p1b3/k1p1b3/P3N3/1P2Pp2/2PP4/4K3/6B1 b - - 0 1",
  "8/2p5/2p5/Pk6/1P1BP1b1/2PPKp2/8/8 b - - 0 1",
  "8/P1p5/2b5/2B5/1P2PK2/1kPP4/8/8 b - - 0 1",
  "b3Q3/2p5/8/1kB5/1P3K2/8/8/8 b - - 0 1",
  "8/1bp5/2k5/2B5/1P1K4/8/6Q1/8 b - - 0 1",
  "5B2/2Q5/1P6/8/3K4/8/8/2k5 b - - 0 1"
];
const STYLEFIT_SIGNAL_MS = 120;        // per position, see above
const STYLEFIT_POSITIONS_PER_GAME = 30;
const STYLEFIT_GAME_COUNTS = [150, 250, 500, 750, 1000];

// Times Maia 3 on the bench positions. Resolves { maiaMs, perPositionMs,
// runs } and calls onProgress(done, total). Throws if Maia cannot be loaded.
async function styleFitTimeMaia(onProgress) {
  if (!_maiaReady) {
    // The download and load run in the worker: ask once, then wait for the
    // ready flag (up to 3 minutes: the model is 23 MB).
    if (_maiaStatus !== 'downloading' && _maiaStatus !== 'loading') await maiaDownloadModel();
    const t0 = Date.now();
    while (!_maiaReady && Date.now() - t0 < 180000) {
      if (_maiaStatus === 'error') break;
      if (onProgress) onProgress(0, 1, 'Loading Maia (' + (_maiaStatus || 'starting') + ')');
      await new Promise(function (r) { setTimeout(r, 500); });
    }
    if (!_maiaReady) throw new Error('Maia 3 did not load');
  }
  const fens = STYLEFIT_BENCH_FENS;
  const total = fens.length + 2;
  const times = [];
  for (let i = 0; i < total; i++) {
    const fen = fens[i % fens.length];
    const t0 = performance.now();
    await maia3GetMoveProbs(fen, 1600);
    const dt = performance.now() - t0;
    if (i >= 2) times.push(dt);          // the first two warm the model up
    if (onProgress) onProgress(i + 1, total);
  }
  times.sort((a, b) => a - b);
  const maiaMs = times[Math.floor(times.length / 2)];
  return { maiaMs, perPositionMs: maiaMs + STYLEFIT_SIGNAL_MS, runs: times.length };
}

// "about 25 minutes", "about 2 hours 10 minutes".
function styleFitFormatDuration(ms) {
  const mins = Math.max(1, Math.round(ms / 60000));
  if (mins < 60) return 'about ' + mins + ' minute' + (mins === 1 ? '' : 's');
  const h = Math.floor(mins / 60), m = mins % 60;
  return 'about ' + h + ' hour' + (h === 1 ? '' : 's') + (m >= 5 ? ' ' + (Math.round(m / 5) * 5) + ' minutes' : '');
}

// The estimate for each game count, from a styleFitTimeMaia result.
function styleFitEstimates(t) {
  return STYLEFIT_GAME_COUNTS.map(function (n) {
    const ms = n * STYLEFIT_POSITIONS_PER_GAME * t.perPositionMs;
    return { games: n, ms: ms, text: styleFitFormatDuration(ms) };
  });
}

// The speed check inside the window: time this computer, list the estimates.
async function styleFitSpeedCheck(box) {
  const go = box.querySelector('#sfSpeedGo'), body = box.querySelector('#sfSpeedBody');
  go.disabled = true;
  body.hidden = false;
  body.textContent = 'Loading Maia and timing it\u2026';
  try {
    const t = await styleFitTimeMaia(function (d, n, note) { body.textContent = (note || 'Timing Maia: ' + d + ' of ' + n) + '\u2026'; });
    const rows = styleFitEstimates(t).map(function (r) {
      return '<tr><td>' + r.games + ' games</td><td>' + r.text + '</td></tr>';
    }).join('');
    body.innerHTML = 'About <b>' + Math.round(t.perPositionMs) + ' ms</b> per move on this computer. Time to analyse:' +
      '<table class="sf-times">' + rows + '</table>' +
      '<div class="bf-note">The actual analysis may be faster than this, especially on a computer with several processor cores.</div>';
    window._styleFitSpeed = t;
  } catch (e) {
    body.textContent = 'Could not time Maia: ' + (e && e.message ? e.message : e);
  }
  go.disabled = false;
  go.textContent = 'Check again';
}

// A row of buttons standing in for a dropdown (the Blindfold window's way):
// every choice is named and one press away. The select stays in the page,
// out of sight, and holds the value.
function styleFitSegments(sel) {
  const seg = document.createElement('div');
  seg.className = 'bf-seg';
  seg.setAttribute('role', 'group');
  seg.setAttribute('aria-label', sel.getAttribute('aria-label') || '');
  const paint = function () {
    Array.prototype.forEach.call(seg.children, function (b) { b.setAttribute('aria-pressed', String(b.dataset.v === sel.value)); });
  };
  Array.prototype.forEach.call(sel.options, function (o) {
    const b = document.createElement('button');
    b.type = 'button'; b.dataset.v = o.value; b.textContent = o.getAttribute('data-short') || o.text;
    b.onclick = function () { sel.value = o.value; paint(); };
    seg.appendChild(b);
  });
  sel.addEventListener('change', paint);
  sel.parentNode.insertBefore(seg, sel);
  paint();
}

// ── The analysis ────────────────────────────────────────────────────────────
// Games from Lichess → one row per move the player made (Maia's probabilities
// for every legal move, and every control's signal on the likely ones) → the
// fitter (69-style-fit-fitter.js) → a report of how the player differs from
// Maia, control by control, for all moves and for each part of the game. It
// uses the page's own engine, so what the report calls "Pawn grabber" is
// exactly what the Bot Builder's slider does.
//
// Which moves count. A move inside a named opening line (data/eco.tsv) says
// nothing about the player: everyone matches Maia there. So moves inside the
// book are left out, and so is the move that first leaves it (the player's
// own departure picks itself for being a departure: the research found that
// biases the fit). Every move after that counts, however early; the research
// found those early out-of-book moves the most informative of all.

const STYLEFIT_OPEN_PLY = 20;     // before this, an out-of-book move is "opening"
const STYLEFIT_END_MATERIAL = 26; // both sides' pieces (not pawns) at or under this → endgame
const STYLEFIT_TP_SHARE = 0.15;   // under this share of the starting clock (and 10 s) = time pressure
const STYLEFIT_MIN_ROWS = 300;    // fewest moves a part of the game needs to be fitted

// What each control's two ends are called (negative end first), as the
// builder's sliders label them; pieces are "moves it less / more".
const STYLEFIT_ENDS = {
  tension: ['Defuser', 'Tension seeker'], spacecadet: ['Space waster', 'Space cadet'],
  fortkx: ['Glass cannon', 'Fort Knox'], trade: ['Trade avoider', 'Trade seeker'],
  structure: ['Loose', 'Rigid'], attacker: ['Peacemaker', 'Attacker'],
  grabber: ['Principled', 'Pawn grabber'], kingsafety: ['Bravado', 'King safety'],
  prophylaxis: ['Own plans', 'Prophylaxis'],
};
function styleFitDirection(feat, z) {
  const e = STYLEFIT_ENDS[feat];
  if (e) return z < 0 ? e[0] : e[1];
  return z < 0 ? 'moves the ' + feat + ' less' : 'moves the ' + feat + ' more';
}

const _sfSqName = function (sq) { const rc = sqRC(sq); return 'abcdefgh'[rc.c] + (8 - rc.r); };

// The opening book as a position index: key (piece placement, side, castling;
// en passant ignored, as the engine's repetition key does) → { fams, cont }.
// fams = the opening families that pass through it, cont = a named line goes on.
let _sfBook = null;
async function styleFitBook() {
  if (_sfBook) return _sfBook;
  const resp = await fetch('/data/eco.tsv');
  if (!resp.ok) throw new Error('The opening list did not load (' + resp.status + ').');
  const lines = (await resp.text()).split('\n').slice(1);
  const idx = new Map();
  const keyOf = function (bd, tn, cst, ep) { return boardToFen(bd, tn, cst, ep).split(' ').slice(0, 3).join(' '); };
  const startKey = function () {
    const bd = parseFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
    return keyOf(bd, 'w', { wK: true, wQ: true, bK: true, bQ: true }, -1);
  };
  const famPlies = {};   // family -> plies in its longest named line
  const touch = function (k, fam, cont, eco, name, isEnd) {
    let e = idx.get(k);
    if (!e) { e = { fams: new Set(), cont: false, eco: null, name: null, endEco: null, endName: null }; idx.set(k, e); }
    e.fams.add(fam); if (cont) e.cont = true;
    if (isEnd && !e.endName) { e.endEco = eco; e.endName = name; }
    if (!e.name) { e.eco = eco; e.name = name; }
  };
  let n = 0;
  for (const ln of lines) {
    const f = ln.split('\t'); if (f.length < 3) continue;
    const fam = f[1].split(':')[0].trim();
    const sans = f[2].replace(/\d+\./g, ' ').split(/\s+/).filter(Boolean);
    let bd = parseFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'), tn = 'w', ep = -1,
        cst = { wK: true, wQ: true, bK: true, bQ: true };
    famPlies[fam] = Math.max(famPlies[fam] || 0, sans.length);
    touch(startKey(), fam, sans.length > 0, f[0], f[1], sans.length === 0);
    for (let i = 0; i < sans.length; i++) {
      const mv = algebraicToMove(sans[i], bd, tn, ep, cst);
      if (!mv) break;
      const ne = computeEP(mv.from, mv.to, bd); cst = updateCastling(mv.from, mv.to, bd[mv.from], cst);
      bd = applyMove(mv.from, mv.to, bd, ep, mv.promo || 'Q'); ep = ne; tn = tn === 'w' ? 'b' : 'w';
      touch(keyOf(bd, tn, cst, ep), fam, i < sans.length - 1, f[0], f[1], i === sans.length - 1);
    }
    if (++n % 400 === 0) await new Promise(function (r) { setTimeout(r, 0); });
  }
  _sfBook = { idx: idx, keyOf: keyOf, famPlies: famPlies };
  return _sfBook;
}

// The player's standard games from Lichess, newest first, as
// { id, createdAt, uci[], san[], side, elo:{w,b}, initial, clocks, judg }. A
// token is optional (it raises Lichess's rate limit). clocks and Lichess's own
// analysis come along when the game has them: they let the report split out
// time trouble and mistakes.
//
// Lichess may end the stream before `max` games (rate limiting, a dropped
// connection), so this asks again for the games OLDER than the oldest one it
// has (`until`), skipping any it already holds, until it has `max` or Lichess
// has no more to give. `have` lets a later call carry on from an earlier one.
// Resolves { games, short } — short = fewer than asked for.
async function styleFitFetchGames(user, max, speed, token, onProgress, signal, have, kind) {
  const games = have ? have.slice() : [], seen = new Set(games.map(function (g) { return g.id; }));
  let until = games.length ? Math.min.apply(null, games.map(function (g) { return g.createdAt; })) - 1 : null;
  let empty = 0, waits = 0, lastErr = null;
  // what Lichess actually did, shown if the count comes up short
  const stat = { requests: 0, sent: 0, other: 0, unreadable: 0, status: null, token: !!token };
  const headers = { Accept: 'application/x-ndjson' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const take = function (line, st) {
    if (!line.trim()) return;
    const g = JSON.parse(line);
    if (g.createdAt != null && (st.oldest == null || g.createdAt < st.oldest)) st.oldest = g.createdAt;
    st.seen++;
    if (seen.has(g.id)) return;
    seen.add(g.id); st.fresh++; stat.sent++;
    if ((g.variant && g.variant !== 'standard') || g.initialFen) { stat.other++; return; }   // a game from a set-up position is not a normal opening
    const wn = g.players && g.players.white && g.players.white.user && g.players.white.user.name;
    const side = wn && wn.toLowerCase() === user.toLowerCase() ? 'w' : 'b';
    const san = (g.moves || '').split(' ').filter(Boolean);
    const uci = styleFitSanToUci(san);
    if (!uci) { stat.unreadable++; return; }
    let judg = null;
    if (g.analysis && g.analysis.length) {
      judg = g.analysis.map(function (a) { return a && a.judgment ? a.judgment.name : null; });
    }
    const res = !g.winner ? 'd' : (g.winner === 'white') === (side === 'w') ? 'w' : 'l';
    games.push({ id: g.id, createdAt: g.createdAt || 0, uci: uci, san: san, side: side, res: res,
      elo: { w: (g.players.white.rating || 1500), b: (g.players.black.rating || 1500) },
      initial: g.clock ? g.clock.initial : null, clocks: g.clocks || null, judg: judg });
    if (onProgress) onProgress(games.length);
  };
  for (let round = 0; games.length < max && round < 40; round++) {
    const url = 'https://lichess.org/api/games/user/' + encodeURIComponent(user) +
      '?max=' + Math.max(20, max - games.length + 5) + (kind === 'casual' ? '&rated=false' : kind === 'both' ? '' : '&rated=true') + '&perfType=' + encodeURIComponent(speed) +
      '&moves=true&tags=false&opening=false&clocks=true&evals=true&sort=dateDesc' + (until != null ? '&until=' + until : '');
    const st = { oldest: null, seen: 0, fresh: 0 };
    let res;
    stat.requests++;
    try { res = await fetch(url, { headers: headers, signal: signal }); } catch (e) { lastErr = e; break; }
    stat.status = res.status;
    if (res.status === 404) throw new Error('Lichess has no player called ' + user);
    if (res.status === 429) {
      // Asked to slow down: wait a minute and go on, three times at most.
      if (++waits > 3) { lastErr = new Error('Lichess asked for a pause (too many requests).'); break; }
      if (onProgress) onProgress(games.length, 'Lichess asked for a pause; waiting a minute\u2026');
      await new Promise(function (r) { setTimeout(r, 60000); });
      round--; continue;
    }
    if (!res.ok) { if (!games.length) throw new Error('Lichess answered ' + res.status); lastErr = new Error('Lichess answered ' + res.status); break; }
    try {
      const reader = res.body.getReader(), dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        buf += dec.decode(r.value, { stream: true });
        let k;
        while ((k = buf.indexOf('\n')) >= 0) { take(buf.slice(0, k), st); buf = buf.slice(k + 1); }
      }
      take(buf, st);
    } catch (e) { lastErr = e; }   // a dropped stream: what arrived counts, and the next round goes on from it
    if (st.fresh === 0) { if (++empty >= 2) break; } else empty = 0;
    if (st.oldest == null) break;
    until = st.oldest - 1;
    if (games.length < max) await new Promise(function (r) { setTimeout(r, 1500); });
  }
  return { games: games.slice(0, max), short: games.length < max, error: lastErr, stat: stat };
}

// SAN moves → UCI by replaying them on the page's own rules; null if one fails.
// (parseFen sets the page's turn / castling / en-passant globals as a side
// effect; styleFitAnalyse puts them back.)
function styleFitSanToUci(sans) {
  let bd = parseFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'), tn = 'w', ep = -1,
      cst = { wK: true, wQ: true, bK: true, bQ: true };
  const out = [];
  for (const san of sans) {
    const mv = algebraicToMove(san, bd, tn, ep, cst);
    if (!mv) return null;
    out.push(_sfSqName(mv.from) + _sfSqName(mv.to) + (mv.promo ? mv.promo.toLowerCase() : ''));
    const ne = computeEP(mv.from, mv.to, bd); cst = updateCastling(mv.from, mv.to, bd[mv.from], cst);
    bd = applyMove(mv.from, mv.to, bd, ep, mv.promo || 'Q'); ep = ne; tn = tn === 'w' ? 'b' : 'w';
  }
  return out;
}

// Both sides' pieces other than pawns and kings, as points (Q9 R5 B3 N3).
function _sfMaterial(bd) {
  const v = { Q: 9, R: 5, B: 3, N: 3 };
  let t = 0;
  for (const sq in bd) { const p = bd[sq]; if (p && v[p.piece]) t += v[p.piece]; }
  return t;
}

// One game → { rows, rec }. rows: each move the player made after the book
// ended (see the note above), with the part of the game it belongs to.
// rec: how the game left the book, for the opening report.
// Mirrors scripts/extract.mjs of the research, which the fitter was checked on.
// Where a move sits in Maia's distribution: the share of Maia's probability held by
// moves at most as likely as it (ties included). "In the lowest 10%" = that share
// is 0.10 or less. Returns, for each level the played move reaches, the moves that
// are in that tail too (the played one among them), or null.
function styleFitTailSets(p, played) {
  const ms = Object.keys(p);
  const cum = {};
  ms.forEach(function (m) { let c = 0; ms.forEach(function (o) { if (p[o] <= p[m]) c += p[o]; }); cum[m] = c; });
  const tot = ms.reduce(function (a, m) { return a + p[m]; }, 0) || 1;
  const at = function (lvl) {
    if (cum[played] == null || cum[played] / tot > lvl) return null;
    const T = ms.filter(function (m) { return cum[m] / tot <= lvl; });
    return T.length >= 2 ? T : null;   // one move alone says nothing about preference
  };
  return { t10: at(0.10), t5: at(0.05) };
}

const STYLEFIT_BATCH = 32;   // positions per Maia call
const STYLEFIT_CHECK_NODES = 250000;   // per position: the early-move check

// The site's small Stockfish reports smaller numbers than the full engine for
// the same position, more so the bigger they are (measured on 342 early moves:
// a hung piece read -4 where the full engine read -9.8), so mistakes slipped
// under the line. This puts its numbers back on the usual scale.
const styleFitFullScale = function (cp) {
  return Math.max(-1000, Math.min(1000, Math.round(cp * (1 + Math.min(Math.abs(cp), 400) / 400))));
};

// A Stockfish of the report's own, so the board's engine is left alone.
// ask(fen) resolves { cp, best } for the side to move.
function styleFitEngine() {
  return new Promise(function (resolve, reject) {
    const w = new Worker(SF_LOCAL);
    let line = null, cp = 0;
    const timer = setTimeout(function () { w.terminate(); reject(new Error('Stockfish did not start')); }, 20000);
    w.onerror = function () { clearTimeout(timer); w.terminate(); const f = line; line = null; if (f) f(null); reject(new Error('Stockfish stopped')); };
    const ask = function (fen) {
      return new Promise(function (done, fail) {
        const t = setTimeout(function () { line = null; fail(new Error('Stockfish did not answer')); }, 30000);
        cp = 0;
        line = function (best) { clearTimeout(t); line = null; if (best === null) fail(new Error('Stockfish stopped')); else done({ cp: cp, best: best }); };
        w.postMessage('position fen ' + fen);
        w.postMessage('go nodes ' + STYLEFIT_CHECK_NODES);
      });
    };
    w.onmessage = function (e) {
      const s = String(e.data);
      if (s === 'uciok') { w.postMessage('isready'); return; }
      if (s === 'readyok') { clearTimeout(timer); resolve({ ask: ask, close: function () { w.terminate(); } }); return; }
      const m = / score (cp|mate) (-?\d+)/.exec(s);
      if (m && !/ (lowerbound|upperbound)/.test(s)) cp = m[1] === 'cp' ? styleFitFullScale(+m[2]) : (+m[2] > 0 ? 1000 : -1000);
      if (s.indexOf('bestmove') === 0 && line) line(s.split(' ')[1]);
    };
    w.postMessage('uci');
  });
}

// Fills in each early move's before / after / best. Openings repeat, so a
// position is searched once.
async function styleFitCheckEarly(recs, say, cancel) {
  const jobs = [];
  recs.forEach(function (r) { r.checks.forEach(function (c) { jobs.push(c); }); });
  if (!jobs.length) return;
  const cache = new Map(), engines = [];
  const n = Math.max(1, Math.min(4, Math.floor((navigator.hardwareConcurrency || 2) / 2)));
  say('Starting Stockfish\u2026');
  try {
    for (let k = 0; k < n; k++) engines.push(await styleFitEngine());
    let next = 0, done = 0;
    const t0 = Date.now();
    await Promise.all(engines.map(async function (engine) {
      const ask = function (fen) {
        const key = fen.split(' ').slice(0, 4).join(' ');
        if (!cache.has(key)) cache.set(key, engine.ask(fen));
        return cache.get(key);
      };
      while (next < jobs.length) {
        if (cancel && cancel.stop) throw new Error('Stopped.');
        const c = jobs[next++];
        const before = await ask(c.fen);
        const bd = parseFen(c.fen), f = c.fen.split(' ');       // parseFen writes the page globals
        const tn = turn, cst = Object.assign({}, castling), ep = epSq;
        const from = uciToSq(c.uci), best = before.best && before.best !== '(none)' ? uciToSq(before.best) : null;
        c.before = before.cp;
        c.best = best ? moveToSAN(best.from, best.to, best.promo, bd, ep, cst) : '';
        c.isBest = before.best === c.uci;
        if (c.isBest) c.after = before.cp;
        else {
          const ne = computeEP(from.from, from.to, bd), nc = updateCastling(from.from, from.to, bd[from.from], cst);
          const nb = applyMove(from.from, from.to, bd, ep, from.promo || 'Q');
          const after = await ask(boardToFen(nb, f[1] === 'w' ? 'b' : 'w', nc, ne));
          // no move to make: mated (the mover delivered it) or stalemate
          c.after = after.best === '(none)' ? (after.cp < 0 ? 1000 : 0) : -after.cp;
        }
        done++;
        const left = (Date.now() - t0) / done * (jobs.length - done);
        say('Checking your early moves: ' + done + ' of ' + jobs.length + ' \u00b7 ' + styleFitFormatDuration(left) + ' left');
      }
    }));
  } finally { engines.forEach(function (e) { e.close(); }); }
}
async function styleFitRowsForGame(G, book, lane) {
  const TR = SF_TRAITS, PC = SF_PIECES, rows = [];
  const idx = book.idx, par = G.side === 'w' ? 0 : 1;
  let bd = parseFen('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'), tn = 'w', ep = -1,
      cst = { wK: true, wQ: true, bK: true, bQ: true };
  let inBook = true, cls = 'ended', pm = 0, lastFams = null, bookPlies = G.uci.length, lastE = null;
  const famScore = {};
  const see = function () {
    const e = idx.get(book.keyOf(bd, tn, cst, ep));
    if (!e) return null;
    e.fams.forEach(function (f) { famScore[f] = (famScore[f] || 0) + 1; });
    return e;
  };
  let here = see(); if (here) { lastFams = here.fams; lastE = here; }
  const jobs = [], checks = [], allowed = [];
  // one of the player's moves, once Maia's answer for it is in: the signals and the labels
  const finish = function (p, J) {
    const bd = J.bd, tn = J.tn, ep = J.ep, cst = J.cst, ply = J.ply, played = J.played;
    if (!p) return;
      // did the move allow a fork, a skewer or a free piece (69-style-fit-review.js)
      allowed.push(sfrPosition(J.fen, played, p));
      const set = Object.keys(p).filter(function (m) { return p[m] >= 0.005; });
      if (set.indexOf(played) < 0) set.push(played);
      const base = {}; set.forEach(function (m) { base[m] = 1 / set.length; });
      botPlayerColor = tn === 'w' ? 'black' : 'white';
      gameMovesAlgebraic = new Array(ply).fill('x');
      // each control's signal on a set of candidate moves, one control at value 1
      const signalsOn = function (mv) {
        const bs = {}; mv.forEach(function (m) { bs[m] = 1 / mv.length; });
        const run = function (vals, pv) {
          window._bcpAttractorValues = vals; window._bcpPieceValues = pv; window._bcpCpBudget = 150;
          const r = _botWithPosition(bd, tn, ep, cst, function () { return applyMoveAttractors(bs, { rawWeights: true }); });
          return mv.map(function (m) { return Math.log((r[m] || 1e-12) * mv.length); });
        };
        const out = {};
        TR.forEach(function (k) { const o = {}; o[k] = 1; out[k] = run(o, {}); });
        PC.forEach(function (k) { const o = {}; o[k] = 1; out[k] = run({}, o); });
        return out;
      };
      const sig = signalsOn(set);
      // An unusual move (in Maia's lowest 10% / 5%): which of the other unusual moves
      // it could have been is the question, so the choice set is that tail, with
      // Maia's probabilities renormalised inside it.
      const tl = styleFitTailSets(p, played);
      const tailRow = function (T, sg, idxOf) {
        const tot = T.reduce(function (a, m) { return a + p[m]; }, 0) || 1, pp = {};
        T.forEach(function (m) { pp[m] = p[m] / tot; });
        const sgs = {};
        Object.keys(sg).forEach(function (k) { sgs[k] = T.map(function (m) { return sg[k][idxOf[m]]; }); });
        return { moves: T, p: pp, sig: sgs };
      };
      let t10 = null, t5 = null;
      if (tl.t10) {
        const sg10 = signalsOn(tl.t10), ix = {}; tl.t10.forEach(function (m, i) { ix[m] = i; });
        t10 = tailRow(tl.t10, sg10, ix);
        if (tl.t5) t5 = tailRow(tl.t5, sg10, ix);
      }
      // Which part of the game, and was the clock short / was it a slip.
      const ph = ply < STYLEFIT_OPEN_PLY ? 'o' : (_sfMaterial(bd) <= STYLEFIT_END_MATERIAL ? 'e' : 'm');
      let tp = null;
      if (G.clocks && G.initial != null) {
        const before = ply >= 2 ? G.clocks[ply - 2] : G.initial * 100;
        if (before != null) tp = before / 100 < Math.max(10, STYLEFIT_TP_SHARE * G.initial);
      }
      const j = G.judg ? G.judg[ply] : undefined;
      rows.push({ g: G.id, ply: ply, played: played, moves: set, p: p, sig: sig, ph: ph, tp: tp, t10: t10, t5: t5,
        an: !!G.judg, bl: j === 'Inaccuracy' || j === 'Mistake' || j === 'Blunder' });
  };
  for (let ply = 0; ply < G.uci.length; ply++) {
    const played = G.uci[ply], mover = tn;
    // A book position that no named line goes on from: the book has run out.
    if (inBook && here && !here.cont) { inBook = false; cls = 'ran_out'; bookPlies = ply; }
    if (!inBook && mover === G.side) {
      // Maia is asked for all of a game's positions at once afterwards (see below)
      const fen = boardToFen(bd, tn, cst, ep);
      jobs.push({ fen: fen, elo: Math.max(600, Math.min(2600, G.elo[mover])), bd: bd, tn: tn, ep: ep, cst: cst, ply: ply, played: played });
      if (checks.length < 3) checks.push({ ply: ply, fen: fen, uci: played, san: (G.san || [])[ply] || played });
    }
    if (mover === G.side && inBook) pm++;
    const mv = uciToSq(played);
    const ne = computeEP(mv.from, mv.to, bd); cst = updateCastling(mv.from, mv.to, bd[mv.from], cst);
    bd = applyMove(mv.from, mv.to, bd, ep, mv.promo || 'Q'); ep = ne; tn = tn === 'w' ? 'b' : 'w';
    if (inBook) {
      here = see();
      if (here) { lastFams = here.fams; lastE = here; }
      else {   // this move left the book; if it was the player's, it does not count as a move made in book
        inBook = false; bookPlies = ply;
        if (mover === G.side) { cls = 'player_left'; pm--; } else cls = 'opp_left';
      }
    }
  }
  // Maia over the game's positions in batches (same answers as one at a time, far less overhead)
  for (let k = 0; k < jobs.length; k += STYLEFIT_BATCH) {
    const chunk = jobs.slice(k, k + STYLEFIT_BATCH);
    const ps = await maia3GetMoveProbsBatch(chunk, lane);
    chunk.forEach(function (J, n) { finish(ps[n], J); });
  }
  let fam = '(unclassified)';
  if (lastFams) {
    let best = -1, tie = false;
    lastFams.forEach(function (f) {
      const s = famScore[f] || 0;
      if (s > best) { best = s; fam = f; tie = false; } else if (s === best) tie = true;
    });
    if (tie) fam = '(shared early moves)';
  }
  // path = the moves played while still in the book; eco/name = the table's name for where it ended
  return { rows: rows, allowed: allowed, rec: { id: G.id, res: G.res, checks: checks, side: G.side, fam: fam, cls: cls, m: pm, path: (G.san || []).slice(0, bookPlies),
    eco: lastE ? (lastE.endEco || lastE.eco) : '', name: lastE ? (lastE.endName || lastE.name) : fam } };
}

// Life-table estimate of how many of their own moves a player makes in a line
// before leaving it. Games where the opponent left first, or the line ran out,
// count only up to that point (they are censored, not departures).
// Returns the hazard h[k] (left at their k-th move / had a named move there),
// the survival S, and the median departure move. prior = hazards to shrink
// toward (the player's overall figure for that colour); c = games' worth of it.
function styleFitDepth(recs, maxk, prior, c) {
  maxk = maxk || 14; c = c == null ? 10 : c;
  const at = new Array(maxk + 2).fill(0), left = new Array(maxk + 2).fill(0);
  recs.forEach(function (r) {
    const top = r.cls === 'player_left' ? r.m + 1 : r.m;
    for (let j = 1; j <= Math.min(top, maxk); j++) at[j]++;
    if (r.cls === 'player_left' && r.m + 1 <= maxk) left[r.m + 1]++;
  });
  let S = 1, median = null;
  const h = [0], Sk = [1];
  for (let k = 1; k <= maxk; k++) {
    const pr = prior ? prior[k] || 0 : 0;
    const hk = (at[k] + (prior ? c : 0)) > 0 ? (left[k] + (prior ? c * pr : 0)) / (at[k] + (prior ? c : 0)) : 0;
    h.push(hk); S *= 1 - hk; Sk.push(S);
    if (median == null && S < 0.5) median = k;
  }
  // the middle 80% of departures: the move by which 10% / 90% of games have left (null = still in)
  const qk = function (q) { for (let k = 1; k < Sk.length; k++) if (Sk[k] <= 1 - q) return k; return null; };
  return { median: median, S: S, h: h, Sk: Sk, lo: qk(0.1), hi: qk(0.9) };
}

// A depth distribution for a bot slot, in the builder's form: the number of its
// own moves it plays from the book before leaving ("4" = leaves on its 5th),
// or "end" = follows the ticked lines to their end.
function styleFitDepthDist(d) {
  const out = {};
  for (let k = 1; k < d.Sk.length; k++) {
    const p = d.Sk[k - 1] - d.Sk[k];
    if (p > 0.004) out[String(k - 1)] = +p.toFixed(3);
  }
  const end = d.Sk[d.Sk.length - 1];
  if (end > 0.004) out.end = +end.toFixed(3);
  return out;
}

// The opening part of the report: per colour, the families played, how far
// into each the player usually stays, and where the table's names run out
// (a line's depth is only readable next to that).
function styleFitOpenings(recs, book) {
  const out = {};
  ['w', 'b'].forEach(function (side) {
    const mine = recs.filter(function (r) { return r.side === side; });
    const by = {};
    mine.forEach(function (r) { (by[r.fam] = by[r.fam] || []).push(r); });
    const all = styleFitDepth(mine);
    out[side] = { n: mine.length, overall: all,
      fams: Object.keys(by).map(function (f) {
        const d = styleFitDepth(by[f]);
        const plies = book && book.famPlies ? book.famPlies[f] || 0 : 0;
        const ranOut = by[f].filter(function (r) { return r.cls === 'ran_out'; }).length / by[f].length;
        // the named variations inside this family, with how many games each
        const vc = {};
        by[f].forEach(function (r) { const nm = (r.name || f).replace(/^[^:]*:\s*/, '') || (r.name || f); vc[nm] = (vc[nm] || 0) + 1; });
        const vars = Object.keys(vc).map(function (k) { return { name: k, n: vc[k] }; })
          .sort(function (a, b) { return b.n - a.n; }).slice(0, 25);
        return { fam: f, n: by[f].length, share: by[f].length / mine.length, median: by[f].length >= 15 ? d.median : undefined,
          lo: d.lo, hi: d.hi, vars: vars,
          stays: d.S, ranOut: ranOut, ceil: side === 'w' ? Math.ceil(plies / 2) : Math.floor(plies / 2) };
      }).sort(function (a, b) { return b.n - a.n; }).slice(0, 8) };
  });
  return out;
}

// The opening repertoire for a bot, in the builder's slot form, from the
// games: one slot per family the player uses (at its share of their games),
// the lines they actually played in it, the split wherever they chose between
// moves, and a depth drawn from how far they stay in it. What is left over
// (rare openings, early positions shared by several) goes to "No opening
// sequence", i.e. the bot's own moves from move 1.
function styleFitRepertoire(recs, side) {
  const mine = recs.filter(function (r) { return r.side === side; });
  const color = side === 'w' ? 'white' : 'black', par = side === 'w' ? 0 : 1;
  if (mine.length < 20) return { slots: [], nonePct: 100 };
  const prior = styleFitDepth(mine).h;
  const by = {};
  mine.forEach(function (r) { if (r.fam.charAt(0) !== '(' && r.path.length) (by[r.fam] = by[r.fam] || []).push(r); });
  const fams = Object.keys(by).filter(function (f) { return by[f].length >= Math.max(3, Math.ceil(0.03 * mine.length)); })
    .sort(function (a, b) { return by[b].length - by[a].length; }).slice(0, 8);
  const pcts = fams.map(function (f) { return Math.floor(100 * by[f].length / mine.length); });
  const slots = [];
  fams.forEach(function (f, i) {
    if (!pcts[i]) return;
    // the distinct paths, with how often; rare ones dropped unless nothing else is left
    const cnt = {}, name = {};
    by[f].forEach(function (r) { const k = r.path.join(' '); cnt[k] = (cnt[k] || 0) + 1; name[k] = { code: r.eco || '', name: r.name || f }; });
    let keys = Object.keys(cnt).sort(function (a, b) { return cnt[b] - cnt[a]; });
    const common = keys.filter(function (k) { return cnt[k] >= 2; });
    keys = (common.length ? common : keys.slice(0, 3)).slice(0, 30);
    // the split at each of the player's own choices, from the games that went through
    const through = {};
    keys.forEach(function (k) {
      const t = k.split(' ');
      for (let n = 0; n < t.length; n++) {
        if (n % 2 !== par) continue;
        const pp = t.slice(0, n).join(' ');
        (through[pp] = through[pp] || {})[t[n]] = (through[pp][t[n]] || 0) + cnt[k];
      }
    });
    const fork = {};
    Object.keys(through).forEach(function (pp) {
      const sans = Object.keys(through[pp]);
      if (sans.length < 2) return;
      const tot = sans.reduce(function (a, k) { return a + through[pp][k]; }, 0);
      const w = {}; let acc = 0;
      sans.forEach(function (k, j) {
        w[k] = j === sans.length - 1 ? 100 - acc : Math.round(100 * through[pp][k] / tot);
        acc += w[k];
      });
      fork[pp] = w;
    });
    const d = styleFitDepth(by[f], 14, prior);
    slots.push({ fam: f, code: name[keys[0]].code, name: f, pct: pcts[i],
      lines: keys.map(function (k) { return { code: name[k].code, name: name[k].name, moves: k }; }),
      fork: fork, depth: { dist: styleFitDepthDist(d) } });
  });
  const used = slots.reduce(function (a, x) { return a + x.pct; }, 0);
  return { slots: slots, nonePct: 100 - used };
}

// The parts of the game the report can show. 'all' feeds the bot.
const STYLEFIT_SERIES = [
  { id: 'all', label: 'All moves', color: '#8b949e', pick: function () { return true; } },
  { id: 'o', label: 'Opening (out of book)', color: '#E69F00', pick: function (r) { return r.ph === 'o'; } },
  { id: 'm', label: 'Middlegame', color: '#56B4E9', pick: function (r) { return r.ph === 'm'; } },
  { id: 'e', label: 'Endgame', color: '#009E73', pick: function (r) { return r.ph === 'e'; } },
  { id: 'tp', label: 'Short on time', color: '#D55E00', pick: function (r) { return r.tp === true; } },
  { id: 'bl', label: 'Slips (Lichess analysis)', color: '#CC79A7', pick: function (r) { return r.bl; } },
  // moves from the unlikely end of Maia's distribution: does the player's unusual choice lean one way?
  { id: 'u10', label: 'Unusual moves (lowest 10%)', color: '#F0E442', tail: 't10', pick: function (r) { return !!r.t10; } },
  { id: 'u5', label: 'Very unusual moves (lowest 5%)', color: '#0072B2', tail: 't5', pick: function (r) { return !!r.t5; } },
];

// Runs the whole analysis. opts: { user, games, speed, token, onStatus(text),
// cancel:{stop:false} }. Resolves the result object the report draws.
// The page's bot settings are saved and put back, so a game left open on the
// board is not disturbed — but it refuses to start while a bot game is live.
async function styleFitAnalyse(opts) {
  if (typeof botActive !== 'undefined' && botActive) throw new Error('A bot game is in progress. Finish or resign it first.');
  if (typeof lichessBuilderState === 'function' && lichessBuilderState().connected) throw new Error('This tab is hosting a Lichess bot. Disconnect it first: the analysis borrows its settings.');
  if (typeof chess960 !== 'undefined' && chess960) throw new Error('Switch the board back to standard chess first.');
  const say = opts.onStatus || function () {};
  const abort = new AbortController();
  // parseFen (used to replay games) writes these page globals; they go back after.
  const savedGlobals = { turn: turn, castling: castling, epSq: epSq };
  say('Loading the opening list\u2026');
  const book = await styleFitBook();
  let games = [];
  try {
    for (;;) {
      say(games.length ? 'Asking Lichess for more of ' + opts.user + '\u2019s games\u2026' : 'Asking Lichess for ' + opts.user + '\u2019s games\u2026');
      const r = await styleFitFetchGames(opts.user, opts.games, opts.speed, opts.token,
        function (n, note) { say(note || 'Fetched ' + n + ' games\u2026'); }, abort.signal, games, opts.kind);
      games = r.games;
      if (!r.short || !opts.onShort) break;
      // Lichess gave fewer than asked for: the person chooses.
      const choice = await opts.onShort(games.length, opts.games, r.stat, r.error);
      if (choice === 'retry') continue;
      if (choice === 'cancel') throw new Error('Stopped.');
      break;
    }
  } finally { turn = savedGlobals.turn; castling = savedGlobals.castling; epSq = savedGlobals.epSq; }
  if (games.length < 20) throw new Error('Only ' + games.length + ' usable ' + opts.speed + ' games found; at least 20 are needed (150 for a usable profile).');
  if (!_maiaReady) {
    await maiaDownloadModel();
    const t0 = Date.now();
    while (!_maiaReady && Date.now() - t0 < 180000) { say('Loading Maia\u2026'); await new Promise(function (r) { setTimeout(r, 500); }); }
    if (!_maiaReady) throw new Error('Maia 3 did not load');
  }
  const saved = { mp: botMinProbPct, bd: botBadDayMode, dl: botDayLower, du: botDayUpper,
    cc: window._bcpCustomControls, pv: window._bcpPieceValues, av: window._bcpAttractorValues, cb: window._bcpCpBudget,
    pc: botPlayerColor, gm: gameMovesAlgebraic };
  const rows = [], recs = [], allowed = [], t0 = Date.now();
  try {
    botMinProbPct = 0; botBadDayMode = false; botDayLower = 0; botDayUpper = 100;
    window._bcpCustomControls = []; window._bcpPieceValues = {}; window._bcpAttractorValues = {};
    // Several games at once, each on its own Maia worker (the page's own plus
    // extra ones). The signal step is synchronous, so games cannot mix up the
    // settings it borrows; only the waiting on Maia overlaps.
    const nLanes = opts.lanes != null ? opts.lanes : Math.max(1, Math.min(4, Math.floor((navigator.hardwareConcurrency || 2) / 2)));
    const lanes = [undefined];
    for (let k = 1; k < nLanes; k++) {
      say('Starting Maia worker ' + (k + 1) + ' of ' + nLanes + '\u2026');
      const l = await maiaExtraLane();
      if (l) lanes.push(l);
    }
    const out = new Array(games.length);
    let next = 0, done = 0;
    const work = async function (lane) {
      while (next < games.length) {
        if (opts.cancel && opts.cancel.stop) return;
        const i = next++;
        out[i] = await styleFitRowsForGame(games[i], book, lane);
        done++;
        const per = (Date.now() - t0) / done, left = per * (games.length - done);
        say('Game ' + done + ' of ' + games.length + ' \u00b7 ' + (lanes.length > 1 ? lanes.length + ' workers \u00b7 ' : '') + styleFitFormatDuration(left) + ' left');
        await new Promise(function (r2) { setTimeout(r2, 0); });
      }
    };
    try { await Promise.all(lanes.map(work)); }
    finally { lanes.forEach(function (l) { if (l) maiaLaneClose(l); }); }
    if (opts.cancel && opts.cancel.stop) throw new Error('Stopped.');
    out.forEach(function (r) { for (const x of r.rows) rows.push(x); for (const a of r.allowed) allowed.push(a); recs.push(r.rec); });
  } finally {
    botMinProbPct = saved.mp; botBadDayMode = saved.bd; botDayLower = saved.dl; botDayUpper = saved.du;
    window._bcpCustomControls = saved.cc; window._bcpPieceValues = saved.pv; window._bcpAttractorValues = saved.av;
    window._bcpCpBudget = saved.cb; botPlayerColor = saved.pc; gameMovesAlgebraic = saved.gm;
    turn = savedGlobals.turn; castling = savedGlobals.castling; epSq = savedGlobals.epSq;
  }
  if (rows.length < STYLEFIT_MIN_ROWS) throw new Error('Only ' + rows.length + ' moves came from outside the opening book; need at least ' + STYLEFIT_MIN_ROWS + '. Try more games.');
  // One fit per part of the game that has enough moves.
  const series = [];
  for (const s of STYLEFIT_SERIES) {
    let part = rows.filter(s.pick);
    // the tail parts are fitted on their own choice sets (see the note in styleFitRowsForGame)
    if (s.tail) part = part.map(function (r) { const t = r[s.tail]; return { g: r.g, ply: r.ply, played: r.played, moves: t.moves, p: t.p, sig: t.sig }; });
    const meta = { id: s.id, label: s.label, color: s.color, tail: !!s.tail };
    if (part.length < STYLEFIT_MIN_ROWS) { series.push(Object.assign(meta, { n: part.length, fit: null })); continue; }
    say('Fitting: ' + s.label + ' (' + part.length + ' moves)\u2026');
    await new Promise(function (r) { setTimeout(r, 50); });
    series.push(Object.assign(meta, { n: part.length, fit: sfGreedy(sfBuild(part, undefined, s.tail ? 0 : undefined), { reps: 100 }) }));
  }
  let review;
  try {
    await styleFitCheckEarly(recs, say, opts.cancel);
    review = sfrOpenings(recs);
  } catch (e) {
    if (opts.cancel && opts.cancel.stop) throw e;
    review = { failed: 'The early moves could not be checked: ' + e.message };
  }
  const mine = games.map(function (g) { return g.elo[g.side]; });
  return { user: opts.user, speed: opts.speed, nGames: games.length, nPositions: rows.length, series: series,
    meanElo: mine.reduce(function (a, b) { return a + b; }, 0) / mine.length,
    nAnalysed: games.filter(function (g) { return g.judg; }).length,
    nClocks: games.filter(function (g) { return g.clocks; }).length,
    openings: styleFitOpenings(recs, book), review: review, chances: sfrChances(allowed),
    repertoire: { w: styleFitRepertoire(recs, 'w'), b: styleFitRepertoire(recs, 'b') } };
}

// ── The bot ────────────────────────────────────────────────────────────────
// What the fitted weights become in the Bot Builder. The engine shares the CP
// Budget out among the controls by size: a control at value v gets weight
// v · Budget / (150 · Σ|v|) on its signal. The fit says what each weight
// should be (β); so values are β scaled onto the −5..5 sliders, and the Budget
// is the one that makes the biggest of them come out right. Temperature is the
// fit's. (The builder applies Maia's temperature first and the personality
// after it, which is the order the fit was done in.)
// The slider values a fit turns into, in the order the fit picked the controls:
// the one that explains most first, then whatever adds most on top of those
// already in. The sizes come from fitting them all together.
function styleFitBotValues(f) {
  const beta = {};
  f.selected.forEach(function (k) { beta[k] = f.beta[k]; });
  const mx = Math.max.apply(null, f.selected.map(function (k) { return Math.abs(beta[k]); }).concat([1e-9]));
  let sumAbs = 0;
  const list = f.selected.map(function (k) {
    const v = Math.round(5 * beta[k] / mx), z = f.z0[k] || 0;
    sumAbs += Math.abs(v);
    // "offset": on its own this control is within noise or leans the other way;
    // it is here to adjust what the others do.
    return { k: k, v: v, offset: v !== 0 && (Math.abs(z) < 3 || z * v < 0) };
  });
  let budget = Math.round(150 * sumAbs * mx / 5 / 5) * 5, capped = false;
  if (budget > 300) { budget = 300; capped = true; }
  if (!f.selected.length) budget = 0;
  return { list: list, budget: budget, capped: capped };
}

function styleFitBotConfig(res, seriesId, withOpenings) {
  const s = res.series.filter(function (x) { return x.id === seriesId; })[0];
  if (!s || !s.fit) throw new Error('That part of the game has too few moves to build a bot from.');
  const f = s.fit, vals = styleFitBotValues(f);
  const attractors = {}, pieces = {};
  vals.list.forEach(function (c) { (SF_PIECES.indexOf(c.k) >= 0 ? pieces : attractors)[c.k] = c.v; });
  const budget = vals.budget, capped = vals.capped;
  const temp = Math.max(0.3, Math.min(3.0, +(1 / f.alpha).toFixed(2)));
  const base = window._lastAppliedBotConfig ? JSON.parse(JSON.stringify(window._lastAppliedBotConfig)) : {};
  const av = Object.assign({}, base.attractorValues || {}), pv = Object.assign({}, base.pieceValues || {});
  Object.keys(av).forEach(function (k) { av[k] = 0; });
  Object.keys(pv).forEach(function (k) { pv[k] = 0; });
  Object.assign(av, attractors); Object.assign(pv, pieces);
  const elo = Math.max(600, Math.min(2600, Math.round(res.meanElo / 25) * 25));
  const cfg = Object.assign(base, {
    type: 'botConfig', engine: 'maia3', elo: elo, maia3Temp: temp, tempValue: temp, cpBudget: budget,
    calmPanickyValue: 0, tempPressureScale: 2,
    hardFloorCp: 1000,                    // slider top = Off: a human's slips are part of the style
    convictionPct: 100, blindConviction: false,
    attractorValues: av, pieceValues: pv, customControls: [], ruleOrder: [],
    botName: res.user + ' (style fit)',
  });
  delete cfg.personalityId; delete cfg.personalityName; delete cfg.badDayMode;
  // The player's openings, each with how deep they know it. Repertoire on, the
  // Main Line and the engine's book off: the bot then leaves the book where the
  // player does instead of being carried further by a database.
  const opening = { white: 0, black: 0 };
  if (withOpenings && res.repertoire) {
    const slotsFor = function (side) {
      const r = res.repertoire[side];
      if (!r.slots.length) return null;
      const list = JSON.parse(JSON.stringify(r.slots));
      if (r.nonePct > 0) list.unshift({ code: '', name: 'No opening sequence', pct: r.nonePct, none: true });
      return list;
    };
    cfg.repSlots = { white: slotsFor('w') || [], black: slotsFor('b') || [] };
    [['white', 'w'], ['black', 'b']].forEach(function (c) {
      const on = !!(cfg.repSlots[c[0]] && cfg.repSlots[c[0]].length);
      const C = c[0] === 'white' ? 'White' : 'Black';
      cfg['openingRep' + C] = on; cfg['openingMainLine' + C] = false; cfg['openingMode' + C] = on ? 'repertoire' : 'off';
      opening[c[0]] = on ? cfg.repSlots[c[0]].filter(function (x) { return !x.none; }).length : 0;
    });
    cfg.openingBook = false;
  }
  return { cfg: cfg, summary: { elo: elo, temp: temp, budget: budget, capped: capped, attractors: attractors, pieces: pieces, opening: opening } };
}

// Put the fitted bot in the builder, and open it.
function styleFitOpenBot(res, seriesId, withOpenings) {
  const b = styleFitBotConfig(res, seriesId, withOpenings);
  // A quick-start pick made earlier would be applied on top of the bot and win.
  window._quickBotPanelPick = null; window._quickBotLastPick = null;
  if (typeof _panelPushConfig === 'function') _panelPushConfig(b.cfg);
  if (typeof openBotModal === 'function') openBotModal();
  return b.summary;
}

// ── The report ─────────────────────────────────────────────────────────────
// A dot chart: one row per control, one dot per part of the game, along a
// "how far from Maia" axis (z). The chips under it switch parts on and off.
const STYLEFIT_CTRL_NAMES = {
  tension: 'Tension', spacecadet: 'Space', fortkx: 'Fortress', trade: 'Trades', structure: 'Structure',
  attacker: 'Attack', grabber: 'Pawn grabbing', kingsafety: 'King safety', prophylaxis: 'Prophylaxis',
  pawn: 'Pawn moves', knight: 'Knight moves', bishop: 'Bishop moves', rook: 'Rook moves', queen: 'Queen moves',
};
function styleFitChartSVG(res, on) {
  const keys = SF_CANDS.filter(function (k) { return k !== 'gambito'; });
  const all = res.series.filter(function (s) { return s.fit; });
  const mag = function (k) {
    return Math.max.apply(null, all.filter(function (s) { return on[s.id]; }).map(function (s) { return Math.abs(s.fit.z0[k] || 0); }).concat([0]));
  };
  keys.sort(function (a, b) { return mag(b) - mag(a); });
  const W = 620, L = 118, R = 14, top = 34, rowH = 26, Hh = top + keys.length * rowH + 30, ZM = 15;
  const x = function (z) { return L + (Math.max(-ZM, Math.min(ZM, z)) + ZM) / (2 * ZM) * (W - L - R); };
  let g = '';
  [-10, -5, 0, 5, 10].forEach(function (z) {
    g += '<line x1="' + x(z) + '" x2="' + x(z) + '" y1="' + (top - 8) + '" y2="' + (Hh - 26) + '" stroke="currentColor" stroke-opacity="' + (z === 0 ? .5 : .15) + '"/>' +
      '<text x="' + x(z) + '" y="' + (Hh - 12) + '" font-size="10" text-anchor="middle" fill="currentColor" opacity=".6">' + (z > 0 ? '+' : '') + z + '</text>';
  });
  g += '<rect x="' + x(-3) + '" y="' + (top - 8) + '" width="' + (x(3) - x(-3)) + '" height="' + (Hh - 26 - top + 8) + '" fill="currentColor" opacity=".06"><title>Within noise (|z| under 3)</title></rect>';
  g += '<text x="' + L + '" y="14" font-size="10" fill="currentColor" opacity=".7">\u2190 less than Maia</text>' +
       '<text x="' + (W - R) + '" y="14" font-size="10" text-anchor="end" fill="currentColor" opacity=".7">more than Maia \u2192</text>';
  keys.forEach(function (k, i) {
    const y = top + i * rowH + rowH / 2;
    g += '<text x="' + (L - 8) + '" y="' + (y + 4) + '" font-size="11" text-anchor="end" fill="currentColor">' + (STYLEFIT_CTRL_NAMES[k] || k) + '</text>';
    const shown = all.filter(function (s) { return on[s.id]; });
    shown.forEach(function (s, j) {
      const z = s.fit.z0[k] || 0, yy = y + (j - (shown.length - 1) / 2) * 3.2, big = Math.abs(z) >= 3;
      const end = STYLEFIT_ENDS[k] ? STYLEFIT_ENDS[k][z < 0 ? 0 : 1] : (z < 0 ? 'less' : 'more');
      g += '<circle cx="' + x(z) + '" cy="' + yy + '" r="4.5" fill="' + (big ? s.color : 'none') + '" stroke="' + s.color + '" stroke-width="1.5">' +
        '<title>' + s.label + ' \u00b7 ' + (STYLEFIT_CTRL_NAMES[k] || k) + ': z ' + (z > 0 ? '+' : '') + z.toFixed(1) + (big ? ' (' + end + ')' : ' (within noise)') + ' \u00b7 ' + s.n + ' moves</title></circle>';
    });
  });
  return '<svg viewBox="0 0 ' + W + ' ' + Hh + '" width="100%" role="img" aria-label="How far each control sits from Maia, by part of the game" style="max-width:' + W + 'px;color:inherit;">' + g + '</svg>';
}

function styleFitOpeningsHTML(op) {
  const one = function (side, name) {
    const o = op[side];
    if (!o.n) return '';
    const rows = o.fams.map(function (f) {
      let depth;
      if (f.median === undefined) depth = '<span style="opacity:.5;">too few games</span>';
      else if (f.ranOut >= 0.5 && !f.median) depth = 'knows it to the end of the named lines (move ' + f.ceil + ')';
      else if (!f.median) depth = 'stays in the named lines (they run to move ' + f.ceil + ')';
      else {
        const range = (f.lo && f.hi && f.lo !== f.hi) ? 'leaves the book at moves ' + f.lo + '\u2013' + f.hi + ', usually at move ' + f.median
          : (f.lo && !f.hi) ? 'leaves the book from move ' + f.lo + ' on, usually at move ' + f.median : 'usually leaves at move ' + f.median;
        depth = range + '<span style="opacity:.6;"> \u00b7 named lines run to move ' + f.ceil + '</span>';
      }
      // click the opening name to see how many games were played in each variation
      const tot = f.vars.reduce(function (a, v) { return a + v.n; }, 0);
      const vlist = f.vars.map(function (v) { return '<tr><td style="padding-right:10px;">' + v.name + '</td><td style="text-align:right;">' + v.n + '</td></tr>'; }).join('');
      const nameCell = '<details><summary style="cursor:pointer;">' + f.fam + '</summary><table style="font-size:11px;opacity:.85;margin:2px 0 4px 10px;">' + vlist +
        (tot < f.n ? '<tr style="opacity:.6;"><td>other variations</td><td style="text-align:right;">' + (f.n - tot) + '</td></tr>' : '') + '</table></details>';
      return '<tr style="vertical-align:top;"><td style="padding:1px 10px 1px 0;">' + nameCell + '</td><td style="text-align:right;padding-right:6px;opacity:.7;">' + f.n + '</td>' +
        '<td style="text-align:right;padding-right:10px;">' + Math.round(f.share * 100) + '%</td><td>' + depth + '</td></tr>';
    }).join('');
    return '<div style="margin:6px 0 2px;font-weight:600;">As ' + name + ' (' + o.n + ' games' +
      (o.overall.median ? ', typically leaves the book at move ' + o.overall.median : '') + ')</div>' +
      '<table style="font-size:12px;"><tr style="opacity:.6;"><td>Opening</td><td style="text-align:right;padding-right:6px;">Games</td><td style="text-align:right;padding-right:10px;">Share</td><td>How deep</td></tr>' + rows + '</table>';
  };
  return one('w', 'White') + one('b', 'Black') +
    '<div style="opacity:.6;font-size:11px;margin-top:4px;">Book = the named lines in the site\u2019s opening list, which are short: a depth is only readable beside where the names run out. \u201cLeaves\u201d counts only moves the player chose, not the opponent\u2019s, and means \u201cleft the named lines\u201d, not \u201cmade a mistake\u201d.</div>';
}

// A stand-alone page of the report (light, printable): every fitted part on the
// chart, the per-part table, and the openings with each variation list open.
function styleFitExportHTML(res, partsHTML, allOn) {
  const esc = function (t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
  // what the chart needs and nothing more; '<' escaped so the data cannot close the script tag
  const data = { series: res.series.map(function (s) { return { id: s.id, label: s.label, color: s.color, n: s.n, fit: s.fit ? { z0: s.fit.z0 } : null }; }), allOn: !!allOn };
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  // The same chart and the same chips as the page, as a small script of its own.
  const script = 'const SF_CANDS=' + JSON.stringify(SF_CANDS) + ',STYLEFIT_CTRL_NAMES=' + JSON.stringify(STYLEFIT_CTRL_NAMES) +
    ',STYLEFIT_ENDS=' + JSON.stringify(STYLEFIT_ENDS) + ',RES=' + json + ';\n' + styleFitChartSVG.toString() + '\n' +
    '(function(){const on={};RES.series.forEach(function(s){on[s.id]=!!s.fit&&(RES.allOn||s.id==="all");});\n' +
    'const chips=document.getElementById("chips"),chart=document.getElementById("chart");\n' +
    'const draw=function(){chart.innerHTML=styleFitChartSVG(RES,on);};\n' +
    'RES.series.forEach(function(s){const b=document.createElement("button");b.type="button";b.disabled=!s.fit;\n' +
    'const paint=function(){const p=!!on[s.id];b.style.cssText="padding:3px 10px;border-radius:12px;font-size:12px;cursor:"+(s.fit?"pointer":"default")+";border:1.5px solid "+s.color+";background:"+(p?s.color:"transparent")+";color:"+(p?"#111":"inherit")+";opacity:"+(s.fit?1:.45)+";";b.setAttribute("aria-pressed",String(p));};\n' +
    'b.textContent=s.label+" \\u00b7 "+s.n;b.title=s.fit?"Show or hide":"Too few moves for this part";\n' +
    'b.onclick=function(){if(!s.fit)return;on[s.id]=!on[s.id];paint();draw();};paint();chips.appendChild(b);});draw();})();';
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Style Fit \u2013 ' + esc(res.user) + '</title>' +
    '<style>body{font:14px/1.5 system-ui,Segoe UI,sans-serif;color:#111;background:#fff;max-width:760px;margin:24px auto;padding:0 16px;}' +
    'h1{font-size:20px;margin:0 0 4px;}h2{font-size:15px;margin:18px 0 6px;}table{border-collapse:collapse;}summary{cursor:pointer;}' +
    'details{break-inside:avoid;}svg{max-width:100%;height:auto;}#chips{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px;}' +
    '@media print{body{margin:0;}#chips{display:none;}}</style></head><body>' +
    '<h1>Style Fit: ' + esc(res.user) + '</h1>' +
    '<div>' + res.nGames + ' ' + esc(res.speed) + ' games, ' + res.nPositions + ' moves after the opening book \u00b7 average rating ' + Math.round(res.meanElo) +
    ' \u00b7 made ' + new Date().toISOString().slice(0, 10) + ' with Blundermind</div>' +
    '<h2>Compared with Maia at their rating</h2><div id="chips"></div><div id="chart"></div>' +
    '<div style="font-size:12px;color:#555;">Each dot is how far the player\u2019s moves sit from Maia\u2019s expectation for one control, in standard errors. Filled = clear (3 or more); hollow = within noise. Click a part above to show or hide it; hover a dot for its value. Parts: ' +
    res.series.filter(function (s) { return s.fit; }).map(function (s) { return '<span style="color:' + s.color + ';">\u25cf</span> ' + esc(s.label); }).join(' ') + '</div>' +
    '<h2>By part of the game</h2>' + partsHTML +
    sfrChancesHTML(res.chances) +
    '<h2>Openings</h2>' + styleFitOpeningsHTML(res.openings).replace(/<details>/g, '<details open>') +
    sfrOpeningsHTML(res.review) +
    '<script>' + script + '<\/script></body></html>';
}

// The last column of the per-part table: slider values, or why there are none.
function styleFitBotCell(s) {
  if (!s.fit) return 'too few moves';
  if (!s.fit.selected.length) return s.tail ? 'none \u2014 no clear lean' : 'none \u2014 plays like Maia';
  const name = function (k) { return STYLEFIT_CTRL_NAMES[k] || k; };
  if (s.tail) return '<span style="opacity:.6;">not used for a bot (leans: ' + s.fit.selected.map(name).join(', ') + ')</span>';
  const vals = styleFitBotValues(s.fit);
  return vals.list.map(function (c) {
    return '<span style="white-space:nowrap;">' + name(c.k) + ' <b>' + (c.v > 0 ? '+' : '') + c.v + '</b>' + (c.offset ? '*' : '') + '</span>';
  }).join(', ') + '<span style="opacity:.6;"> \u00b7 CP Budget ' + vals.budget + (vals.capped ? ' (capped)' : '') + '</span>';
}

// The whole report: summary, chips, chart, per-part table, openings, bot button.
function styleFitReport(res, host) {
  const on = {}; res.series.forEach(function (s) { on[s.id] = s.id === 'all' && !!s.fit; });
  const makeable = res.series.filter(function (s) { return s.fit && !s.tail; });
  host.innerHTML =
    '<div><b>' + res.user + '</b> \u00b7 ' + res.nGames + ' ' + res.speed + ' games, ' + res.nPositions + ' moves after the opening book \u00b7 average rating ' + Math.round(res.meanElo) + '</div>' +
    '<div style="margin:8px 0 4px;font-weight:600;">Compared with Maia at their rating</div>' +
    '<div id="sfChips" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px;"></div>' +
    '<div id="sfChart"></div>' +
    '<div style="opacity:.7;font-size:11px;">Each dot is how far the player\u2019s moves sit from Maia\u2019s expectation for one control, in standard errors. Filled = clear (3 or more); hollow = within noise. The shaded band is the noise zone.</div>' +
    '<div id="sfParts" style="margin-top:10px;"></div>' +
    sfrChancesHTML(res.chances) +
    '<div style="margin-top:12px;font-weight:600;">Openings</div>' + styleFitOpeningsHTML(res.openings) +
    sfrOpeningsHTML(res.review) +
    '<div style="margin-top:14px;border-top:1px solid var(--border,#444);padding-top:10px;">' +
    '<div style="font-weight:600;margin-bottom:4px;">Save this analysis</div>' +
    '<div class="bf-seg"><button type="button" id="sfSaveHtml">Save as HTML</button>' +
    '<button type="button" id="sfSavePdf">Save as PDF</button></div>' +
    '<div style="opacity:.6;font-size:11px;margin:4px 0 12px;">HTML is a single file you can open anywhere. PDF opens your browser\u2019s print window: choose \u201cSave as PDF\u201d as the printer.</div>' +
    '<div style="font-weight:600;margin-bottom:4px;">Make a bot that plays like ' + res.user + '</div>' +
    '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;"><select id="sfBotFrom" class="sf-input">' +
    makeable.map(function (s) { return '<option value="' + s.id + '">' + s.label + '</option>'; }).join('') +
    '</select><select id="sfBotOpen" class="sf-input"><option value="1">With their openings and book depth</option><option value="0">Without openings</option></select>' +
    '<div class="bf-seg" style="flex:1 1 100%;"><button type="button" id="sfBotGo" class="sf-primary">Open in the Bot Builder</button></div></div>' +
    '<div id="sfBotNote" style="margin-top:6px;font-size:12px;opacity:.85;"></div>' +
    '<div style="opacity:.6;font-size:11px;margin-top:4px;">It opens as Maia 3 at their rating with the controls and temperature the fit found, the openings they play (with how deep they usually go) if you choose that, and the Hard Floor off. Nothing is saved until you Start or save it.</div></div>';
  const chips = host.querySelector('#sfChips'), chart = host.querySelector('#sfChart');
  const draw = function () { chart.innerHTML = styleFitChartSVG(res, on); };
  res.series.forEach(function (s) {
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('aria-pressed', String(!!on[s.id]));
    b.disabled = !s.fit;
    const paint = function () {
      const p = !!on[s.id];
      b.style.cssText = 'padding:3px 10px;border-radius:12px;font-size:12px;cursor:' + (s.fit ? 'pointer' : 'default') + ';' +
        'border:1.5px solid ' + s.color + ';background:' + (p ? s.color : 'transparent') + ';color:' + (p ? '#111' : 'inherit') + ';opacity:' + (s.fit ? 1 : .45) + ';';
      b.setAttribute('aria-pressed', String(p));
    };
    b.textContent = s.label + ' \u00b7 ' + s.n;
    b.title = s.fit ? 'Show or hide' : 'Too few moves (' + s.n + ') for this part; ' + STYLEFIT_MIN_ROWS + ' needed' + (s.tail ? '. Try more games.' : '') +
      (s.id === 'bl' ? (res.nAnalysed ? '' : '. None of these games has Lichess analysis.') : '');
    b.onclick = function () { if (!s.fit) return; on[s.id] = !on[s.id]; paint(); draw(); };
    paint(); chips.appendChild(b);
  });
  draw();
  const parts = host.querySelector('#sfParts');
  parts.innerHTML = '<table style="font-size:12px;border-collapse:collapse;"><tr style="opacity:.7;"><td style="padding-right:12px;">Part of the game</td><td style="padding-right:12px;text-align:right;">Moves</td><td style="padding-right:12px;text-align:right;">Temperature</td><td>What the bot would use</td></tr>' +
    res.series.map(function (s) {
      return '<tr><td style="padding:2px 12px 2px 0;"><span style="display:inline-block;width:9px;height:9px;border-radius:5px;background:' + s.color + ';margin-right:6px;"></span>' + s.label + '</td>' +
        '<td style="text-align:right;padding-right:12px;">' + s.n + '</td>' +
        '<td style="text-align:right;padding-right:12px;">' + (s.fit && !s.tail ? (1 / s.fit.alpha).toFixed(2) : '\u2014') + '</td>' +
        '<td>' + styleFitBotCell(s) + '</td></tr>';
    }).join('') + '</table>' +
    '<div style="opacity:.6;font-size:11px;margin-top:4px;">Slider values run from \u22125 to +5 and are listed in the order the fit picked them: first the control that explains most, then whichever adds most on top of it. They work as a set, so read them together, not one by one. * = on its own this control is within noise or leans the other way; it is there to adjust the others (for example, to take back part of what Attack over-does). The chart above shows each control on its own. A 0 is too small to move a slider.</div>' +
      '<div style="opacity:.6;font-size:11px;margin-top:4px;">Temperature 1.00 is Maia\u2019s own spread of choices. Time-pressure rows need the game\u2019s clock times (' + res.nClocks + ' of ' + res.nGames + ' games had them); slips use Lichess\u2019s own computer analysis, which only ' + res.nAnalysed + ' of ' + res.nGames + ' games had. ' +
    'The two \u201cunusual moves\u201d rows take the moves the player chose from the least likely end of Maia\u2019s distribution (the moves that together hold the lowest 10% or 5% of its probability) and ask which of those it picked: a dot to the right means their unusual choices lean that way compared with the other unusual moves. They need many games (the 10% part about 150 or more, the 5% part about 300 or more) and are not used for the bot.</div>';
  const exportDoc = function (allOn) { return styleFitExportHTML(res, host.querySelector('#sfParts').innerHTML, allOn); };
  host.querySelector('#sfSaveHtml').onclick = function () {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([exportDoc(false)], { type: 'text/html' }));
    a.download = 'style-fit-' + res.user + '-' + res.speed + '.html';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  };
  host.querySelector('#sfSavePdf').onclick = function () {
    // print the export from a hidden frame, so nothing else on the page is printed
    const f = document.createElement('iframe');
    f.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0;';
    f.srcdoc = exportDoc(true);
    f.onload = function () {
      try { f.contentWindow.focus(); f.contentWindow.print(); } catch (e) { /* print blocked: HTML save still works */ }
      setTimeout(function () { f.remove(); }, 60000);
    };
    document.body.appendChild(f);
  };
  host.querySelector('#sfBotGo').onclick = function () {
    const note = host.querySelector('#sfBotNote');
    try {
      const sm = styleFitOpenBot(res, host.querySelector('#sfBotFrom').value, host.querySelector('#sfBotOpen').value === '1');
      const names = Object.keys(sm.attractors).concat(Object.keys(sm.pieces));
      note.textContent = 'Opened: Maia 3 at ' + sm.elo + ', temperature ' + sm.temp.toFixed(2) + ', CP Budget ' + sm.budget +
        (names.length ? ', controls ' + names.map(function (k) { return (STYLEFIT_CTRL_NAMES[k] || k) + ' ' + (sm.attractors[k] != null ? sm.attractors[k] : sm.pieces[k]); }).join(', ') : ', no controls (plays like Maia)') +
        (sm.capped ? '. The Budget was capped at 300, so the style is a little weaker than fitted' : '') +
        (sm.opening.white || sm.opening.black ? '. Openings: ' + sm.opening.white + ' as White, ' + sm.opening.black + ' as Black, each leaving the book where the player does' : '') + '.';
    } catch (e) { note.textContent = e.message; }
  };
}

// Lichess gave fewer games than asked for: say how many, and let the person
// decide. Resolves 'proceed', 'retry' or 'cancel'.
function styleFitAskShort(n, wanted, stat, err) {
  return new Promise(function (resolve) {
    const box = document.createElement('div');
    box.setAttribute('role', 'alertdialog'); box.setAttribute('aria-modal', 'true');
    box.style.cssText = 'position:fixed;inset:0;z-index:6100;background:rgba(0,0,0,0.55);display:flex;align-items:center;justify-content:center;';
    box.innerHTML = '<div style="background:var(--surface,#1b1b1b);color:var(--text,#eee);border:1px solid var(--border,#444);border-radius:8px;padding:18px 20px;width:min(420px,92vw);font-size:13px;line-height:1.5;">' +
      '<div style="font-weight:600;margin-bottom:6px;">Only able to download ' + n + ' game' + (n === 1 ? '' : 's') + '</div>' +
      '<div>You asked for ' + wanted + '. Lichess stopped sending games (a player may have fewer in this speed, or Lichess slowed the download; a token raises its limit). ' +
      'Proceed with ' + n + ', or ask Lichess for more?</div>' +
      (stat ? '<div style="margin-top:8px;font-size:11px;opacity:.7;">This time: ' + stat.requests + ' request' + (stat.requests === 1 ? '' : 's') + ' to Lichess (last answer ' + (stat.status || 'none') +
        '), ' + stat.sent + ' game' + (stat.sent === 1 ? '' : 's') + ' sent' +
        (stat.other ? ', ' + stat.other + ' from set-up positions or other variants left out' : '') +
        (stat.unreadable ? ', ' + stat.unreadable + ' that could not be read left out' : '') +
        (err ? '. Problem: ' + (err.message || err) : '') + '. ' + (stat.token ? 'A token was used.' : 'No token was used.') + '</div>' : '') +
      '<div style="margin-top:14px;display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">' +
      '<button type="button" data-a="cancel" style="padding:6px 14px;">Cancel</button>' +
      '<button type="button" data-a="retry" style="padding:6px 14px;">Try again</button>' +
      '<button type="button" data-a="proceed" style="padding:6px 14px;">Proceed with ' + n + '</button></div></div>';
    box.addEventListener('click', function (e) {
      const a = e.target && e.target.getAttribute && e.target.getAttribute('data-a');
      if (a) { box.remove(); resolve(a); }
    });
    document.body.appendChild(box);
  });
}

// The Style Fit window: the form and the speed check side by side, the report
// under them. It is built once and then only hidden, so closing and reopening
// it keeps the report.
// opts.doppelganger: opened from the Bot Builder's button; when the analysis is
// done the bot is made in the builder straight away (all moves, with their openings).
function openStyleFit(opts) {
  opts = opts || {};
  let box = document.getElementById('sfSpeedModal');
  if (box) {
    box.dataset.doppel = opts.doppelganger ? '1' : '';
    box.style.display = 'flex';
    return;
  }
  const sample = function (file, label) {
    return '<a href="/samples/style-fit-' + file + '.html" target="_blank" rel="noopener">' + label + '</a>';
  };
  box = document.createElement('div');
  box.id = 'sfSpeedModal';
  box.dataset.doppel = opts.doppelganger ? '1' : '';
  box.innerHTML =
    '<div id="styleFitWin" role="dialog" aria-modal="true" aria-label="Style Fit (beta)">' +
    '<div class="panel-header"><span class="panel-title">\ud83c\udfad Style Fit <span class="beta-pill">BETA</span></span>' +
    '<button type="button" class="panel-close" id="sfSpeedClose" aria-label="Close">\u2715</button></div>' +
    '<div class="panel-body">' +
    '<div class="sf-lead"><b>Assess your own play:</b> see where your moves differ from what Maia expects at your rating. <b>Or emulate a player:</b> make a bot that plays like you, a friend or any Lichess player.</div>' +
    '<div class="bf-note sf-busy" id="sfBusyNote" role="status" hidden></div>' +
    '<div class="bf-cols">' +
    '<section><h3>Analyse yourself or another player</h3>' +
    '<div class="bf-row"><label class="bf-lbl" for="sfUser">Lichess username</label>' +
    '<input id="sfUser" class="sf-input" placeholder="Type username" autocomplete="off" spellcheck="false" autocapitalize="off"></div>' +
    '<div class="bf-row"><div class="bf-lbl">Games to read<span class="bf-sub">150 gives a usable profile, 500 a stable one</span></div>' +
    '<select id="sfGames" class="sf-hidden" tabindex="-1" aria-label="Games to read">' +
    STYLEFIT_GAME_COUNTS.map(function (n) { return '<option value="' + n + '" data-short="' + n + '"' + (n === 250 ? ' selected' : '') + '>' + n + ' games</option>'; }).join('') + '</select></div>' +
    '<div class="bf-row"><div class="bf-lbl">Time control</div>' +
    '<select id="sfSpeed" class="sf-hidden" tabindex="-1" aria-label="Time control"><option value="blitz">Blitz</option><option value="rapid">Rapid</option><option value="bullet">Bullet</option><option value="classical">Classical</option></select></div>' +
    '<div class="bf-row"><div class="bf-lbl">Which games<span class="bf-sub">Players often try things in casual games</span></div>' +
    '<select id="sfKind" class="sf-hidden" tabindex="-1" aria-label="Which games"><option value="rated">Rated</option><option value="both">Rated and casual</option><option value="casual">Casual</option></select></div>' +
    '<div class="bf-row"><label class="bf-lbl" for="sfToken">Lichess token<span class="bf-sub">Optional, for faster downloads. Sent only to Lichess, never saved.</span></label>' +
    '<input id="sfToken" class="sf-input" type="password" placeholder="Paste a token" autocomplete="off"></div>' +
    '<div class="bf-row bf-seg"><button type="button" id="sfRun" class="sf-primary">Analyse</button>' +
    '<button type="button" id="sfStop" style="display:none;">Stop</button></div>' +
    '</section>' +
    '<section><h3>Before you start</h3>' +
    '<div class="bf-row"><div class="bf-lbl">How long will it take?<span class="bf-sub">The analysis runs on your computer. Keep this tab open and the computer awake.</span></div>' +
    '<div class="bf-seg"><button type="button" id="sfSpeedGo">Check my speed (10 seconds)</button></div>' +
    '<div class="bf-pop" id="sfSpeedBody" hidden></div></div>' +
    '<div class="bf-row"><div class="bf-lbl">See a sample report</div><div class="sf-samples">' +
    sample('magnus', 'Magnus Carlsen') + sample('gingergm', 'GingerGM (Simon Williams)') + sample('agadmator', 'agadmator') +
    sample('club-player', 'A 1500 club player') + sample('1200-player', 'A 1200 club player') + sample('all-players', 'All five side by side') +
    '</div></div></section></div>' +
    '<div id="sfStatus" role="status"></div>' +
    '</div></div>';
  document.body.appendChild(box);
  ['sfGames', 'sfSpeed', 'sfKind'].forEach(function (id) { styleFitSegments(box.querySelector('#' + id)); });
  const status = box.querySelector('#sfStatus'), run = box.querySelector('#sfRun'), stop = box.querySelector('#sfStop');
  const busy = box.querySelector('#sfBusyNote');
  const cancel = { stop: false };
  let running = false;
  const close = function () {
    // The analysis borrows the page's bot settings, so the board cannot be
    // used while it runs: the window stays until it is done or stopped.
    if (running) {
      busy.hidden = false;
      busy.textContent = 'The analysis is still running and is using the board\u2019s bot settings. Press Stop first, or leave this open and use another tab.';
      box.querySelector('.panel-body').scrollTop = 0;
      return;
    }
    box.style.display = 'none';
  };
  box.querySelector('#sfSpeedClose').onclick = close;
  box.querySelector('#sfSpeedGo').onclick = function () { styleFitSpeedCheck(box); };
  stop.onclick = function () { cancel.stop = true; status.textContent = 'Stopping after the games in progress\u2026'; };
  box.querySelector('#sfUser').addEventListener('keydown', function (e) { if (e.key === 'Enter' && !run.disabled) run.click(); });
  run.onclick = async function () {
    const user = box.querySelector('#sfUser').value.trim();
    if (!user) { status.textContent = 'Type a Lichess username.'; status.scrollIntoView({ block: 'nearest' }); return; }
    cancel.stop = false; running = true; run.disabled = true; stop.style.display = '';
    status.textContent = 'Starting\u2026';
    status.scrollIntoView({ block: 'nearest' });
    try {
      const res = await styleFitAnalyse({
        user: user, games: +box.querySelector('#sfGames').value, speed: box.querySelector('#sfSpeed').value, kind: box.querySelector('#sfKind').value,
        token: box.querySelector('#sfToken').value.trim(), cancel: cancel,
        onShort: styleFitAskShort,
        onStatus: function (t) { status.textContent = t; } });
      window._styleFitResult = res;
      styleFitReport(res, status);
      if (box.dataset.doppel) {
        const go = status.querySelector('#sfBotGo');
        if (go) {
          go.click();   // the same button as below: All moves, with their openings and book depth
          const see = document.createElement('div');
          see.className = 'bf-seg'; see.style.marginTop = '8px';
          see.innerHTML = '<button type="button" class="sf-primary">Close this window and see the bot</button>';
          see.firstChild.onclick = close;
          status.querySelector('#sfBotNote').insertAdjacentElement('afterend', see);
        }
      }
    } catch (e) { status.textContent = e && e.message ? e.message : String(e); }
    running = false; busy.hidden = true; run.disabled = false; stop.style.display = 'none';
  };
}

// The beta's way in: ?stylefit on the address.
if (/[?&]stylefit(&|=|$)/.test(location.search)) {
  window.addEventListener('load', function () { setTimeout(openStyleFit, 500); });
}
