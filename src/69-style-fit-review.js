// ── Style Fit: openings review and "do you see their chances" ───────────────
// Two parts of the report (69-style-fit.js) that are about mistakes, not style.
//
// Openings: results by opening, and what the player's first moves off the named
// lines cost, checked with Stockfish.
//
// Their chances: did the player's move allow a fork, a skewer or a free or
// winning capture, next to how often a typical player of that rating (Maia)
// would have in the same positions. Never a raw count: everyone allows forks.
// No engine is needed, only the rules below.
//
// Pure functions, no DOM: test/style-fit-review.test.js loads this under Node.

// A board here is 64 numbers, a1 = 0 … h8 = 63: 1-6 = P N B R Q K, negative for
// Black, 0 empty.
const SFR_VAL = [0, 1, 3, 3, 5, 9, 100];
const SFR_KNIGHT = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
const SFR_KING = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
const SFR_DIAG = [[1, 1], [-1, 1], [-1, -1], [1, -1]];
const SFR_LINE = [[1, 0], [0, 1], [-1, 0], [0, -1]];
const SFR_PIECE = { P: 1, N: 2, B: 3, R: 4, Q: 5, K: 6, p: -1, n: -2, b: -3, r: -4, q: -5, k: -6 };

function sfrBoard(fen) {
  const b = new Array(64).fill(0), rows = fen.split(' ')[0].split('/');
  for (let r = 0; r < 8; r++) {
    let f = 0;
    for (const ch of rows[r]) {
      if (ch >= '1' && ch <= '8') f += +ch;
      else b[(7 - r) * 8 + f++] = SFR_PIECE[ch];
    }
  }
  return b;
}
const sfrSq = function (s) { return (s.charCodeAt(1) - 49) * 8 + s.charCodeAt(0) - 97; };
const sfrStep = function (sq, df, dr) {
  const f = (sq & 7) + df, r = (sq >> 3) + dr;
  return f >= 0 && f < 8 && r >= 0 && r < 8 ? r * 8 + f : -1;
};

// The squares the piece on sq attacks (its own pieces included: that is defence).
function sfrAttacks(b, sq) {
  const p = b[sq], t = Math.abs(p), out = [];
  if (t === 1) {
    for (const df of [-1, 1]) { const s = sfrStep(sq, df, p > 0 ? 1 : -1); if (s >= 0) out.push(s); }
  } else if (t === 2 || t === 6) {
    for (const d of t === 2 ? SFR_KNIGHT : SFR_KING) { const s = sfrStep(sq, d[0], d[1]); if (s >= 0) out.push(s); }
  } else {
    for (const d of t === 3 ? SFR_DIAG : t === 4 ? SFR_LINE : SFR_KING) {
      for (let s = sfrStep(sq, d[0], d[1]); s >= 0; s = sfrStep(s, d[0], d[1])) { out.push(s); if (b[s]) break; }
    }
  }
  return out;
}
// Values of the `color` (1 or -1) pieces that attack sq.
function sfrAttackers(b, sq, color) {
  const out = [];
  for (const d of SFR_KNIGHT) { const s = sfrStep(sq, d[0], d[1]); if (s >= 0 && b[s] === 2 * color) out.push(3); }
  for (const d of SFR_KING) { const s = sfrStep(sq, d[0], d[1]); if (s >= 0 && b[s] === 6 * color) out.push(100); }
  for (const df of [-1, 1]) { const s = sfrStep(sq, df, color > 0 ? -1 : 1); if (s >= 0 && b[s] === color) out.push(1); }
  for (let i = 0; i < 8; i++) {
    const d = i < 4 ? SFR_DIAG[i] : SFR_LINE[i - 4], slider = i < 4 ? 3 : 4;
    for (let s = sfrStep(sq, d[0], d[1]); s >= 0; s = sfrStep(s, d[0], d[1])) {
      if (!b[s]) continue;
      if (b[s] === slider * color || b[s] === 5 * color) out.push(SFR_VAL[Math.abs(b[s])]);
      break;
    }
  }
  return out;
}

