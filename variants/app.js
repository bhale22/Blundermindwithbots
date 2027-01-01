// The variants page: one board, nine sets of rules, Stoat on the other side.
(function () {
  'use strict';
  const core = window.StoatCore;
  const $ = (id) => document.getElementById(id);
  const STORE = 'bm_stoatVariants';
  const LETTER = { pawn: 'P', knight: 'N', bishop: 'B', rook: 'R', queen: 'Q', king: 'K' };
  const ABOUT = {
    standard: 'The usual game.',
    chess960: 'The back rank is shuffled. To castle, move the king onto the rook (or to its usual castled square).',
    crazyhouse: 'Pieces you capture join your pocket. On your turn you may drop one on an empty square instead of moving.',
    atomic: 'A capture blows up the square: both pieces, and every piece next to it except pawns. Lose your king and you lose.',
    antichess: 'Capturing is compulsory. You win by losing all your pieces or by having no move. The king is an ordinary piece.',
    kingOfTheHill: 'Checkmate wins, and so does walking your king to one of the four centre squares.',
    threeCheck: 'Checkmate wins, and so does giving check three times.',
    horde: 'White has 36 pawns and no king and must checkmate. Black wins by taking every white piece.',
    racingKings: 'First king to the top rank wins. No checks are allowed, by either side.',
  };
  const STYLES = [['0', 'Most likely move'], ['0.5', 'Steady'], ['1', 'Natural'], ['1.3', 'Varied'], ['2', 'Wild']];
  const TIMES = [['', 'No clock'], ['60+0', '1 min'], ['180+2', '3 min + 2 s'], ['300+0', '5 min'], ['600+5', '10 min + 5 s'], ['900+10', '15 min + 10 s']];

  // ── Setup controls ─────────────────────────────────────────────────────────
  const fill = (sel, pairs, value) => {
    sel.innerHTML = pairs.map(([v, t]) => '<option value="' + v + '">' + t + '</option>').join('');
    sel.value = value;
  };
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(STORE)) || {}; } catch (e) {}
  fill($('s-variant'), Object.entries(core.VARIANTS).map(([k, v]) => [k, v.name]), saved.variant || 'standard');
  fill($('s-elo'), Array.from({ length: 21 }, (_, i) => [600 + i * 100, 600 + i * 100]), saved.elo || 1500);
  fill($('s-temp'), STYLES, saved.temp ?? '1');
  fill($('s-tc'), TIMES, saved.tc ?? '300+0');
  fill($('s-color'), [['random', 'Either colour'], ['white', 'White'], ['black', 'Black']], saved.color || 'random');
  const settings = () => ({ variant: $('s-variant').value, elo: +$('s-elo').value, temp: $('s-temp').value,
    tc: $('s-tc').value, color: $('s-color').value });
  const describe = () => {
    const k = $('s-variant').value;
    $('about').textContent = ABOUT[k];
    const horde = k === 'horde';
    $('s-color').options[1].textContent = horde ? 'White (the pawns)' : 'White';
    $('s-color').options[2].textContent = horde ? 'Black (the pieces)' : 'Black';
  };
  $('setup').addEventListener('change', () => {
    describe();
    try { localStorage.setItem(STORE, JSON.stringify(settings())); } catch (e) {}
    if (!game || game.plies === 0 || game.over) preview();
  });

  // ── The model ──────────────────────────────────────────────────────────────
  // The same worker, and the same stored copy of the model, as the main app.
  const net = { worker: null, ready: false, fetching: false, pending: new Map(), next: 0 };
  function loadText(text, failed) {
    $('load').textContent = text;
    $('retry').hidden = !failed;
    $('start').disabled = !net.ready;
  }
  async function loadModel() {
    let info = null;
    try { info = await (await fetch('/api/stoat', { cache: 'no-store' })).json(); } catch (e) {}
    if (!info || !info.available) { loadText('Stoat is not available here.', true); return; }
    const w = new Worker('/maia-worker.js?model=' + info.version);
    net.worker = w;
    const fail = (why) => {
      console.warn('Stoat:', why);
      net.ready = false; net.fetching = false;
      loadText('Stoat could not be loaded.', true);
    };
    w.onerror = fail;
    w.onmessage = (e) => {
      const msg = e.data;
      if (msg.type === 'status') {
        net.ready = msg.status === 'ready';
        if (net.ready) {
          loadText('Ready. Stoat is stored on this device.');
          if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
          if (game && !game.over) botTurn();
        } else if (msg.status === 'no-cache' && !net.fetching) {
          net.fetching = true;
          loadText('Downloading Stoat (11 MB, once)…');
          w.postMessage({ type: 'download' });
        }
      } else if (msg.type === 'progress') {
        if (!net.ready) loadText('Downloading Stoat… ' + Math.round(msg.progress) + '%');
      } else if (msg.type === 'inference-result') {
        const p = net.pending.get(msg.id);
        net.pending.delete(msg.id);
        if (p) p.resolve(new Float32Array(msg.logitsMove));
      } else if (msg.type === 'error') {
        const p = net.pending.get(msg.id);
        if (p) { net.pending.delete(msg.id); p.reject(new Error(msg.message)); } else if (!net.ready) fail(msg.message);
      }
    };
    w.postMessage({ type: 'init', modelUrl: '/models/stoat.onnx', modelVersion: info.version });
  }
  // The network also says how long a person would think; the worker does not
  // pass that on, so the bot's pace is set here.
  function think(tokens, elo) {
    const id = net.next++;
    return new Promise((resolve, reject) => {
      net.pending.set(id, { resolve, reject });
      const elos = () => new Float32Array([elo]).buffer;
      net.worker.postMessage({ type: 'inference', id, tokens: tokens.buffer, width: core.WIDTH, batchSize: 1,
        eloSelfs: elos(), eloOppos: elos() }, [tokens.buffer]);
    });
  }
  $('retry').addEventListener('click', () => {
    if (net.worker) net.worker.terminate();
    net.worker = null; net.fetching = false;
    loadText('Loading…');
    loadModel();
  });

  // ── The game ───────────────────────────────────────────────────────────────
  let game = null, sel = null, serial = 0;

  function makeGame(s) {
    const variant = s.variant;
    const start = variant === 'chess960' ? core.fen960(Math.floor(Math.random() * 960)) : null;
    const pos = core.newPosition(variant, start);
    const human = s.color === 'random' ? (Math.random() < 0.5 ? 'white' : 'black') : s.color;
    const [base, inc] = s.tc ? s.tc.split('+').map(Number) : [0, 0];
    return { id: ++serial, variant, elo: s.elo, temp: +s.temp, human, pos, history: [pos.clone()],
      keys: [core.positionKey(pos)], sans: [], spent: [], plies: 0, last: null, over: null,
      timed: base > 0, base, inc, clock: { white: base, black: base }, turnStart: null };
  }

  // The chosen variant's starting position, before a game is started.
  function preview() {
    game = makeGame(settings());
    game.over = { idle: true };
    sel = null;
    render();
  }

  function startGame() {
    game = makeGame(settings());
    sel = null;
    render();
    if (window.matchMedia('(max-width: 799px)').matches) $('game').scrollIntoView({ behavior: 'smooth' });
    botTurn();
  }
  $('start').addEventListener('click', startGame);
  $('resign').addEventListener('click', () => {
    if (game && !game.over) finish({ winner: other(game.human), why: 'resignation' });
  });

  const other = (c) => (c === 'white' ? 'black' : 'white');
  const now = () => performance.now() / 1000;
  const clocksRunning = () => game.timed && !game.over && game.plies >= 2;   // as on Lichess
  const timeLeft = (c) => game.clock[c] - (clocksRunning() && game.pos.turn === c && game.turnStart !== null ? now() - game.turnStart : 0);

  function finish(res) {
    if (game.timed && game.turnStart !== null && clocksRunning()) game.clock[game.pos.turn] = Math.max(0, timeLeft(game.pos.turn));
    game.over = res;
    sel = null;
    endDrag();
    $('promo').hidden = true;
    render();
  }

  function flagCheck() {
    if (!game || game.over || !clocksRunning()) return false;
    const turn = game.pos.turn;
    if (timeLeft(turn) > 0) return false;
    game.clock[turn] = 0;
    game.turnStart = null;
    const winner = game.pos.hasInsufficientMaterial(other(turn)) ? null : other(turn);
    finish({ winner, why: winner ? 'time' : 'time, but no material to win with' });
    return true;
  }
  setInterval(() => { if (game && !game.over && !flagCheck()) renderClocks(); }, 100);

  function play(move) {
    if (flagCheck()) return;
    const g = game, pos = g.pos, turn = pos.turn;
    let spent = 0;
    if (g.timed && clocksRunning() && g.turnStart !== null) {
      spent = now() - g.turnStart;
      g.clock[turn] = g.clock[turn] - spent + g.inc;
    }
    g.sans.push(core.makeSan(pos, move));
    g.last = move.role ? [move.to] : [move.from, move.to];
    pos.play(move);
    g.plies++;
    g.spent.push(spent);
    g.history.push(pos.clone());
    if (g.history.length > 8) g.history.shift();
    g.keys.push(core.positionKey(pos));
    g.turnStart = now();
    sel = null;
    const res = core.result(pos, g.keys);
    if (res) finish(res); else { render(); botTurn(); }
  }

  const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());

  function pick(logits, moves, pos, temp, elo) {
    const z = moves.map((m) => logits[core.moveIndex(pos, m, moves)]);
    const max = Math.max(...z);
    if (temp <= 0) return moves[z.indexOf(max)];
    // Its rarest moves are left out, whatever the style (they are where its very
    // strange ones are): under 1% up to 1200, rising to 3% from 2100.
    const cut = Math.round(1 + 2 * Math.max(0, Math.min(1, (elo - 1200) / 900))) / 100;
    const odds = z.map((v) => Math.exp(v - max)), total = odds.reduce((a, b) => a + b, 0);
    const w = z.map((v, i) => (odds[i] === 1 || odds[i] / total >= cut) ? Math.exp((v - max) / temp) : 0);
    let r = Math.random() * w.reduce((a, b) => a + b, 0);
    for (let i = 0; i < moves.length; i++) { r -= w[i]; if (r <= 0) return moves[i]; }
    return moves[moves.length - 1];
  }

  let busy = 0;   // the game Stoat is already thinking in
  async function botTurn() {
    const g = game;
    if (!g || g.over || !net.ready || g.pos.turn === g.human || busy === g.id) return;
    busy = g.id;
    const began = now(), turn = g.pos.turn;
    const moves = core.legalMoves(g.pos);
    const clocks = g.timed ? { base: g.base, inc: g.inc, own: g.clock[turn], opp: g.clock[other(turn)],
      recent: g.spent.slice(-7).reverse() } : null;
    let logits;
    try { logits = await think(core.tokens(g.history, g.variant, clocks), g.elo); }
    catch (e) {
      console.warn('Stoat:', e);
      busy = 0;
      if (game === g) $('status').textContent = 'Stoat could not make a move. Start a new game.';
      return;
    }
    if (game !== g || g.over) { busy = 0; return; }
    const move = pick(logits, moves, g.pos, g.temp, g.elo);
    // A person-like pause: a second or two, never a real share of a short clock.
    let pause = moves.length === 1 ? 0.5 : Math.min(8, Math.exp(Math.log(1.6) + 0.7 * gauss()));
    if (g.timed) pause = Math.min(pause, Math.max(0, timeLeft(turn)) / 40 + 0.5 * g.inc + 0.1);
    setTimeout(() => {
      busy = 0;
      if (game === g && !g.over) play(move);
    }, Math.max(0, pause - (now() - began)) * 1000);
  }

  // ── Drawing ────────────────────────────────────────────────────────────────
  const board = $('board');
  const squares = [];
  for (let i = 0; i < 64; i++) {
    const d = document.createElement('div');
    d.setAttribute('role', 'gridcell');
    board.appendChild(d);
    squares.push(d);
  }
  const squareAt = (i) => (game.human === 'black' ? Math.floor(i / 8) * 8 + 7 - (i % 8) : (7 - Math.floor(i / 8)) * 8 + (i % 8));
  const img = (color, role) => '<img alt="' + color + ' ' + role + '" src="' + window.STOAT_PIECES[color[0] + LETTER[role]] + '">';
  const myTurn = () => game && !game.over && game.pos.turn === game.human;

  // Where the picked piece (or pocket piece) may go: square -> its moves.
  function targets() {
    const map = new Map();
    if (!sel || !myTurn()) return map;
    const add = (sq, m) => map.set(sq, (map.get(sq) || []).concat(m));
    for (const m of core.legalMoves(game.pos)) {
      if (sel.role ? m.role !== sel.role : m.from !== sel.from) continue;
      add(m.to, m);
      // Castling is stored as king onto rook; the usual castled square works too.
      if (!m.role && game.variant !== 'chess960' && core.isCastle(game.pos, m)) {
        add(Math.floor(m.from / 8) * 8 + (m.to > m.from ? 6 : 2), m);
      }
    }
    return map;
  }

  function render() {
    const g = game, pos = g.pos, dests = targets();
    const forced = myTurn() && g.variant === 'antichess'
      && core.legalMoves(pos).some((m) => pos.board.occupied.has(m.to) || m.to === pos.epSquare && pos.board.pawn.has(m.from));
    const movable = forced ? new Set(core.legalMoves(pos).map((m) => m.from)) : null;
    const king = !g.over && pos.isCheck() ? pos.board.kingOf(pos.turn) : undefined;
    for (let i = 0; i < 64; i++) {
      const sq = squareAt(i), d = squares[i], p = pos.board.get(sq), f = sq % 8, r = Math.floor(sq / 8);
      let c = 'sq ' + ((f + r) % 2 ? 'light' : 'dark');
      if (g.variant === 'kingOfTheHill' && (f === 3 || f === 4) && (r === 3 || r === 4)) c += ' goal';
      if (g.variant === 'racingKings' && r === 7) c += ' goal';
      if (g.last && g.last.includes(sq)) c += ' last';
      if (sq === king) c += ' check';
      if (sel && sel.from === sq) c += ' sel';
      if (dests.has(sq)) c += ' dest' + (p ? ' full' : '');
      if (movable && movable.has(sq) && !sel) c += ' must';
      d.className = c;
      d.dataset.sq = sq;
      d.innerHTML = (p ? img(p.color, p.role) : '')
        + (i % 8 === 0 ? '<span class="coord r">' + (r + 1) + '</span>' : '')
        + (i >= 56 ? '<span class="coord f">' + 'abcdefgh'[f] + '</span>' : '');
      // A finger on your own piece drags it; anywhere else it scrolls the page.
      d.style.touchAction = (p && p.color === g.human && !g.over) || dests.has(sq) ? 'none' : 'manipulation';
    }
    renderSide($('side-bottom'), g.human, 'You');
    renderSide($('side-top'), other(g.human), 'Stoat ' + g.elo);
    renderClocks();
    $('resign').hidden = !!g.over;
    let status = '';
    if (g.over && g.over.idle) status = 'Choose your game and press Start.';
    else if (g.over) status = (g.over.winner ? (g.over.winner === g.human ? 'You win' : 'Stoat wins') : 'Draw') + ': ' + g.over.why + '.';
    else if (g.pos.turn === g.human) status = forced ? 'Your move: you must capture.' : 'Your move.';
    else status = 'Stoat is thinking…';
    $('status').textContent = status;
    $('start').textContent = g.plies ? 'New game' : 'Start game';
    $('moves').innerHTML = g.sans.map((s, i) => '<li>' + (i % 2 ? '' : (i / 2 + 1) + '. ') + s + '</li>').join('');
  }

  function renderSide(el, color, name) {
    const g = game;
    el.querySelector('.name').textContent = name + (g.variant === 'horde' ? (color === 'white' ? ' (pawns)' : ' (pieces)') : '');
    el.querySelector('.extra').textContent = g.pos.remainingChecks
      ? 'checks given: ' + (3 - g.pos.remainingChecks[color]) + ' of 3' : '';
    const box = el.querySelector('.pocket');
    box.innerHTML = '';
    if (!g.pos.pockets) return;
    for (const role of core.POCKET) {
      const n = g.pos.pockets[color][role];
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.role = role;
      b.setAttribute('aria-label', role + ', ' + n);
      b.innerHTML = img(color, role) + '<b>' + n + '</b>';
      b.disabled = !n || color !== g.human || !!g.over;
      if (!n) b.style.opacity = '0.2';
      if (sel && sel.role === role && color === g.human) b.className = 'sel';
      box.appendChild(b);
    }
  }

  function renderClocks() {
    for (const [el, color] of [[$('side-bottom'), game.human], [$('side-top'), other(game.human)]]) {
      const c = el.querySelector('.clock');
      if (!game.timed) { c.textContent = ''; continue; }
      const t = Math.max(0, timeLeft(color));
      c.textContent = t < 20 ? t.toFixed(1) : Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0');
      c.classList.toggle('on', !game.over && game.pos.turn === color);
      c.classList.toggle('low', t < 20 && t < game.base / 6);
    }
  }

  // ── Input: tap a piece then a square, or drag it there ─────────────────────
  let drag = null;
  function endDrag() {
    if (drag && drag.ghost) drag.ghost.remove();
    drag = null;
  }

  function choose(moves) {
    if (moves.length === 1) { play(moves[0]); return; }
    const promo = $('promo'), g = game;
    promo.innerHTML = '';
    for (const m of moves) {
      const b = document.createElement('button');
      b.type = 'button';
      b.innerHTML = img(g.human, m.promotion);
      b.addEventListener('click', (e) => { e.stopPropagation(); promo.hidden = true; if (game === g && !g.over) play(m); });
      promo.appendChild(b);
    }
    promo.hidden = false;
  }
  $('promo').addEventListener('click', () => { $('promo').hidden = true; sel = null; render(); });

  function beginDrag(e, what, picture) {
    drag = { x: e.clientX, y: e.clientY, what, picture, ghost: null, id: e.pointerId };
    e.preventDefault();
  }

  board.addEventListener('pointerdown', (e) => {
    const d = e.target.closest('.sq');
    if (!d || !myTurn() || e.button > 0) return;
    const sq = +d.dataset.sq, dests = targets();
    // A target square takes the move, even one with your own rook on it (castling).
    if (dests.has(sq)) { choose(dests.get(sq)); return; }
    const p = game.pos.board.get(sq);
    if (p && p.color === game.human) {
      const again = sel && sel.from === sq;
      sel = { from: sq };
      beginDrag(e, { from: sq, again }, d.querySelector('img'));
      render();
    } else if (sel) { sel = null; render(); }
  });
  $('side-bottom').addEventListener('pointerdown', (e) => {
    const b = e.target.closest('.pocket button');
    if (!b || b.disabled || !myTurn()) return;
    const role = b.dataset.role, again = !!sel && sel.role === role;
    sel = { role };
    beginDrag(e, { role, again }, b.querySelector('img'));
    render();
  });
  window.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.ghost) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 8) return;
      const ghost = document.createElement('img');
      ghost.id = 'ghost';
      ghost.src = window.STOAT_PIECES[game.human[0] + LETTER[sel.role || game.pos.board.getRole(sel.from)]];
      ghost.style.width = ghost.style.height = squares[0].offsetWidth * 1.15 + 'px';
      document.body.appendChild(ghost);
      drag.ghost = ghost;
    }
    drag.ghost.style.left = e.clientX + 'px';
    drag.ghost.style.top = e.clientY + 'px';
  });
  window.addEventListener('pointerup', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dragged = !!drag.ghost, what = drag.what;
    endDrag();
    if (!myTurn() || !sel) return;
    if (dragged) {
      const d = document.elementFromPoint(e.clientX, e.clientY)?.closest('.sq');
      const moves = d && targets().get(+d.dataset.sq);
      if (moves) { choose(moves); return; }
      sel = null;
    } else if (what.again) sel = null;     // a second tap puts it back
    render();
  });
  window.addEventListener('pointercancel', () => { endDrag(); });

  // For the browser test.
  window.stoatVariants = { game: () => game, play, net };

  describe();
  preview();
  loadModel();
})();
