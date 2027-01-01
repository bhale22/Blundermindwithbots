// Stoat's nine variants: the rules (through chessops) and the network's input.
// The input format is StoatBot's stoatbot/encode.py (the training code's);
// test/stoat-variants.test.js checks this file against it move for move.
// Loaded by the variants page, and by node for the tests.
(function (root, factory) {
  if (typeof module !== 'undefined') module.exports = factory(require('./chessops.js'));
  else root.StoatCore = factory(root.chessops);
})(typeof self !== 'undefined' ? self : this, function (co) {
  'use strict';

  // key -> the id the network was trained with, and chessops' name for the rules
  const VARIANTS = {
    standard:      { id: 0, rules: 'chess',         name: 'Standard' },
    chess960:      { id: 1, rules: 'chess',         name: 'Chess960' },
    crazyhouse:    { id: 2, rules: 'crazyhouse',    name: 'Crazyhouse' },
    atomic:        { id: 3, rules: 'atomic',        name: 'Atomic' },
    antichess:     { id: 4, rules: 'antichess',     name: 'Antichess' },
    kingOfTheHill: { id: 5, rules: 'kingofthehill', name: 'King of the Hill' },
    threeCheck:    { id: 6, rules: '3check',        name: 'Three-check' },
    horde:         { id: 7, rules: 'horde',         name: 'Horde' },
    racingKings:   { id: 8, rules: 'racingkings',   name: 'Racing Kings' },
  };
  const WIDTH = 133;
  const ROLES = ['pawn', 'knight', 'bishop', 'rook', 'queen', 'king'];   // the planes' order
  const LETTER = { pawn: 'p', knight: 'n', bishop: 'b', rook: 'r', queen: 'q', king: 'k' };
  const POCKET = ['pawn', 'knight', 'bishop', 'rook', 'queen'];

  const squareName = (s) => 'abcdefgh'[s % 8] + (Math.floor(s / 8) + 1);
  const uci = (m) => m.role ? LETTER[m.role].toUpperCase() + '@' + squareName(m.to)
    : squareName(m.from) + squareName(m.to) + (m.promotion ? LETTER[m.promotion] : '');

  // The move numbers: every from-to, promotions, drops, antichess' king promotion.
  const VOCAB = (() => {
    const list = [], files = 'abcdefgh';
    for (let f = 0; f < 64; f++) for (let t = 0; t < 64; t++) list.push(squareName(f) + squareName(t));
    for (let f = 0; f < 8; f++) for (let t = 0; t < 8; t++) for (const p of 'qrbn') list.push(files[f] + '7' + files[t] + '8' + p);
    for (const p of 'PNBRQ') for (let s = 0; s < 64; s++) list.push(p + '@' + squareName(s));
    for (let f = 0; f < 8; f++) for (let t = 0; t < 8; t++) list.push(files[f] + '7' + files[t] + '8k');
    const map = new Map();
    list.forEach((u, i) => map.set(u, i));
    return map;
  })();

  // Chess960 start number 0-959 (Scharnagl) as a FEN.
  function fen960(n) {
    const row = new Array(8).fill(null);
    const free = () => row.map((p, i) => p ? null : i).filter((i) => i !== null);
    let q = n;
    row[(q % 4) * 2 + 1] = 'b'; q = Math.floor(q / 4);
    row[(q % 4) * 2] = 'b'; q = Math.floor(q / 4);
    row[free()[q % 6]] = 'q'; q = Math.floor(q / 6);
    const knights = [[0, 1], [0, 2], [0, 3], [0, 4], [1, 2], [1, 3], [1, 4], [2, 3], [2, 4], [3, 4]][q];
    const f = free();
    row[f[knights[0]]] = 'n'; row[f[knights[1]]] = 'n';
    const rest = free();
    row[rest[0]] = 'r'; row[rest[1]] = 'k'; row[rest[2]] = 'r';
    const back = row.join('');
    return back + '/pppppppp/8/8/8/8/PPPPPPPP/' + back.toUpperCase() + ' w KQkq - 0 1';
  }

  // A new position; `fen` only for a Chess960 start or a test.
  function newPosition(key, fen) {
    const rules = VARIANTS[key].rules;
    if (!fen) return co.defaultPosition(rules);
    return co.setupPosition(rules, co.parseFen(fen).unwrap()).unwrap();
  }

  const isCastle = (pos, m) => m.from !== undefined && pos.board.getRole(m.from) === 'king' &&
    pos.board[pos.turn].has(m.to);

  function legalMoves(pos) {
    const out = [], ctx = pos.ctx();
    for (const from of pos.board[pos.turn]) {
      const pawn = pos.board.pawn.has(from);
      for (const to of pos.dests(from, ctx)) {
        const rank = Math.floor(to / 8);
        if (pawn && (rank === 0 || rank === 7)) {
          const roles = ['queen', 'rook', 'bishop', 'knight'];
          if (pos.rules === 'antichess') roles.push('king');
          for (const promotion of roles) out.push({ from, to, promotion });
        } else out.push({ from, to });
      }
    }
    if (pos.pockets) {
      for (const role of POCKET) {
        if (!pos.pockets[pos.turn][role]) continue;
        for (let to = 0; to < 64; to++) if (!pos.board.occupied.has(to) && pos.isLegal({ role, to }, ctx)) out.push({ role, to });
      }
    }
    return out;
  }

  // The network's number for `move` in `pos`. `moves` (the legal ones) is only
  // needed for castling: the network names it by the king's destination unless
  // the king could also walk there.
  function moveIndex(pos, move, moves) {
    const flip = pos.turn === 'black';
    if (move.role) return VOCAB.get(LETTER[move.role].toUpperCase() + '@' + squareName(flip ? move.to ^ 56 : move.to));
    let from = move.from, to = move.to;
    if (isCastle(pos, move)) {
      const dest = Math.floor(from / 8) * 8 + (to > from ? 6 : 2);
      const walks = (moves || legalMoves(pos)).some((m) => m.from === from && m.to === dest);
      if (dest !== from && !walks) to = dest;
    }
    if (flip) { from ^= 56; to ^= 56; }
    return VOCAB.get(squareName(from) + squareName(to) + (move.promotion ? LETTER[move.promotion] : ''));
  }

  // 12 planes of `pos`, as the side to move sees it, into T at plane `at`.
  function planes(T, pos, at) {
    const mine = pos.turn;
    for (const sq of pos.board.occupied) {
      const p = pos.board.get(sq);
      const plane = ROLES.indexOf(p.role) + (p.color === mine ? 0 : 6);
      T[(mine === 'black' ? sq ^ 56 : sq) * WIDTH + at + plane] = 1;
    }
  }

  // history: positions, oldest first, ending with the one to move in.
  // clocks: null (untimed) or { base, inc, own, opp, recent: [seconds...] } —
  // `own` is the mover's clock when the turn began, `recent` the seconds spent
  // on earlier moves, the latest first.
  function tokens(history, key, clocks) {
    const vid = VARIANTS[key].id;
    let hist = history.slice(-8);
    const pos = hist[hist.length - 1];
    while (hist.length < 8) hist.unshift(hist[0]);
    const T = new Float32Array(64 * WIDTH);
    hist.forEach((p, i) => planes(T, p, i * 12));
    const flip = pos.turn === 'black', view = (s) => flip ? s ^ 56 : s;
    for (const sq of pos.castles.castlingRights) T[view(sq) * WIDTH + 100] = 1;
    const ep = pos.epSquare;
    if (ep !== undefined) {
      const ctx = pos.ctx();
      for (const from of pos.board.pawn.intersect(pos.board[pos.turn])) {
        if (pos.dests(from, ctx).has(ep)) { T[view(ep) * WIDTH + 101] = 1; break; }
      }
    }
    const all = new Float32Array(WIDTH);   // planes with one value on every square
    if (clocks) {
      all[96] = clocks.base / 100; all[97] = clocks.inc / 100; all[98] = clocks.own / 100;
      all[102] = 1; all[103] = clocks.opp / 100;
      (clocks.recent || []).slice(0, 7).forEach((s, i) => { all[104 + i] = s / 100; });
    }
    all[111] = vid === 1 ? 1 : 0;
    const them = flip ? 'white' : 'black';
    if (pos.pockets) {
      POCKET.forEach((role, i) => {
        all[113 + i] = pos.pockets[pos.turn][role] / 8;
        all[118 + i] = pos.pockets[them][role] / 8;
      });
      for (const sq of pos.board.promoted) T[view(sq) * WIDTH + 112] = 1;
    }
    if (pos.remainingChecks) {
      all[123] = pos.remainingChecks[pos.turn] / 3;
      all[124] = pos.remainingChecks[them] / 3;
    }
    all[125] = flip ? 1 : 0;
    if (vid >= 2) all[126 + vid - 2] = 1;
    for (let k = 96; k < WIDTH; k++) {
      if (!all[k]) continue;
      for (let s = 0; s < 64; s++) T[s * WIDTH + k] = all[k];
    }
    return T;
  }

  // The same position for the repetition rule (move counters left off).
  const positionKey = (pos) => co.makeFen(pos.toSetup()).split(' ').filter((_, i, a) => i < a.length - 2).join(' ');

  // null while the game goes on, else { winner: 'white'|'black'|null, why }.
  // `keys`: positionKey of every position so far, this one included.
  function result(pos, keys) {
    const out = pos.outcome();
    if (out) {
      const w = out.winner || null;
      let why = w ? 'checkmate' : pos.isStalemate() ? 'stalemate' : 'not enough material';
      if (pos.isVariantEnd()) {
        why = { atomic: 'the king exploded', antichess: 'no pieces left', kingofthehill: 'the king reached the hill',
          '3check': 'third check', horde: 'the horde is gone', racingkings: 'the race is over' }[pos.rules] || why;
      } else if (pos.rules === 'antichess') why = 'no moves left';
      return { winner: w, why };
    }
    if (pos.halfmoves >= 100) return { winner: null, why: 'fifty moves without a capture or pawn move' };
    if (keys && keys.filter((k) => k === keys[keys.length - 1]).length >= 3) return { winner: null, why: 'repetition' };
    return null;
  }

  return { VARIANTS, WIDTH, POCKET, VOCAB, squareName, uci, fen960, newPosition, isCastle, legalMoves,
    moveIndex, tokens, positionKey, result, makeSan: co.makeSan };
});