// The board after a move. ep: a pawn going diagonally to an empty square takes
// the pawn beside it. Castling (king two files) brings the rook across.
function sfrMake(b, from, to, promo) {
  const n = b.slice(), p = n[from], t = Math.abs(p);
  if (t === 1 && (from & 7) !== (to & 7) && !n[to]) n[(from & 56) | (to & 7)] = 0;
  if (t === 6 && Math.abs((to & 7) - (from & 7)) === 2) {
    const rank = from & 56, kingside = (to & 7) > (from & 7);
    n[rank + (kingside ? 5 : 3)] = n[rank + (kingside ? 7 : 0)];
    n[rank + (kingside ? 7 : 0)] = 0;
  }
  n[to] = promo ? (p > 0 ? 1 : -1) * promo : p;
  n[from] = 0;
  return n;
}
const sfrInCheck = function (b, color) {
  const k = b.indexOf(6 * color);
  return k >= 0 && sfrAttackers(b, k, -color).length > 0;
};

// Legal moves for `color`: [from, to, board after]. Castling and en passant are
// left out: as replies they all but never make the threats looked for here.
function sfrReplies(b, color) {
  const out = [];
  for (let from = 0; from < 64; from++) {
    const p = b[from];
    if (p * color <= 0) continue;
    let dests, promo = 0;
    if (Math.abs(p) === 1) {
      dests = sfrAttacks(b, from).filter(function (s) { return b[s] * color < 0; });
      const one = sfrStep(from, 0, color);
      if (one >= 0 && !b[one]) {
        dests.push(one);
        if ((from >> 3) === (color > 0 ? 1 : 6) && !b[one + 8 * color]) dests.push(one + 8 * color);
      }
      if ((from >> 3) === (color > 0 ? 6 : 1)) promo = 5;
    } else dests = sfrAttacks(b, from).filter(function (s) { return b[s] * color <= 0; });
    for (const to of dests) {
      const n = sfrMake(b, from, to, promo);
      if (!sfrInCheck(n, color)) out.push([from, to, n]);
    }
  }
  return out;
}

// The piece on sq is not simply taken.
function sfrSafe(b, sq) {
  const color = b[sq] > 0 ? 1 : -1, att = sfrAttackers(b, sq, -color);
  if (!att.length) return true;
  if (!sfrAttackers(b, sq, color).length) return false;
  return Math.min.apply(null, att) >= SFR_VAL[Math.abs(b[sq])];
}
function sfrIsFork(b, to) {
  if (!sfrSafe(b, to)) return false;
  const p = b[to], color = p > 0 ? 1 : -1, mine = SFR_VAL[Math.abs(p)];
  let n = 0;
  for (const t of sfrAttacks(b, to)) {
    if (b[t] * color >= 0) continue;
    const v = SFR_VAL[Math.abs(b[t])];
    if (v === 100 || v > mine || (v >= 3 && !sfrAttackers(b, t, -color).length)) n++;
  }
  return n >= 2;
}
function sfrIsSkewer(b, to) {
  const p = b[to], type = Math.abs(p), color = p > 0 ? 1 : -1;
  if (type < 3 || type > 5 || !sfrSafe(b, to)) return false;
  for (const t of sfrAttacks(b, to)) {
    if (b[t] * color >= 0) continue;
    const front = SFR_VAL[Math.abs(b[t])];
    if (front < 5 || !(front > SFR_VAL[type] || !sfrAttackers(b, t, -color).length)) continue;
    const df = Math.sign((t & 7) - (to & 7)), dr = Math.sign((t >> 3) - (to >> 3));
    for (let s = sfrStep(t, df, dr); s >= 0; s = sfrStep(s, df, dr)) {
      if (!b[s]) continue;
      const v = SFR_VAL[Math.abs(b[s])];
      if (b[s] * color < 0 && v >= 3 && v < front) return true;
      break;
    }
  }
  return false;
}
// After `mover` (1 or -1) has moved, what can the reply do to them?
// Returns [fork, skewer, free or winning capture].
function sfrAllows(b, mover) {
  let fork = false, skew = false, hang = false;
  for (const r of sfrReplies(b, -mover)) {
    const from = r[0], to = r[1], after = r[2];
    if (!hang && b[to]) {
      const victim = SFR_VAL[Math.abs(b[to])];
      if (victim >= 3 && (!sfrAttackers(b, to, mover).length || victim > SFR_VAL[Math.abs(b[from])])) hang = true;
    }
    if (!fork && sfrIsFork(after, to)) fork = true;
    if (!skew && sfrIsSkewer(after, to)) skew = true;
    if (fork && skew && hang) break;
  }
  return [fork, skew, hang];
}

// One position: what the player's move allowed, and the chance Maia would have.
// p = Maia's probability for each legal move (UCI). Each of the three is null
// where there was no choice (every move allows it, or none does), else
// [1 if allowed, Maia's chance of allowing it].
function sfrPosition(fen, played, p) {
  const b = sfrBoard(fen), mover = fen.split(' ')[1] === 'w' ? 1 : -1;
  const moves = Object.keys(p);
  if (moves.length < 2 || p[played] === undefined) return null;
  const al = moves.map(function (m) {
    const promo = m.length > 4 ? { n: 2, b: 3, r: 4, q: 5 }[m[4]] : 0;
    return sfrAllows(sfrMake(b, sfrSq(m), sfrSq(m.slice(2)), promo), mover);
  });
  const mine = al[moves.indexOf(played)];
  const tot = moves.reduce(function (a, m) { return a + p[m]; }, 0) || 1;
  return [0, 1, 2].map(function (j) {
    const some = al.some(function (a) { return a[j]; }), all = al.every(function (a) { return a[j]; });
    if (!some || all) return null;
    const exp = moves.reduce(function (s, m, i) { return s + (al[i][j] ? p[m] : 0); }, 0) / tot;
    return [mine[j] ? 1 : 0, exp];
  });
}

const SFR_CHANCES = ['a fork', 'a skewer', 'a free or winning capture'];
// rows = sfrPosition results. z is how far the count is from Maia's, in standard
// errors: 2 or more either way is unlikely to be chance.
function sfrChances(rows) {
  return SFR_CHANCES.map(function (name, j) {
    let n = 0, obs = 0, exp = 0, varr = 0;
    rows.forEach(function (r) {
      if (!r || !r[j]) return;
      n++; obs += r[j][0]; exp += r[j][1]; varr += r[j][1] * (1 - r[j][1]);
    });
    return { name: name, n: n, obs: obs, exp: exp, z: varr > 0 ? (obs - exp) / Math.sqrt(varr) : 0 };
  });
}

// ── Openings ───────────────────────────────────────────────────────────────
// Lichess's winning chances, -1 to 1, from centipawns; a drop of .2 is its
// "mistake".
const sfrWin = function (cp) { return 2 / (1 + Math.exp(-0.00368208 * cp)) - 1; };
const SFR_MISTAKE = 0.2;

// check = { before, after } in centipawns for the player, capped at ±1000.
function sfrCost(check) {
  return { loss: Math.max(0, check.before - check.after), drop: Math.max(0, sfrWin(check.before) - sfrWin(check.after)) };
}
const sfrMedian = function (a) {
  const s = a.slice().sort(function (x, y) { return x - y; }), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// recs: one per game — { id, side: 'w'|'b', res: 'w'|'d'|'l', fam, cls, checks:
// [{ ply, san, best, before, after }] } with the player's first three moves off
// the named lines (the first is the departing move when cls = 'player_left').
function sfrOpenings(recs) {
  const games = recs.map(function (r) {
    return Object.assign({}, r, { checks: (r.checks || []).filter(function (c) { return c.after !== undefined; })
      .map(function (c) { return Object.assign({ id: r.id, side: r.side }, c, sfrCost(c)); }) });
  });
  const wdl = function (gs) {
    const o = { w: 0, d: 0, l: 0 };
    gs.forEach(function (g) { if (o[g.res] !== undefined) o[g.res]++; });
    return o;
  };
  const left = function (gs) { return gs.filter(function (g) { return g.cls === 'player_left' && g.checks.length; }); };
  const worstOf = function (list) {
    return list.reduce(function (a, c) { return !a || c.drop > a.drop ? c : a; }, null);
  };
  const row = function (fam, gs) {
    const first = left(gs).map(function (g) { return g.checks[0].loss; });
    const early = [].concat.apply([], gs.map(function (g) { return g.checks; })).filter(function (c) { return c.drop >= 0.1; });
    return { fam: fam, n: gs.length, wdl: wdl(gs), left: first.length, median: first.length ? sfrMedian(first) : null,
      lo: first.length ? Math.min.apply(null, first) : null, hi: first.length ? Math.max.apply(null, first) : null, worst: worstOf(early) };
  };
  const sides = {};
  ['w', 'b'].forEach(function (side) {
    const mine = games.filter(function (g) { return g.side === side; }), by = {};
    mine.forEach(function (g) {
      const f = g.fam === '(shared early moves)' ? 'Left before it had a name' : g.fam;
      (by[f] = by[f] || []).push(g);
    });
    const big = Object.keys(by).filter(function (f) { return by[f].length >= 3; })
      .sort(function (a, b) { return by[b].length - by[a].length; }).slice(0, 8);
    const rest = mine.filter(function (g) { return !big.some(function (f) { return by[f].indexOf(g) >= 0; }); });
    sides[side] = { n: mine.length, rows: big.map(function (f) { return row(f, by[f]); }).concat(rest.length ? [row('Everything else', rest)] : []) };
  });
  const mistaken = games.filter(function (g) { return g.checks.some(function (c) { return c.drop >= SFR_MISTAKE; }); });
  const firsts = left(games).map(function (g) { return g.checks[0]; });
  const bad = [].concat.apply([], games.map(function (g) { return g.checks; })).filter(function (c) { return c.drop >= SFR_MISTAKE; });
  // the same move in two or more games
  const seen = {};
  bad.forEach(function (c) { const k = c.side + ' ' + (c.ply >> 1) + ' ' + c.san; (seen[k] = seen[k] || []).push(c); });
  return {
    n: games.length, sides: sides,
    left: firsts.length, leftMove: firsts.length ? Math.floor(sfrMedian(firsts.map(function (c) { return c.ply >> 1; }))) + 1 : null,
    firstMedian: firsts.length ? sfrMedian(firsts.map(function (c) { return c.loss; })) : null,
    firstMistakes: firsts.filter(function (c) { return c.drop >= SFR_MISTAKE; }).length,
    firstBest: firsts.filter(function (c) { return c.isBest; }).length,
    mistaken: { n: mistaken.length, lost: mistaken.filter(function (g) { return g.res === 'l'; }).length,
      otherLost: games.filter(function (g) { return g.res === 'l' && mistaken.indexOf(g) < 0; }).length },
    worst: bad.slice().sort(function (a, b) { return b.loss - a.loss; }).slice(0, 5),
    repeated: Object.keys(seen).filter(function (k) { return seen[k].length > 1; })
      .map(function (k) { return Object.assign({ times: seen[k].length }, seen[k][0]); })
      .sort(function (a, b) { return b.times - a.times; }).slice(0, 3),
  };
}

// ── The two report sections ────────────────────────────────────────────────
const sfrEsc = function (t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
const sfrPawns = function (cp) { return (cp / 100).toFixed(1); };
const sfrMoveNo = function (c) { return (Math.floor(c.ply / 2) + 1) + (c.ply % 2 ? '\u2026' : '.') + c.san; };
function sfrLink(c) {
  const url = 'https://lichess.org/' + encodeURIComponent(c.id) + (c.side === 'b' ? '/black' : '') + '#' + c.ply;
  return '<a href="' + url + '" target="_blank" rel="noopener" style="color:inherit;text-decoration:underline;">' + sfrEsc(sfrMoveNo(c)) + '</a>' +
    (c.best && c.best !== c.san ? '<span style="opacity:.6;"> best ' + sfrEsc(c.best) + '</span>' : '');
}
function sfrWdlHTML(o) {
  const n = o.w + o.d + o.l || 1;
  const seg = function (v, colour) { return '<i style="display:block;width:' + (v / n * 100).toFixed(1) + '%;background:' + colour + ';"></i>'; };
  return '<div style="display:flex;width:64px;height:7px;border-radius:4px;overflow:hidden;background:rgba(128,128,128,.25);">' +
    seg(o.w, '#2f9e62') + seg(o.d, '#9aa5b1') + seg(o.l, '#d5604f') + '</div><div style="opacity:.7;white-space:nowrap;">' + o.w + '-' + o.d + '-' + o.l + '</div>';
}
const sfrCell = 'padding:3px 8px 3px 0;vertical-align:top;border-bottom:1px solid rgba(128,128,128,.2);';
const sfrTr = function (cells, head) {
  return '<tr' + (head ? ' style="opacity:.6;"' : '') + '>' + cells.map(function (c) { return '<td style="' + sfrCell + '">' + c + '</td>'; }).join('') + '</tr>';
};
const sfrTable = function (rows) {
  return '<div style="overflow-x:auto;"><table style="font-size:12px;border-collapse:collapse;width:100%;">' + rows + '</table></div>';
};

function sfrOpeningsHTML(o) {
  if (!o) return '';
  const head = '<div style="margin-top:14px;font-weight:600;">Results and early mistakes by opening</div>';
  if (o.failed) return head + '<div style="opacity:.7;font-size:12px;">' + sfrEsc(o.failed) + '</div>';
  const side = function (k, name) {
    const s = o.sides[k];
    if (!s.n) return '';
    return '<div style="margin:8px 0 2px;font-weight:600;">As ' + name + ' (' + s.n + ' games)</div>' +
      sfrTable(sfrTr(['Opening', 'Games', 'Win-draw-loss', 'You left first', 'Typical cost', 'Range', 'Worst early move'], true) +
        s.rows.map(function (r) {
          return sfrTr([sfrEsc(r.fam), r.n, sfrWdlHTML(r.wdl), r.left, r.median === null ? '\u2013' : sfrPawns(r.median),
            r.lo === null ? '\u2013' : sfrPawns(r.lo) + ' to ' + sfrPawns(r.hi), r.worst ? sfrLink(r.worst) : '\u2013']);
        }).join(''));
  };
  const summary = '<ul style="margin:4px 0;padding-left:18px;font-size:12px;">' +
    (o.left ? '<li>You left the named lines first in <b>' + o.left + '</b> games, usually around move ' + o.leftMove + '. That move typically cost <b>' +
      sfrPawns(o.firstMedian) + '</b> pawns; ' + o.firstMistakes + ' of them were mistakes and ' + o.firstBest + ' matched the engine.</li>' : '') +
    '<li><b>' + o.mistaken.n + '</b> of ' + o.n + ' games had a mistake in your first three moves after the named lines. You lost ' + o.mistaken.lost +
    ' of those, and ' + o.mistaken.otherLost + ' of the other ' + (o.n - o.mistaken.n) + '.</li></ul>';
  const worst = !o.worst.length ? '' : '<div style="margin-top:8px;font-weight:600;font-size:12px;">Your costliest early moves</div><ul style="margin:2px 0;padding-left:18px;font-size:12px;">' +
    o.worst.map(function (c) { return '<li>' + sfrLink(c) + ' <b>' + sfrPawns(c.loss) + '</b></li>'; }).join('') + '</ul>';
  const again = !o.repeated.length ? '' : '<div style="font-size:12px;">Repeated: ' +
    o.repeated.map(function (c) { return sfrLink(c) + ' (' + c.times + ' games)'; }).join(', ') + '</div>';
  return head + summary + side('w', 'White') + side('b', 'Black') + worst + again +
    '<div style="opacity:.6;font-size:11px;margin-top:4px;">Cost is in pawns, checked with Stockfish. \u201cTypical\u201d is the middle value of your first move off the named lines, in games where you left first. Leaving the named lines is not in itself a mistake.</div>';
}

function sfrChancesHTML(list) {
  if (!list || !list.some(function (c) { return c.n; })) return '';
  const bar = function (v, colour) {
    return '<div style="display:flex;align-items:center;gap:6px;"><div style="flex:1;min-width:60px;height:7px;border-radius:4px;background:rgba(128,128,128,.2);">' +
      '<div style="height:100%;width:' + Math.min(100, v).toFixed(0) + '%;border-radius:4px;background:' + colour + ';"></div></div><span>' + v.toFixed(0) + '%</span></div>';
  };
  const verdict = function (c) {
    if (c.n < 20) return '<span style="opacity:.6;">too few to say</span>';
    return c.z >= 2 ? '<b style="color:#d5604f;">worth working on</b>' : c.z <= -2 ? '<b style="color:#2f9e62;">better than typical</b>' : '<span style="opacity:.7;">typical</span>';
  };
  return '<div style="margin-top:14px;font-weight:600;">Do you see their chances?</div>' +
    '<div style="font-size:11px;opacity:.7;">How often your move let the opponent do this, in positions where you had a choice. Lower is better. ' +
    '<span style="color:#3b8fd0;">\u25a0</span> You <span style="opacity:.6;">\u25a0</span> A typical player of your rating in the same positions</div>' +
    sfrTable(list.map(function (c) {
      const n = c.n || 1;
      return sfrTr(['You allowed ' + c.name + '<div style="opacity:.6;">' + c.obs + ' of ' + c.n + '</div>',
        bar(c.obs / n * 100, '#3b8fd0') + bar(c.exp / n * 100, 'rgba(128,128,128,.55)'), verdict(c)]);
    }).join('')) +
    '<div style="opacity:.6;font-size:11px;margin-top:4px;">Moves after the opening book only. \u201cTypical\u201d is Maia 3 at your rating. A verdict other than typical means the gap is too large to be chance. Forks, skewers and free pieces are recognised by rules, so a few unusual cases are missed.</div>';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { sfrBoard: sfrBoard, sfrSq: sfrSq, sfrMake: sfrMake, sfrReplies: sfrReplies, sfrAllows: sfrAllows, sfrPosition: sfrPosition,
    sfrChances: sfrChances, sfrCost: sfrCost, sfrOpenings: sfrOpenings, sfrOpeningsHTML: sfrOpeningsHTML, sfrChancesHTML: sfrChancesHTML };
}
