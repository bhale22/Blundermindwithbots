function evalPressureCurve(ctrlPts, xSec) {
  if (!ctrlPts || ctrlPts.length < 2) return null;
  // Clamp x ≥ 0.01: log-space interpolation below needs x > 0, and a loaded
  // config file could contain bad points even though the panel can't make them.
  const pts = ctrlPts.map(p => ({ x: Math.max(0.01, +p.x || 0.01), y: +p.y }))
    .sort((a, b) => a.x - b.x);
  xSec = Math.max(0.01, xSec);
  if (xSec <= pts[0].x) return pts[0].y;
  if (xSec >= pts[pts.length - 1].x) return pts[pts.length - 1].y;
  for (let i = 0; i < pts.length - 1; i++) {
    if (xSec >= pts[i].x && xSec <= pts[i + 1].x) {
      // Interpolate in log-x space (matches the panel's log-time axis)
      const t = (Math.log(xSec) - Math.log(pts[i].x)) /
                (Math.log(pts[i + 1].x) - Math.log(pts[i].x));
      return pts[i].y + t * (pts[i + 1].y - pts[i].y);
    }
  }
  return pts[pts.length - 1].y;
}

// ── Pressure-adjusted Maia ELO ────────────────────────────────────────────────
// Reads ctrlA curve and returns the effective Maia ELO for the current clock.
// The panel seeds ctrlA on the Regan time–rating model (D(s) = 339 −
// 1442·s^−0.283, anchored at the time control's pace) and the user may drag it
// — the spline through the points is always what runs here.
// Falls back to maia3SelectedRating when no curve is set or clockMs is null.
function pressureEffectiveMaiaElo(clockMs) {
  if (!botPressureCurveA || botPressureCurveA.length < 2 || clockMs === null) return maia3SelectedRating;
  const thinkSec = (clockMs / 1000) / botRemainingMovesEstimate();
  const curveElo = evalPressureCurve(botPressureCurveA, thinkSec);
  if (curveElo === null) return maia3SelectedRating;
  return Math.max(600, Math.min(2600, Math.round(curveElo)));
}

// ── Pressure functions keyed on actual think time (seconds) ──────────────────
// These replace the clock-based variants in the move generation path so that
// the degradation curves respond to how long the bot *actually* thinks, not to
// a clock/remaining-moves average.  A hustler taking 0.3 s sees heavy curve
// degradation; a grinder taking 15 s sees little.
function pressureEffectiveMaiaEloByThink(thinkSec) {
  if (!_timePressureApplies()) return maia3SelectedRating;
  if (!botPressureCurveA || botPressureCurveA.length < 2) return maia3SelectedRating;
  const curveElo = evalPressureCurve(botPressureCurveA, thinkSec);
  if (curveElo === null) return maia3SelectedRating;
  return Math.max(600, Math.min(2600, Math.round(curveElo)));
}
// Curve A for hybrid Maia slots. The curve's absolute ELO is anchored to the
// panel's main Elometer, which a hybrid bot doesn't use — each slot has its
// own rating. So the slot takes the curve's RELATIVE drop: (curve's relaxed
// top) − (curve at this think time), subtracted from the slot's own ELO.
// Relaxed think → drop ≈ 0 → the slot plays at exactly its configured rating;
// under pressure every slot degrades by the same amount, preserving the
// slots' identity gap (e.g. Drunken Master stays "sharp half / wobbly half").
function pressureSlotEloByThink(slotElo, thinkSec) {
  const clamped = Math.max(600, Math.min(2600, slotElo));
  if (!_timePressureApplies()) return clamped;
  if (!botPressureCurveA || botPressureCurveA.length < 2) return clamped;
  const atThink = evalPressureCurve(botPressureCurveA, thinkSec);
  if (atThink === null) return clamped;
  let top = -Infinity;
  for (const p of botPressureCurveA) { if (p.y > top) top = p.y; }
  const drop = Math.max(0, top - atThink);
  return Math.max(600, Math.min(2600, Math.round(clamped - drop)));
}

// ── Time-pressure temperature ramp ────────────────────────────────────────────
// Curve B's y-axis is temperature (T), seeded from the user's own base
// temperature at comfortable think time up to the panel's user-adjustable
// "Max temp" slider ceiling (default 2) at minimal think time (initPtsB).
// Raising T flattens Maia's probabilities (p^(1/T)) toward uniform WITHOUT
// reordering them — a near-forced move (e.g. 99/1) stays dominant even at a
// high T, while a close call (e.g. 41/40) flattens fast. This is deliberately
// margin-aware in a way the old rank/percentile quality-window cutoff wasn't,
// which is why it replaced that mechanism.
//
// How far along that 0–1 ramp the bot actually travels is set by the Calm ↔
// Panicky slider, continuously (tempPressureMult): fully Calm leaves the
// temperature untouched by time pressure, 0 follows the curve as drawn, fully
// Panicky moves 2.5x as far and reaches the ceiling well before think time
// bottoms out. The ceiling is read off the curve's highest point.
//
// This used to be three steps — below +1 no escalation at all, +1/+2 the curve,
// +3 and up 2.5x — so at the default of 0 the drawn curve did nothing, and the
// whole Calm half of the slider behaved exactly like 0.

// −5 (Calm under pressure) → 0: temperature unaffected by time pressure.
//  0                       → 1: the curve as drawn.
// +5 (Panicky)             → 2.5.
function tempPressureMult(v) {
  const x = Math.max(-5, Math.min(5, +v || 0));
  return x <= 0 ? 1 + x / 5 : 1 + 0.3 * x;
}

// The live multiplier. The app keeps it in botTempPressureMult (set from the
// slider by the config handler); the legacy steady/normal/panicky string is the
// fallback for anything that only sets that (the old sidebar buttons, and
// scripts written against it).
function _tempPressureMult() {
  if (typeof botTempPressureMult === 'number' && isFinite(botTempPressureMult)) return botTempPressureMult;
  const tp = (typeof botTimePressure !== 'undefined') ? botTimePressure : '';
  return { steady: 0.0, normal: 1.0, panicky: 2.5 }[tp] || 0;
}

// Does time pressure apply to this bot at all?
//
// It is pressure from a CLOCK, felt by a bot whose pace comes from that clock.
// So two things switch it off:
//   • no clock (Untimed) — nothing to be short of. Without this the bot still
//     degraded in untimed games whenever it happened to answer quickly, since
//     both curves are driven by think time alone.
//   • a pace the user set outright: Fixed interval and Instantaneous. A bot set
//     to move every 2 seconds is not short of time in a 15-minute game, but the
//     curves read 2 seconds of thought as a scramble — at the default Fixed 2 s
//     every move of a 5+0 game lost ~260 ELO, and 300 in 15+10.
// Mirror user KEEPS the curves. Its pace is the human's, so when the human
// speeds up under time pressure the bot's think time falls with it and the
// curves degrade it the way the clock is degrading them — a bot built to match
// its user should crack under time pressure the same way its user does.
// Entropy scaled (and the legacy entropy pace) budget from the clock and
// consult the curves too. The panel greys both curves out for Fixed and
// Instantaneous, and says why; this is the half that makes that true of what
// actually runs.
//
// Undefined globals mean we are outside the app — the unit tests load this file
// into a bare VM, where the curves are the subject under test — so only an
// explicit setting suppresses them.
function _timePressureApplies() {
  if (typeof clockControl !== 'undefined' && clockControl === 'untimed') return false;
  if (typeof botTimeBehavior !== 'undefined' &&
      (botTimeBehavior === 'fixed' || botTimeBehavior === 'instant')) {
    return false;
  }
  return true;
}

function timePressureTempByThink(baseTemp, thinkSec) {
  if (!_timePressureApplies()) return baseTemp;
  const boostMult = _tempPressureMult();
  if (!(boostMult > 0)) return baseTemp;
  // No curve means no escalation. The panel's switch for curve B sends no
  // curve, so "off" has to mean off here.
  //
  // This used to fall back to a hard-coded linear ramp — full escalation at
  // 0 s, none at 30 s, ceiling base + 7 — so switching the curve OFF made a
  // Panicky bot far wilder than leaving it on: at 10 s of thought the drawn
  // curve gave T 1.0 and the fallback gave T 8.0.
  if (!botPressureCurveB || botPressureCurveB.length < 2) return baseTemp;
  let curveCeiling = -Infinity;
  for (const p of botPressureCurveB) { if (p.y > curveCeiling) curveCeiling = p.y; }
  const ceiling = Math.max(baseTemp + 0.1, curveCeiling);
  const curveTemp = evalPressureCurve(botPressureCurveB, thinkSec);
  if (curveTemp === null) return baseTemp;
  const fraction = Math.max(0, Math.min(1, (curveTemp - baseTemp) / (ceiling - baseTemp)));
  return Math.min(ceiling, baseTemp + fraction * boostMult * (ceiling - baseTemp));
}

// Is time pressure raising the temperature for a move thought about for
// thinkSec? (The degradation guard's test.) A small tolerance, so a curve that
// is all but flat at this think time doesn't buy an engine probe every move.
function _timePressureRaisingTemp(thinkSec) {
  if (thinkSec === null || thinkSec === undefined) return false;
  const base = botMaiaBaseTemp();
  return timePressureTempByThink(base, thinkSec) > base + 0.05;
}

// ── Draw behaviour ────────────────────────────────────────────────────────────
// Current position's engine eval from the BOT's perspective (cp), or null.
// One shallow probe via the complexity machinery (cached per FEN).
async function botEvalAdvantageCp() {
  if (!sfReady) { try { await sfInit(); } catch (e) { return null; } }
  // Stockfish runs one search at a time, and the bot's own checks (premove
  // arming, the CP Budget, the Hard Floor, a Flounder move) may hold it. A
  // probe that cannot start comes back empty, which a draw offer reads as a
  // no — so wait for the engine to be free first (a few seconds at most).
  for (let i = 0; i < 60 && _sfBusy(); i++) await new Promise(r => setTimeout(r, 100));
  const fullmove = Math.floor(gameMovesAlgebraic.length / 2) + 1;
  const fen = boardToFen(board, turn, castling, epSq, halfmoveClock, fullmove);
  const res = await sfGetComplexity(fen);
  if (!res || res.eval == null) return null;
  // res.eval is from the side-to-move's perspective; bot plays the color the
  // human doesn't (botPlayerColor is the HUMAN's color)
  const botColor = (botPlayerColor === 'white') ? 'b' : 'w';
  return turn === botColor ? res.eval : -res.eval;
}
function _sfBusy() {
  return (typeof sfCplxActive !== 'undefined' && !!sfCplxActive) ||
         (typeof sfPendingResolve !== 'undefined' && !!sfPendingResolve);
}

// ── ELO-scaled position judgment ─────────────────────────────────────────────
// Humans don't assess positions at Stockfish accuracy. The bot's PERCEPTION
// of its advantage = true eval + rating-scaled noise (σ ≈ 225 cp at 600 ELO
// shrinking to ~20 cp at 2600) plus a mild self-optimism bias — so a novice
// can genuinely believe a lost position is fine, and vice versa. Draw
// decisions use the perception, not the raw eval.
function _eloEvalNoiseSigma(elo) {
  return 15 + 700 * Math.exp(-(elo || 1500) / 500);
}
function _gaussRand() {
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
async function botPerceivedAdvantageCp() {
  const adv = await botEvalAdvantageCp();
  if (adv === null) return null;
  const elo = Math.max(600, Math.min(2600,
    (typeof botEffectiveElo === 'function') ? botEffectiveElo() : 1500));
  const sigma = _eloEvalNoiseSigma(elo);
  return Math.round(adv + _gaussRand() * sigma + 0.25 * sigma);
}

// Small transient toast for bot draw messages (Accept/Decline when offering)
function _botDrawToast(html, buttons) {
  const old = document.getElementById('bm-bot-draw'); if (old) old.remove();
  const d = document.createElement('div');
  d.id = 'bm-bot-draw';
  d.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);' +
    'background:#14161a;border:0.5px solid rgba(200,146,42,0.5);border-radius:6px;' +
    'color:#e8e6e0;font-family:system-ui,sans-serif;font-size:12px;padding:10px 14px;' +
    'z-index:9999;display:flex;align-items:center;gap:12px;box-shadow:0 8px 30px rgba(0,0,0,0.6);';
  d.innerHTML = '<span>' + html + '</span>';
  (buttons || []).forEach(b => {
    const btn = document.createElement('button');
    btn.textContent = b.label;
    btn.style.cssText = 'background:rgba(200,146,42,0.15);border:0.5px solid rgba(200,146,42,0.5);' +
      'border-radius:4px;color:#e8aa40;font-family:inherit;font-size:11px;padding:4px 10px;cursor:pointer;';
    btn.onclick = () => { d.remove(); b.fn(); };
    d.appendChild(btn);
  });
  document.body.appendChild(d);
  setTimeout(() => { if (d.parentNode) d.remove(); }, buttons && buttons.length ? 25000 : 6000);
  return d;
}

// Returns whether the draw was agreed. On Lichess the bot's yes goes to the
// server, which ends the game — unless the offer has already gone, when
// nothing is sent (a yes then would be an offer of the bot's own).
function _botAgreeDraw(why) {
  if (typeof lichessGameLive === 'function' && lichessGameLive()) return lichessAnswerDraw(true, why);
  gameOver = true;
  gameOverMsg = 'Draw by agreement ½-½';
  if (typeof clockStop === 'function') clockStop();
  updatePlayerBoxes(); render(); showRematchBtn(true);
  return true;
}
// The bot's reading of a position, worded for the host's Lichess log.
function _botDrawSeesText(adv) {
  return Math.abs(adv) < 15 ? 'it sees the game as level'
    : 'it sees itself ' + Math.abs(Math.round(adv)) + ' cp ' + (adv > 0 ? 'ahead' : 'behind');
}

// ── Clock context for draw decisions ─────────────────────────────────────────
// With a healthy increment nobody flags, so time pressure is a non-factor.
function _botDrawClockState() {
  if (typeof clockControl === 'undefined' || clockControl === 'untimed') return null;
  if (typeof clockTimeW !== 'number' || typeof clockTimeB !== 'number') return null;
  const humanSecs = (botPlayerColor === 'white') ? clockTimeW : clockTimeB;
  const botSecs   = (botPlayerColor === 'white') ? clockTimeB : clockTimeW;
  const inc = (typeof clockInc === 'number') ? clockInc : 0;
  return { humanSecs, botSecs, flaggable: inc < 10 };
}
// Opponent about to flag while the bot is comfortable → play for the clock,
// never agree to a draw (a full point is coming on time).
function _botExpectsToFlagOpponent() {
  const cs = _botDrawClockState();
  return !!(cs && cs.flaggable && cs.humanSecs < 20 &&
            cs.botSecs > Math.max(45, cs.humanSecs * 2.5));
}
// Bot itself about to flag while the human is comfortable → a human in that
// spot grabs the half point even from a better position.
function _botDesperateForDraw() {
  const cs = _botDrawClockState();
  return !!(cs && cs.flaggable && cs.botSecs < 20 &&
            cs.humanSecs > Math.max(45, cs.botSecs * 2.5));
}

// Human offered a draw (½ button during a bot game): the bot judges the
// position AT ITS OWN STRENGTH (perceived eval, not raw Stockfish) and
// accepts if its perceived advantage is at most the configured margin.
// Clock-aware: it never accepts when the human is about to flag, and gets
// far more agreeable when it is the one about to flag.
// Declines are human: no eval talk — a person just shakes their head,
// even when they know they're worse and are only hoping for a blunder.
const _BOT_DECLINE_LINES = [
  '🤖 The bot declines and plays on.',
  '🤖 No thanks — the bot wants to keep playing.',
  '🤖 The bot shakes its head. Play on.',
];
let _botDrawConsidering = false;
async function botConsiderDrawOffer() {
  if (_botDrawConsidering || gameOver || !botActive) return;
  // A no that needs no thought (see _botDecideDraw) is given at once.
  const quickNo = !botAcceptDraws || _botExpectsToFlagOpponent();
  // On Lichess the bot's move would decline the offer unread, so on its own
  // turn the answer is given just before that move goes out
  // (_botAnswerDrawFirst) — after its thinking, whose engine checks would
  // otherwise compete with this one for Stockfish.
  const botsTurn = turn === (botPlayerColor === 'white' ? 'b' : 'w');
  if (!quickNo && (botThinking || botsTurn) &&
      typeof lichessGameLive === 'function' && lichessGameLive()) return;
  // Mid-think: try again once the bot's move (and its probes) are done
  if (botThinking && !quickNo) { setTimeout(botConsiderDrawOffer, 1500); return; }
  await _botDecideDraw();
}

// The decision. Resolves true when the bot took the draw. `atMove`: called
// just before the bot's own move (_botAnswerDrawFirst) — the last chance to
// answer on Lichess, so no more looking again.
let _botDrawReadRetries = 0;
async function _botDecideDraw(atMove) {
  const onLichess = typeof lichessGameLive === 'function' && lichessGameLive();
  const decline = (why) => {
    _botDrawReadRetries = 0;
    if (!onLichess && typeof voiceOnDrawDeclined === 'function') voiceOnDrawDeclined();
    if (onLichess) lichessAnswerDraw(false, why);
    _botDrawToast(_BOT_DECLINE_LINES[Math.floor(Math.random() * _BOT_DECLINE_LINES.length)]);
    return false;
  };
  if (!botAcceptDraws) return decline('this bot never accepts draws (Personality → Draws & desperation)');
  // Opponent is about to flag: instant decline, no thought required — the
  // bot is playing for the win on time.
  if (_botExpectsToFlagOpponent()) return decline('it expects to win on time');
  _botDrawConsidering = true;
  try {
    _botDrawToast('🤖 The bot is considering your draw offer…');
    const adv = botDrawUseObjectiveEval
      ? await botEvalAdvantageCp()      // objective: Skill 20, depth 12
      : await botPerceivedAdvantageCp(); // strength-scaled, with noise
    if (gameOver || !botActive) return false;
    if (adv === null) {
      // No reading of the position — Stockfish busy or failed. That is no
      // reason to say no. On Lichess, look again shortly; the answer is due
      // before the bot's own move at the latest.
      if (onLichess && !atMove && _botDrawReadRetries < 3) {
        _botDrawReadRetries++;
        if (typeof lbLog === 'function') lbLog('The bot could not read the position yet — it will look again');
        setTimeout(() => {
          if (typeof lichessDrawAwaitingAnswer === 'function' && lichessDrawAwaitingAnswer()) botConsiderDrawOffer();
        }, 1500);
        return false;
      }
      return decline('it could not read the position (the engine did not answer)');
    }
    // About to flag itself → takes the half point from far better positions
    const margin = botDrawAcceptMargin + (_botDesperateForDraw() ? 200 : 0);
    if (adv <= margin) {
      _botDrawReadRetries = 0;
      if (!_botAgreeDraw(_botDrawSeesText(adv) + ' (it takes a draw unless more than ' + margin + ' cp ahead)')) return false;
      _botDrawToast('🤖 Draw accepted. ½-½');
      return true;
    }
    return decline(_botDrawSeesText(adv) + ' — more than the ' + margin + ' cp it allows');
  } finally {
    _botDrawConsidering = false;
  }
}

// On Lichess a move declines the opponent's standing draw offer. So before
// the bot's move goes out, an offer still waiting gets its answer — weighed
// now, or the one already being weighed. True means the bot took the draw:
// the server ends the game, and the move is not played.
async function _botAnswerDrawFirst() {
  if (typeof lichessDrawAwaitingAnswer !== 'function') return false;
  for (let i = 0; i < 100 && _botDrawConsidering; i++) await new Promise(r => setTimeout(r, 100));
  if (lichessDrawAwaitingAnswer()) {
    if (await _botDecideDraw(true)) return true;
  } else if (typeof lichessDrawAccepted === 'function' && lichessDrawAccepted()) {
    return true;
  }
  // A threefold or fifty-move draw the opponent's move made claimable is
  // decided here too, for the same reason: the move would let it pass.
  return typeof lichessClaimFirst === 'function' && await lichessClaimFirst();
}

// Should the bot claim a draw by threefold repetition or the fifty-move rule?
// On Lichess a claim is the player's choice, and the bot makes it on exactly
// the terms it accepts a draw offer (_botDecideDraw): never if its Draws
// setting refuses draws or it expects to win on time; otherwise when it is no
// more than its margin ahead (more when it is about to flag itself), judged by
// the same reading of the position. A bot clearly winning plays on.
// Resolves { yes, why }; `why` is worded for the host's Lichess log.
async function botDecideClaim() {
  if (!botAcceptDraws) return { yes: false, why: 'this bot never accepts draws (Personality → Draws & desperation)' };
  if (_botExpectsToFlagOpponent()) return { yes: false, why: 'it expects to win on time' };
  const adv = botDrawUseObjectiveEval ? await botEvalAdvantageCp() : await botPerceivedAdvantageCp();
  // No reading of the position: take the draw, as the bot always used to.
  if (adv === null) return { yes: true, why: 'it could not read the position' };
  const margin = botDrawAcceptMargin + (_botDesperateForDraw() ? 200 : 0);
  if (adv <= margin) return { yes: true, why: _botDrawSeesText(adv) + ' (it takes a draw unless more than ' + margin + ' cp ahead)' };
  return { yes: false, why: _botDrawSeesText(adv) + ' — more than the ' + margin + ' cp it allows' };
}

// ── Repetition: a draw the bot walks into ────────────────────────────────────
// Maia sees the board in front of it and nothing of the game that led there, so
// in the same position it plays the same move. A bot shuffling while ahead went
// round the same positions with its opponent until the game was drawn by
// threefold repetition, from a position it would never have agreed a draw in.
//
// So a repetition is weighed as the draw it is, on the terms the bot weighs a
// draw offer or a claim (botDecideClaim: its Draws setting and margin, the
// clock). A move that lets the game be drawn — making a position's third
// occurrence itself, or leaving the opponent a reply that does — is set aside
// when the bot would not take that draw, and it picks again from the moves
// left. Where every move it could play allows the draw (a perpetual check),
// it plays its move. Stockfish now sees the game's moves (sfPositionCmd), so
// Flounder already scores such a move as the 0.00 it is.

// The position after a move, without touching the live board.
function _botAfterMove(bd, t, cst, ep, from, to, promo) {
  const p = bd[from];
  const nt = t === 'w' ? 'b' : 'w', nc = updateCastling(from, to, p, cst), ne = computeEP(from, to, bd);
  const nb = applyMove(from, to, bd, ep, promo || 'Q');
  return { bd: nb, t: nt, cst: nc, ep: ne, key: positionKey(nb, nt, nc, ne) };
}
// A capture or a pawn move makes a position that cannot have been seen before.
function _botMoveIsIrreversible(bd, from, to) {
  const p = bd[from];
  return !p || p.piece === 'P' || !!bd[to];
}
// Would playing `uci` now let the game be drawn by threefold repetition?
function botMoveAllowsRepetition(uci) {
  if (typeof positionCounts === 'undefined' || typeof positionKey !== 'function') return false;
  const mv = uciToSq(uci);
  if (!mv || _botMoveIsIrreversible(board, mv.from, mv.to)) return false;
  // A third occurrence needs a position already seen twice. Until there is
  // one — nearly every move of nearly every game — this is all it costs.
  let twice = false;
  for (const k in positionCounts) if (positionCounts[k] >= 2) { twice = true; break; }
  if (!twice) return false;
  const a = _botAfterMove(board, turn, castling, epSq, mv.from, mv.to, mv.promo);
  if ((positionCounts[a.key] || 0) >= 2) return true;   // this move makes the third
  for (const r of allLegalMoves(a.bd, a.t, a.ep, a.cst)) {
    if (_botMoveIsIrreversible(a.bd, r.from, r.to)) continue;
    const b = _botAfterMove(a.bd, a.t, a.cst, a.ep, r.from, r.to, null);
    if ((positionCounts[b.key] || 0) >= 2) return true;
  }
  return false;
}
// `uci` is the bot's pick from `candidates` (a move distribution); `repick`
// picks again, the same way, from the ones passed to it. Resolves the move to
// play.
async function botSteerClearOfRepetition(uci, candidates, repick) {
  if (!uci || !botMoveAllowsRepetition(uci)) return uci;
  const others = {};
  let n = 0;
  for (const m in candidates) if (!botMoveAllowsRepetition(m)) { others[m] = candidates[m]; n++; }
  if (!n) return uci;   // every move allows it: there is no stepping out
  let v;
  try { v = await botDecideClaim(); } catch (e) { v = { yes: true, why: '' }; }
  if (v.yes) return uci;   // a draw it would take anyway
  let alt = null;
  try { alt = await repick(others); } catch (e) { alt = null; }
  // The Move Distribution Range can leave nothing among the rest: the most
  // popular of them, then — the natural way out a player would take.
  if (!alt || botMoveAllowsRepetition(alt)) {
    alt = Object.keys(others).sort((x, y) => others[y] - others[x])[0];
  }
  console.log('[repetition] ' + uci + ' would allow a draw by repetition; plays ' + alt + ' — ' + v.why);
  lastBotMoveDetail = (lastBotMoveDetail ? lastBotMoveDetail + ', ' : '') +
    'steps out of a repetition (' + v.why + ')';
  return alt;
}

// After its move, a draw-offering bot checks whether the position FEELS level
// (perceived eval at its own strength — a novice may offer from a lost
// position it believes is fine) and occasionally offers — from the configured
// move number, never twice within a dozen plies, with human-ish irregularity.
async function botMaybeOfferDraw() {
  if (!botOfferDraws || gameOver || !botActive || botThinking) return;
  // Never offer while the opponent is about to flag — the point is coming
  if (_botExpectsToFlagOpponent()) return;
  const ply = gameMovesAlgebraic.length;
  if (Math.floor(ply / 2) + 1 < botOfferDrawMove) return;
  if (ply - _botLastDrawOfferPly < 12) return;
  if (Math.random() > 0.5) return;
  const adv = await botPerceivedAdvantageCp();
  if (adv === null || gameOver || !botActive) return;
  // About to flag itself → offers from a much wider band, hoping you take it
  const band = botOfferDrawThresh + (_botDesperateForDraw() ? 150 : 0);
  if (Math.abs(adv) > band) return;
  _botLastDrawOfferPly = ply;
  // On Lichess the offer goes to the opponent there; the board only reports it.
  if (typeof lichessGameLive === 'function' && lichessGameLive()) {
    lichessOfferDraw();
    _botDrawToast('🤖 The bot offers a draw on Lichess.');
    return;
  }
  if (typeof speechOffer === 'function') speechOffer('The bot offers a draw');
  _botDrawToast('🤖 The bot offers a draw.', [
    { label: 'Accept ½-½', fn: _botAgreeDraw },
    { label: 'Decline', fn: () => {} },
  ]);
}

// ── Stalemate seeking (desperation mode) ─────────────────────────────────────
// When hopelessly lost (from move X, eval worse than −Y cp), a stalemate
// seeker boosts moves that reduce its OWN future mobility and moves that dump
// material (desperado offers) — the classic human swindle recipe. Heuristic:
// it steers toward stalemate-shaped positions rather than calculating one.
let _staleSeekThisMove = false; // set per move; exempts the pick from the CP budget

function _staleSeekActiveNow() {
  // typeof guards: this file also runs in the unit-test VM without app-shell globals
  if (typeof botStaleSeek === 'undefined' || !botStaleSeek) return false;
  const fromMove = (typeof botStaleSeekMove !== 'undefined') ? botStaleSeekMove : 30;
  const threshCp = (typeof botStaleSeekCp   !== 'undefined') ? botStaleSeekCp   : 500;
  if (Math.floor(gameMovesAlgebraic.length / 2) + 1 < fromMove) return false;
  // sfCplxEval = this move's probe eval from the bot's (side-to-move) view
  return typeof sfCplxEval === 'number' && sfCplxEval !== null &&
         sfCplxEval <= -threshCp;
}

function _maybeStaleSeek(moveProbs) {
  _staleSeekThisMove = false;
  if (!_staleSeekActiveNow() || !moveProbs) return moveProbs;
  const keys = Object.keys(moveProbs);
  if (keys.length < 2) return moveProbs;
  _staleSeekThisMove = true;
  const botIsBlack  = (botPlayerColor === 'white');
  const botColorStr = botIsBlack ? 'b' : 'w';
  const oppColorStr = botIsBlack ? 'w' : 'b';
  const _E = new Set();
  const out = {};
  for (const uci of keys) {
    const from = fileRankToSq(uci.slice(0, 2));
    const to   = fileRankToSq(uci.slice(2, 4));
    let boost = 0;
    try {
      const moved = board[from];
      const nb = applyMove(from, to, board, epSq, 'Q');
      // (a) fewer own legal replies afterwards → closer to stalemate shape
      let mob = 0;
      for (let sq = 0; sq < 64 && mob < 24; sq++) {
        const pc = nb[sq];
        if (pc && pc.color === botColorStr) mob += legalMovesFor(sq, nb, -1, castling).length;
      }
      boost += Math.max(0, 24 - mob) * 0.05;
      // (b) desperado: the arrived piece (not the king) is offered — boost by
      // its value, more when undefended. Dumping the queen is the point.
      if (moved && moved.piece !== 'K') {
        const nAtk = buildDirectAtk(nb, _E, _E, _E, _E);
        const attackers = nAtk[to] ? (nAtk[to][oppColorStr] || []).length : 0;
        if (attackers > 0) {
          const val = { P:1, N:3, B:3, R:5, Q:9 }[moved.piece] || 1;
          const defenders = nAtk[to] ? (nAtk[to][botColorStr] || []).length : 0;
          boost += Math.min(1.3, (defenders === 0 ? 0.25 : 0.08) * val);
        }
      }
    } catch (e) { /* keep original weight */ }
    out[uci] = moveProbs[uci] * Math.exp(boost);
  }
  return out;
}

// ── CP-budget acceptance (engine-verified centipawmeter) ─────────────────────
// Maia probability is popularity, not quality — at low ratings the correlation
// between the two is weak (popular trap-falls, unseen strong moves), so the
// centipawn ceiling is enforced with REAL Stockfish evals, not a probability
// heuristic. When the personality reweighting produced a pick that differs
// from the most-popular move, the pick, the most-popular move, and a wide
// slice of the personality's preference order are evaluated together in one
// shallow searchmoves probe (single MultiPV search, not one call per move —
// this is what lets a large candidate set stay cheap). The pick is accepted
// only if it loses ≤ the effective ceiling versus the most-popular move;
// otherwise we walk down the personality's preference order and, if nothing
// fits, fall back to the most-popular move itself (0 cp by definition).
//
// Budget vs. Hard Floor: the Budget (window._bcpCpBudget) is the
// personality's allowance — it scales how hard the attractors push (the
// reweighting `scale` factor in applyMoveAttractors) AND is enforced here as
// the real, engine-verified cp ceiling on the personality's pick. One dial,
// one honest claim: "willing to lose up to Budget cp to express its style."
// The Hard Floor (window._bcpCpHardFloor, always ≥ Budget; slider top = Off)
// is a separate, looser backstop applied in applyHardFloorBackstop to picks
// from ANY mechanism — temperature, Luck, Bad Day, curve-B, plain sampling
// variance — bounding how bad any played move can be vs the popular move.
let _attrReweightApplied = false; // set by applyMoveAttractors each call

// Floor values at/above this mean "Off" (the panel slider's top position).
const HARD_FLOOR_OFF_CP = 1000;

// Set when the budget probe verified this move's pick (≤ Budget ≤ Floor, so
// the backstop can skip its own probe). Reset at the top of each acceptance
// call — acceptance always runs before the backstop in the move flow.
let _cpBudgetVerifiedThisMove = false;
// Last shallow probe result ({fen, evals}) — lets the backstop reuse the
// degradation guard's probe instead of paying for a second one.
let _lastEvalProbe = null;

// How many of the personality's next-favourite moves ride along in the probe
// beyond the chosen pick and the most-popular move. Wider = more of Maia's
// tail gets a real shot at passing the floor instead of being silently
// skipped just because it wasn't in a short shortlist. MultiPV cost scales
// with this number, so it's a probe-depth/latency tradeoff, not free.
const CP_BUDGET_WALK_SIZE = 15;
// The moves one check may score: cut to this device's "Moves checked per turn"
// (sfCapCandidates, 40-engines), the first ones kept.
function _botCapChecks(list) {
  return typeof sfCapCandidates === 'function' ? sfCapCandidates(list) : list;
}
// A premove's checks (`strict`) keep the desktop's limit (2 s + 0.15 s a move,
// at most 7 s) on a slow device too: they run in the opponent's time, and one
// stretched past it would still hold the engine when the bot's own turn came,
// whose checks would then find it busy and let the move through unchecked.
function _botCheckOpts(strict, n) {
  return strict ? { timeoutMs: Math.min(7000, 2000 + 150 * n) } : undefined;
}

// The CP Budget among scored moves: may m be played rather than the most
// popular move, `top`? Probe scores put a mate at ±(10000 − moves to mate), so
// a slower mate reads as 1 cp worse and every mating line fits any budget: a
// tester's Blind bot, two queens against a bare king, passed up mate in one
// seventeen times and gave a queen away on the way. So when a mate has been
// found, only the quickest one will do, whatever the budget; and when being
// mated, each move sooner costs a pawn.
function _quickestMate(evals) {
  let best = null;
  for (const m in evals) if (evals[m] >= 9000 && (best == null || evals[m] > best)) best = evals[m];
  return best;
}
function _withinBudget(evals, top, budget) {
  const mate = _quickestMate(evals);
  if (mate != null) return m => evals[m] === mate;
  const plain = v => (v <= -9000 ? -10000 + 100 * (10000 + v) : v);
  return m => evals[m] != null && plain(evals[top]) - plain(evals[m]) <= budget;
}

// `strict` (the three guards below all take it): when a check cannot be
// completed — the engine busy, the probe timed out — return null instead of
// letting the move through. A move the bot is about to PLAY fails open, because
// stalling the game is worse than an unverified pick; a premove fails closed,
// because it is optional — if it cannot be checked the bot simply does not
// premove, and thinks about the move normally instead.
async function applyCpBudgetAcceptance(fen, chosenUci, rawProbs, shapedProbs, strict) {
  _cpBudgetVerifiedThisMove = false; // reset per move, before any early return
  const failed = () => (strict ? null : chosenUci);
  try {
    if (!chosenUci || !rawProbs || !_attrReweightApplied) return chosenUci;
    // Stalemate-seeking moves deliberately throw material — exempt from budget
    if (_staleSeekThisMove) return chosenUci;
    // The Budget is the personality's engine-verified allowance: its pick may
    // lose at most this many cp vs the most-popular move.
    const budget = window._bcpCpBudget != null ? +window._bcpCpBudget : 0;
    if (!(budget >= 0)) return chosenUci;
    let topMove = null, topP = -1;
    for (const m in rawProbs) { if (rawProbs[m] > topP) { topP = rawProbs[m]; topMove = m; } }
    if (!topMove || topMove === chosenUci) return chosenUci;
    // Personality preference order = reweighted probability, descending
    const order = Object.entries(shapedProbs || {}).sort((a, b) => b[1] - a[1]).map(([m]) => m);
    const walk = [chosenUci, ...order.filter(m => m !== chosenUci && m !== topMove)]
      .slice(0, CP_BUDGET_WALK_SIZE);
    if (!sfReady) { try { await sfInit(); } catch (e) { return failed(); } }
    // At most the moves this device checks a turn (sfCapCandidates): the popular
    // move and the pick always, then the personality's next favourites.
    const list = _botCapChecks([topMove, ...walk]);
    const evals = await sfEvalMoves(fen, list, 10, _botCheckOpts(strict, list.length));
    if (!evals || evals[topMove] == null) return failed(); // fail-open on probe failure (unless strict)
    _lastEvalProbe = { fen: fen, evals: evals };
    const ok = _withinBudget(evals, topMove, budget);
    let accepted = topMove;
    for (const m of walk) {
      if (ok(m)) { accepted = m; break; }
    }
    if (accepted !== chosenUci) {
      const loss = evals[chosenUci] != null ? Math.round(evals[topMove] - evals[chosenUci]) : '?';
      console.log('[CpBudget] pick', chosenUci, '(' + loss + 'cp vs most-popular) exceeds budget',
        budget, '— playing', accepted, 'instead');
    }
    _cpBudgetVerifiedThisMove = true; // accepted move is ≤ Budget (≤ Floor)
    return accepted;
  } catch (e) {
    return failed();
  }
}

// ── Degradation eval guard ────────────────────────────────────────────────────
// The two mechanisms whose job is to make the bot play WORSE — Grandmaster Bad
// Day (the rarest acceptable move) and time pressure (curve B raising the
// temperature as think time runs short) — steer the pick by PROBABILITY, which
// is popularity at the rating, not quality. So the steered pick is occasionally
// an objectively strong move few players see. Degradation must never upgrade
// play: when one of them is acting on this move and lands on a move that
// evaluates BETTER than the most-popular one, this swaps it back.
//
// Nothing else is checked. Plain sampling at the user's own temperature is
// Maia's distribution, rare strong moves included — clamping it would mean the
// bot was not sampling Maia at all.
//
// PERSONALITY IS THE EXCEPTION, and it is deliberate. A real trait deviates in
// both directions — a 1200 obsessed with pawn structure plays below 1200 on
// some moves and above it on others. Clamping every improvement made the
// personality a pure handicap: the popular move already carries its own loss,
// so a one-sided budget on top of it dragged strong-personality bots below
// their labelled rating. When the attractors actually reshaped the distribution
// (_attrReweightApplied) the pick may therefore beat the popular move by up to
// the CP Budget — the same allowance applyCpBudgetAcceptance already grants on
// the downside. Every other mechanism still gets zero upside.
//
// (For a while this was a builder switch, "Never play better than the most
// popular move", and before that it ran on every pick. A switch nobody could
// read the consequences of was the wrong home for it; it belongs to the two
// features above, whose own descriptions say so. Saved bots' noUpgradeGuard
// field is ignored.)
//
// thinkSec: the think time this move's temperature was read at — the move's
// own (_botMoveThinkSec) unless the caller says otherwise (a premove).
async function applyDegradationEvalGuard(fen, chosenUci, rawProbs, strict, thinkSec) {
  const failed = () => (strict ? null : chosenUci);
  try {
    if (!chosenUci || !rawProbs) return chosenUci;
    const t = thinkSec !== undefined ? thinkSec : _botMoveThinkSec;
    const badDay = typeof botBadDayMode !== 'undefined' && botBadDayMode;   // app-shell global
    if (!badDay && !_timePressureRaisingTemp(t)) return chosenUci;
    let topMove = null, topP = -1;
    for (const m in rawProbs) { if (rawProbs[m] > topP) { topP = rawProbs[m]; topMove = m; } }
    if (!topMove || topMove === chosenUci) return chosenUci;
    if (!sfReady) { try { await sfInit(); } catch (e) { return failed(); } }
    const evals = await sfEvalMoves(fen, [chosenUci, topMove], undefined, _botCheckOpts(strict, 2));
    if (!evals || evals[chosenUci] == null || evals[topMove] == null) return failed();
    _lastEvalProbe = { fen: fen, evals: evals };
    // Upside allowance: the Budget for personality, zero for everything else.
    const upBudget = (_attrReweightApplied && window._bcpCpBudget != null)
      ? Math.max(0, +window._bcpCpBudget || 0) : 0;
    const gain = evals[chosenUci] - evals[topMove];
    if (gain > upBudget) {
      console.log('[DegradeGuard] pick', chosenUci, '(' + evals[chosenUci] + 'cp) beats top-prob',
        topMove, '(' + evals[topMove] + 'cp) by', Math.round(gain), 'cp, over the', upBudget,
        'cp upside allowance — playing the top-probability move instead');
      return topMove;
    }
    return chosenUci;
  } catch (e) {
    return failed();
  }
}

// ── Hard Floor backstop (absolute quality bound) ─────────────────────────────
// Bounds how far below Maia's most-popular move ANY final pick may fall —
// whatever produced it: temperature sampling, the Luck window shift, Bad Day,
// curve-B time-pressure restriction, or plain sampling variance. Runs last in
// the pick flow. Skips: picks already engine-verified within the Budget
// (Budget ≤ Floor by invariant), stalemate-seeking picks (throwing material
// is the point), and Floor = Off. Reuses the degradation guard's probe when
// one was taken for the same position; otherwise pays for one shallow probe.
// Fail-open like every other probe — a timeout never stalls the bot's move.
async function applyHardFloorBackstop(fen, chosenUci, rawProbs, strict) {
  const failed = () => (strict ? null : chosenUci);
  try {
    if (!chosenUci || !rawProbs) return chosenUci;
    if (_staleSeekThisMove) return chosenUci;
    if (_cpBudgetVerifiedThisMove) return chosenUci; // already ≤ Budget ≤ Floor
    const floor = window._bcpCpHardFloor != null ? +window._bcpCpHardFloor
                : window._bcpCpBudget    != null ? +window._bcpCpBudget : null;
    if (floor === null || !(floor >= 0) || floor >= HARD_FLOOR_OFF_CP) return chosenUci;
    let topMove = null, topP = -1;
    for (const m in rawProbs) { if (rawProbs[m] > topP) { topP = rawProbs[m]; topMove = m; } }
    if (!topMove || topMove === chosenUci) return chosenUci;
    // Reuse the guard's probe if it covered this position and both moves
    let evals = null;
    if (_lastEvalProbe && _lastEvalProbe.fen === fen &&
        _lastEvalProbe.evals[chosenUci] != null && _lastEvalProbe.evals[topMove] != null) {
      evals = _lastEvalProbe.evals;
    } else {
      if (!sfReady) { try { await sfInit(); } catch (e) { return failed(); } }
      evals = await sfEvalMoves(fen, [chosenUci, topMove], undefined, _botCheckOpts(strict, 2));
      if (!evals || evals[chosenUci] == null || evals[topMove] == null) return failed();
    }
    if (evals[topMove] - evals[chosenUci] > floor) {
      console.log('[HardFloor] pick', chosenUci, 'loses',
        Math.round(evals[topMove] - evals[chosenUci]), 'cp vs most-popular — over the',
        floor, 'cp floor; playing', topMove, 'instead');
      return topMove;
    }
    return chosenUci;
  } catch (e) {
    return failed();
  }
}

// clock ms at the time of the current move — set before applyMoveAttractors
let _botMoveClockMs = null;
// actual think time in seconds for this move — drives pressure curve lookup
let _botMoveThinkSec = null;

// ── Estimated remaining moves (Fischer formula ≈ 40 per game) ────────────────
function botRemainingMovesEstimate() {
  return Math.max(5, 40 - Math.floor(botMoveHistory.length / 2));
}

// ── Time budget ──────────────────────────────────────────────────────────────
// Seconds the bot can afford per move from here, increment included.
//
// This estimate already existed and already drove the strength curves — but
// think time never consulted it, so the bot's SPEED was blind to its clock
// until a hard 30-second cliff. That cliff also meant one constant doing two
// incompatible jobs: 30 s is half a bullet game and a genuine emergency in a
// 90-minute classical one.
//
// Increment matters here and was ignored entirely: in 15+10 a player banking
// 10 s a move is not in trouble at 30 s, and the draw logic already knew this
// ("with a healthy increment nobody flags") while think time did not.
function botTimeBudgetSec(clockMs) {
  if (clockMs === null || clockMs === undefined) return null;
  const movesLeft = botRemainingMovesEstimate();
  const inc = (typeof clockInc === 'number') ? clockInc : 0;
  return (clockMs / 1000 + inc * movesLeft) / movesLeft;
}

// 0 = comfortable, 1 = out of time. Compares what this move WANTS to spend
// against what the clock can actually afford, so the same shortfall means the
// same thing in bullet and in classical.
function botBudgetPressure(clockMs, wantMs) {
  const budget = botTimeBudgetSec(clockMs);
  if (budget === null) return 0;
  const want = Math.max(0.2, (wantMs || 0) / 1000);
  return Math.max(0, Math.min(1, 1 - budget / want));
}

// How far behind the opponent's clock we are, 0–1. Zero when level or ahead.
// Continuous; about the bot's own clock, where botOppInTimeTrouble is about the opponent's.
function botClockDeficit(clockMs) {
  if (clockMs === null || typeof botOppClockMs !== 'number' || botOppClockMs <= 0) return 0;
  return Math.max(0, Math.min(1, 1 - (clockMs / botOppClockMs)));
}

// Is the OPPONENT in real time trouble? Under 30 s in a game with no increment,
// under 15 s with one, and less time than the bot has. That is when Clock-
// pressure mirroring plays fast, to keep them in it. Being behind on the clock
// is not trouble: it used to scale with the ratio of the two clocks, down to
// 30 % of the bot's usual time, so an opponent with three minutes against the
// bot's five already had it moving at a third of its pace. In a 5+3 game it
// spent 101 s where its plan allowed 385 s, and finished with more time than
// it started with (Nov 2026).
const BOT_TROUBLE_SECS_NO_INC = 30;
const BOT_TROUBLE_SECS_INC    = 15;
const BOT_TROUBLE_SPEEDUP     = 0.3;
function botOppInTimeTrouble(clockMs) {
  if (clockMs === null || clockMs === undefined || typeof botOppClockMs !== 'number') return false;
  const inc = (typeof clockInc === 'number') ? clockInc : 0;
  const line = (inc > 0 ? BOT_TROUBLE_SECS_INC : BOT_TROUBLE_SECS_NO_INC) * 1000;
  return botOppClockMs < line && botOppClockMs < clockMs;
}

// ── Move attractor filtering — applied before sampleFromProbs ─────────────────
// Implements: move quality range (percentile band), luck attractor (band shift),
// piece attractors (×6), pawn strategic, trade, spacecadet, fortkx, gambito,
// structure (pawn islands/doubled/isolated delta).
//
// CP budget integration:
//   The style-gauge CP budget (0–300) controls attractor MAGNITUDE, exactly
//   mirroring the panel's own display formula:
//     alloc_cp(v) = round(budget × |v| / Σ|all v|)
//     logBoost    = v × (budget / (totalAbs × CP_PER_LOG_UNIT))
//   where CP_PER_LOG_UNIT = 150 → 150 cp of budget on one attractor ≈ exp(1) ≈ 2.7× boost.
//   That is the NOMINAL push. Each attractor multiplies it by tanh(<its own
//   metric>), so what a move actually receives depends on how strongly the
//   position separates it from the alternatives — measured, the delta-based
//   attractors deliver roughly 0.5-0.65 of nominal to their favourite move.
//   At budget = 0, all attractor effects are zero regardless of slider positions.
//
// Board piece format: board[sq] = {piece:'P'|'N'|..., color:'w'|'b'} or undefined.
// atkMap[sq] = {w:[attacker-sqs], b:[attacker-sqs]} — global, pre-computed for current board.
//
// Sign convention (matches UI labels):
//   Sliders go left (negative) → right (positive).
//   Left label = negative value = that behaviour boosted when value < 0.
//   Trade seeker is on the LEFT (negative) → captures boosted by -tradeVal * scale.
//   All other attractors: positive value → boost the right-label behaviour.
// ── Custom controls: user-defined attractors ─────────────────────────────────
// A custom control is { id, name, metric, phase, value(-5..+5) }. It reuses the
// exact attractor mechanism: count a board feature before and after a candidate
// move, squash the delta through tanh, and add value×scale×tanh(delta/k) to the
// move's logBoost. The sign of `value` is the direction (right/+ = maximize the
// metric, left/- = minimize it). Each control also counts toward the CP budget's
// totalAbs so the panel's cp-allocation display stays accurate.
//
//   metricFn(bd, ctx) → number   ctx = { me, opp, atk }
//     me / opp  'w'|'b' colour strings for the bot and its opponent
//     atk       attack map for bd (atk[sq]={w:[...],b:[...]}); only supplied when
//               the metric sets needsAtk:true, else null.
// Higher return = "more of this feature for the bot"; k scales the tanh response.
const _CC_PIECEVAL = { P: 1, N: 3, B: 3, R: 5, Q: 9, K: 0 };
// Counting a side's real moves.
//
// rawAttacks was the cheap stand-in and it is wrong in a way that matters: a
// pawn ATTACKS two squares and MOVES to one, so a board full of pawns reads as
// almost twice as mobile as it is. On a normal middlegame position rawAttacks
// says 60 where the truth is 32.
//
// En passant and castling are deliberately left out (ep = -1, no rights). The
// simulated boards these run on do not track castling rights, so including them
// would let a king that has just moved still look able to castle — and since
// both the before and after counts make the same assumption, the DELTA, which
// is all any control uses, is unaffected.
//
// This costs about 40x what rawAttacks did, and is only paid by bots that
// switch on a control which asks for it.
const _NO_CASTLE = { wK:false, wQ:false, bK:false, bQ:false };
function _legalMoveCount(bd, colour) {
  let n = 0;
  for (let sq = 0; sq < 64; sq++) {
    const p = bd[sq];
    if (p && p.color === colour) n += legalMovesFor(sq, bd, -1, _NO_CASTLE).length;
  }
  return n;
}

const _ccMetrics = {
  passedPawns: {
    label: 'Passed pawns', needsAtk: false, k: 1,
    fn(bd, ctx) {
      const me = ctx.me, opp = ctx.opp;
      const oppPawns = [];
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (p && p.piece === 'P' && p.color === opp) oppPawns.push(sq);
      }
      let count = 0;
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (!p || p.piece !== 'P' || p.color !== me) continue;
        const f = sq % 8, r = (sq / 8) | 0;
        let passed = true;
        for (const o of oppPawns) {
          const f2 = o % 8, r2 = (o / 8) | 0;
          if (Math.abs(f2 - f) > 1) continue;
          // r decreases as White advances (r=0 is the 8th rank); an opponent pawn
          // ahead of ours on this/adjacent file blocks the passer.
          if (me === 'w' ? (r2 < r) : (r2 > r)) { passed = false; break; }
        }
        if (passed) count++;
      }
      return count;
    }
  },
  pawnAdvance: {
    // Measured as distance still to travel, negated, rather than distance
    // covered. The two are the same number up to a constant while every pawn is
    // on the board, and they differ in exactly one place: promotion.
    //
    // A pawn that promotes leaves the board. Counting distance covered, its
    // contribution vanishes with it and queening reads as a large step
    // BACKWARDS. Counting distance remaining, a pawn one square from the end
    // contributes -1 and the piece it becomes contributes 0, so promoting scores
    // the same +1 as any other pawn move. Nothing else can remove one of the
    // bot's own pawns inside a single move of its own, so there is no other case
    // to confuse it with.
    label: 'Pawn advancement', needsAtk: false, k: 4,
    fn(bd, ctx) {
      const me = ctx.me;
      let remaining = 0;
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (!p || p.piece !== 'P' || p.color !== me) continue;
        const r = (sq / 8) | 0;                    // 0 = 8th rank
        remaining += me === 'w' ? r : (7 - r);     // squares short of promotion
      }
      return -remaining;
    }
  },
  kingZoneAttackers: {
    label: 'King-zone pressure', needsAtk: true, k: 3,
    fn(bd, ctx) {
      const me = ctx.me, opp = ctx.opp, atk = ctx.atk;
      if (!atk) return 0;
      let ksq = -1;
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (p && p.piece === 'K' && p.color === opp) { ksq = sq; break; }
      }
      if (ksq < 0) return 0;
      const kf = ksq % 8, kr = (ksq / 8) | 0;
      let cnt = 0;
      for (let df = -1; df <= 1; df++) {
        for (let dr = -1; dr <= 1; dr++) {
          const f = kf + df, r = kr + dr;
          if (f < 0 || f > 7 || r < 0 || r > 7) continue;
          const sq = r * 8 + f;
          if (atk[sq]) cnt += (atk[sq][me] || []).length;
        }
      }
      return cnt;
    }
  },
  attackedPieces: {
    // Counts ATTACKS, not pieces. Piling a second attacker onto an enemy piece
    // that is already attacked once and defended once is exactly the move this
    // control should want, and counting pieces made it invisible.
    label: 'Attacks on enemy pieces', needsAtk: true, k: 3,
    fn(bd, ctx) {
      const me = ctx.me, opp = ctx.opp, atk = ctx.atk;
      if (!atk) return 0;
      let cnt = 0;
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (p && p.color === opp && atk[sq]) cnt += (atk[sq][me] || []).length;
      }
      return cnt;
    }
  },
  weakSquares: {
    label: 'My weak squares', needsAtk: true, k: 5,
    fn(bd, ctx) {
      const me = ctx.me, atk = ctx.atk;
      if (!atk) return 0;
      let cnt = 0;
      for (let sq = 0; sq < 64; sq++) {
        if (!bd[sq] && atk[sq] && (atk[sq][me] || []).length === 0) cnt++;
      }
      return cnt;
    }
  },
  hangingPieces: {
    label: 'My hanging pieces', needsAtk: true, k: 2,
    fn(bd, ctx) {
      const me = ctx.me, opp = ctx.opp, atk = ctx.atk;
      if (!atk) return 0;
      let cnt = 0;
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (!p || p.color !== me || p.piece === 'K' || !atk[sq]) continue;
        const att = (atk[sq][opp] || []).length;
        const def = (atk[sq][me]  || []).length;
        if (att > 0 && def === 0) cnt++;
      }
      return cnt;
    }
  },
  centralization: {
    label: 'Piece centralization', needsAtk: false, k: 3,
    fn(bd, ctx) {
      const me = ctx.me;
      let s = 0;
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (!p || p.color !== me || p.piece === 'P' || p.piece === 'K') continue;
        const f = sq % 8, r = (sq / 8) | 0;
        // Closeness to the central 4×4 (max at the d/e, 4/5 squares).
        s += (3.5 - Math.abs(f - 3.5)) + (3.5 - Math.abs(r - 3.5));
      }
      return s;
    }
  },
  outpost: {
    label: 'Knight/bishop outposts', needsAtk: false, k: 1,
    fn(bd, ctx) {
      const me = ctx.me, opp = ctx.opp;
      let count = 0;
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (!p || p.color !== me || (p.piece !== 'N' && p.piece !== 'B')) continue;
        const f = sq % 8, r = (sq / 8) | 0;
        // Must be advanced past the middle into enemy territory.
        if (me === 'w' ? (r > 4) : (r < 3)) continue;
        // What makes a square an outpost is that NO ENEMY PAWN CAN EVER REACH
        // the square that attacks it — they have all gone past it, or off the
        // board. Being defended by one of your own pawns is nice and is not the
        // definition: a knight sitting on a pawn-supported square that a pawn
        // can still be pushed at is not on an outpost, it is on a square it is
        // about to be evicted from. The support test used to be required here,
        // which counted exactly those squares and missed the real ones.
        let challengeable = false;
        for (let s2 = 0; s2 < 64 && !challengeable; s2++) {
          const q = bd[s2];
          if (!q || q.piece !== 'P' || q.color !== opp) continue;
          const f2 = s2 % 8, r2 = (s2 / 8) | 0;
          if (Math.abs(f2 - f) !== 1) continue;
          if (me === 'w' ? (r2 < r) : (r2 > r)) challengeable = true;
        }
        if (!challengeable) count++;
      }
      return count;
    }
  },

  // ── Material & trades ──────────────────────────────────────────────────────
  material: {
    label: 'Material balance', needsAtk: false, k: 3,
    fn(bd, ctx) {
      const me = ctx.me;
      let s = 0;
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (!p) continue;
        const v = _CC_PIECEVAL[p.piece] || 0;
        s += p.color === me ? v : -v;
      }
      return s;
    }
  },
  pieceCount: {
    label: 'Total pieces on board', needsAtk: false, k: 3,
    fn(bd) { let n = 0; for (let sq = 0; sq < 64; sq++) if (bd[sq]) n++; return n; }
  },
  queens: {
    label: 'Queens on board', needsAtk: false, k: 1,
    fn(bd) { let n = 0; for (let sq = 0; sq < 64; sq++) { const p = bd[sq]; if (p && p.piece === 'Q') n++; } return n; }
  },

  // ── King attack & safety ───────────────────────────────────────────────────
  kingDanger: {
    label: 'Enemy pressure on my king', needsAtk: true, k: 3,
    fn(bd, ctx) {
      const me = ctx.me, opp = ctx.opp, atk = ctx.atk;
      if (!atk) return 0;
      let ksq = -1;
      for (let sq = 0; sq < 64; sq++) { const p = bd[sq]; if (p && p.piece === 'K' && p.color === me) { ksq = sq; break; } }
      if (ksq < 0) return 0;
      const kf = ksq % 8, kr = (ksq / 8) | 0;
      let c = 0;
      for (let df = -1; df <= 1; df++) for (let dr = -1; dr <= 1; dr++) {
        const f = kf + df, r = kr + dr;
        if (f < 0 || f > 7 || r < 0 || r > 7) continue;
        const s = r * 8 + f;
        if (atk[s]) c += (atk[s][opp] || []).length;
      }
      return c;
    }
  },
  kingShield: {
    label: 'Pawn shield on my king', needsAtk: false, k: 1,
    fn(bd, ctx) {
      const me = ctx.me, fwd = me === 'w' ? -1 : 1;
      let ksq = -1;
      for (let sq = 0; sq < 64; sq++) { const p = bd[sq]; if (p && p.piece === 'K' && p.color === me) { ksq = sq; break; } }
      if (ksq < 0) return 0;
      const kf = ksq % 8, kr = (ksq / 8) | 0;
      let c = 0;
      for (let df = -1; df <= 1; df++) for (let dd = 1; dd <= 2; dd++) {
        const f = kf + df, r = kr + fwd * dd;
        if (f < 0 || f > 7 || r < 0 || r > 7) continue;
        const p = bd[r * 8 + f];
        if (p && p.piece === 'P' && p.color === me) c++;
      }
      return c;
    }
  },
  givesCheck: {
    label: 'Gives check', needsAtk: false, k: 1,
    fn(bd, ctx) { return (typeof inCheck === 'function' && inCheck(bd, ctx.opp)) ? 1 : 0; }
  },

  // ── Pawn structure ─────────────────────────────────────────────────────────
  doubledPawns: {
    label: 'My doubled pawns', needsAtk: false, k: 1,
    fn(bd, ctx) {
      const me = ctx.me, files = [0,0,0,0,0,0,0,0];
      for (let sq = 0; sq < 64; sq++) { const p = bd[sq]; if (p && p.piece === 'P' && p.color === me) files[sq % 8]++; }
      let d = 0; for (let f = 0; f < 8; f++) if (files[f] > 1) d += files[f] - 1; return d;
    }
  },
  isolatedPawns: {
    label: 'My isolated pawns', needsAtk: false, k: 1,
    fn(bd, ctx) {
      const me = ctx.me, files = [0,0,0,0,0,0,0,0];
      for (let sq = 0; sq < 64; sq++) { const p = bd[sq]; if (p && p.piece === 'P' && p.color === me) files[sq % 8]++; }
      let iso = 0;
      for (let f = 0; f < 8; f++) if (files[f] > 0 && (f === 0 || files[f-1] === 0) && (f === 7 || files[f+1] === 0)) iso += files[f];
      return iso;
    }
  },
  pawnIslands: {
    label: 'My pawn islands', needsAtk: false, k: 1,
    fn(bd, ctx) {
      const me = ctx.me, files = [0,0,0,0,0,0,0,0];
      for (let sq = 0; sq < 64; sq++) { const p = bd[sq]; if (p && p.piece === 'P' && p.color === me) files[sq % 8]++; }
      let isl = 0, inIsl = false;
      for (let f = 0; f < 8; f++) { if (files[f] > 0) { if (!inIsl) { isl++; inIsl = true; } } else inIsl = false; }
      return isl;
    }
  },
  connectedPawns: {
    label: 'My connected pawns', needsAtk: false, k: 2,
    fn(bd, ctx) {
      const me = ctx.me;
      let c = 0;
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (!p || p.piece !== 'P' || p.color !== me) continue;
        const f = sq % 8, r = (sq / 8) | 0;
        let conn = false;
        for (const df of [-1, 1]) {
          const af = f + df; if (af < 0 || af > 7) continue;
          for (let ar = r - 1; ar <= r + 1; ar++) {
            if (ar < 0 || ar > 7) continue;
            const q = bd[ar * 8 + af];
            if (q && q.piece === 'P' && q.color === me) { conn = true; break; }
          }
          if (conn) break;
        }
        if (conn) c++;
      }
      return c;
    }
  },

  // ── Piece placement & activity ─────────────────────────────────────────────
  mobility: {
    label: 'My piece mobility', needsAtk: false, k: 5,
    fn(bd, ctx) { return _legalMoveCount(bd, ctx.me); }
  },
  bishopPair: {
    label: 'Bishop pair', needsAtk: false, k: 1,
    fn(bd, ctx) {
      const me = ctx.me; let b = 0;
      for (let sq = 0; sq < 64; sq++) { const p = bd[sq]; if (p && p.piece === 'B' && p.color === me) b++; }
      return b >= 2 ? 1 : 0;
    }
  },
  rooksOpenFiles: {
    label: 'Rooks on open files', needsAtk: false, k: 1,
    fn(bd, ctx) {
      const me = ctx.me, pawnFiles = [0,0,0,0,0,0,0,0];
      for (let sq = 0; sq < 64; sq++) { const p = bd[sq]; if (p && p.piece === 'P') pawnFiles[sq % 8]++; }
      let c = 0;
      for (let sq = 0; sq < 64; sq++) { const p = bd[sq]; if (p && p.piece === 'R' && p.color === me && pawnFiles[sq % 8] === 0) c++; }
      return c;
    }
  },
  rooksSeventh: {
    label: 'Rooks on the 7th rank', needsAtk: false, k: 1,
    fn(bd, ctx) {
      const me = ctx.me, target = me === 'w' ? 1 : 6; // the enemy's 2nd rank
      let c = 0;
      for (let sq = 0; sq < 64; sq++) { const p = bd[sq]; if (p && p.piece === 'R' && p.color === me && ((sq / 8) | 0) === target) c++; }
      return c;
    }
  },
  developedPieces: {
    label: 'Developed minor pieces', needsAtk: false, k: 2,
    fn(bd, ctx) {
      const me = ctx.me, back = me === 'w' ? 7 : 0;
      let c = 0;
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (p && p.color === me && (p.piece === 'N' || p.piece === 'B') && ((sq / 8) | 0) !== back) c++;
      }
      return c;
    }
  },

  // ── Threats & square control ───────────────────────────────────────────────
  enemyHanging: {
    label: 'Loose enemy pieces', needsAtk: true, k: 1,
    fn(bd, ctx) {
      const me = ctx.me, opp = ctx.opp, atk = ctx.atk;
      if (!atk) return 0;
      let c = 0;
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (!p || p.color !== opp || p.piece === 'K' || !atk[sq]) continue;
        if ((atk[sq][me] || []).length > 0 && (atk[sq][opp] || []).length === 0) c++;
      }
      return c;
    }
  },
  defendedPieces: {
    label: 'My defended pieces', needsAtk: true, k: 3,
    fn(bd, ctx) {
      const me = ctx.me, atk = ctx.atk;
      if (!atk) return 0;
      let c = 0;
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (!p || p.color !== me || p.piece === 'K' || !atk[sq]) continue;
        if ((atk[sq][me] || []).length > 0) c++;
      }
      return c;
    }
  },
  centerControl: {
    label: 'Central square control', needsAtk: true, k: 3,
    fn(bd, ctx) {
      const me = ctx.me, atk = ctx.atk;
      if (!atk) return 0;
      let c = 0;
      for (const s of [27, 28, 35, 36]) if (atk[s]) c += (atk[s][me] || []).length; // d5 e5 d4 e4
      return c;
    }
  },
  spaceControl: {
    label: 'Space in enemy half', needsAtk: true, k: 5,
    fn(bd, ctx) {
      const me = ctx.me, atk = ctx.atk;
      if (!atk) return 0;
      let c = 0;
      for (let sq = 0; sq < 64; sq++) {
        if (bd[sq]) continue;
        const r = (sq / 8) | 0;
        const inEnemyHalf = me === 'w' ? (r <= 3) : (r >= 4);
        if (inEnemyHalf && atk[sq] && (atk[sq][me] || []).length > 0) c++;
      }
      return c;
    }
  },

  // ── Mirrors of the built-in attractors (so they can be phase/result-gated) ──
  // Fort Knox: total friendly defender coverage over all of the bot's pieces.
  pieceDefense: {
    label: 'Piece defense (Fort Knox)', needsAtk: true, k: 3,
    fn(bd, ctx) {
      const me = ctx.me, atk = ctx.atk;
      if (!atk) return 0;
      let total = 0;
      for (let sq = 0; sq < 64; sq++) {
        const p = bd[sq];
        if (p && p.color === me && atk[sq]) total += (atk[sq][me] || []).length;
      }
      return total;
    }
  },
  // Structure: negative of (islands + doubled + isolated) — higher = tighter.
  pawnStructure: {
    label: 'Pawn structure health', needsAtk: false, k: 1,
    fn(bd, ctx) { return -_pawnStructurePenalty(bd, ctx.me); }
  }
};

// ── Game phase, divided the way Lichess divides a game (Nov 2026) ───────────
// Ported from scalachess Divider.scala, which splits every Lichess game into
// the opening, middlegame and endgame its analysis shows. Positional, not a
// move number: this used to call moves 1–10 the opening whatever the board
// looked like (Ben asked why the middlegame started at move 11).
//   Middlegame: the first position with 10 or fewer pieces besides kings and
//     pawns (both sides together), or either side with under 4 pieces on its
//     own back rank (developed), or the armies mixed (mixedness over 150).
//   Endgame: the first position with 6 or fewer pieces besides kings and pawns.
// Lichess takes the first position in the game that meets each test, so a
// phase never comes back once left. Here that is every position this game has
// reached (positionCounts, which a new game and a takeback rebuild) plus the
// one on the board: the middlegame has begun if any of them passes its test,
// the endgame likewise.
function _phaseMixScore(y, w, b) {
  switch (w) {
    case 0:
      if (b === 1) return 1 + y;
      if (b === 2) return y < 6 ? 2 + (6 - y) : 0;
      if (b === 3 || b === 4) return y < 7 ? 3 + (7 - y) : 0;
      return 0;
    case 1:
      if (b === 0) return 1 + (8 - y);
      if (b === 1) return 5 + Math.abs(4 - y);
      if (b === 2) return 4 + (7 - y);
      if (b === 3) return 5 + (7 - y);
      return 0;
    case 2:
      if (b === 0) return y > 2 ? 2 + (y - 2) : 0;
      if (b === 1) return 4 + (y - 1);
      if (b === 2) return 7;
      return 0;
    case 3:
      if (b === 0) return y > 1 ? 3 + (y - 1) : 0;
      if (b === 1) return 5 + (y - 1);
      return 0;
    case 4:
      if (b === 0) return y > 1 ? 3 + (y - 1) : 0;
      return 0;
    default:
      return 0;
  }
}
// The three numbers Lichess's test reads, for one position: a board array, or
// a positionKey string (its last 64 characters are the squares in board order,
// '.' empty, White upper case). Rank index 0 is White's first rank; the board
// is laid out from rank 8 down (rcSq).
function botPhaseFeatures(pos) {
  let cell;
  if (typeof pos === 'string') {
    const sqs = pos.slice(-64);
    cell = sq => {
      const ch = sqs[sq];
      if (!ch || ch === '.') return null;
      const up = ch.toUpperCase();
      return { color: ch === up ? 'w' : 'b', piece: up };
    };
  } else {
    cell = sq => pos[sq] || null;
  }
  const col = [];   // col[rank][file] = 'w' | 'b' | null
  let majMin = 0, wBack = 0, bBack = 0;
  for (let rank = 0; rank < 8; rank++) {
    col.push([]);
    for (let file = 0; file < 8; file++) {
      const p = cell(rcSq(7 - rank, file));
      col[rank].push(p ? p.color : null);
      if (!p) continue;
      if (p.piece !== 'K' && p.piece !== 'P') majMin++;
      if (rank === 0 && p.color === 'w') wBack++;
      if (rank === 7 && p.color === 'b') bBack++;
    }
  }
  let mixedness = 0;
  for (let y = 0; y < 7; y++) {
    for (let x = 0; x < 7; x++) {
      let w = 0, b = 0;
      for (const [dy, dx] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
        const c = col[y + dy][x + dx];
        if (c === 'w') w++; else if (c === 'b') b++;
      }
      mixedness += _phaseMixScore(y + 1, w, b);
    }
  }
  return { majMin, backrankSparse: wBack < 4 || bBack < 4, mixedness };
}
const _botPhaseMemo = new Map();   // positionKey → features (a few hundred a game)
function _botPhaseOf(key) {
  let f = _botPhaseMemo.get(key);
  if (!f) {
    if (_botPhaseMemo.size > 4000) _botPhaseMemo.clear();
    f = botPhaseFeatures(key);
    _botPhaseMemo.set(key, f);
  }
  return f;
}
function botPhaseOfPositions(featureList) {
  let mid = false, end = false;
  for (const f of featureList) {
    if (f.majMin <= 10 || f.backrankSparse || f.mixedness > 150) mid = true;
    if (f.majMin <= 6) end = true;   // 6 or fewer is also 10 or fewer: mid too
  }
  return end ? 'endgame' : mid ? 'middlegame' : 'opening';
}
function _botGamePhase() {
  const list = [botPhaseFeatures(board)];
  if (typeof positionCounts !== 'undefined' && positionCounts) {
    for (const k in positionCounts) list.push(_botPhaseOf(k));
  }
  return botPhaseOfPositions(list);
}

function _ccPhaseMatch(phase, current) {
  return !phase || phase === 'all' || phase === current;
}

// Optional game-state gate keyed on the Stockfish complexity-probe eval (cp, from
// the bot's perspective; null when no probe ran this move). ±50 cp = "equal".
function _ccResultMatch(result, evalCp) {
  if (!result || result === 'any') return true;
  if (evalCp === null || evalCp === undefined) return false; // no eval → don't fire
  if (result === 'winning') return evalCp >  50;
  if (result === 'losing')  return evalCp < -50;
  if (result === 'equal')   return evalCp >= -50 && evalCp <= 50;
  return true;
}

// "Under time pressure" = a side's clock has entered the scramble zone: below
// 30 s, or below 15% of its starting time (covers blitz through classical).
// null / untimed clocks are never under pressure.
function _ccUnderPressure(clockMs) {
  if (clockMs === null || clockMs === undefined) return false;
  if (clockMs < 30000) return true;
  return (typeof botStartClockMs === 'number' && botStartClockMs > 0) && clockMs < botStartClockMs * 0.15;
}
function _ccPressureMatch(cond, botClock, oppClock) {
  if (!cond || cond === 'any') return true;
  const meP  = _ccUnderPressure(botClock);
  const oppP = _ccUnderPressure(oppClock);
  if (cond === 'self')   return meP;
  if (cond === 'opp')    return oppP;
  if (cond === 'either') return meP || oppP;
  return true;
}

// ── Rules: any control, for part of the game (Nov 2026) ─────────────────────
// The builder's "Strategy & custom controls" tab makes every setting a rule.
// A trait or piece with no phase or condition is its slider value, kept where
// it always was (attractorValues / pieceValues), so saved bots, presets and
// the Lichess bots load unchanged. Every other rule is a custom control:
// board features by their _ccMetrics id, and these three kinds by a prefixed
// id the engine never scores directly:
//   trait:<attractor id>   piece:<piece id>
//   strength:<cpBudget|maiaTemp|conviction|hardFloor|optimize>
// A version of the site from before this change sees the prefixed ids as
// unknown metrics and skips them.
//
// Which rule runs: of the rules whose phase, result and clock all hold, the
// narrowest (most conditions set) wins; between equally narrow rules, the
// higher in the list (earlier in the array). A rule at 0 still wins: it is how
// a trait is switched off for part of the game.
const RULE_TRAIT = 'trait:', RULE_PIECE = 'piece:', RULE_STRENGTH = 'strength:';
function botRuleIsOverride(c) {
  const m = c && typeof c.metric === 'string' ? c.metric : '';
  return m.startsWith(RULE_TRAIT) || m.startsWith(RULE_PIECE) || m.startsWith(RULE_STRENGTH);
}
function botRuleNarrowness(c) {
  return (c.phase && c.phase !== 'all' ? 1 : 0) + (c.result && c.result !== 'any' ? 1 : 0) +
         (c.pressure && c.pressure !== 'any' ? 1 : 0);
}
// metric → the rule that runs, of the rules given that hold in this state.
function botRuleWinners(rules, phase, evalCp, botClk, oppClk) {
  const win = {};
  (rules || []).forEach(c => {
    if (!c || !c.metric) return;
    if (!_ccPhaseMatch(c.phase, phase) || !_ccResultMatch(c.result, evalCp) ||
        !_ccPressureMatch(c.pressure, botClk, oppClk)) return;
    const n = botRuleNarrowness(c);
    if (!win[c.metric] || n > win[c.metric].n) win[c.metric] = { n, rule: c };
  });
  return win;
}

// Puts this move's rules into effect: the values every reader of the
// personality already uses (window._bcpAttractorValues and the rest) are
// swapped for the ones that hold now, for the length of one bot move. Returns
// the function that puts the bot's own values back. A value something else
// changed in the meantime (a new config from the builder, a chat command) is
// left alone. Only one move's rules are in at a time.
let _botRulesIn = false;
async function botRulesInstall(fen) {
  const none = () => {};
  if (_botRulesIn) return none;
  const rules = (window._bcpCustomControls || []).filter(botRuleIsOverride);
  if (!rules.length) return none;
  const phase  = _botGamePhase();
  const botClk = (typeof botClockMs === 'function') ? botClockMs() : null;
  const oppClk = (typeof botOppClockMs !== 'undefined') ? botOppClockMs : null;
  // A winning/losing/equal rule needs the eval. The same depth-12 probe the
  // board-feature rules read, on the same FEN, so the engine path's own call
  // later this move is answered from its cache.
  let evalCp = null;
  if (rules.some(c => c.result && c.result !== 'any') &&
      typeof sfGetComplexity === 'function' && typeof sfReady !== 'undefined' && sfReady) {
    try { const cr = await sfGetComplexity(fen); evalCp = cr ? cr.eval : null; } catch (e) {}
  }
  if (_botRulesIn) return none;
  const win = botRuleWinners(rules, phase, evalCp, botClk, oppClk);
  const keys = Object.keys(win);
  if (!keys.length) return none;

  const baseAv = window._bcpAttractorValues, basePv = window._bcpPieceValues;
  const av = Object.assign({}, baseAv || {}), pv = Object.assign({}, basePv || {});
  const sets = [];   // [read, write, mine, theirs] for each plain value swapped
  const swap = (read, write, v) => { const was = read(); write(v); sets.push([read, write, v, was]); };
  const strength = {};
  keys.forEach(m => {
    const v = +win[m].rule.value || 0;
    if (m.startsWith(RULE_TRAIT)) av[m.slice(RULE_TRAIT.length)] = v;
    else if (m.startsWith(RULE_PIECE)) pv[m.slice(RULE_PIECE.length)] = v;
    else strength[m.slice(RULE_STRENGTH.length)] = v;
  });
  window._bcpAttractorValues = av;
  window._bcpPieceValues = pv;
  // A Budget the opponent asked for in the chat is theirs: rules leave it,
  // and the Floor that goes with it, alone.
  const chatCp = !!window._bcpCpFromChat;
  if (!chatCp && strength.cpBudget != null) {
    swap(() => window._bcpCpBudget, v => { window._bcpCpBudget = v; }, strength.cpBudget);
  }
  if (!chatCp && (strength.hardFloor != null || strength.cpBudget != null)) {
    // The builder's own rule: the Floor is never under the Budget.
    const floor = strength.hardFloor != null ? strength.hardFloor : window._bcpCpHardFloor;
    const budget = window._bcpCpBudget;
    if (floor != null) swap(() => window._bcpCpHardFloor, v => { window._bcpCpHardFloor = v; },
      budget != null ? Math.max(+floor, +budget) : +floor);
  }
  if (strength.conviction != null) {
    swap(() => botConvictionPct, v => { botConvictionPct = v; }, strength.conviction);
  }
  if (strength.optimize != null) {
    swap(() => botOptimizePct, v => { botOptimizePct = v; }, botOptimizeFrom(strength.optimize));
  }
  if (strength.maiaTemp != null) {
    swap(() => botMaiaTempValue, v => { botMaiaTempValue = v; }, strength.maiaTemp);
  }
  _botRulesIn = true;
  console.log('[Rules] ' + phase + (evalCp != null ? ', eval ' + evalCp : '') + ': ' +
    keys.map(m => m + ' ' + win[m].rule.value).join(', '));
  return () => {
    _botRulesIn = false;
    if (window._bcpAttractorValues === av) window._bcpAttractorValues = baseAv;
    if (window._bcpPieceValues === pv) window._bcpPieceValues = basePv;
    sets.reverse().forEach(([read, write, mine, theirs]) => { if (read() === mine) write(theirs); });
  };
}

// ── Flounder personality: the band around the sampled cost ───────────────────
// Called by flounderChooseMove once the rating has picked a move. Returns the
// index to play instead, or k0 to leave the choice alone.
//
// The rating decides how much the turn throws away; the personality decides
// which way. That split is what makes "Flounder 2200 with a character flaw" a
// coherent object rather than a handicap: a strong bot that is wrong in a
// particular, recognisable direction.
//
// SYMMETRIC, not downward-only. The band sits either side of the selected
// move's cost, so a personality plays BELOW its rating on some moves and ABOVE
// it on others. A one-sided band can only model the second half, which makes
// every personality a handicap and drags the rating down as personality
// strength rises — the same defect the Maia degradation guard had.
//
// Residual leak, known and deliberate: a personality whose preferences
// correlate with cost (one that likes sacrifices) still drifts downward.
// Symmetry makes that second-order and measurable instead of guaranteed.
function flounderApplyPersonality(moves, d, tau, k0, margin, kernel, plainCp) {
  try {
    const budget = window._bcpCpBudget != null ? +window._bcpCpBudget : 0;
    if (!(budget > 0)) return k0;

    // Band half-width, in the SAME scaled units d is measured in. Labelling the
    // control in centipawns and then applying it as a flat cp width would make
    // personality quietly louder as the game decides: g() compresses, so 100cp
    // covers far more of the scale near equality than it does at +5 pawns.
    // ln(1 + budget/100) is exactly "budget centipawns at an equal position".
    //
    // `plainCp`: the bot is far ahead (FLOUNDER_DECIDED_CP) and d is in plain
    // pawns, so the band is the Budget's centipawns as labelled. On the scale
    // it was the very widening that let a winning bot's style choose rook
    // checks over progress: Budget 100 at +15 spanned everything down to +7.
    const w = plainCp ? budget / 100 : Math.log(1 + budget / 100);
    if (!(w > 0)) return k0;

    // How steeply the choice is pulled back toward the sampled cost. This is
    // NOT the band width, and the difference is the whole behaviour of the
    // control.
    //
    // It used to be the band width, which made the Budget do two things at
    // once: widen the set of eligible moves AND flatten the pull toward the
    // target. Those compound, so personality grew far faster than the number
    // on the dial suggested — at Budget 300 the bot played its favourite 97%
    // of the time and the rating had effectively stopped participating. The
    // histogram is what exposed it; the arithmetic had looked reasonable.
    //
    // The yardstick is the bot's own typical error instead: the mean of the
    // target distribution. Budget still widens what is eligible and still
    // scales how hard the attractors push (through applyMoveAttractors), but
    // it no longer also weakens the rating's grip. So the two stay in
    // proportion the way they do on the Maia path, where the pull is the
    // log-probability gap and the Budget does not touch it.
    const wk = (kernel > 0 && isFinite(kernel)) ? kernel : w;

    const band = [];
    for (let i = 0; i < moves.length; i++) {
      if (d[i] > tau + margin) continue;              // the overshoot cap still binds
      if (Math.abs(d[i] - d[k0]) <= w) band.push(i);
    }
    // Self-regulating: in a sharp position almost nothing qualifies, so style
    // cannot override necessity. Nothing to choose between is not a failure.
    if (band.length < 2) return k0;

    // Uniform over the band, so what comes back is the attractor weighting and
    // nothing else.
    const uniform = {};
    for (const i of band) uniform[moves[i]] = 1 / band.length;
    const shaped = applyMoveAttractors(uniform, { rawWeights: true });
    if (!shaped) return k0;

    let bestI = k0, bestScore = -Infinity;
    for (const i of band) {
      const aw = shaped[moves[i]];
      if (!(aw > 0)) continue;
      // Closeness to the sampled cost, on the same scale as the band, against
      // the attractor weight. With neutral attractors every aw is equal and the
      // argmax is simply the move nearest the target — bit for bit the rule the
      // 756-game ladder measured. That reduction is the whole safety argument.
      const score = Math.log(aw) - Math.abs(d[i] - tau) / wk;
      if (score > bestScore) { bestScore = score; bestI = i; }
    }
    return bestI;
  } catch (e) {
    return k0;
  }
}

// ── The Move Distribution Range ──────────────────────────────────────────────
// Its two handles, as the builder draws them: a track from the rare end (0) to
// the mainstream end (100). Shared by applyMoveAttractors and Blind Conviction.
//
// The lower handle's absolute popularity floor — an honest distribution
// control. The old relative "blunder limit" cutoff (e^(−cp/100) of the top
// move) pretended probability ratios were centipawns; real centipawn
// enforcement happens post-pick in applyCpBudgetAcceptance (Stockfish-verified).
function _minProbFloor(moveProbs) {
  if (!(botMinProbPct > 0)) return moveProbs;
  const entries  = Object.entries(moveProbs).sort((a, b) => b[1] - a[1]);
  const absFloor = botMinProbPct / 100;
  const passed   = entries.filter(([, p]) => p >= absFloor);
  return Object.fromEntries(passed.length ? passed : (entries.length ? [entries[0]] : []));
}

// The band between the handles, in cumulative probability laid out RAREST
// FIRST, so 0 is the rare end as on the builder's track. A move stays if any of
// its share lies inside. This used to lay the moves out most-popular first, so
// lowering "Exclude moves above" cut the rare tail instead of the mainstream.
// The luck trait shifts the window: Good day toward the mainstream, Bad day
// toward the rare end. Time pressure does not narrow it — it acts on
// temperature instead (timePressureTempByThink), which is margin-aware and
// doesn't destabilize near-forced top moves the way a percentile cutoff does.
function _distributionBand(moveProbs, luckVal) {
  const lo = Math.max(0, Math.min(95, botDayLower + luckVal * 4));
  const hi = Math.max(lo + 5, Math.min(100, botDayUpper + luckVal * 4));
  if (!(lo > 0 || hi < 100)) return moveProbs;
  const sorted = Object.entries(moveProbs).sort((a, b) => a[1] - b[1]);
  const total  = sorted.reduce((s, [, p]) => s + p, 0);
  if (!(total > 0)) return moveProbs;
  const band = { lo: (lo / 100) * total, hi: (hi / 100) * total };
  let cum = 0;
  const kept = {};
  for (const [m, p] of sorted) {
    const end = cum + p;
    // A zero-share move has no width; it is inside when the band starts at 0.
    if (cum < band.hi && (end > band.lo || band.lo === 0)) kept[m] = p;
    cum = end;
  }
  return Object.keys(kept).length ? kept : moveProbs;
}

// ── Confounder and Sharp: Maia on the position each move leaves (Nov 2026) ──
// Two traits read Maia's view of the position after each candidate move
// (maia3ChildStats in 40-engines.js): the opponent's entropy there — how many
// replies look playable to them — and Maia's chance the game is drawn. A
// batched Maia call costs about 0.1 s a position on a desktop (measured Nov
// 23; batching saves nothing), so only the moves that matter are asked: the
// most popular first, until 90% of the distribution or MAIA_CHILD_MAX moves.
// The rest score neutral, as do moves that end the game.
//
// The probe runs before the pick (botMaiaChildProbe, awaited by the pick's
// caller); applyMoveAttractors, which is synchronous, reads what it found for
// the position on the board (_maiaChildNow), so a premove's hypothetical
// position, never probed, scores these two traits neutral.
const MAIA_CHILD_MAX = 8;
let _maiaChild = null;   // { key, stats } for the position last asked about
const _maiaChildKey = fen => String(fen).split(' ').slice(0, 4).join(' ');
function botUsesMaiaChild() {
  const av = window._bcpAttractorValues || {};
  return !!(+av.entropy || +av.sharpness);
}
// Candidates in the order to ask about them: by popularity, until 90% of the
// weight or MAIA_CHILD_MAX moves.
function _maiaChildOrder(probs) {
  const ent = Object.entries(probs || {}).sort((a, b) => b[1] - a[1]);
  const total = ent.reduce((t, [, p]) => t + p, 0);
  const out = [];
  let cum = 0;
  for (const [m, p] of ent) {
    out.push(m);
    cum += p;
    if (out.length >= MAIA_CHILD_MAX || cum >= 0.9 * total) break;
  }
  return out;
}
async function botMaiaChildProbe(fen, order, elo) {
  if (!botUsesMaiaChild() || typeof maia3ChildStats !== 'function' || !order || !order.length) return;
  const key = _maiaChildKey(fen);
  if (_maiaChild && _maiaChild.key === key) return;   // already asked about this position
  _maiaChild = null;
  const t0 = Date.now();
  const stats = await maia3ChildStats(fen, order.slice(0, MAIA_CHILD_MAX), elo, botNet());
  if (!stats) {
    console.log('[Confounder/Sharp] Maia 3 is not loaded, so these traits sit out this move');
    return;
  }
  _maiaChild = { key, stats };
  console.log('[Confounder/Sharp] Maia read ' + Object.keys(stats).length + ' positions after the candidates in ' + (Date.now() - t0) + ' ms');
}
function _maiaChildNow() {
  if (!_maiaChild || typeof boardToFen !== 'function') return null;
  return _maiaChild.key === _maiaChildKey(boardToFen(board, turn, castling, epSq)) ? _maiaChild.stats : null;
}
const _drawLogit = d => { const x = Math.min(0.999, Math.max(0.001, d)); return Math.log(x / (1 - x)); };

// opts.rawWeights — the caller is not handing us a popularity distribution.
// Flounder passes a uniform weight over a band of candidate moves and wants
// back nothing but the attractor scoring, so the three stages that read a
// probability AS popularity (the min-probability floor, the day band, Bad Day)
// are skipped. They are meaningful for Maia and meaningless here.
function applyMoveAttractors(moveProbs, opts) {
  const rawWeights = !!(opts && opts.rawWeights);
  _attrReweightApplied = false;
  if (!moveProbs || !Object.keys(moveProbs).length) return moveProbs;

  const attrVals  = window._bcpAttractorValues || {};
  const pieceVals = window._bcpPieceValues     || {};
  // opts.budgetCp: weigh the personality at this Budget rather than the bot's
  // (Temp weighs it at a fixed one; see BLEND_PERSONALITY_CP).
  const cpBudget  = (opts && opts.budgetCp != null) ? opts.budgetCp
    : window._bcpCpBudget != null ? window._bcpCpBudget : 100;

  // Board-feature rules (custom controls with a _ccMetrics id): of the ones
  // whose phase, result and clock hold, one per feature runs, the narrowest
  // (botRuleWinners), and only if its value isn't 0. A narrower rule at 0
  // switches a broader one off. (Two rules for one feature used to add up.)
  // Trait, piece and Strength rules are not scored here: botRulesInstall has
  // already put them into the values read below.
  const customControls = (window._bcpCustomControls || [])
    .filter(c => c && _ccMetrics[c.metric]);
  const _ccPhase  = customControls.length ? _botGamePhase() : null;
  const _ccEval   = (typeof sfCplxEval !== 'undefined') ? sfCplxEval : null;
  const _ccBotClk = (typeof botClockMs === 'function') ? botClockMs() : null;
  const _ccOppClk = (typeof botOppClockMs !== 'undefined') ? botOppClockMs : null;
  const _ccWin    = botRuleWinners(customControls, _ccPhase, _ccEval, _ccBotClk, _ccOppClk);
  const activeCC  = customControls.filter(c =>
    _ccWin[c.metric] && _ccWin[c.metric].rule === c && +c.value);
  const hasCustom = activeCC.length > 0;

  const luckVal       = attrVals['luck']       || 0;
  const tradeVal      = attrVals['trade']      || 0;
  const spaceCadetVal = attrVals['spacecadet'] || 0;
  const fortKxVal     = attrVals['fortkx']     || 0;
  const gambitoVal    = attrVals['gambito']    || 0;
  const attackerVal   = attrVals['attacker']   || 0;
  const structureVal  = attrVals['structure']  || 0;
  // `chaos` is the id these two grew out of, and Complexity is its heir: the
  // pole is still called Chaos agent and the old slider's description — MultiPV
  // sigma, branching vs forcing — is Complexity's now. A bot saved under the old
  // id therefore lands on Complexity, and Tension starts neutral rather than
  // inheriting a value that was never about tension.
  //
  // This used to send `chaos` to Tension instead, which disagreed with the
  // panel's own load-time migration, its presets and its radar. The presets
  // never reached either axis: _applyPersonality writes every current
  // attractor, so it set BOTH to 0 and the explicit zero shadowed this
  // fallback. Ten of thirteen presets lost a non-zero chaos value that way.
  const tensionVal    = attrVals['tension'] || 0;
  const complexityVal = attrVals['complexity'] != null ? attrVals['complexity']
                      : (attrVals['chaos'] || 0);
  const grabberVal    = attrVals['grabber']    || 0;
  const kingSafetyVal = attrVals['kingsafety'] || 0;
  const prophylaxVal  = attrVals['prophylaxis']|| 0;
  const entropyVal    = attrVals['entropy']    || 0;
  const sharpVal      = attrVals['sharpness']  || 0;
  const hasPiece   = Object.values(pieceVals).some(v => v !== 0);
  const hasTrade   = tradeVal      !== 0;
  const hasSpace   = spaceCadetVal !== 0;
  const hasFortkx  = fortKxVal     !== 0;
  const hasGambito = gambitoVal    !== 0;
  const hasAttacker = attackerVal  !== 0;
  const hasStructure = structureVal !== 0;
  const hasTension   = tensionVal    !== 0;
  // Only scoreable where a probe has actually supplied per-move numbers.
  const moveCplx     = (typeof sfMoveComplexity !== 'undefined') ? sfMoveComplexity : null;
  const hasCplx      = complexityVal !== 0 && !!moveCplx;
  const hasGrabber   = grabberVal    !== 0;
  const hasKingSafe  = kingSafetyVal !== 0;
  const hasProphylax = prophylaxVal  !== 0;

  if (!rawWeights) moveProbs = _minProbFloor(moveProbs);

  // ── CP budget → per-unit scale ────────────────────────────────────────────
  // The budget is re-divided among whatever is actually exerting an opinion this
  // move: the always-on built-in attractors plus only the custom controls whose
  // conditions (phase / advantage / time-pressure) currently match (activeCC).
  // So a control that's the only active one in its phase gets the full budget —
  // the bot's "personality strength" stays at the set budget in every phase
  // where at least one control is active.
  const CP_PER_LOG_UNIT = 150;
  // Only controls that SCORE MOVES share the budget. Four do not, and are kept
  // out of the split:
  //   pressure — scales how hard curve B's time-pressure escalation bites;
  //   hustle   — scales think time;
  //   luck     — shifts the Move Distribution Range band;
  //   compwin  — nudges temperature when the game is won or lost.
  // None of them uses `scale`, so a budget share handed to one was spent on
  // nothing — and taken away from every control that does choose moves. A bot
  // that merely described itself as a hustler had quietly weaker opinions about
  // everything else. The panel's cp readout keeps the same list (the two MUST
  // agree, or it shows allocations that are not what runs).
  const BUDGETLESS_ATTRACTORS = ['pressure', 'hustle', 'luck', 'compwin'];
  const allVals  = [
    ...Object.entries(attrVals)
        .filter(([k]) => !BUDGETLESS_ATTRACTORS.includes(k))
        .map(([, v]) => v),
    ...Object.values(pieceVals)];
  const ccAbs    = activeCC.reduce((s, c) => s + Math.abs(c.value || 0), 0);
  const totalAbs = allVals.reduce((s, v) => s + Math.abs(v || 0), 0) + ccAbs;
  const scale = (cpBudget > 0 && totalAbs > 0)
    ? cpBudget / (totalAbs * CP_PER_LOG_UNIT)
    : 0;

  let filtered = rawWeights ? moveProbs : _distributionBand(moveProbs, luckVal);

  // ── Bad Day mode: pick lowest-probability plausible move ─────────────────
  // Grandmaster Bad Day: sort by probability ascending, return the first move
  // that meets the minProbPct threshold (lowest prob still considered plausible).
  // No implicit floor beyond the user's own min-probability slider (default 0)
  // — the whole point of this mode is the tail, so it shouldn't be fenced off
  // by a hardcoded guard the user never asked for. Note: probability = how
  // often players at this rating choose the move, not engine quality — this
  // can land on a strong move few players see; the post-pick
  // applyDegradationEvalGuard swaps those back to the top choice.
  if (!rawWeights && botBadDayMode) {
    const _floor = botMinProbPct / 100;
    const _asc = Object.entries(filtered).sort((a, b) => a[1] - b[1]);
    const _worst = _asc.find(([, p]) => p >= _floor);
    if (_worst) filtered = { [_worst[0]]: _worst[1] };
  }

  // ── Per-move reweighting ──────────────────────────────────────────────────
  // Confounder / Sharp: what Maia read after each candidate it was asked about
  // (botMaiaChildProbe), scored against the average of those candidates, as
  // Complexity is. Draw chances are compared as log-odds: between the moves
  // of one position they differ by only about 7% (2.3% against 2.5% in a club
  // middlegame), while from one position to the next they run from 2% to 25%.
  const mChild = (entropyVal || sharpVal) ? _maiaChildNow() : null;
  const childIn = mChild ? Object.keys(filtered).map(m => mChild[m]).filter(c => c && !c.terminal) : [];
  const hasEntropy = entropyVal !== 0 && childIn.length >= 2;
  const hasSharp   = sharpVal   !== 0 && childIn.length >= 2;
  const meanChildH  = childIn.length ? childIn.reduce((t, c) => t + c.h, 0) / childIn.length : 0;
  const meanChildDL = childIn.length ? childIn.reduce((t, c) => t + _drawLogit(c.draw), 0) / childIn.length : 0;

  const needsPerMove = scale > 0 &&
    (hasPiece || hasTrade || hasSpace || hasFortkx || hasGambito || hasAttacker ||
     hasStructure || hasTension || hasCplx || hasGrabber || hasKingSafe ||
     hasProphylax || hasCustom || hasEntropy || hasSharp);
  if (!needsPerMove) return _maybeStaleSeek(filtered);

  const PIECE_MAP   = { p:'pawn', n:'knight', b:'bishop', r:'rook', q:'queen', k:'king' };
  const botIsBlack  = (botPlayerColor === 'white'); // bot is black when human plays white
  const botColorStr = botIsBlack ? 'b' : 'w';
  const oppColorStr = botIsBlack ? 'w' : 'b';
  // Opening phase check: gambits and space control matter most early
  const isOpeningPhase = gameMovesAlgebraic.length < 20; // first 10 full moves
  // Shared empty Set for buildDirectAtk — pin-free is fine for a heuristic
  const _EMPTY = new Set();


  // ── How much board is left ────────────────────────────────────────────────
  // Every response below is a tanh of some delta over a constant, and those
  // constants were fixed. A two-defender swing in a queenless endgame is
  // enormous; the same swing in a full middlegame is nothing — so a fixed
  // divisor made every personality loud in the middlegame and mute exactly
  // where a player's style shows most. Scaling the divisor with the material
  // still on the board keeps one setting meaning the same thing all game.
  //
  // Floored at 0.35 so a bare king-and-pawn ending does not divide by nearly
  // zero and saturate every control at once.
  const _PVAL = { P:1, N:3, B:3, R:5, Q:9, K:0 };
  let _matAll = 0, _matBot = 0, _matOpp = 0;
  for (let sq = 0; sq < 64; sq++) {
    const p = board[sq];
    if (!p) continue;
    const v = _PVAL[p.piece] || 0;
    _matAll += v;
    if (p.color === botColorStr) _matBot += v; else _matOpp += v;
  }
  const phase = Math.max(0.35, Math.min(1, _matAll / 78));   // 78 = both armies, no kings
  const kf = k => k * phase;                                  // phase-scaled divisor

  // Trade is conditioned on the material balance: a trade-seeker should be
  // keener when ahead and warier when behind, because trading into a lost
  // endgame is not a style, it is a mistake. 1.0 at level, 1.6 well ahead,
  // 0.4 well behind — and it stays inside the tanh, so the bound still holds.
  const tradeCtx = 1 + 0.6 * Math.tanh((_matBot - _matOpp) / 4);

  // ── Fort Knox: total defensive cover, before and after ─────────────────────
  // Every bot piece counts, attacked or not. That is deliberate and it is the
  // difference between the two poles: a square that nobody is attacking YET is
  // still a square you can be driven to, so Fort Knox dislikes stepping onto an
  // undefended one and Glass cannon is perfectly happy to.
  //
  // This was briefly narrowed to count only pieces the opponent was already
  // attacking, on the theory that the rest was noise. It measured a little
  // cleaner and modelled the wrong player: it made Fort Knox indifferent to
  // walking a piece somewhere loose, right up until the moment somebody aimed
  // at it.
  const _defence = (bd, atk) => {
    let def = 0;
    for (let sq = 0; sq < 64; sq++) {
      const p = bd[sq];
      if (!p || p.color !== botColorStr || !atk[sq]) continue;
      def += (atk[sq][botColorStr] || []).length;
    }
    return def;
  };
  // The average volatility across the candidates, so Complexity scores a move
  // against the alternatives on offer rather than against an absolute scale that
  // means different things in different positions.
  let meanCplx = 0;
  if (hasCplx) {
    const vals = Object.values(moveCplx);
    if (vals.length) meanCplx = vals.reduce((a, b) => a + b, 0) / vals.length;
  }

  // ── Tension: how much contact there is between the two armies ──────────────
  // Every piece on the board, counted once for each enemy attacker bearing on
  // it. In a quiet position almost nothing is touching anything and the number
  // is near zero; in a melee where captures and recaptures are hanging over
  // several squares at once it climbs fast. That is what a player means by a
  // position being sharp, and unlike an engine's evaluation spread it can be
  // read straight off the attack map that is already being built.
  //
  // It has to be cheap for a reason: the point of this control is to score the
  // position each candidate move LEAVES BEHIND, so it runs once per legal move.
  // Asking the engine how complex each resulting position is would mean a probe
  // per candidate, forty times the work of the move itself.
  const _tension = (bd, atk) => {
    let t = 0;
    for (let sq = 0; sq < 64; sq++) {
      const p = bd[sq];
      if (!p || !atk[sq]) continue;
      const foe = p.color === botColorStr ? oppColorStr : botColorStr;
      t += (atk[sq][foe] || []).length;
    }
    return t;
  };

  // ── King safety: enemy attacks on the squares around the bot's king ────────
  // Same definition as the kingDanger custom metric, so the slider and the
  // custom control cannot disagree about what danger means.
  const _kingDanger = (bd, atk) => {
    let ksq = -1;
    for (let sq = 0; sq < 64; sq++) {
      const p = bd[sq];
      if (p && p.piece === 'K' && p.color === botColorStr) { ksq = sq; break; }
    }
    if (ksq < 0) return 0;
    const kfile = ksq % 8, krank = (ksq / 8) | 0;
    let c = 0;
    for (let df = -1; df <= 1; df++) for (let dr = -1; dr <= 1; dr++) {
      const f = kfile + df, r = krank + dr;
      if (f < 0 || f > 7 || r < 0 || r > 7) continue;
      const sq2 = r * 8 + f;
      if (atk[sq2]) c += (atk[sq2][oppColorStr] || []).length;
    }
    return c;
  };
  // ── Prophylaxis: how much room the OPPONENT has ────────────────────────────
  // Their LEGAL MOVES, not the squares their pieces bear on. A pawn attacks two
  // squares and moves to one, so counting attacks made a position full of pawns
  // look nearly twice as free as it is — on a normal middlegame position, 60
  // against a true 32. Restricting somebody means taking away moves they could
  // actually have played.
  const _oppMobility = (bd) => _legalMoveCount(bd, oppColorStr);

  let currentDefence = 0, currentKingDanger = 0, currentOppMobility = 0, currentTension = 0;
  if (hasFortkx || hasKingSafe || hasTension) {
    const curAtkFull = buildDirectAtk(board, _EMPTY, _EMPTY, _EMPTY, _EMPTY);
    if (hasFortkx)   currentDefence    = _defence(board, curAtkFull);
    if (hasKingSafe) currentKingDanger = _kingDanger(board, curAtkFull);
    if (hasTension)  currentTension    = _tension(board, curAtkFull);
  }
  if (hasProphylax) currentOppMobility = _oppMobility(board);

  // ── Attacker / Peacemaker: baseline threat count before the move ───────────
  // Attacker used to score the ABSOLUTE number of opponent pieces the bot
  // attacks after a move. Almost all of that total is inherited from the
  // position rather than created by the move, so every candidate scored nearly
  // the same and the attractor could barely tell them apart — measured, it was
  // the weakest of the six, and sharpening its response made it worse rather
  // than better, because saturating a number every move shares removes what
  // little separation there was. Every other attractor scores a DELTA. This one
  // does now too.
  let currentOppThreats = 0, curAtkThreats = null;
  if (hasAttacker) {
    curAtkThreats = buildDirectAtk(board, _EMPTY, _EMPTY, _EMPTY, _EMPTY);
    for (let sq = 0; sq < 64; sq++) {
      const p = board[sq];
      if (p && p.color === oppColorStr && curAtkThreats[sq]) {
        currentOppThreats += (curAtkThreats[sq][botColorStr] || []).length;
      }
    }
  }

  // ── Space Cadet: baseline weak-square count for the bot ─────────────────────
  // Weak square = empty square with zero bot attackers (atkMap[sq][botColorStr].length === 0).
  // Matches the overlay definition so the attractor and the visual are consistent.
  let currentBotWeakCount = 0;   // weighted by _SQ_WEIGHT, as below
  if (hasSpace && atkMap) {
    for (let sq = 0; sq < 64; sq++) {
      // Weighted exactly as the per-move loop does, or the delta is nonsense.
      if (!board[sq] && atkMap[sq] && (atkMap[sq][botColorStr] || []).length === 0) {
        currentBotWeakCount += _SQ_WEIGHT[sq];
      }
    }
  }

  // ── Structure: baseline pawn-structure penalty for the bot's pawns ────────
  // Penalty = islands + doubled + isolated + unconnected (lower = tighter). Positive slider
  // (Rigid) boosts moves that reduce the penalty; negative (Loose) boosts
  // moves that open the structure. Only own pawn moves can change it, so the
  // per-move check below is gated on pieceLetter === 'p'.
  let currentStructPenalty = 0;
  if (hasStructure) currentStructPenalty = _pawnStructurePenalty(board, botColorStr);

  // ── Custom controls: per-turn baselines on the current board ──────────────
  // The global atkMap is the attack map for the current position (the same one
  // the space/fortkx baselines above read), so metric baselines can reuse it.
  const ccNeedsAtk = hasCustom && activeCC.some(c => _ccMetrics[c.metric].needsAtk);
  if (hasCustom) {
    // atkMap is the current position's map; build one if it isn't available so
    // the metric baseline matches what getSimAtkCC computes for candidates.
    const baseAtk = ccNeedsAtk
      ? (atkMap || buildDirectAtk(board, _EMPTY, _EMPTY, _EMPTY, _EMPTY))
      : null;
    const baseCtx = { me: botColorStr, opp: oppColorStr, atk: baseAtk };
    for (const c of activeCC) c._ccBefore = _ccMetrics[c.metric].fn(board, baseCtx);
  }

  // ── Gambito: ECO gambit continuation UCIs (computed once per bot turn) ────
  // Scan ECO entries whose name contains 'gambit' and whose move prefix matches
  // the current game history. Collect the "next move" in each matching line.
  // Falls back to structural pawn-sacrifice detection when ECO data isn't loaded.
  let gambitoPreferredUci = null; // Set<uciString> | null (null = ECO unavailable)
  if (hasGambito && isOpeningPhase) {
    if (_ecoData && _ecoData.length) {
      gambitoPreferredUci = new Set();
      const hist      = gameMovesAlgebraic;
      const firstMove = hist.length > 0 ? hist[0] : null;
      const candidates = (_ecoIndex && firstMove)
        ? (_ecoIndex.get(firstMove) || [])
        : _ecoData;
      for (const entry of candidates) {
        if (!entry.name.toLowerCase().includes('gambit')) continue;
        if (entry.sanMoves.length <= hist.length) continue;
        let ok = true;
        for (let i = 0; i < hist.length; i++) {
          if (entry.sanMoves[i] !== hist[i]) { ok = false; break; }
        }
        if (!ok) continue;
        const nextSan = entry.sanMoves[hist.length];
        try {
          const nextMv = algebraicToMove(nextSan, board, turn, epSq, castling);
          if (nextMv) {
            gambitoPreferredUci.add(
              sqToUci(nextMv.from, nextMv.to, nextMv.promo ? nextMv.promo.toLowerCase() : null)
            );
          }
        } catch(e) { /* skip malformed ECO entries */ }
      }
    }
    // If _ecoData is null/empty, gambitoPreferredUci stays null → structural fallback used below
  }

  const result = {};
  for (const [uciMove, prob] of Object.entries(filtered)) {
    const mv = uciToSq(uciMove);
    if (!mv) { result[uciMove] = prob; continue; }

    const fromPiece = board[mv.from]; // {piece:'P'|..., color:'w'|'b'}
    if (!fromPiece) { result[uciMove] = prob; continue; }

    const pieceLetter = fromPiece.piece.toLowerCase(); // 'p','n','b','r','q','k'
    const pieceType   = PIECE_MAP[pieceLetter];

    // ── Lazy simulated board + cached destination-attacks ─────────────────
    // simBd: piece moved from origin to destination (shared by space/fortkx/gambito/trade).
    // simToAtk: rawAttacks from destination square — used by space + trade threat check.
    let _simBd = null, _simToAtk = null;
    const getSimBd = () => {
      if (!_simBd) {
        _simBd = Object.assign({}, board);
        delete _simBd[mv.from];
        _simBd[mv.to] = fromPiece;
      }
      return _simBd;
    };
    const getSimToAtk = () => {
      if (!_simToAtk) _simToAtk = rawAttacks(mv.to, getSimBd());
      return _simToAtk;
    };
    // Full attack map on the simulated board — shared by every custom-control
    // metric that sets needsAtk, built once per candidate.
    let _simAtkCC = null;
    const getSimAtkCC = () => {
      if (!_simAtkCC) _simAtkCC = buildDirectAtk(getSimBd(), _EMPTY, _EMPTY, _EMPTY, _EMPTY);
      return _simAtkCC;
    };

    let logBoost = 0;

    // ── Piece attractors ──────────────────────────────────────────────────────
    // Positive value (right) = boost moves by that piece type.
    if (hasPiece && pieceType) logBoost += (pieceVals[pieceType] || 0) * scale;

    // ── Trade: captures + threat creation ────────────────────────────────────
    // Right (positive) = Trade seeker → boosts captures and threats.
    if (hasTrade) {
      const toPiece   = board[mv.to];
      const isCapture = toPiece
        ? toPiece.color === oppColorStr
        : (pieceLetter === 'p' && uciMove[0] !== uciMove[2]); // en passant
      if (isCapture) {
        logBoost += tradeVal * scale * Math.tanh(tradeCtx);
      } else {
        // Non-capture: score by how many opponent pieces the piece now threatens.
        // Capped at what a capture scores — offering a trade is never worth more
        // to a trade seeker than making one. Uncapped, two threats in a
        // middlegame (one in an endgame, where kf shrinks) outscored a capture.
        const newThreats = getSimToAtk()
          .filter(sq => { const p = getSimBd()[sq]; return p && p.color === oppColorStr; }).length;
        if (newThreats > 0) logBoost += tradeVal * scale *
          Math.min(Math.tanh(tradeCtx * newThreats / kf(2)), Math.tanh(tradeCtx));
      }
    }

    // ── Space Cadet: minimize bot's weak squares ─────────────────────────────
    // Builds a full attack map on the simulated board so discovered attacks and
    // blocking moves are correctly counted. delta > 0 = fewer weak squares = good.
    // tanh(delta/5): reducing weak squares by 5 → 0.76; by 10 → 0.96.
    if (hasSpace) {
      const simBd_   = getSimBd();
      const simAtk   = getSimAtkCC();
      let simBotWeakCount = 0;
      for (let sq = 0; sq < 64; sq++) {
        if (!simBd_[sq] && simAtk[sq] && (simAtk[sq][botColorStr] || []).length === 0) {
          simBotWeakCount += _SQ_WEIGHT[sq];
        }
      }
      const delta = currentBotWeakCount - simBotWeakCount; // positive = fewer weak squares
      if (delta !== 0) logBoost += spaceCadetVal * scale * Math.tanh(delta / kf(4));
    }

    // ── Fort Knox: total friendly defender count delta ────────────────────────
    // buildDirectAtk without pins is fast and sufficient for a positional heuristic.
    // tanh((postDefs - preDefs) / 3) maps the delta to a smooth −1..+1 signal.
    // Positive (Fort Knox) rewards moves that raise total cover and, by the same
    // arithmetic, punishes moves that lower it. Negative (Glass cannon) does the
    // reverse — it is not merely indifferent to leaving pieces loose, it likes it.
    if (hasFortkx) {
      const def = _defence(getSimBd(), getSimAtkCC());
      logBoost += fortKxVal * scale * Math.tanh((def - currentDefence) / kf(3));
    }

    // ── Gambito: ECO gambit continuation / structural fallback ───────────────
    // Primary: if an ECO gambit line matches, boost/suppress the specific next moves.
    // Fallback (ECO not loaded): boost pawn advances to opponent-attacked, undefended squares.
    if (hasGambito && isOpeningPhase) {
      if (gambitoPreferredUci !== null) {
        // ECO path: only act when the current move is (or isn't) an ECO gambit continuation
        if (gambitoPreferredUci.size > 0 && gambitoPreferredUci.has(uciMove)) {
          logBoost += gambitoVal * scale;
        }
        // If size === 0 the position has left all known gambit lines — no effect
      } else if (pieceLetter === 'p') {
        // Structural fallback when ECO data isn't loaded yet
        const s = getSimBd();
        const attackedByOpp = getSimToAtk().some(sq => { const p = s[sq]; return p && p.color === oppColorStr; });
        const defendedByBot = getSimToAtk().some(sq => { const p = s[sq]; return p && p.color === botColorStr; });
        if (attackedByOpp && !defendedByBot) logBoost += gambitoVal * scale;
      }
    }

    // ── Attacker / Peacemaker: captures first, then threats this move CREATES ──
    // Two tiers. A capture scores 0.5..1.0 and a quiet move −0.5..+0.5, so for
    // this attractor every capture outranks every quiet move, and among quiet
    // moves the one that adds the most attacks on enemy pieces wins.
    //
    // Scored as a plain attack-count delta, a capture came out at zero or below:
    // taking a piece deletes every attack the bot had on it. Measured on the
    // Attacky preset, a free rook ranked 8th of 28 candidates and a free endgame
    // pawn 7th of 16 — behind moves that merely attacked the same pawn. So a
    // capture does not lose the attacks on the piece it took (they were cashed
    // in, not given up); what it keeps or adds from its landing square only
    // orders captures among themselves.
    //
    // Peacemaker is the exact mirror: it avoids captures most of all, then
    // moves that add attacks. Presets that want calm AND exchanges (Norm,
    // Hoarder, Drawmeister) use Tension → Defuser instead.
    // buildDirectAtk is called lazily — only when this attractor is active.
    if (hasAttacker) {
      const simBd_ = getSimBd();
      const simAtk = getSimAtkCC();
      let totalOppThreats = 0;
      for (let sq = 0; sq < 64; sq++) {
        const p = simBd_[sq];
        if (p && p.color === oppColorStr && simAtk[sq]) {
          totalOppThreats += (simAtk[sq][botColorStr] || []).length;
        }
      }
      const taken   = board[mv.to];
      const isCapt  = taken ? taken.color === oppColorStr
                            : (pieceLetter === 'p' && uciMove[0] !== uciMove[2]); // en passant
      // En passant leaves the taken pawn on the sim board, so nothing to add back.
      const cashed  = (taken && taken.color === oppColorStr && curAtkThreats[mv.to])
        ? (curAtkThreats[mv.to][botColorStr] || []).length : 0;
      const delta   = totalOppThreats - (currentOppThreats - cashed);
      const tier    = isCapt ? 0.75 + 0.25 * Math.tanh(delta / kf(2))
                             : 0.5 * Math.tanh(delta / kf(2));
      logBoost += attackerVal * scale * tier;
    }

    // ── Structure: pawn-structure penalty delta (own pawn moves only) ────────
    // delta > 0 = move tightens the structure (fewer islands, doubled, isolated
    // or disconnected pawns). Positive (Rigid) boosts tightening moves;
    // negative (Loose) boosts structure-opening moves.
    //
    // Gated on own pawn moves because nothing else can change own pawn
    // placement — a piece move has no opinion here, and should not pretend to.
    if (hasStructure && pieceLetter === 'p') {
      const simPenalty = _pawnStructurePenalty(getSimBd(), botColorStr);
      const delta = currentStructPenalty - simPenalty;
      if (delta !== 0) logBoost += structureVal * scale * Math.tanh(delta / kf(1));
    }

    // ── Tension seeker / Defuser ──────────────────────────────────────────────
    // Scores the position the move leaves behind, not the one it was played
    // from: a tension seeker wants the board more tangled after its turn than
    // before, a defuser wants it quieter.
    if (hasTension) {
      const tense = _tension(getSimBd(), getSimAtkCC());
      logBoost += tensionVal * scale * Math.tanh((tense - currentTension) / kf(4));
    }

    // ── Chaos agent / Clarity ─────────────────────────────────────────────────
    // How hard the position after this move is to judge, measured against the
    // other candidates. Tension asks how much wood is in contact; this asks
    // whether the answer is obvious. They part company often — a queen trade can
    // be all contact and no difficulty, a quiet knight move can leave a mess.
    if (hasCplx && moveCplx[uciMove] != null) {
      logBoost += complexityVal * scale *
        Math.tanh((moveCplx[uciMove] - meanCplx) / 25);
    }

    // ── Confounder / Simplifier ───────────────────────────────────────────────
    // How many replies the opponent has to choose between, as Maia sees it at
    // this rating: its entropy in the position the move leaves, against the
    // other candidates (within one position it varies by about 0.45 nats).
    // Players think longer, and slip more, when many moves look playable
    // (the think-time study, Nov 2026). Confounder heads there; Simplifier
    // leaves them one obvious reply.
    const _mc = (hasEntropy || hasSharp) ? mChild[uciMove] : null;
    if (_mc && !_mc.terminal) {
      if (hasEntropy) logBoost += entropyVal * scale * Math.tanh((_mc.h - meanChildH) / 0.5);
      // ── Sharp / Drawish ─────────────────────────────────────────────────────
      // Maia's chance that the game ends drawn from the position the move
      // leaves, against the other candidates, as log-odds (0.1 ≈ one typical
      // gap between them). Sharp heads for lines a draw is unlikely to end;
      // Drawish for the ones that peter out.
      if (hasSharp) logBoost += sharpVal * scale * Math.tanh((meanChildDL - _drawLogit(_mc.draw)) / 0.1);
    }

    // ── Pawn grabber / Principled ─────────────────────────────────────────────
    // Materialism, weighted by what is actually won, and MORE attracted to the
    // capture it probably should not make: the second term fires when the
    // capturing piece lands on a square the opponent still attacks. That is the
    // poisoned pawn, and taking it is the whole personality. Distinct from
    // Trade, which is about exchanging at all rather than about what is won.
    //
    // How badly this can end is still bounded by the CP Budget check, so a
    // grabber takes the pawns it can afford and no others.
    if (hasGrabber) {
      const captured = board[mv.to];
      let grabVal = captured && captured.color === oppColorStr ? (_PVAL[captured.piece] || 0)
                  : (pieceLetter === 'p' && uciMove[0] !== uciMove[2]) ? 1   // en passant
                  : 0;
      if (grabVal > 0) {
        const poisoned = (getSimAtkCC()[mv.to] &&
          (getSimAtkCC()[mv.to][oppColorStr] || []).length > 0) ? 1 : 0;
        logBoost += grabberVal * scale * Math.tanh((grabVal + 2 * poisoned) / kf(3));
      }
    }

    // ── King safety / Bravado ─────────────────────────────────────────────────
    // Enemy attacks on the nine squares around the bot's own king, before and
    // after. Positive keeps the king out of the draught; negative is happy to
    // leave it airy and get on with its own plans.
    if (hasKingSafe) {
      const danger = _kingDanger(getSimBd(), getSimAtkCC());
      logBoost += kingSafetyVal * scale * Math.tanh((currentKingDanger - danger) / kf(1));
    }

    // ── Prophylaxis / Own plans ───────────────────────────────────────────────
    // Scores the move by how much room it takes AWAY from the opponent, rather
    // than how much it gains for the bot. It is the one positional idea here
    // that looks across the board rather than at itself, and it is what
    // separates a bot playing its own game from one playing against you.
    if (hasProphylax) {
      const oppMob = _oppMobility(getSimBd());
      logBoost += prophylaxVal * scale * Math.tanh((currentOppMobility - oppMob) / kf(3));
    }

    // ── Custom controls: metric delta on the simulated board ──────────────────
    // Build the sim attack map once (if any active metric needs it) and reuse it
    // across every control. delta = metric(after) − metric(before); value sign is
    // the direction (right/+ maximizes the metric, left/− minimizes it).
    if (hasCustom) {
      const ccAtk = ccNeedsAtk ? getSimAtkCC() : null;
      for (const c of activeCC) {
        const m = _ccMetrics[c.metric];
        const after = m.fn(getSimBd(), { me: botColorStr, opp: oppColorStr, atk: m.needsAtk ? ccAtk : null });
        const delta = after - c._ccBefore;
        if (delta !== 0) logBoost += c.value * scale * Math.tanh(delta / m.k);
      }
    }

    result[uciMove] = logBoost !== 0 ? prob * Math.exp(logBoost) : prob;
  }
  _attrReweightApplied = true; // personality actually reshaped the distribution
  return _maybeStaleSeek(
    Object.keys(result).length ? result
      : Object.keys(filtered).length ? filtered
      : moveProbs);
}

// What a weak square is worth to Space Cadet.
//
// EVERY square counts, including both back ranks. This was briefly narrowed to
// the four middle ranks on the reasoning that nobody fights over the rest — but
// a hole on your own back rank is not a square nobody wants, it is a mating
// square, and a control that cannot see one is worse than no control.
//
// The centre is worth more rather than being the only thing worth anything:
// d4, d5, e4 and e5 because that is where the game is decided, and f3 and f6
// because they are the classic soft squares in front of a castled king, one for
// each colour. Everything else counts once.
const _SQ_WEIGHT = (() => {
  const w = new Array(64).fill(1);
  for (const name of ['d4', 'd5', 'e4', 'e5', 'f3', 'f6']) {
    const sq = fileRankToSq(name);
    if (sq >= 0) w[sq] = 1.5;
  }
  return w;
})();

// ── Pawn-structure penalty: islands + doubled + isolated (lower = tighter) ──
// Cheap stand-in for the brief's "SF pawn eval delta" — same direction, no
// engine call needed per candidate move.
// Structural cost of a pawn formation. Lower is tighter.
//
// The first three terms are the classical file-based faults. On their own they
// were useless as an ATTRACTOR metric, and measurably so — the Structure dial
// scored 0.006 where its neighbours scored 1.2, i.e. it did nothing at all.
//
// The reason is that islands, doubled and isolated are all computed from the
// file-occupancy vector, which is rank-blind: pushing a pawn up its own file
// leaves the vector byte-identical. Since every pawn move except a capture
// stays on its file, the delta was zero for almost every move the attractor was
// ever asked about, and Rigid/Loose could only express an opinion about pawn
// captures.
//
// `unconnected` fixes that. A pawn is connected when a friendly pawn sits on an
// adjacent file within one rank — the side-by-side duo and the diagonal chain,
// which is what "pawn structure" means to a player in the first place. Pushing
// a pawn away from its neighbours breaks that support and pushing one into line
// restores it, so ordinary advances now move the number. Isolated pawns are
// necessarily unconnected too and so count twice, which is intended: a pawn
// with no neighbours anywhere on the board is worse than one that has merely
// stepped out of formation.
function _pawnStructurePenalty(bd, colorStr) {
  const files = [0,0,0,0,0,0,0,0];
  const pawns = [];
  for (let sq = 0; sq < 64; sq++) {
    const p = bd[sq];
    if (p && p.piece === 'P' && p.color === colorStr) {
      files[sq % 8]++;
      pawns.push({ f: sq % 8, r: Math.floor(sq / 8) });
    }
  }
  let islands = 0, doubled = 0, isolated = 0, inIsland = false;
  for (let f = 0; f < 8; f++) {
    if (files[f] > 0) {
      if (!inIsland) { islands++; inIsland = true; }
      doubled += files[f] - 1;
      if ((f === 0 || files[f-1] === 0) && (f === 7 || files[f+1] === 0)) isolated += files[f];
    } else {
      inIsland = false;
    }
  }
  let unconnected = 0;
  for (const a of pawns) {
    let joined = false;
    for (const b of pawns) {
      if (b === a) continue;
      if (Math.abs(b.f - a.f) === 1 && Math.abs(b.r - a.r) <= 1) { joined = true; break; }
    }
    if (!joined) unconnected++;
  }
  return islands + doubled + isolated + unconnected;
}

function sampleFromProbs(moveProbs, temperature) {
  const entries = Object.entries(moveProbs);
  if (!entries.length) return null;
  const temp = Math.max(0.1, temperature);
  const scaled = entries.map(([m, p]) => [m, Math.pow(p, 1 / temp)]);
  const total = scaled.reduce((s, [, p]) => s + p, 0);
  if (!total) return entries[0][0];
  let r = Math.random() * total;
  for (const [m, p] of scaled) { r -= p; if (r <= 0) return m; }
  return scaled[scaled.length - 1][0];
}

// ── Maia's temperature from a Lichess game's chat ────────────────────────────
// A bot with no personality has nothing for Temp's blend to blend with (see
// botBlendTemp): every weight is 1, so the blend was Maia's distribution
// whatever its number, with the Choice mix picking among her top moves. On
// such a bot the opponent's temp sets Maia's own sampling temperature instead
// (src/65-lichess-bridge.js; Blundermind-M3, Nov 2026): 1 samples her odds as
// they are, below 1 sharpens them, above flattens them, and 0 plays her most
// likely move every time. It stands in for the builder's Temperature on every
// Maia path, the premove's too, and time pressure (curve B) still raises it
// from there. null: the bot's own.
//
// The chat stops at 2, not the builder's 4. The temperature works on every
// legal move (p^(1/T)), and at 4 the moves she gives under 1% outweigh her real
// choices: measured on Maia 2600, a move dropping 300+ cp in a quiet position
// goes from about 0.03% at temp 1 to 1.5% at 2 and 5–7% at 4, and with the queen
// attacked it failed to move it 46% of the time at 4 (11% at 2). Maia 2600 and
// Maia 1025 also play almost alike at 4, so the rating it gives means nothing.
var botChatMaiaTemp = null;
const CHAT_MAIA_TEMP_MAX = 2;

// The opening book asked for in a Lichess game's chat (book on / off), on a
// bot that takes it (the bridge's _lbApplyBookChoice): true plays the Lichess
// opening explorer, false no book, null the bot's own book as built. On, a
// Chess960 game plays the most common move there, which stays in book longest,
// and a standard game each move as often as Lichess players chose it (Ben,
// Nov 22): botBook960Mode and botChatBookStandard. Never part of a bot.
var botChatBook = null;
// Is the chat's book on in a standard game?
function botChatBookStandard() {
  return botChatBook === true && !(typeof chess960 !== 'undefined' && chess960);
}
// A book the chat changed, put into effect on the game under way: the bot's
// next move asks the explorer (or no longer does). Out of book it finds nothing
// there and stops again, as a book always does.
function botApplyChatBookNow() {
  if (botChatBook == null || typeof botActive === 'undefined' || !botActive ||
      (typeof gameOver !== 'undefined' && gameOver)) return;
  const is960 = typeof chess960 !== 'undefined' && !!chess960;
  mainLineActive = is960 ? botBook960Mode() !== 'off' : botChatBook;
  if (!preferredOpeningActive) botOpeningMode = mainLineActive ? 'mainline' : 'none';
}

// Does the personality weigh one move against another? Blind Conviction, a
// trait that scores moves, a piece value or a custom control. Four traits never
// score a move, which is why applyMoveAttractors keeps them out of the Budget:
// Calm/Panicky, Hustle, Luck and Front-runner.
const BOT_UNSCORED_TRAITS = ['pressure', 'hustle', 'luck', 'compwin'];
function botWeighsMoves() {
  if (botBlindConviction) return true;
  const av = window._bcpAttractorValues || {}, pv = window._bcpPieceValues || {};
  for (const k in av) if (!BOT_UNSCORED_TRAITS.includes(k) && +av[k]) return true;
  for (const k in pv) if (+pv[k]) return true;
  // Rules count when they score moves: a Strength rule changes how much the
  // personality may spend, not what it likes, and the four unscored traits
  // never weigh a move whatever phase they are set for.
  return (window._bcpCustomControls || []).some(c => {
    if (!c || !+c.value) return false;
    const m = String(c.metric || '');
    if (m.startsWith(RULE_STRENGTH)) return false;
    if (m.startsWith(RULE_TRAIT) && BOT_UNSCORED_TRAITS.includes(m.slice(RULE_TRAIT.length))) return false;
    return true;
  });
}

// Base Maia temperature as the panel defines it: Hustler phase override, then
// the panel's Temperature value, then the legacy #maia3Temp input. Extracted so
// the premove path derives temperature from exactly the same source as a normal
// move — a second copy of this cascade would silently drift out of sync. A
// temperature asked for in a Lichess chat comes first (botChatMaiaTemp).
function botMaiaBaseTemp() {
  if (botChatMaiaTemp != null && botChatMaiaTemp > 0) return botChatMaiaTemp;
  if (window._bcpHustlerTempMode) return hustlerPhaseTemp();
  if (typeof botMaiaTempValue !== 'undefined' && botMaiaTempValue > 0) return botMaiaTempValue;
  var el = document.getElementById('maia3Temp');
  return parseFloat((el && el.value) || '1.0') || 1.0;
}

// ── Conviction pick: argmax on a share of moves, temperature sample otherwise ─
// A bot with strong opinions shouldn't be a pure dice-roll, but pure argmax
// is exploitably deterministic. Middle ground: on botConvictionPct of its moves
// it simply plays the move its personality ranked highest (argmax over the
// reweighted distribution); the rest it temperature-samples for human variety.
// Whichever pick emerges, the Budget acceptance then verifies its real price.
//
// This was a fixed 30% with no control, so a bot set to sample Maia at T 1.0
// played its top move noticeably more often than Maia does. It is the builder's
// Conviction slider now (under the Engine section's distribution chart, which
// draws the mix): 0% = every move sampled, 100% = always the top move. It
// defaults to 0, so a bot with no personality samples Maia's distribution as
// it is. Choosing a personality in the builder takes it to 100 — the
// personality's first choice every move, which is where it reads as itself
// (the pawn pusher pushes, the attacker attacks). Bots saved before the
// slider load at the old 30%.
var botConvictionPct = 0;
function pickFromProbs(moveProbs, temperature) {
  const entries = Object.entries(moveProbs);
  if (!entries.length) return null;
  // Temperature 0 from a Lichess chat: the most likely move, every move.
  if (botChatMaiaTemp === 0 || Math.random() * 100 < botConvictionPct) {
    let best = entries[0][0], bp = -Infinity;
    for (const [m, p] of entries) { if (p > bp) { bp = p; best = m; } }
    return best;
  }
  return sampleFromProbs(moveProbs, temperature);
}

// ── Blind Conviction ─────────────────────────────────────────────────────────
// Conviction plays the top of popularity × personality, so a personality can
// only overturn a popularity gap of e^(2 × Budget / 150) — about 55× at the
// Budget's 300 cp maximum — and a rare move it loves stays out of reach. Blind
// Conviction takes popularity out of the choice: every move the Move
// Distribution Range lets through starts level, the personality ranks them,
// and the bot plays its favourite among those within the CP Budget of the most
// popular move. Popularity keeps two jobs: the Range's floor (a move no player
// at this rating would make is not a candidate) and ties (where the
// personality has no opinion the more popular move goes first, so the bot
// plays like a person until its style has something to say). A move better
// than the popular one is always within budget — chosen by a simple formula,
// it is coincidence, not brilliance. The Budget is purely the centipawn limit
// here: an argmax does not move when the personality's scale does.
//
// The Choice mix (Nov 10 2026) keeps it from repeating itself move for move:
// how often it plays its favourite within the Budget, its second choice within
// it, its third and its fourth. A choice the Budget rules out passes its share
// to the ones left, in proportion. [100, 0, 0, 0] is the favourite every move,
// as Blind Conviction played before the mix, and what a bot saved before it
// loads as; the builder starts a new bot at 60/20/15/5.
var botBlindConviction = false;
const BLIND_CHOICES = 4;
var botBlindChoicePcts = [100, 0, 0, 0];
function blindChoicePctsFrom(v) {
  if (!Array.isArray(v)) return [100, 0, 0, 0];
  const a = [];
  for (let i = 0; i < BLIND_CHOICES; i++) a.push(Math.max(0, Math.min(100, Math.round(+v[i] || 0))));
  return a.some(x => x > 0) ? a : [100, 0, 0, 0];
}
// Which choice to play, 0 = the favourite, out of the first n: weighted by
// the mix's first n shares, so a share past n goes to the others in proportion.
function _blindChoiceRoll(n) {
  const mix = Array.isArray(botBlindChoicePcts) ? botBlindChoicePcts : [100];
  const w = mix.slice(0, n).map(v => Math.max(0, +v || 0));
  const s = w.reduce((a, b) => a + b, 0);
  if (!(s > 0)) return 0;
  let r = Math.random() * s;
  for (let i = 0; i < w.length; i++) { r -= w[i]; if (r < 0) return i; }
  return w.length - 1;
}

// ── Temp: one dial from Maia alone to the personality alone ──────────────────
// Set by the opponent in a Lichess game's chat (temp2, temp 0.5, temp auto —
// src/65-lichess-bridge.js); null is off, and the bot picks as it was built.
// While it is set the bot picks among Blind Conviction's candidates (those the
// Move Distribution Range lets through), whatever it was built with, from the
// blend
//
//     p(m) × w(m)^(2T)
//
// p is the move's popularity (Maia's probability, or Flounder's selection
// share), w the personality's weight, T the dial, 0 to 10. T/10 of the moves
// are picked from the top of the blend by the bot's Choice mix (Conviction);
// the rest are drawn from it at random. So
//   T = 0        the most popular move, every move.
//   T = 0.01     Maia's distribution, near enough: the personality squared
//                to the power 0.02, and 0.1% of moves by Conviction.
//   T = 0.1-1    popularity leads, the personality pulling harder as T rises.
//   T = 2-9.9    the personality leads, popularity still counting.
//   T = 10       Blind Conviction: the personality's order, popularity only
//                breaking its ties, the Choice mix, never a draw.
// A move the personality dislikes (w below 1: it lowers what a control wants
// raised) loses share the same way a liked one gains it.
//
// The pull is doubled (BLEND_PULL; Ben, Nov 16 2026). At w^T temp 1 barely
// moved a mild personality: in the Two Knights after 3...Nf6, Maia 2000 plays
// Ng5 17% of the time, Blundermind-01 weighs it x1.33, and temp 1 took it to
// 21%. At w^(2T), to 25%.
//
// The personality is weighed at a fixed BLEND_PERSONALITY_CP (one log unit at
// full strength, CP_PER_LOG_UNIT), not at the CP Budget, so each does one job:
// the Budget decides which moves may be played (within it of the most popular
// move, drawn or picked), and Temp how they are chosen. The draw takes
// popularity as it is (temperature 1), not at the builder's Maia temperature,
// which Blind Conviction never reads either.
var botBlendTemp = null;
const BLEND_TEMP_MAX = 10;
const BLEND_PERSONALITY_CP = 150;
const BLEND_PULL = 2;
// Temp at 0: the most popular move, every move.
function _blendTempZero() { return botBlendTemp != null && !(botBlendTemp > 0); }
// The pick goes the Blind Conviction way: built so, or a Temp is set.
function _blindPicks() { return botBlindConviction || botBlendTemp != null; }

// The candidates in the bot's order of preference, and under a Temp between 0
// and 10 the blend to draw from, as weights relative to its top move:
// { order, blend }, blend null otherwise. Synchronous: it scores moves against
// the live board globals, which a premove points at its hypothetical position
// (_botWithPosition) for the length of the call.
function blindConvictionPlan(rawProbs) {
  const luckVal = (window._bcpAttractorValues || {}).luck || 0;
  const cands = Object.keys(_distributionBand(_minProbFloor(rawProbs), luckVal));
  const byPop = (a, b) => (rawProbs[b] || 0) - (rawProbs[a] || 0);
  if (!cands.length) return { order: [], blend: null };
  if (_blendTempZero()) return { order: cands.sort(byPop), blend: null };
  const flat = {};
  for (const m of cands) flat[m] = 1 / cands.length;
  if (botBlendTemp == null || botBlendTemp >= BLEND_TEMP_MAX) {
    const w = applyMoveAttractors(flat, botBlendTemp == null ? { rawWeights: true }
      : { rawWeights: true, budgetCp: BLEND_PERSONALITY_CP });
    return { order: cands.sort((a, b) => ((w[b] || 0) - (w[a] || 0)) || byPop(a, b)), blend: null };
  }
  const w = applyMoveAttractors(flat, { rawWeights: true, budgetCp: BLEND_PERSONALITY_CP });
  const k = BLEND_PULL * botBlendTemp;
  const ln = x => x > 0 ? Math.log(x) : -Infinity;
  const score = {};
  for (const m of cands) score[m] = ln(rawProbs[m]) + k * ln(w[m]);
  // -Infinity on both sides is NaN, which falls through to popularity.
  const order = cands.sort((a, b) => (score[b] - score[a]) || byPop(a, b));
  // Relative to the top move, so the exponent cannot overflow; a move with no
  // popularity at all weighs 0. With no finite score there is nothing to draw.
  const hi = score[order[0]];
  if (!Number.isFinite(hi)) return { order, blend: null };
  const blend = {};
  for (const m of order) blend[m] = Math.exp(score[m] - hi);
  return { order, blend };
}
function blindConvictionOrder(rawProbs) { return blindConvictionPlan(rawProbs).order; }

// One move drawn from relative weights, or null when none weighs anything.
function _blendDraw(weights) {
  let s = 0;
  for (const m in weights) if (weights[m] > 0) s += weights[m];
  if (!(s > 0)) return null;
  let r = Math.random() * s, last = null;
  for (const m in weights) {
    if (!(weights[m] > 0)) continue;
    last = m;
    r -= weights[m];
    if (r < 0) return m;
  }
  return last;
}

// The pick: a move in that order within the Budget of the most popular move,
// the first by default, the second, third or fourth as often as the Choice mix
// says. One probe scores every candidate, so the favourites within budget are
// found even when the personality's top choices are all unsound, as a crude
// heuristic's often are. The choice is rolled before the probe, so a favourite
// that is the popular move itself still costs no engine time, and a choice
// past the moves within budget rolls again among those there are: each is
// played at its share of theirs. `evals` skips the probe when the caller has already
// scored the moves (Flounder's probe covers every legal one). `strict`, as on
// the other guards: a premove that cannot be checked is not played. A move the
// bot must play falls back to the popular move, never to an unchecked favourite.
//
// `blend` (a Temp between 0 and 10; blindConvictionPlan): only Temp/10 of the
// moves are picked so. The rest are drawn from the blend, and a draw past the
// Budget is drawn again from the moves within it. The draw also comes before
// the probe, so drawing the popular move costs no engine time either.
async function blindConvictionPick(fen, rawProbs, order, strict, evals, blend) {
  _cpBudgetVerifiedThisMove = false;
  let top = null, topP = -1;
  for (const m in rawProbs) { if (rawProbs[m] > topP) { topP = rawProbs[m]; top = m; } }
  if (!order || !order.length) return top;
  // Stalemate-seeking throws material on purpose, as under ordinary Conviction.
  if (_staleSeekThisMove) return order[0];
  const drawing = !!blend && Math.random() * BLEND_TEMP_MAX >= botBlendTemp;
  // Scores already in hand that show a quicker mate than the popular move's:
  // neither shortcut below may play past it.
  const mateHere = evals ? _quickestMate(evals) : null;
  const missesMate = m => mateHere != null && evals[m] !== mateHere;
  let want = 0, drawn = null;
  if (drawing) {
    drawn = _blendDraw(blend);
    if (drawn == null || (drawn === top && !missesMate(top))) return top;
  } else {
    want = _blendTempZero() ? 0 : _blindChoiceRoll(BLIND_CHOICES);
    if (want === 0 && order[0] === top && !missesMate(top)) return order[0];
  }
  const failed = () => (strict ? null : top);
  try {
    const budget = window._bcpCpBudget != null ? Math.max(0, +window._bcpCpBudget || 0) : 100;
    if (!evals || evals[top] == null) {
      if (!sfReady) { try { await sfInit(); } catch (e) { return failed(); } }
      // The popular move, a drawn move, then the favourites in order, up to the
      // moves this device checks a turn (sfCapCandidates).
      const extra = drawing && drawn !== top ? [drawn] : [];
      const list = _botCapChecks([top, ...extra, ...order.filter(m => m !== top && m !== drawn)]);
      evals = await sfEvalMoves(fen, list, 10, _botCheckOpts(strict, list.length));
    }
    if (!evals || evals[top] == null) return failed();
    _lastEvalProbe = { fen: fen, evals: evals };
    const ok = _withinBudget(evals, top, budget);
    // Where the choice goes when nothing the personality offers will do: the
    // popular move, unless that would pass up a mate.
    const mate = _quickestMate(evals);
    const fallback = mate == null || evals[top] === mate
      ? top : Object.keys(evals).find(m => evals[m] === mate);
    if (drawing) {
      if (!ok(drawn)) {
        const kept = {};
        for (const m in blend) if (ok(m)) kept[m] = blend[m];
        drawn = _blendDraw(kept);
        if (drawn == null) return fallback;
      }
      console.log('[Temp]', botBlendTemp, 'drew', drawn, 'within the', budget, 'cp budget vs most-popular', top);
      _cpBudgetVerifiedThisMove = true;
      return drawn;
    }
    const within = [];
    for (const m of order) {
      if (!ok(m)) continue;
      within.push(m);
      if (within.length === BLIND_CHOICES) break;
    }
    if (!within.length) return fallback;
    if (want >= within.length) want = _blindChoiceRoll(within.length);
    const m = within[want];
    if (m !== order[0]) {
      console.log('[Blind] choice', want + 1, 'of', within.length, 'within the', budget,
        'cp budget vs most-popular', top, '(favourite', order[0] + ') — playing', m);
    }
    _cpBudgetVerifiedThisMove = true;
    return m;
  } catch (e) {
    return failed();
  }
}

function blindConvictionMove(fen, rawProbs, strict, evals) {
  const plan = blindConvictionPlan(rawProbs);
  return blindConvictionPick(fen, rawProbs, plan.order, strict, evals, plan.blend);
}

// ── Optimize: Stockfish's choice among the moves people play ─────────────────
// The most popular moves that together make up botOptimizePct % of what people
// play (the move that crosses the line included), inside the Move Distribution
// Range, are scored by Stockfish and the best one is played. It
// takes the place of the personality, Conviction and temperature, and needs no
// guard: nothing on the list is better than what it picks. 0 is off. Opening
// book moves are left to the book. StoatBot's `optimize`, in the builder.
var botOptimizePct = 0;
// A bot saved before the Dec 31 slider holds "moves rated N% or more" (1–20);
// it reads as the share that covers about the same moves.
function botOptimizeFrom(v){
  v = Math.max(0, Math.min(100, +v || 0));
  if(v === 0 || v >= 50) return v;
  return v >= 10 ? 75 : v >= 4 ? 90 : v >= 2 ? 95 : 99;
}
// `ranked` is most popular first; the shortest run of it that reaches pct %.
function botTopShare(rawProbs, pct) {
  const all = Object.keys(rawProbs).sort((a, b) => rawProbs[b] - rawProbs[a]);
  const need = all.reduce((t, m) => t + rawProbs[m], 0) * pct / 100;
  let sum = 0, n = 0;
  while (n < all.length && sum < need - 1e-9) sum += rawProbs[all[n++]];
  return new Set(all.slice(0, n));
}
// null when Stockfish could not check: a live move then takes the usual
// pipeline, and a premove (`strict`) is not made.
async function botOptimizeMove(fen, rawProbs, strict) {
  const luck = (window._bcpAttractorValues || {}).luck || 0;
  const band = _distributionBand(_minProbFloor(rawProbs), luck);
  const ranked = Object.keys(band).sort((a, b) => rawProbs[b] - rawProbs[a]);
  if (!ranked.length) return null;
  const top = botTopShare(rawProbs, botOptimizeFrom(botOptimizePct));
  const likely = ranked.filter(m => top.has(m));
  if (likely.length < 2) return ranked[0];
  const list = _botCapChecks(likely);
  if (list.length < 2) return ranked[0];
  if (!sfReady) { try { await sfInit(); } catch (e) { return null; } }
  const evals = await sfEvalMoves(fen, list, 10, _botCheckOpts(strict, list.length));
  if (!evals) return null;
  // A tie goes to the more popular move: the list is in that order.
  let best = null;
  for (const m of list) if (evals[m] != null && (best == null || evals[m] > evals[best])) best = m;
  return best;
}

// The pick from one move's distribution, and the guards that hold it — the
// same on every Maia and opening-book path. Blind Conviction is its own guard:
// its pick is checked against the Budget, and may beat the popular move.
async function botPickFromProbs(fen, rawProbs, temperature) {
  const uci = await _botPickFromProbsOnce(fen, rawProbs, temperature);
  // Maia cannot see repetitions; the bot steps out of one it would not accept.
  return botSteerClearOfRepetition(uci, rawProbs,
    others => _botPickFromProbsOnce(fen, others, temperature));
}
async function _botPickFromProbsOnce(fen, rawProbs, temperature) {
  if (botOptimizePct > 0 && lastBotMoveSource !== 'LC Explorer') {
    const best = await botOptimizeMove(fen, rawProbs);
    if (best) {
      _attrReweightApplied = false;
      _cpBudgetVerifiedThisMove = false;
      return best;
    }
  }
  // Confounder / Sharp read Maia after each candidate first (botMaiaChildProbe).
  if (botUsesMaiaChild()) {
    const luck = (window._bcpAttractorValues || {}).luck || 0;
    await botMaiaChildProbe(fen, _maiaChildOrder(_distributionBand(_minProbFloor(rawProbs), luck)));
  }
  if (_blindPicks()) return blindConvictionMove(fen, rawProbs);
  const shaped = applyMoveAttractors(rawProbs);
  let uci = pickFromProbs(shaped, temperature);
  uci = await applyCpBudgetAcceptance(fen, uci, rawProbs, shaped);
  uci = await applyDegradationEvalGuard(fen, uci, rawProbs);
  return applyHardFloorBackstop(fen, uci, rawProbs);
}

// ── Position entropy (complexity) ────────────────────────────────────────────
function positionEntropy(moveProbs) {
  let e = 0;
  for (const p of Object.values(moveProbs)) {
    if (p > 0) e -= p * Math.log2(p);
  }
  return e;
}

// ── SF level picker — applies temperature weighting around target level ────────
// Vary the Stockfish skill level around the target using the panel's ±1/±2 sliders.
// botSfVar1 = % of calls at ±1 level (split evenly +1/-1), range 0–50.
// botSfVar2 = % of calls at ±2 level (split evenly +2/-2), range 0–20.
// The remaining (100 - var1 - var2)% use the exact target level.
// Falls back to the legacy botSfTempLevel tiers when both sliders are 0.
function sfPickLevel(targetLevel) {
  const var1 = Math.max(0, Math.min(50, botSfVar1)) / 100;
  const var2 = Math.max(0, Math.min(20, botSfVar2)) / 100;

  if (var1 > 0 || var2 > 0) {
    // Slider-driven path: symmetric distribution around target level
    // p(-2)=var2/2, p(-1)=var1/2, p(0)=1-var1-var2, p(+1)=var1/2, p(+2)=var2/2
    const h1 = var1 / 2, h2 = var2 / 2;
    const r  = Math.random();
    const off = r < h2            ? -2
              : r < h2 + h1       ? -1
              : r < 1 - h1 - h2   ?  0
              : r < 1 - h2        ?  1
              :                      2;
    return Math.max(SF_LEVEL_MIN, Math.min(SF_LEVEL_MAX, targetLevel + off));
  }

  // Legacy path: use botSfTempLevel tiers (set by old save/load configs)
  if (botSfTempLevel === 0) return targetLevel;
  const tables = [
    null,
    [0.80, 0.90, 1.00,  0,    0  ],  // Focused
    [0.50, 0.70, 0.90, 0.95,  1.0],  // Neutral
    [0.35, 0.57, 0.79, 0.90,  1.0],  // Varied
    [0.20, 0.40, 0.65, 0.83,  1.0],  // Wild
  ];
  const t   = tables[Math.min(4, Math.max(1, botSfTempLevel))];
  const r   = Math.random();
  const off = r < t[0] ?  0
            : r < t[1] ?  1
            : r < t[2] ? -1
            : r < t[3] ?  2
            :            -2;
  return Math.max(SF_LEVEL_MIN, Math.min(SF_LEVEL_MAX, targetLevel + off));
}

// ── Flounder under time pressure, in ELO rather than skill levels ────────────
// sfEffectiveLevel expressed the same idea as level arithmetic: start at the
// slider, floor at maxDrop/50 levels below it, interpolate on curve A. Every
// term of that was a proxy. Curve A is already drawn in ELO, the bot's strength
// is already an ELO, and the drop the user dialled in is already an ELO — so
// the whole thing is one subtraction once nothing has to pretend to be a level.
//
// The relative-drop form (pressureSlotEloByThink) is used rather than the
// curve's absolute value because the curve is anchored to the panel's Elometer,
// which a Flounder bot does not necessarily share. Relaxed think means no drop,
// so a bot with time to spare plays exactly its labelled rating.
// The Variety control, in the units the bot now runs on.
//
// It used to nudge the Stockfish SKILL LEVEL by +/-1 or +/-2, through
// sfPickLevel — a function nothing on the Flounder path calls any more. So the
// slider was still on screen, still saved into configs, and doing nothing at
// all. It moves the RATING instead: one step is 100 Elo, which is about half a
// rung of the measured ladder.
//
// The distribution is symmetric (p(-1) = p(+1)), so this widens the spread of
// an opponent's play without moving its average strength — which is what the
// control claims to do. At the very ends of the dial the clamp makes it
// slightly one-sided; there is no calibration outside 600-2400 to spend.
const FLOUNDER_VARIETY_STEP = 100;

function flounderVarietyOffset() {
  const var1 = Math.max(0, Math.min(50, botSfVar1)) / 100;
  const var2 = Math.max(0, Math.min(20, botSfVar2)) / 100;
  if (var1 <= 0 && var2 <= 0) return 0;
  const h1 = var1 / 2, h2 = var2 / 2;
  const r = Math.random();
  const step = r < h2          ? -2
             : r < h2 + h1     ? -1
             : r < 1 - h1 - h2 ?  0
             : r < 1 - h2      ?  1
             :                    2;
  return step * FLOUNDER_VARIETY_STEP;
}

// `baseElo` is the rating this move starts from. Left out, it is the Flounder
// dial, with the dial's own Variety jitter. A caller standing in for another
// rating passes it explicitly — a Flounder slot in a blend, or a Maia rating
// being played by Flounder because the model is not downloaded — and gets no
// Variety, which is a control on the Flounder card and nowhere else.
function flounderEffectiveElo(clockMs, thinkSec, baseElo) {
  const ownDial = (baseElo == null);
  const base = ownDial
    ? Math.max(FLOUNDER_ELO_MIN, Math.min(FLOUNDER_ELO_MAX,
        flounderSliderElo() + flounderVarietyOffset()))
    : Math.max(600, Math.min(2600, Math.round(+baseElo) || 1500));
  if (clockMs === null || !_timePressureApplies()) return base;

  // Floor: the visible curve's own maximum drop, never below the bottom of the
  // measured ladder — there is no calibration under 750 to degrade into.
  const maxDrop = botTimePressureMaxDrop != null ? botTimePressureMaxDrop : 300;
  const floorElo = Math.max(FLOUNDER_ELO_MIN, base - maxDrop);

  // Weaponizer: the opponent is short of time, so play at the floor and make
  // them spend it. Inert in untimed games, where botOppClockMs is null.
  //
  // Only while the ELO curve is on. On Maia the Weaponizer's rating drop has
  // only ever come THROUGH that curve — its minimum move time reads curve A
  // near its floor — so with the curve switched off a Maia Weaponizer changed
  // pace and nothing else, while this jumped straight to the floor anyway. One
  // switch now means one thing on both engines.
  const curveA = (typeof botPressureCurveA !== 'undefined') && botPressureCurveA;
  if (curveA && botWeaponizerEnabled && botOppClockMs !== null &&
      botOppClockMs <= botWeaponizerTriggerMs) {
    return floorElo;
  }

  const dropped = pressureSlotEloByThink(base, thinkSec);
  return Math.max(floorElo, Math.min(base, dropped));
}

// Complexity is read off a MultiPV probe's per-depth output, so it only exists
// where such a probe has run. Flounder's own probe already supplies it. The Maia
// paths have to ask, and they ask over the moves the personality could actually
// choose between rather than every legal move, which is what keeps it to a
// single affordable probe instead of one per candidate.
//
// Silent no-op when the control is at zero, so nobody pays for a measurement
// their bot does not read.
async function _ensureMoveComplexity(fen, probs) {
  if (typeof sfMoveComplexity === 'undefined' || sfMoveComplexity) return;
  const v = (window._bcpAttractorValues || {})['complexity'] || 0;
  if (!v || !probs) return;
  const top = _botCapChecks(Object.entries(probs)
    .sort((a, b) => b[1] - a[1]).slice(0, 10).map(e => e[0]));
  if (top.length < 2) return;
  if (!sfReady) { try { await sfInit(); } catch (e) { return; } }
  try { await sfEvalMoves(fen, top, REGAN_PROBE_DEPTH); } catch (e) {}
}

// ── One Flounder move, on the same terms wherever Flounder plays ──────────────
// The Flounder engine, Flounder behind the opening book once the book runs
// dry, a Flounder slot in a blend, and every "Maia isn't downloaded" fallback
// all play their moves through here, so all of them answer to the same
// controls: the Move Timing mode (the move is not played before its think
// time), the ELO degradation curve and the Weaponizer's floor, curve B and the
// complexity adjustment through the Weibull shape, stalemate-seeking, move
// blink — and Variety, when the rating is the Flounder dial's own.
//
// `baseElo` is omitted for the dial's own rating; see flounderEffectiveElo.
// `startMs` is when this turn began, so time already spent (a failed book
// lookup, the probe itself) counts toward the think time instead of adding to
// it.
//
// This used to be two things. The Flounder branch of botMakeMove did all of the
// above; every other path called flounderMoveOrSearch, which played the move
// the moment the probe returned and took the rating it was handed as final. So
// a "Flounder + book" bot, from the first move out of book to the end of the
// game, ignored its Move Timing settings, both Variety sliders, the ELO
// degradation curve and the Weaponizer's rating drop — all of them on screen,
// all of them saved into the bot.
//
// sfGetMove survives only for the case Flounder itself cannot serve — the
// MultiPV probe failing because the engine is busy — where any legal move beats
// stalling. A skill level is not a rating (levels -3 through 2 all measured as
// the same bot), so it is never the primary path.
async function botFlounderTurn(fen, clockMs, startMs, baseElo) {
  await sfInit();
  // Rough think estimate BEFORE the probe, so the degradation curve reads the
  // pace this move is actually being played at rather than a clock average —
  // the same plumbing every Maia path uses.
  const roughThinkSec = botThinkTime(null, clockMs, { rough: true }) / 1000;
  const elo = flounderEffectiveElo(clockMs, roughThinkSec, baseElo);

  // The complexity probe, on the same terms as the Maia paths: only when
  // something reads it (Front-runner/Swindler, stalemate-seeking, a custom
  // control gated on winning/losing). Entropy-scaled timing does not need it.
  if (_needsComplexity()) {
    const cr = await sfGetComplexity(fen);
    sfCplxScore = cr ? cr.cplx : null;
    sfCplxEval  = cr ? cr.eval  : null;
  } else {
    sfCplxScore = sfCplxEval = null;
  }

  // Base temperature, then curve B's time-pressure escalation, then the
  // complexity adjustment — the identical chain every Maia path builds.
  // Flounder turns the result into the Weibull shape c rather than an exponent
  // on a probability, but it is the same control reading the same curves.
  const temp = complexityAdjustedTemp(
    timePressureTempByThink(botMaiaBaseTemp(), roughThinkSec));
  // The probe gets the turn's think time as its deadline, so on a slow device
  // the engine's thinking fits inside the time the bot meant to spend anyway.
  const pick = await flounderChooseMove(fen, elo, undefined, temp,
    { staleSeek: true, budgetMs: roughThinkSec * 1000 });
  // Set only when the probe ran out of time and the move came from the
  // deepest depth it finished — below the depth the ladder was measured at.
  const probeDepth = (typeof sfLastProbeDepth !== 'undefined') ? sfLastProbeDepth : null;

  let uci, delay;
  if (pick && pick.uci) {
    uci = pick.uci;
    // Blind Conviction: Flounder's own selection distribution stands in for
    // Maia's (its most likely move is the best one), and its probe has already
    // scored every legal move, so the Budget check costs nothing more.
    if (_blindPicks() && pick.evals) {
      const probs = {};
      for (const m in pick.evals) probs[m] = (pick.dist && pick.dist[m]) || 0;
      uci = (await blindConvictionMove(fen, probs, false, pick.evals)) || uci;
    }
    lastBotMoveSource = 'Flounder';
    lastBotMoveDetail = _flounderMoveDetail(elo, baseElo, probeDepth, pick, uci, flounderProbeDepth(fen));
    // The CP-budget, degradation and hard-floor guards are deliberately NOT
    // applied. All three exist because Maia's probabilities are popularity
    // rather than quality, so a sampled move has to be checked against an
    // evaluation. Here the move was chosen BY evaluation, and clamping the tail
    // afterwards would remove exactly the occasional real mistake that the
    // rating is supposed to produce. (The panel greys the Hard Floor out for a
    // bot that only ever plays Flounder, and says why.)
    //
    // The think time is read off Flounder's own selection distribution — how
    // likely this bot is to play each move here — which is what Maia's
    // probabilities are to the Maia paths. That is what lets move blink work on
    // this engine: a forced reply is one the bot is all but certain of. Under
    // Entropy scaled the chosen move's own surprise is read off it too.
    delay = botThinkTime(pick.dist || null, clockMs);
    delay = botEntropyMoveThinkMs(delay, pick.dist || null, uci, clockMs);
  } else {
    const lvl = Math.max(SF_LEVEL_MIN, Math.min(SF_LEVEL_MAX,
      Math.round(1 + (elo - 650) * 19 / 1950)));
    uci = await sfGetMove(fen, lvl);
    lastBotMoveSource = 'SF';
    lastBotMoveDetail = 'Stockfish level ' + lvl + ' (Flounder\'s check of the moves did not run)';
    delay = botThinkTime(null, clockMs);
  }
  const wait = Math.max(0, delay - (Date.now() - startMs));
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  return uci;
}

// "Flounder 1790 (set 1825), depth 5 of 8, cut short, far ahead" — the rating
// it played at (the degradation curve can lower it from the set one), how deep
// its check of every move got, and anything that steered the pick.
// `wantDepth`: the depth the probe was asked for (deeper in a small ending,
// flounderProbeDepth).
function _flounderMoveDetail(elo, baseElo, probeDepth, pick, uci, wantDepth) {
  const e = Math.round(elo), b = Math.round(baseElo);
  const want = wantDepth || REGAN_PROBE_DEPTH;
  let s = 'Flounder ' + e + (Number.isFinite(b) && b !== e ? ' (set ' + b + ')' : '');
  s += probeDepth != null
    ? ', depth ' + probeDepth + ' of ' + want + ', cut short'
    : ', depth ' + want;
  if (pick && pick.decided) s += ', far ahead';
  if (pick && pick.desperate) s += ', stalemate-seeking';
  else if (pick && pick.styled) s += ', personality';
  if (pick && uci && uci !== pick.uci) s += ', Blind Conviction';
  return s;
}

// ── Effective Stockfish level (degrades under time pressure) ─────────────────
// Floor = time-pressure floor (botTimePressureMaxDrop / sfPressureLevel).
// (The old blunderLimitCp-derived quality floor is gone — the blunder-limit
// control was removed in favour of the engine-verified CP budget.)
// Time degradation sources (highest priority first):
//   1. Weaponizer active (opponent low on clock) → use floor immediately
//   2. cvA pressure curve → spline interpolation in log-time space
//   3. Linear fallback    → original 0–30 s linear ramp
function sfEffectiveLevel(clockMs) {
  const startLevel = sfSliderLevel();

  // ── Time-pressure floor (from the curve-implied max drop, or DOM slider) ──
  // The panel derives timePressureMaxDrop from Curve A itself (base ELO −
  // curve minimum), so the SF floor always mirrors the visible curve.
  let floorLevel;
  if (botTimePressureMaxDrop !== null) {
    floorLevel = Math.max(SF_LEVEL_MIN, startLevel - Math.round(botTimePressureMaxDrop / 50));
  } else {
    floorLevel = parseInt(document.getElementById('sfPressureLevel').value) || 4;
  }

  if (clockMs === null) return startLevel;

  // ── Weaponizer: opponent low on clock → play at floor for flagging pressure ─
  // botOppClockMs is null in untimed games, which keeps this inert there.
  if (botWeaponizerEnabled && botOppClockMs !== null &&
      botOppClockMs <= botWeaponizerTriggerMs) {
    return floorLevel;
  }

  // ── cvA curve: spline-based ELO degradation ───────────────────────────────
  if (botPressureCurveA && botPressureCurveA.length >= 2) {
    const thinkSec = (clockMs / 1000) / botRemainingMovesEstimate();
    const curveElo = evalPressureCurve(botPressureCurveA, thinkSec);
    if (curveElo !== null) {
      const baseElo  = maia3SelectedRating || 1500;
      const maxDrop  = botTimePressureMaxDrop != null ? botTimePressureMaxDrop : 300;
      const floorElo = Math.max(0, baseElo - maxDrop);
      const t = (baseElo - floorElo) > 0
        ? Math.max(0, Math.min(1, (curveElo - floorElo) / (baseElo - floorElo)))
        : 1;
      return Math.max(floorLevel, Math.min(startLevel,
        Math.round(floorLevel + (startLevel - floorLevel) * t)));
    }
  }

  // ── Linear fallback: full strength above 30 s, ramps to floor at 0 s ──────
  if (clockMs > 30000) return startLevel;
  const fraction = clockMs / 30000;
  return Math.round(floorLevel + (startLevel - floorLevel) * fraction);
}

// ── Get current clock remaining for bot's color (returns ms) ─────────────────
function botClockMs() {
  try {
    if (typeof clockTimeW === 'undefined' || clockControl === 'untimed') return null;
    const botColor = botPlayerColor === 'white' ? 'black' : 'white';
    const secs = botColor === 'white' ? clockTimeW : clockTimeB;
    return secs * 1000; // clockTimeW/B are in seconds, convert to ms
  } catch(e) { return null; }
}

// ── Phase 1: Clock fraction & move recording helpers ─────────────────────────

// Returns a 0–1 value: 1.0 = full time remaining, 0.0 = flagging.
// Used by every degradation formula (sigmoid input).
function botFracRemaining() {
  if (!botStartClockMs || botStartClockMs <= 0) return 1;
  const current = botClockMs();
  if (current === null) return 1;
  return Math.max(0, Math.min(1, current / botStartClockMs));
}

// Snapshot opponent clock. Called after each move so diffModifier has fresh data.
// Opponent is whichever color the bot is NOT playing.
function botSnapOppClock() {
  try {
    if (typeof clockTimeW === 'undefined' || clockControl === 'untimed') { botOppClockMs = null; return; }
    const playerIsWhite = botPlayerColor === 'white';
    // Player's clock (not bot's)
    const secs = playerIsWhite ? clockTimeW : clockTimeB;
    botOppClockMs = secs * 1000;
  } catch(e) { botOppClockMs = null; }
}

// ── The network behind the bot's Maia engine ──────────────────────────────
// botMaiaNet is 'maia3', or 'stoat' for a Stoat bot (stoatGetMoveProbs,
// 40-engines.js). Read through these so this file still runs on its own (the
// unit tests load it without the app shell or the engines).
function botNet() { return typeof botMaiaNet !== 'undefined' ? botMaiaNet : 'maia3'; }
// Which network, with which inputs, answered the last Maia call: the move log.
function botNetLabel() { return typeof maiaLastNetLabel !== 'undefined' ? maiaLastNetLabel : 'Maia3'; }
// Can the bot's Maia engine answer? Its own network, or Maia 3 standing in for
// a Stoat that is not downloaded yet (the move log then says Maia3).
function botMaiaNetReady() {
  if (typeof _maiaReady !== 'undefined' && _maiaReady) return true;
  return botNet() === 'stoat' && typeof _stoat !== 'undefined' && !!_stoat.ready;
}

// Record one move into botMoveHistory (UCI) and botSanHistory (SAN).
// sanMove is optional — pass null if unknown.
function botRecordMove(uciMove, sanMove) {
  if (uciMove && typeof uciMove === 'string' && uciMove.length >= 4) {
    botMoveHistory.push(uciMove);
    // Derive SAN from the board *before* move was applied — already done if sanMove passed.
    // If not passed, try to reconstruct from the move and pre-move board state.
    botSanHistory.push(sanMove || uciMove); // fallback to UCI if SAN unknown
  }
}

// ── Think time: returns target delay in ms ────────────────────────────────────
// Modes (botTimeBehavior):
//   'instant'    — 0 ms
//   'fixed'      — botFixedDelayMs
//   'mirror'     — median of the human's last 6 move times, at most the game's
//                  time ÷ 60 (botMirrorCapMs), × (1 + botMirrorOffsetPct/100)
//   'complexity' — the builder's Entropy scaled: a person's typical think from
//                  the clock and game stage (or botCplxBase) and Maia's entropy,
//                  the measured spread, the Slower–Faster slider, then the
//                  chosen move's surprise once it is picked (BOT_ENTROPY_FIT,
//                  botWaitOutThink); book moves on the clock plan are quick
//   'pace'       — original botPace slider entropy calculation
// Human behaviour flags applied to complexity/pace/mirror paths:
//   botBehavBlink       — near-instant for forced moves (entropy < 0.5, Maia3 only)
//   botBehavReconsider  — 15% chance of 1.5-2.5× pause (hesitation); not under
//                         Entropy scaled, whose measured spread already has them
//   botBehavClockMirror — 0.3× while the opponent is in time trouble (botOppInTimeTrouble)
//   botCanFlag          — if false, always keep ≥3 s on clock
// Hustle attractor (window._bcpAttractorValues.hustle, −5..+5) scales think time.
// ── Opening familiarity decay ─────────────────────────────────────────────────
// Models the real pattern where players spend less time in familiar opening
// territory and slow down as positions become unfamiliar or recall gets harder.
//
// Returns a familiarity score 0–1 (1 = "know this by heart", 0 = fully on own).
// Applied in botThinkTime() as a think-time multiplier: at peak familiarity the
// bot plays at ~15% of its normal pace; at zero familiarity it's unchanged.
//
// Two sigmoid parameters scale with ELO:
//   threshold — ply depth at which familiarity starts dropping
//               (600→8 plies / ~4 moves, 2600→44 plies / ~22 moves)
//   slope k   — steepness of drop (600→sharp cliff, 2600→gentle slope)
//
// A per-game threshold jitter (sampled once at game start, stored in
// _bookFamiliarityJitter) reflects that lower-rated players have uneven
// book knowledge — they may know one line deeply but nothing else.
let _bookFamiliarityJitter   = 0;    // reset at each new bot game
let _explorerConfidence     = null; // 0-1 when known; null = no data yet this game
let _explorerSurpriseBoost  = 0;    // 0-1; set by botNoteBookReply, spent by botSurpriseMult()

// Compute a 0-1 confidence score from an explorer response.
// Uses log10 of total game count: 100 games→0.33, 1K→0.50, 10K→0.67, 1M→1.00.
// A high-confidence position (deeply charted theory) extends the familiarity
// threshold; a low-confidence or off-book position compresses it.
function explorerConfidenceFromData(data) {
  if (!data || !data.moves || !data.moves.length) return 0;
  const totalGames = data.moves.reduce((s, m) => s + m.white + m.draws + m.black, 0);
  if (totalGames < 10) return 0;
  return Math.min(1, Math.log10(totalGames) / 6);
}

function botEffectiveElo() {
  // Unified ELO across engine tabs. Every tab now names a rating outright:
  // Maia/LC modes through maia3SelectedRating, Flounder through its own dial.
  //
  // This used to read the 1-20 level slider and convert. Once the dial itself
  // became a rating that conversion round-tripped ELO -> level -> ELO and lost
  // the difference: a dial set to 1000 played at 958, because 1000 lands
  // between two integer levels. Read the rating the user actually set.
  if (typeof botTab !== 'undefined' && botTab === 'sf') {
    return flounderSliderElo();
  }
  return (typeof maia3SelectedRating !== 'undefined' && maia3SelectedRating)
    ? maia3SelectedRating : 1500;
}

function openingFamiliarity(plies) {
  const elo = Math.max(600, Math.min(2600, botEffectiveElo()));
  const t   = (elo - 600) / 2000; // 0 at 600, 1 at 2600

  // Threshold: 600→8 plies, 2600→44 plies (linear)
  const baseThreshold = 8 + t * 36;

  // Explorer confidence shifts the threshold: high-confidence deeply-charted
  // theory extends it (+6 plies at conf=1.0); off-book compresses it (-2 plies
  // at conf=0); null (no data yet) leaves it unchanged.
  const confExtension = _explorerConfidence !== null ? _explorerConfidence * 8 - 2 : 0;

  const threshold = baseThreshold + _bookFamiliarityJitter + confExtension;

  // Slope: 600→0.85 (sharp), 2600→0.22 (gentle) (linear)
  const k = 0.85 - t * 0.63;

  return 1 / (1 + Math.exp(k * (plies - threshold)));
}

// The clock ceilings, in one place so every timing mode obeys the same rules.
// Fixed and Mirror used to carry their own copy of the flat 30 s / 8 % rule,
// which meant a change to the pressure model silently applied to some modes
// and not others.
//
// `planSec` is the clock-based plan's average (botClockPlanSec) when that is
// what set this move's time (Entropy scaled from the clock). The plan already
// IS a per-move budget, so the Fischer-40 budget cap would only fight it — for a
// 40-move plan the two are the same number, and every hard move would be
// clipped back to the average. Nor is there a plan ceiling any more: the old
// one was average × the Max multiplier, and the measured spread that replaced
// the multipliers already stops at what people showed (its 99th percentile).
// The flag ceiling and the can't-flag rule hold in every mode.
function botApplyClockCaps(thinkMs, clockMs, planSec) {
  if (planSec == null) {
    const budgetSec = botTimeBudgetSec(clockMs);
    if (budgetSec !== null) thinkMs = Math.min(thinkMs, budgetSec * 1000);
  }
  if (clockMs !== null && clockMs !== undefined) {
    thinkMs = Math.min(thinkMs, botFlagCeilingMs(clockMs));
    if (!botCanFlag) thinkMs = Math.min(thinkMs, Math.max(200, clockMs - 3000));
  }
  return thinkMs;
}

// ── The flag ceiling: a player trying not to flag ────────────────────────────
// No one move spends more than a tenth of the clock plus the increment, give or
// take a fifth so the bot's pace on a short clock is not mechanical — and never
// more than half of what is left, because the increment only arrives after the
// move: on a 3 s clock with +3 the tenth-plus-increment is 3.3 s, which would
// flag. With an increment the clock drains to about twice the increment and
// the bot lives on it there; without one, each move takes a tenth of what is
// left.
//
// This replaced an emergency rule that only began below 30 s (or 15 % of the
// starting clock) and ignored the increment: a tenth of the clock, there.
// Without an increment the two agree; now it holds from the first move, where
// the plan's own ceiling is nearly always the lower.
const BOT_FLAG_CLOCK_SHARE = 10;     // the clock ÷ this, plus the increment
function botFlagCeilingMs(clockMs) {
  const inc = (typeof clockInc === 'number') ? clockInc : 0;
  const ceil = (clockMs / BOT_FLAG_CLOCK_SHARE + inc * 1000) * (0.8 + Math.random() * 0.4);
  return Math.min(ceil, clockMs / 2);
}

// Upper bound on simulated think time, scaled to the time control: 6 s for
// blitz-and-faster, growing to 45 s for long classical. A 6 s ceiling in a
// 90-minute game made every bot feel like a speed player.
function botThinkCapMs() {
  if (!botStartClockMs) return 6000; // untimed / unknown
  return Math.max(6000, Math.min(45000, botStartClockMs * 0.02));
}

// ── Mirror user's numbers ─────────────────────────────────────────────────────
// The most Mirror bases a move on: the game's whole time spread over a 60-move
// game — the starting clock, 60 increments and any mid-game bonus, ÷ 60. So
// 90 min → 90 s, 10+5 → 15 s, 3+2 → 5 s. null with no clock.
const BOT_MIRROR_GAME_MOVES = 60;
function botMirrorCapMs() {
  if (!(typeof botStartClockMs === 'number' && botStartClockMs > 0)) return null;
  const inc = (typeof clockInc === 'number') ? clockInc : 0;
  const tc = (typeof TIME_CONTROLS !== 'undefined' && typeof clockControl !== 'undefined')
    ? TIME_CONTROLS[clockControl] : null;
  const bonus = (tc && tc.bonusSecs && tc.bonusAtMove) ? tc.bonusSecs : 0;
  return (botStartClockMs / 1000 + BOT_MIRROR_GAME_MOVES * inc + bonus) * 1000 / BOT_MIRROR_GAME_MOVES;
}
// The middle value; with an even count, halfway between the middle two.
function botMedian(xs) {
  const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ── The clock-based plan (Entropy scaled, "From the clock") ─────────────────
// What a player budgeting a game of N moves can afford per move: the time left
// plus the increment still to come, over the moves still to play.
//
//   N         = 60 for a game of 10 minutes or more, else 40 (botPlanGameMoves)
//   movesLeft = N − moves already played
//   plan      = (clock + movesLeft × increment) ÷ movesLeft
//
// At the first move that is the game's time ÷ N: 5+3 → (300 + 40 × 3) ÷ 40 =
// 10.5 s; 15+10 → (900 + 60 × 10) ÷ 60 = 25 s. e.g. 15+2, 8 moves played in
// book, 24:00 left: 52 left, (1440 + 104) ÷ 52 ≈ 29.7 s. Recomputed every move,
// so a bot that spends quickly banks time for later and one that lingers
// hurries — the same arithmetic a human does.
//
// Past move N the plan keeps at least BOT_PLAN_MIN_MOVES_LEFT moves in hand, so
// a long game never bets the whole clock on one move. Returns null when the
// mode is not in use or there is no clock (the Base time slider applies then).
const BOT_PLAN_MIN_MOVES_LEFT = 10;
function botClockPlanSec(clockMs) {
  if (typeof botCplxBaseMode === 'undefined' || botCplxBaseMode !== 'clock') return null;
  if (clockMs === null || clockMs === undefined) return null;
  const perGame = botPlanGameMoves();
  // The bot's own moves so far; at its turn that is floor(plies / 2) whichever
  // colour it plays. Counts the whole game, including any moves a game started
  // from a position was given.
  const plies = (typeof gameMovesAlgebraic !== 'undefined') ? gameMovesAlgebraic.length : 0;
  const movesLeft = Math.max(BOT_PLAN_MIN_MOVES_LEFT, perGame - Math.floor(plies / 2));
  const inc = (typeof clockInc === 'number') ? clockInc : 0;
  return (clockMs / 1000 + movesLeft * inc) / movesLeft;
}

// How many moves the plan budgets for. A game of 10 minutes or more — the base
// time plus forty increments — is planned as 60 moves; anything shorter as 40.
// Every game was planned as 60 (40 was a choice in the builder), and with the
// opening played fast a blitz bot finished with most of its clock unspent: a
// 5+3 game ended with more on the bot's clock than it started with (Nov 2026).
// The size comes from the time control, not the clock as it stands, so a game
// rebuilt mid-way (a Lichess resync) is still the game it was. The builder
// quotes the same rule (_cplxMovesPerGame) — keep the two in step.
const BOT_PLAN_LONG_GAME_SEC = 600;
const BOT_PLAN_LONG_MOVES = 60, BOT_PLAN_SHORT_MOVES = 40;
function botPlanGameMoves() {
  const tc = (typeof TIME_CONTROLS !== 'undefined' && typeof clockControl !== 'undefined')
    ? TIME_CONTROLS[clockControl] : null;
  const base = (tc && tc.time > 0) ? tc.time
    : (typeof botStartClockMs === 'number' && botStartClockMs > 0) ? botStartClockMs / 1000 : 0;
  const inc = (typeof clockInc === 'number') ? clockInc : 0;
  return base + 40 * inc >= BOT_PLAN_LONG_GAME_SEC ? BOT_PLAN_LONG_MOVES : BOT_PLAN_SHORT_MOVES;
}

// ── How long a book move takes ────────────────────────────────────────────────
// On the clock-based plan it follows the time control. In bullet and blitz a
// player who knows the line plays it at once: 0.4–1.2 s. From about twenty
// minutes up (20, 30, 40, 60) a good player still spends 5–15 s on moves they
// know — that is when they decide which of the lines they know they want to go
// into. Rapid games between the two scale smoothly.
//
// Every other timing mode keeps the flat 0.4–1.2 s the book has always used:
// the default Fixed 2 s is meant to play like an ordinary bot until someone
// starts customising, and Mirror and Instantaneous set their own pace.
//
// A time control is sized the way the builder names it (tcCategory in the
// panel): base minutes + 0.5 × increment seconds. The panel quotes the same
// range from the same arithmetic (_panelBookRangeSec) — keep the two in step.
const BOOK_FAST_MS = [400, 1200];      // bullet and blitz
const BOOK_SLOW_MS = [5000, 15000];    // twenty minutes and up
const BOOK_FAST_UPTO_MIN = 8;          // ≤ this size: fast (the builder's blitz ceiling)
const BOOK_SLOW_FROM_MIN = 20;         // ≥ this size: slow
function botBookMoveRangeMs() {
  const clockPlan = typeof botTimeBehavior !== 'undefined' && botTimeBehavior === 'complexity' &&
                    typeof botCplxBaseMode !== 'undefined' && botCplxBaseMode === 'clock';
  const startMs = (typeof botStartClockMs === 'number') ? botStartClockMs : 0;
  if (!clockPlan || !(startMs > 0)) return BOOK_FAST_MS;
  const inc  = (typeof clockInc === 'number') ? clockInc : 0;
  const size = startMs / 60000 + 0.5 * inc;
  const f = Math.max(0, Math.min(1, (size - BOOK_FAST_UPTO_MIN) / (BOOK_SLOW_FROM_MIN - BOOK_FAST_UPTO_MIN)));
  return [BOOK_FAST_MS[0] + f * (BOOK_SLOW_MS[0] - BOOK_FAST_MS[0]),
          BOOK_FAST_MS[1] + f * (BOOK_SLOW_MS[1] - BOOK_FAST_MS[1])];
}
// One book move's delay, inside the clock caps so a slow book can never flag.
// `mult` is the novelty pause, when this move has one (botSurpriseMult).
function botBookMoveDelayMs(clockMs, mult = 1) {
  const [lo, hi] = botBookMoveRangeMs();
  const ms = (lo + Math.random() * (hi - lo)) * mult;
  return (clockMs != null) ? Math.max(200, botApplyClockCaps(ms, clockMs)) : ms;
}

// ── Novelty pause ─────────────────────────────────────────────────────────────
// The human just played a move the book rarely sees, so the bot takes longer over
// its reply: the "wait, I didn't expect that" a person shows even in familiar
// territory. Up to 2.5x this one move's think time, in or out of book.
//
// Collected like the busted-premove stall, and for the same reason: only by the
// call that sets the real delay. The rough estimate at the top of every Maia and
// Flounder turn used to spend it, so the move itself never paused.
//
// Not where the bot's pace is set by something else: Fixed, Instantaneous and
// Mirror, or Weaponizer pressing an opponent who is short of time.
function botSurpriseMult() {
  const boost = _explorerSurpriseBoost;
  _explorerSurpriseBoost = 0;
  if (botTimeBehavior === 'instant' || botTimeBehavior === 'fixed' || botTimeBehavior === 'mirror') return 1;
  if (botWeaponizerEnabled && botOppClockMs !== null && botOppClockMs <= botWeaponizerTriggerMs) return 1;
  return 1 + boost * 1.5;
}

// How rare was the human's reply? Games at the position now, over games with the
// bot's last book move, both from lookups the Main Line makes anyway. Asking the
// explorer about the position the human moved from would be exact, but it doubles
// the Main Line's requests: a fast game then runs into the proxy's rate limit, and
// a refused lookup ends the Main Line. Transpositions can only raise this number,
// so they can miss a pause but never cause a false one.
let _botLastBookMove = null;   // { games, db, ply }: set when the Main Line moves
function botNoteBookReply(data) {
  const last = _botLastBookMove;
  _botLastBookMove = null;
  // Only as an answer to a book move: nothing to measure the human's first move
  // against, or a reply to a repertoire move or a bot premove.
  if (!last || botMoveHistory.length !== last.ply + 1) return;
  // Not enough games in that database to answer from it (the Main Line ended, or
  // Masters dropped to Lichess): all that is known is fewer than Min games.
  const games = (data && data.db === last.db) ? explorerGameCount(data.moves) : bookMinGames();
  const freq = games / last.games;
  // <5%: full surprise; 5-15%: partial; ≥15%: expected (no boost)
  _explorerSurpriseBoost = freq < 0.05 ? 1.0 : freq < 0.15 ? (0.15 - freq) / 0.10 : 0;
}

// ── Entropy scaled (botTimeBehavior 'complexity') ────────────────────────────
// Think time fitted to people's own (the Nov 2026 think-time study): rated
// Lichess blitz at 3+0, 3+2, 5+0 and 5+3 (7,005 games, ratings 800–2399),
// rated Lichess rapid at 10+0, 10+5 and 15+10 (5,246 games, the same ratings)
// and league games, Lichess4545 45+45 and LoneWolf 30+30 (6,748 games), five
// moves a game from move 11, time-trouble and decided positions left out.
//
//   think = plan × stage(move) × e^(a·(H − H̄)) × e^(b·(S − S̄)) × spread × level × pace
//
//   plan    what each study was measured against: (clock + moves left ×
//           increment) ÷ moves left, moves left = max(10, N − moves played),
//           N = 40 for the blitz fit and 60 for the rapid and league fits
//   stage   the typical think ÷ plan through the game: people spend most of it
//           around moves 15–25 and less and less after move 30
//   H       Maia's entropy here in nats (positionEntropy is in bits): the more
//           moves that are plausible, the longer people think. The site's
//           Complexity score this mode used to read tracked think time a third
//           as well (rank correlation within a game 0.11 against entropy's 0.35)
//   S       the surprise of the move chosen, −ln p: people take longer over
//           moves they were less likely to play. Known once the move is picked,
//           so it is applied then (botEntropyMoveThinkMs)
//   spread  how much one person's thinks vary from move to move beyond all of
//           that, drawn from the measured spread rather than an assumed bell:
//           about ×2 for one standard deviation in blitz and rapid, ×3 in
//           league games. It replaces the ±20% jitter and the Reconsideration
//           pause here
//   level   a correction to the whole level for the time control, measured
//           (botEntropyLevel; see BOT_ENTROPY_FIT.level)
//   pace    the Slower–Faster slider, ×2 … ×½ (botThinkPaceMult)
//
// a and b were fitted together, so b's share is not counted in a twice. With
// no move to judge (the rough estimate, a path that never picks) S = S̄.
//
// Each fit is used alone on the controls it was measured on, by the game's
// size, base + 40 × increment (BOT_ENTROPY_FIT.sizes): blitz up to 7 minutes
// (5+3), one rapid fit for 10+0 and 10+5 (10 and 13⅓ minutes), another for
// 15+10 (21⅔), league from 50 minutes (30+30) up, and league for an untimed
// game (nobody is short of time). Between them the two neighbouring fits'
// predictions are blended on a log scale of the size (botEntropyWeights).
// Bullet uses the blitz fit; a check on real bullet games then set its level
// (level, below).
const BOT_ENTROPY_FIT = {
  stageMoves: [13, 18, 23, 28, 35.5, 50.5, 70],       // the middle of each band of moves
  spreadP: [0.01, 0.025, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5,
            0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 0.975, 0.99],
  blitz: {
    n: 40, a: 0.331, b: 0.1206, hMean: 1.4224, sMean: 1.4035,
    stage: [0.5616, 0.6431, 0.6364, 0.5126, 0.3659, 0.2933, 0.2122],
    spread: [-1.6025, -1.3554, -1.1497, -0.9068, -0.7349, -0.5994, -0.4868, -0.3774, -0.2812, -0.1896,
             -0.1030, -0.0136, 0.0760, 0.1682, 0.2619, 0.3650, 0.4766, 0.5974, 0.7343, 0.9185,
             1.1821, 1.4257, 1.7332],
  },
  // Rapid: 10+0 and 10+5 together, 15+10 alone — at 15+10 people spend less
  // of the plan from move 30 on (0.32 against 0.49 around move 35, in both
  // halves of the players). Fitted as the straight lines between the stage
  // points that _entropyStageAt draws, so the curve is the one the bot follows
  // (the blitz and league curves are one average per band of moves, placed at
  // the band's middle, which runs long early in a band where the curve falls).
  // The rapid spread is measured against this formula's own prediction, so the
  // bot's move-to-move variety is people's (SD 0.87 and 0.92); the blitz and
  // league spreads come from the fit, which squeezes short thinks a little.
  rapid10: {
    n: 60, a: 0.3987, b: 0.1429, hMean: 1.3897, sMean: 1.4125,
    stage: [0.5697, 0.7353, 0.7120, 0.6862, 0.4890, 0.1793, 0.0907],
    spread: [-2.0835, -1.7494, -1.4429, -1.1188, -0.9023, -0.7256, -0.5742, -0.4450, -0.3217, -0.2092,
             -0.1023, 0.0096, 0.1184, 0.2311, 0.3467, 0.4622, 0.5759, 0.7167, 0.8856, 1.0953,
             1.4150, 1.7068, 2.0390],
  },
  rapid15: {
    n: 60, a: 0.4147, b: 0.1643, hMean: 1.4022, sMean: 1.4515,
    stage: [0.5405, 0.6413, 0.6634, 0.5153, 0.3172, 0.1140, 0.0800],
    spread: [-2.2263, -1.8785, -1.5276, -1.1704, -0.9456, -0.7603, -0.6016, -0.4638, -0.3399, -0.2144,
             -0.0970, 0.0203, 0.1301, 0.2470, 0.3640, 0.4738, 0.6127, 0.7617, 0.9353, 1.1488,
             1.4874, 1.7804, 2.1237],
  },
  league: {
    n: 60, a: 0.6683, b: 0.2134, hMean: 1.3377, sMean: 1.3870,
    stage: [0.7251, 0.8196, 0.7450, 0.5733, 0.3473, 0.1482, 0.0880],
    spread: [-2.7479, -2.2609, -1.8761, -1.4041, -1.1130, -0.8795, -0.6891, -0.5201, -0.3614, -0.2195,
             -0.0859, 0.0423, 0.1717, 0.3007, 0.4348, 0.5710, 0.7218, 0.8906, 1.0827, 1.3335,
             1.7183, 2.0744, 2.5211],
  },
  // Which fit at which game size, base + 40 × increment in seconds: each alone
  // over the controls it was measured on, [fit, smallest, largest]; between one
  // and the next both are blended (botEntropyWeights).
  sizes: [['blitz', 0, 420],          // up to 5+3
          ['rapid10', 600, 800],      // 10+0, 10+5
          ['rapid15', 1300, 1300],    // 15+10
          ['league', 3000, Infinity]],// 30+30 up
  hMax: 3.0,             // nats; past the 99th percentile in all four fits (2.5–2.6)
  sMax: 5.6,             // nats; about the 99th percentile in all four (5.6–5.7)
  // People's median think ÷ this formula's, at each control measured, by the
  // game's size base + 40 × increment in seconds (botEntropyLevel). The blitz,
  // rapid and league points are the fitted games themselves: each fit pools
  // its controls, and this is what is left over at each one (Nov 24 2026, for
  // rapid). The bullet points, 1+0 and 2+1, are a STOPGAP from a quick check on
  // bullet games (Nov 23 2026), until a full bullet study: the formula's shape
  // held there — spread, entropy, surprise, which moves run long — but bullet
  // players take longer than the blitz fit says (1+0: 1.67×). In bullet and
  // blitz, games with an increment ran about a quarter longer than games of
  // the same size without one (not in rapid), so each has its own line;
  // straight lines between points on a log scale of the size, held flat past
  // the ends. Except below 1+0, which was not measured: the correction is
  // phased out by ½+0 (the [30, 1]), as 1+0's 1.67 held there flagged the bot
  // in 93 of 200 simulated 60-move games (0 without).
  level: {
    noInc: [[30, 1], [60, 1.67], [180, 0.94], [300, 0.78], [600, 0.93]],        // (½+0) 1+0 3+0 5+0 10+0
    inc:   [[160, 1.24], [260, 1.03], [420, 0.90], [800, 0.94], [1300, 0.99],   // 2+1 3+2 5+3 10+5 15+10
            [3000, 1.08], [4500, 1.14]],                                         // 30+30 45+45 (league)
  },
};

// How much of each fit this game uses, one weight per row of
// BOT_ENTROPY_FIT.sizes, summing to 1: one fit alone on the controls it was
// measured on, the two neighbours blended between them, by the game's size,
// base + 40 × increment, on a log scale. Read from the time control, like
// botPlanGameMoves, so a game resumed mid-way is still the game it was. An
// untimed game uses the league fit.
function botEntropyWeights() {
  const S = BOT_ENTROPY_FIT.sizes, w = S.map(() => 0);
  const gm = _entropyGame();
  if (!gm) { w[S.length - 1] = 1; return w; }
  for (let i = 0; i < S.length; i++) {
    if (gm.size > S[i][2]) continue;
    if (i === 0 || gm.size >= S[i][1]) { w[i] = 1; return w; }
    const t = Math.log(gm.size / S[i - 1][2]) / Math.log(S[i][1] / S[i - 1][2]);
    w[i - 1] = 1 - t; w[i] = t;
    return w;
  }
  w[S.length - 1] = 1;
  return w;
}
// The game on the clock: its size, base + 40 × increment in seconds, and its
// increment. null with no clock.
function _entropyGame() {
  const tc = (typeof TIME_CONTROLS !== 'undefined' && typeof clockControl !== 'undefined')
    ? TIME_CONTROLS[clockControl] : null;
  const base = (tc && tc.time > 0) ? tc.time
    : (typeof botStartClockMs === 'number' && botStartClockMs > 0) ? botStartClockMs / 1000 : 0;
  if (!(base > 0)) return null;
  const inc = (typeof clockInc === 'number') ? clockInc : 0;
  return { size: base + 40 * inc, inc };
}
// The level correction for this game's clock (BOT_ENTROPY_FIT.level); 1 with
// no clock, where the Base time is the typical think.
function botEntropyLevel() {
  const gm = _entropyGame();
  if (!gm) return 1;
  const pts = gm.inc > 0 ? BOT_ENTROPY_FIT.level.inc : BOT_ENTROPY_FIT.level.noInc;
  const x = Math.log(gm.size);
  if (x <= Math.log(pts[0][0])) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    const x1 = Math.log(pts[i][0]);
    if (x <= x1) {
      const x0 = Math.log(pts[i - 1][0]);
      return pts[i - 1][1] + (x - x0) / (x1 - x0) * (pts[i][1] - pts[i - 1][1]);
    }
  }
  return pts[pts.length - 1][1];
}
// The fits weighted by w (botEntropyWeights): f(fit) summed over them.
const _entropySum = (w, f) =>
  BOT_ENTROPY_FIT.sizes.reduce((s, row, i) => w[i] ? s + w[i] * f(BOT_ENTROPY_FIT[row[0]]) : s, 0);
const _entropyMix = (w, k) => _entropySum(w, fit => fit[k]);

// The stage multiplier at this move: straight lines between the bands' middles,
// flat before move 13 and after move 70. Before move 11 people are mostly in
// book, which openingFamiliarity and the book timing already handle.
function _entropyStageAt(stage, moveNo) {
  const xs = BOT_ENTROPY_FIT.stageMoves;
  if (moveNo <= xs[0]) return stage[0];
  for (let i = 1; i < xs.length; i++) {
    if (moveNo <= xs[i]) {
      const f = (moveNo - xs[i - 1]) / (xs[i] - xs[i - 1]);
      return stage[i - 1] + f * (stage[i] - stage[i - 1]);
    }
  }
  return stage[stage.length - 1];
}

// The typical think in ms (no spread, no own-move surprise), before the human
// modifiers. entropyNats: Maia's entropy at this position, in nats.
function botEntropyTypicalMs(entropyNats, clockMs) {
  const F = BOT_ENTROPY_FIT, w = botEntropyWeights();
  const H = Math.max(0, Math.min(F.hMax, entropyNats));
  const plies = (typeof gameMovesAlgebraic !== 'undefined') ? gameMovesAlgebraic.length : 0;
  const played = Math.floor(plies / 2), moveNo = played + 1;
  const inc = (typeof clockInc === 'number') ? clockInc : 0;
  const fromClock = typeof botCplxBaseMode !== 'undefined' && botCplxBaseMode === 'clock' &&
                    clockMs !== null && clockMs !== undefined;
  // One study's prediction, as a log. On the clock it is that study's own plan
  // shaped by the game stage; with Fixed seconds (or no clock) the Base time
  // is the typical think and only the position changes it.
  const logThink = (fit) => {
    let sec;
    if (fromClock) {
      const left = Math.max(BOT_PLAN_MIN_MOVES_LEFT, fit.n - played);
      sec = (clockMs / 1000 + left * inc) / left * _entropyStageAt(fit.stage, moveNo);
    } else {
      sec = botCplxBase;
    }
    return Math.log(Math.max(0.05, sec)) + fit.a * (H - fit.hMean);
  };
  // The measured level for this clock: on the clock only, as Fixed seconds
  // sets the typical think itself.
  const level = fromClock ? botEntropyLevel() : 1;
  return Math.exp(_entropySum(w, logThink)) * level * 1000;
}

// One draw from the measured spread, as a multiplier. u in [0, 1): inverse of
// the measured distribution, straight lines between its quantiles, held at the
// 1st and 99th percentiles (so no single draw runs past what people showed).
function botEntropySpreadMult(u) {
  const F = BOT_ENTROPY_FIT, w = botEntropyWeights(), P = F.spreadP;
  const at = i => _entropySum(w, fit => fit.spread[i]);
  let v;
  if (u <= P[0]) v = at(0);
  else if (u >= P[P.length - 1]) v = at(P.length - 1);
  else {
    let i = 1;
    while (u > P[i]) i++;
    const f = (u - P[i - 1]) / (P[i] - P[i - 1]);
    v = at(i - 1) + f * (at(i) - at(i - 1));
  }
  return Math.exp(v);
}

// The Slower–Faster slider: −1 → twice a typical person's think, +1 → half.
function botThinkPaceMult() {
  const p = (typeof botThinkPace === 'number') ? Math.max(-1, Math.min(1, botThinkPace)) : 0;
  return Math.pow(2, -p);
}

// Set by botThinkTime when Entropy scaled set this move's time (and was not
// the rough estimate), so the own-move surprise can be added once the move is
// picked; null otherwise. Carries the busted-premove stall, which is not a
// thought and so is not scaled.
let _entropyThinkPending = null;

// Once the move is chosen: people take longer over a move they were less
// likely to play (S = −ln p of the chosen move, under the same distribution the
// entropy came from). Returns the delay to use; unchanged unless the last
// botThinkTime call was an Entropy-scaled thought. One-shot, like the stall.
function botEntropyMoveThinkMs(delayMs, moveProbs, uci, clockMs) {
  const pend = _entropyThinkPending;
  _entropyThinkPending = null;
  if (!pend || !moveProbs || !uci) return delayMs;
  const F = BOT_ENTROPY_FIT, w = botEntropyWeights();
  const p = moveProbs[uci];
  const S = Math.min(F.sMax, -Math.log(Math.max(1e-6, p || 0)));
  const thought = Math.max(0, delayMs - pend.bustTax) * Math.exp(_entropyMix(w, 'b') * (S - _entropyMix(w, 'sMean')));
  const planSec = botClockPlanSec(clockMs);
  let ms = botApplyClockCaps(thought, clockMs, planSec);
  if (planSec === null) ms = Math.min(ms, botThinkCapMs());
  return Math.max(200, ms + pend.bustTax);
}

// Every Maia path: pick first, then wait out what is left of the think, so the
// think can follow the move that was chosen (the Flounder turn already worked
// this way). Picking inside the think also stops a slow pick running the move
// long. startMs: when this turn began. Returns the wait, for the log.
async function botWaitOutThink(targetDelayMs, moveProbs, uci, clockMs, startMs) {
  const total = botEntropyMoveThinkMs(targetDelayMs, moveProbs, uci, clockMs);
  const wait = Math.max(0, total - (Date.now() - startMs));
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  return wait;
}

// opts.rough marks an ESTIMATE — the pre-inference guess every engine path
// makes so the time-pressure curves can read this move's pace before it is
// decided. Only the call that sets the real delay may collect a busted-premove
// stall. That stall used to be collected by whichever call came first, and in
// every path but two that was the rough estimate: the tax lengthened the guess
// (so curve A even read the stalled bot as calmer and let it play stronger) and
// the move itself was never delayed. It was also only added on the Complexity
// and pace path, so Fixed, Mirror, Instantaneous, blink and Weaponizer moves
// could not carry it at all. It now rides on the real delay in every mode,
// still inside the clock caps, so it can never flag the bot.
//
// opts.book marks a move taken from the opening book. On the clock-based plan
// those are played quickly — a player does not budget thinking time for moves
// they know — so the clock is spent where the game actually starts.
function botThinkTime(moveProbs, clockMs, opts) {
  opts = opts || {};
  _entropyThinkPending = null;   // set again below only for an Entropy-scaled thought
  const entropy = moveProbs ? positionEntropy(moveProbs) : 2;
  const bustTax = opts.rough ? 0 : botPremoveBustTaxMs();
  const surprise = opts.rough ? 1 : botSurpriseMult();
  const withTax = ms => bustTax > 0 ? botApplyClockCaps(ms + bustTax, clockMs) : ms;

  // ── Instant ──────────────────────────────────────────────────────────────
  if (botTimeBehavior === 'instant') return withTax(0);

  // ── Weaponizer: opponent low on clock → play at the minimum move time to
  // maximise time pressure. 0 = instant (as if pre-moved); higher values
  // simulate a human moving as fast as input controls allow.
  // botOppClockMs is null in untimed games, which keeps this inert there.
  if (botWeaponizerEnabled && botOppClockMs !== null &&
      botOppClockMs <= botWeaponizerTriggerMs) {
    return withTax(botWeaponizerMinMs);
  }

  // ── Move blink: near-instant when the bot is all but certain of its move ──
  // Maia's distribution, or Flounder's own selection distribution (see
  // flounderSelectionProbs) — the same question asked of either engine.
  if (botBehavBlink && moveProbs && entropy < 0.5) {
    return withTax(200 + Math.random() * 300);
  }

  // ── Fixed ────────────────────────────────────────────────────────────────
  if (botTimeBehavior === 'fixed') {
    return Math.max(200, botApplyClockCaps(botFixedDelayMs + bustTax, clockMs));
  }

  // ── Mirror ───────────────────────────────────────────────────────────────
  // The middle of the human's recent move times, not their average, so a
  // couple of hours away from the board leaves the bot's pace where it was.
  // In a timed game it is never based on more than the game's time ÷ 60
  // (botMirrorCapMs): a 90-minute game can be mirrored at 90 s a move, where
  // the general think-time cap stopped it at 45 s. With no clock there is no
  // game time to go by, so the 6 s ceiling stays.
  if (botTimeBehavior === 'mirror') {
    if (botUserMoveTimestamps.length > 0) {
      const capMs = botMirrorCapMs();
      const median = botMedian(botUserMoveTimestamps);
      const base = capMs !== null ? Math.min(median, capMs) : median;
      const jitter = 0.8 + Math.random() * 0.4;
      const offsetMul = 1 + (botMirrorOffsetPct / 100);
      const mirrorMs = botApplyClockCaps(base * jitter * offsetMul + bustTax, clockMs);
      return Math.max(200, capMs !== null ? mirrorMs : Math.min(botThinkCapMs() + bustTax, mirrorMs));
    }
    // No human moves yet — fall through to complexity/pace
  }

  // ── Entropy scaled: the typical think a person would take here — from the
  //    clock and the game stage, or the Base time — by Maia's entropy ─────────
  let thinkMs;
  let planSec = null;
  const entropyScaled = botTimeBehavior === 'complexity';
  if (entropyScaled) {
    planSec = botClockPlanSec(clockMs);
    // In book on the clock-based plan: scaled to the time control, like every
    // other book path (botBookMoveDelayMs), and by the Slower–Faster slider.
    if (planSec !== null && opts.book) {
      return withTax(botBookMoveDelayMs(clockMs, surprise * botThinkPaceMult()));
    }
    // positionEntropy is in bits; the fit is in nats. With no distribution to
    // hand (the rough estimate) entropy is 2 bits, 1.39 nats — about the
    // average position in both studies.
    thinkMs = botEntropyTypicalMs(entropy * Math.LN2, clockMs);
  } else {
    // ── Pace (default): original entropy-based delay ──────────────────────
    const pace = parseInt(document.getElementById('botPace').value) || 40;
    const baseSec = (5 * 60) / pace;
    const complexity = Math.min(1 + entropy * 0.35, 2.5);
    thinkMs = baseSec * complexity * 1000;
  }

  // ── Clock-pressure mirroring: speed up when the OPPONENT is in time trouble
  // (botOppInTimeTrouble) — moves at BOT_TROUBLE_SPEEDUP of their usual time.
  if (botBehavClockMirror && botOppInTimeTrouble(clockMs)) thinkMs *= BOT_TROUBLE_SPEEDUP;

  // ── Clock deficit: hurry when WE are the one behind ───────────────────────
  // The most recognisable time-pressure tell in human chess, and previously
  // absent entirely: a bot down 2:00 to 8:00 deliberated exactly as long as one
  // that was comfortably ahead.
  const _deficit = botClockDeficit(clockMs);
  if (_deficit > 0 && botDeficitWeight > 0) {
    thinkMs *= Math.max(0.2, 1 - _deficit * botDeficitWeight);
  }

  // ── Hustle attractor: +5 (faster hustler) … −5 (slower grinder) ────────────
  const hustle = (window._bcpAttractorValues && window._bcpAttractorValues['hustle']) || 0;
  if (hustle !== 0) thinkMs *= (1 - hustle * 0.15);

  // ── Opening familiarity decay ─────────────────────────────────────────────
  // botMoveHistory tracks all plies (both sides). Familiarity is highest early
  // in a game when the bot is in known territory, and decays sigmoidally as
  // the position leaves familiar lines. The decay rate and depth both scale
  // with ELO: a 600-rated bot knows ~4 moves; a 2600 bot knows ~22.
  // Explorer confidence extends or compresses the familiarity zone.
  // Multiplier: familiarity=1 → 15% of normal pace; familiarity=0 → unchanged.
  // Entropy scaled only before move 11: from there its game-stage curve was
  // measured on people's own moves, so how fast they play what they know is
  // already in it, and applying both counted it twice.
  const _fam = (entropyScaled && Math.floor(botMoveHistory.length / 2) + 1 >= 11)
    ? 0 : openingFamiliarity(botMoveHistory.length);
  if (_fam > 0.02) thinkMs *= (0.15 + 0.85 * (1 - _fam));

  // ── Novelty pause (botSurpriseMult) ──────────────────────────────────────
  // Applied after familiarity so it partially overrides the speed savings.
  thinkMs *= surprise;

  if (entropyScaled) {
    // ── The measured spread, then the Slower–Faster slider ─────────────────
    // In place of the reconsideration pause and the ±20% jitter: people's long
    // and short thinks come from this spread, as often as they really do. The
    // rough estimate is the typical think, with no draw.
    if (!opts.rough) thinkMs *= botEntropySpreadMult(Math.random());
    thinkMs *= botThinkPaceMult();
  } else {
    // ── Reconsideration pause: occasional extended hesitation ──────────────
    if (botBehavReconsider && Math.random() < 0.15) {
      thinkMs *= 1.5 + Math.random();
    }

    // ── Base ±20% jitter ───────────────────────────────────────────────────
    thinkMs *= 0.8 + Math.random() * 0.4;
  }

  // ── Busted-premove tax ────────────────────────────────────────────────────
  // The bot committed to a reply, the human's move made it illegal, and now it
  // has to start over — the same stall a human shows when a premove doesn't
  // take. Added BEFORE the clock caps below so it can never tax the bot into
  // flagging. This is the payoff for setting a trap: the user gains real time
  // on the clock, not just a better position.
  thinkMs += bustTax;

  // ── Budget pressure ───────────────────────────────────────────────────────
  // Graduated hurrying as the per-move budget tightens. This is what replaces
  // the old behaviour of ignoring the clock completely until 30 s and then
  // slamming a cap on: at 30.1 s the bot might take 6 s, at 29.9 s it was
  // capped at 2.4 s, and that discontinuity is exactly what read as mechanical.
  // Measured against what THIS move wants, so a hustler and a grinder feel the
  // same shortfall proportionally.
  //
  // Not on the clock-based plan: its average already IS the per-move budget,
  // recomputed from the clock every move, so this would count the same
  // shortfall twice and squash every complex move back to the average.
  if (planSec === null) {
    const _pressure = botBudgetPressure(clockMs, thinkMs);
    if (_pressure > 0 && botPressureDepth > 0) {
      thinkMs *= Math.max(0.05, 1 - _pressure * botPressureDepth);
    }
  }

  // ── Ceilings ──────────────────────────────────────────────────────────────
  // The budget is the honest ceiling: never plan to spend more than the time
  // remaining per expected move allows. It scales itself to the time control,
  // so bullet and classical need no special-casing — and it subsumes the old
  // flat 8 %-of-remaining rule, which was only ever sane at ~12 moves left.
  // (On the clock-based plan the plan sets the ceiling; see botApplyClockCaps.)
  thinkMs = botApplyClockCaps(thinkMs, clockMs, planSec);

  // The stall sits on top of the think ceiling rather than under it: the
  // ceiling is about how long a thought runs, and the stall is not a thought.
  // The flat 6–45 s ceiling is for the modes that do not budget from the clock;
  // the plan is its own ceiling, or a classical game could never spend more
  // than 45 s on its hardest move.
  const ceiling = (planSec !== null) ? Infinity : botThinkCapMs();
  const outMs = Math.max(200, Math.min(ceiling + bustTax, thinkMs));
  // The own-move surprise is added once the move is picked (botWaitOutThink).
  if (entropyScaled && !opts.rough) _entropyThinkPending = { bustTax };
  return outMs;
}

// Consumes the pending bust flag and returns the extra think time it earns.
// One-shot: the tax applies to the move immediately after the bust, never to
// the moves after that.
function botPremoveBustTaxMs() {
  if (!_botPremoveBusted) return 0;
  _botPremoveBusted = false;
  return Math.max(0, botPremoveBustDelayMs);
}
// Hustler personality: T=5 in the opening, fades to T=0.6 in the endgame.
// Phase is tracked by counting non-pawn, non-king pieces still on the board:
//   14 pieces (full material) → opening → T=5
//   ≤4 pieces remaining      → endgame → T=0.6
//
// `board` is an object keyed by square index (see parseFen), not an array. This
// used to call board.filter(), which threw a TypeError on every call — and
// every engine path reaches here through botMaiaBaseTemp() while the preset is
// active, so a Coffeehouse Hustler bot froze on its first move out of book.
function hustlerPhaseTemp() {
  let piecesLeft = 14;
  if (typeof board !== 'undefined' && board) {
    piecesLeft = 0;
    for (let sq = 0; sq < 64; sq++) {
      const p = board[sq];
      if (p && p.piece !== 'P' && p.piece !== 'K') piecesLeft++;
    }
  }
  // fraction 0=opening (14 pieces), 1=endgame (≤4 pieces)
  const fraction = Math.max(0, Math.min(1, 1 - (piecesLeft - 4) / 10));
  return 5.0 + fraction * (0.6 - 5.0); // 5.0 → 0.6
}

// ── The no-engine move ──────────────────────────────────────────────────────
// What the bot plays on a turn no engine answered and Stockfish can't be asked
// either: one reply deep, in plain JavaScript on the board's own move generator.
// Each legal move scores the material it wins, minus the most the opponent's
// best reply then wins back. So it takes a piece that is free and gives mate in
// one; it doesn't leave a piece where the reply wins it, or walk into mate in
// one; and a piece it still defends costs only the trade, so it is not afraid of
// ordinary exchanges. Moves that tie, as most quiet moves do, are picked between
// at random. It sees nothing past the reply: no fork a move later, no plan.
const _QL_VAL  = { P: 1, N: 3, B: 3, R: 5, Q: 9, K: 0 };
const _QL_MATE = 1000;
function _botQuickLookMove() {
  const me = turn, opp = me === 'w' ? 'b' : 'w';
  const mine = allLegalMoves(board, me, epSq, castling);
  if (!mine.length) return null;
  // Material balance now, so a stalemate scores as the draw it is: a loss of
  // the bot's lead, or a rescue when it is behind.
  let balance = 0;
  for (let s = 0; s < 64; s++) {
    const p = board[s];
    if (p) balance += (p.color === me ? 1 : -1) * _QL_VAL[p.piece];
  }
  const promoOf = (p, to) => (p.piece === 'P' && (to < 8 || to >= 56)) ? 'Q' : null;
  // What a move takes off the board, en passant included, plus a promotion.
  // (A Chess960 castle lands on the king's own rook: it takes nothing.)
  const wins = (bd, p, from, to, ep) =>
    (bd[to] ? (bd[to].color !== p.color ? _QL_VAL[bd[to].piece] : 0) : (p.piece === 'P' && to === ep ? 1 : 0)) +
    (promoOf(p, to) ? _QL_VAL.Q - 1 : 0);

  let best = -Infinity, pool = [];
  for (const m of mine) {
    const p = board[m.from];
    const promo = promoOf(p, m.to);
    const bd = applyMove(m.from, m.to, board, epSq, promo);
    const ep2 = computeEP(m.from, m.to, board);
    const cst2 = updateCastling(m.from, m.to, p, castling);
    const replies = allLegalMoves(bd, opp, ep2, cst2);
    let val;
    if (!replies.length) {
      val = inCheck(bd, opp) ? _QL_MATE : -balance;
    } else {
      let worst = 0;
      for (const r of replies) {
        const q = bd[r.from];
        const rPromo = promoOf(q, r.to);
        const bd3 = applyMove(r.from, r.to, bd, ep2, rPromo);
        let cost = wins(bd, q, r.from, r.to, ep2);
        // The bot takes the capturer back, if it can.
        if (cost > 0 && isAttackedBy(r.to, me, bd3)) cost -= _QL_VAL[bd3[r.to].piece];
        if (inCheck(bd3, me) && !allLegalMoves(bd3, me, computeEP(r.from, r.to, bd),
            updateCastling(r.from, r.to, q, cst2)).length) cost = _QL_MATE;
        if (cost > worst) { worst = cost; if (worst >= _QL_MATE) break; }
      }
      val = wins(board, p, m.from, m.to, epSq) - worst;
    }
    if (val > best) { best = val; pool = [m]; }
    else if (val === best) pool.push(m);
  }
  const m = pool[Math.floor(Math.random() * pool.length)];
  return sqToUci(m.from, m.to, promoOf(board[m.from], m.to) ? 'q' : '');
}

// ── Main bot move trigger ────────────────────────────────────────────────────
// A legal move for a turn every engine failed to answer (see botMakeMove), with
// the reason shown once per game. In order:
//   1. a short Stockfish search (3 ply, 1 s) when the engine is loaded and was
//      not the thing that went quiet — this turn's pick being one the board
//      refused, say;
//   2. otherwise the one-reply look above, which needs no engine at all.
// A random move is only for a position the look can't score, which should not
// happen. _botLastResortKind says which ran ('sf' | 'look' | 'random').
const SF_QUICK_DEPTH = 3;
const SF_QUICK_MS = 1000;
let _botLastResortGen = -1;
let _botLastResortKind = null;
async function _botLastResortMove(fen, reason) {
  let uci = null, kind = null;
  if (typeof sfReady !== 'undefined' && sfReady && !sfLastSearchSilent) {
    try {
      const q = await sfGetMove(fen, SF_QUICK_DEPTH, true,
        { timeoutMs: typeof sfLimitMs === 'function' ? sfLimitMs(SF_QUICK_MS) : SF_QUICK_MS, fullStrength: true });
      if (q && _botUciIsLegal(q)) { uci = q; kind = 'sf'; }
    } catch (e) {}
  }
  if (!uci) {
    try { uci = _botQuickLookMove(); kind = 'look'; } catch (e) { uci = null; }
  }
  if (!uci) {
    let moves = [];
    try { moves = _fenLegalUcis(fen); } catch (e) { moves = []; }
    if (!moves.length) return null;
    uci = moves[Math.floor(Math.random() * moves.length)];
    kind = 'random';
  }
  _botLastResortKind = kind;
  lastBotMoveSource = 'Fallback';
  lastBotMoveDetail = kind === 'sf'   ? 'Fallback: quick Stockfish, depth ' + SF_QUICK_DEPTH + ' (the engine ran out of time)'
                    : kind === 'look' ? 'Fallback: one-reply look, no engine (the engine did not answer)'
                    :                   'Fallback: random legal move (nothing else answered)';
  const why = reason || ((typeof sfUnsupported !== 'undefined' && sfUnsupported)
    ? sfUnsupportedText() + ' Until then the bot plays simple moves that look only one reply ahead.'
    : 'The chess engine didn’t answer in time on this device, so the bot played a quick move instead.');
  console.warn('[engine] no engine move this turn — last-resort ' + uci + ' (' + kind + ')');
  if (_botLastResortGen !== _botGameGen) {
    _botLastResortGen = _botGameGen;
    if (typeof showEngineWarning === 'function') showEngineWarning('⚠ ' + why);
    if (typeof lbLog === 'function' && typeof lichessGameLive === 'function' && lichessGameLive()) lbLog(why);
  }
  return uci;
}

// Would the board play this move for the side to move, right now?
function _botUciIsLegal(uci) {
  const mv = uciToSq(uci);
  if (!mv) return false;
  const p = board[mv.from];
  return !!p && p.color === turn && legalMovesFor(mv.from, board, epSq, castling).includes(mv.to);
}

// ── Repertoire: the ticked opening lines ────────────────────────────────────
// Nov 2026 (Ben's rules, after the Tennison report: a Réti slot played 2.Nf3
// against 1.e4 d5 because any line of the slot's ECO code counted). A slot is
// one opening name with the lines the user ticked under it, a percentage, and
// a split for every place those lines branch on the bot's own move.
//
//   · On the lines: follow them. Where they branch on the bot's move, the
//     opening percentages decide between openings and each opening's split
//     decides within it. Where they branch on the opponent's move, follow
//     whichever the opponent picked. No rolls while on the lines.
//   · Off the lines (the opponent left them, or a line ended): the next stage
//     plays, Main Line or the engine. Every later bot move checks, by
//     position, whether a ticked line is on the board now or one legal bot
//     move away. Each opening gets ONE roll per game, at its own percentage:
//     pass and the bot steps back in; fail and that opening stays out for the
//     rest of the game, so a line the player finds annoying can't come back
//     every time it is in reach.
//
// Positions compare placement, side to move and castling rights; en passant is
// left out so that move orders reaching the same position match. Pure (chess
// core only), so the unit tests can drive it.
const REP_START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
// Past the longest ticked line by this many plies the repertoire is done for
// the game. Its positions can't come back by then.
const REP_REENTRY_SLACK_PLIES = 8;

// parseFen writes the live turn/castling/epSq; this reads a FEN without them.
function repFenPosition(fen) {
  const parts = String(fen).split(' '), bd = {};
  const rows = parts[0].split('/');
  for (let r = 0; r < 8; r++) {
    let c = 0;
    for (const ch of rows[r] || '') {
      if ('12345678'.includes(ch)) c += +ch;
      else { bd[r * 8 + c] = { piece: ch.toUpperCase(), color: ch === ch.toUpperCase() ? 'w' : 'b' }; c++; }
    }
  }
  const cs = parts[2] || '-';
  return {
    bd, turn: parts[1] || 'w',
    cst: { wK: cs.includes('K'), wQ: cs.includes('Q'), bK: cs.includes('k'), bQ: cs.includes('q') },
    ep: -1,
  };
}
function repPosKey(bd, turn, cst) { return positionKey(bd, turn, cst, -1); }

// A slot's lines as move strings. Builder slots carry them; a slot from an
// older config (one ECO code + name) names one table entry instead, read here
// from the ECO table (ecoRows: [{eco, name, sanMoves}]): every entry with the
// same code and name, else the same name, else the code's shortest entries.
function repSlotLines(slot, ecoRows) {
  if (slot && Array.isArray(slot.lines) && slot.lines.length) {
    return slot.lines.map(L => ({ code: L.code || '', name: L.name || '', moves: String(L.moves || '').trim() }))
                     .filter(L => L.moves);
  }
  const rows = Array.isArray(ecoRows) ? ecoRows.filter(e => e && e.sanMoves && e.sanMoves.length) : [];
  if (!slot || !rows.length) return [];
  const code = slot.exactEco || slot.eco || slot.code || '';
  const shortest = list => {
    if (!list.length) return list;
    const n = Math.min(...list.map(e => e.sanMoves.length));
    return list.filter(e => e.sanMoves.length === n);
  };
  let pick = rows.filter(e => e.eco === code && e.name === slot.name);
  if (!pick.length && slot.name) pick = rows.filter(e => e.name === slot.name);
  if (!pick.length && code) pick = shortest(rows.filter(e => e.eco === code));
  const fam = slot.familyPrefix || (code ? code.slice(0, 2) : '');
  if (!pick.length && fam) pick = shortest(rows.filter(e => e.eco.startsWith(fam)));
  return pick.map(e => ({ code: e.eco, name: e.name, moves: e.sanMoves.join(' ') }));
}

// Build the lookup for one colour's slots: every position on every ticked line
// (shared tree of paths, "e4 e5 Nf3"), each slot's paths and branch points,
// and an index from position to (slot, path).
function repPrepare(slots, ecoRows) {
  const start = repFenPosition(REP_START_FEN);
  const nodes = new Map();
  nodes.set('', Object.assign({ ply: 0, san: null, parent: null, key: repPosKey(start.bd, start.turn, start.cst) }, start));
  const out = [];
  (slots || []).forEach((slot, si) => {
    const lines = repSlotLines(slot, ecoRows);
    const paths = new Set();
    const lineEnds = [];
    lines.forEach(L => {
      let path = '', cur = nodes.get('');
      paths.add('');
      for (const san of L.moves.split(/\s+/)) {
        const next = path ? path + ' ' + san : san;
        let n = nodes.get(next);
        if (!n) {
          const m = algebraicToMove(san, cur.bd, cur.turn, cur.ep, cur.cst);
          if (!m) break;   // a move that isn't legal ends the line where it is
          const piece = cur.bd[m.from];
          const bd2 = applyMove(m.from, m.to, cur.bd, cur.ep, m.promo || 'Q');
          const cst2 = updateCastling(m.from, m.to, piece, cur.cst);
          const t2 = cur.turn === 'w' ? 'b' : 'w';
          n = { bd: bd2, turn: t2, cst: cst2, ep: computeEP(m.from, m.to, cur.bd),
                ply: cur.ply + 1, san, parent: path, key: repPosKey(bd2, t2, cst2) };
          nodes.set(next, n);
        }
        paths.add(next);
        path = next; cur = n;
      }
      if (path) lineEnds.push({ code: L.code, name: L.name, path });
    });
    if (!lineEnds.length) return;
    const kids = new Map();   // path -> [child path] within this slot
    paths.forEach(p => {
      if (!p) return;
      const par = nodes.get(p).parent;
      if (!kids.has(par)) kids.set(par, []);
      kids.get(par).push(p);
    });
    out.push({
      idx: si, fam: slot.fam || String(slot.name || '').split(':')[0].trim() || slot.name || '',
      pct: Math.max(0, +slot.pct || +slot.weight || 0),
      fork: (slot.fork && typeof slot.fork === 'object') ? slot.fork : {},
      depth: repDepthSpec(slot.depth),
      paths, kids, lines: lineEnds,
    });
  });
  const index = new Map();
  let maxPly = 0;
  out.forEach(s => s.paths.forEach(p => {
    const n = nodes.get(p);
    if (n.ply > maxPly) maxPly = n.ply;
    if (!index.has(n.key)) index.set(n.key, []);
    index.get(n.key).push({ slot: s, path: p });
  }));
  return { slots: out, nodes, index, maxPly };
}

// The split saved for a branch point, fitted to the moves the slot has there
// now: a move added since gets an even share and the rest keep their
// proportions; nothing saved is an even split. (The builder does the same.)
function repForkWeights(slot, path, sans) {
  if (sans.length === 1) return { [sans[0]]: 1 };
  const old = slot.fork[path] || {};
  const raw = sans.map(k => (Object.prototype.hasOwnProperty.call(old, k) ? Math.max(0, +old[k] || 0) : 100 / sans.length));
  let tot = raw.reduce((a, b) => a + b, 0);
  const out = {};
  if (!(tot > 0)) { sans.forEach(k => { out[k] = 1 / sans.length; }); return out; }
  sans.forEach((k, i) => { out[k] = raw[i] / tot; });
  return out;
}

// A fresh game's repertoire state. mode 'line' = on the ticked lines.
function repNewState() { return { mode: 'line', out: new Set(), rolls: new Map(), depth: new Map() }; }
function repCopyState(st) {
  return st ? { mode: st.mode, out: new Set(st.out), rolls: new Map([...st.rolls].map(([k, v]) => [k, Object.assign({}, v)])),
                depth: new Map(st.depth || []) } : repNewState();
}

// How deep an opening is known (Style Fit, Dec 2026). A slot may carry
//   depth: { min, max }                           set by hand
//   depth: { dist: { "4": 0.2, "5": 0.3, "end": 0.5 } }   fitted to a player
// Each value is the number of the bot's OWN moves it plays from the book; on
// the next one it leaves, however much of the ticked lines is left. "end"
// (or no depth at all) follows the lines to their end, as before. One value
// is drawn per opening per game, kept in the state so a takeback re-uses it.
// Returns null (no depth), or { min, max } / { dist: [[value, p]...] } cleaned.
function repDepthSpec(d) {
  if (!d || typeof d !== 'object') return null;
  if (d.dist && typeof d.dist === 'object') {
    const list = Object.keys(d.dist).map(k => [k === 'end' ? Infinity : parseInt(k, 10), Math.max(0, +d.dist[k] || 0)])
      .filter(x => (x[0] === Infinity || x[0] >= 0) && x[1] > 0);
    const tot = list.reduce((a, x) => a + x[1], 0);
    return tot > 0 ? { dist: list.map(x => [x[0], x[1] / tot]) } : null;
  }
  const mn = Math.floor(+d.min), mx = Math.floor(+d.max);
  if (!(mn >= 0) && !(mx >= 0)) return null;
  const a = mn >= 0 ? mn : mx, b = mx >= 0 ? mx : mn;
  return { min: Math.min(a, b), max: Math.max(a, b) };
}
function repDepthFor(slot, st, rand) {
  if (!slot.depth) return Infinity;
  if (!st.depth) st.depth = new Map();
  if (st.depth.has(slot.idx)) return st.depth.get(slot.idx);
  const r = (rand || Math.random)();
  let v;
  if (slot.depth.dist) {
    let acc = 0; v = slot.depth.dist[slot.depth.dist.length - 1][0];
    for (const [val, p] of slot.depth.dist) { acc += p; if (r < acc) { v = val; break; } }
  } else {
    v = slot.depth.min + Math.floor(r * (slot.depth.max - slot.depth.min + 1));
  }
  st.depth.set(slot.idx, v);
  return v;
}

// What the repertoire wants on the bot's move at pos ({bd, turn, cst, ep}).
//   { kind: 'line',    cands }  on the lines; cands carry p (shares sum to 1)
//   { kind: 'reenter', cands, rolls, ended }  stepping back in after a roll
//   { kind: 'main',    rolls, ended }  nothing here: the next stage plays
// cands: [{ san, from, to, promo, p, src: [{ slot, path, via }] }]. Rolls are
// kept in st; rand() returns [0, 1).
function repDecide(R, st, pos, rand) {
  rand = rand || Math.random;
  const key = repPosKey(pos.bd, pos.turn, pos.cst);
  const live = k => (R.index.get(k) || []).filter(e => !st.out.has(e.slot.idx));
  const bySlot = entries => {
    const m = new Map();
    entries.forEach(e => { if (!m.has(e.slot)) m.set(e.slot, []); m.get(e.slot).push(e.path); });
    return m;
  };
  // A slot's next moves from the first of its paths here that goes on.
  const contAt = (slot, paths) => {
    for (const p of paths) {
      const kids = slot.kids.get(p);
      if (kids && kids.length) {
        const sans = kids.map(k => R.nodes.get(k).san);
        const w = repForkWeights(slot, p, sans);
        return kids.map((k, i) => ({ san: sans[i], w: w[sans[i]] || 0, path: k }));
      }
    }
    return [];
  };
  const combine = opts => {
    const tot = opts.reduce((a, o) => a + o.slot.pct, 0);
    const m = new Map();
    opts.forEach(o => {
      const share = tot > 0 ? o.slot.pct / tot : 1 / opts.length;
      o.mv.forEach(x => {
        let c = m.get(x.san);
        if (!c) { c = { san: x.san, from: x.from, to: x.to, promo: x.promo || null, p: 0, src: [] }; m.set(x.san, c); }
        c.p += share * x.w;
        c.src.push({ slot: o.slot, path: x.path, via: o.via });
      });
    });
    // Moves the board will not play are dropped (a line that no longer fits).
    const list = [...m.values()].filter(c => {
      if (c.from != null) return true;
      const mv = algebraicToMove(c.san, pos.bd, pos.turn, pos.ep, pos.cst);
      if (!mv) return false;
      c.from = mv.from; c.to = mv.to; c.promo = mv.promo || null;
      return true;
    });
    const sum = list.reduce((a, c) => a + c.p, 0);
    if (sum > 0) list.forEach(c => { c.p /= sum; });
    else list.forEach(c => { c.p = 1 / list.length; });
    return list.sort((a, b) => b.p - a.p);
  };

  let ended = false;
  if (st.mode === 'line') {
    // Depth: when one opening is all that is left on the board (the openings
    // that share these first moves have parted ways) and it has been played
    // as deep as was drawn for it this game, leave the book here.
    const here = bySlot(live(key));
    if (here.size === 1) {
      const [slot, paths] = [...here.entries()][0];
      if (slot.depth) {
        const want = repDepthFor(slot, st, rand);
        const played = Math.floor(R.nodes.get(paths[0]).ply / 2);   // the bot's own moves so far
        if (played >= want) { st.mode = 'off'; return { kind: 'depth-exit', slot, played, depth: want }; }
      }
    }
    const opts = [];
    bySlot(live(key)).forEach((paths, slot) => {
      const mv = contAt(slot, paths);
      if (mv.length) opts.push({ slot, mv, via: 'line' });
    });
    const cands = opts.length ? combine(opts) : [];
    if (cands.length) return { kind: 'line', cands };
    st.mode = 'off'; ended = true;
  }

  // Off the lines: a ticked line here (a transposition), or one bot move away.
  const opts = new Map();
  bySlot(live(key)).forEach((paths, slot) => {
    const mv = contAt(slot, paths);
    if (mv.length) opts.set(slot, { slot, mv, via: 'here' });
  });
  allLegalMoves(pos.bd, pos.turn, pos.ep, pos.cst).forEach(m => {
    const piece = pos.bd[m.from];
    const bd2 = applyMove(m.from, m.to, pos.bd, pos.ep, 'Q');
    const k = repPosKey(bd2, pos.turn === 'w' ? 'b' : 'w', updateCastling(m.from, m.to, piece, pos.cst));
    live(k).forEach(e => {
      const have = opts.get(e.slot);
      if (have && have.via === 'here') return;
      let o = have;
      if (!o) { o = { slot: e.slot, mv: [], via: 'one' }; opts.set(e.slot, o); }
      if (!o.mv.some(x => x.from === m.from && x.to === m.to)) {
        o.mv.push({ san: moveToSAN(m.from, m.to, null, pos.bd, pos.ep, pos.cst).replace(/[+#]/g, ''),
                    from: m.from, to: m.to, w: 0, path: e.path });
      }
    });
  });
  opts.forEach(o => { if (o.via === 'one') o.mv.forEach(x => { x.w = 1 / o.mv.length; }); });
  if (!opts.size) return { kind: 'main', ended, rolls: [] };
  const rolls = [], pass = [];
  opts.forEach(o => {
    const r = repRollFor(o.slot, st, rand);
    rolls.push({ slot: o.slot, roll: r, via: o.via });
    if (r.pass) pass.push(o);
  });
  if (!pass.length) return { kind: 'main', ended, rolls };
  const cands = combine(pass);
  if (!cands.length) return { kind: 'main', ended, rolls };
  return { kind: 'reenter', ended, rolls, cands };
}

// One roll per opening per game, at its own percentage; a miss keeps it out.
function repRollFor(slot, st, rand) {
  if (st.rolls.has(slot.idx)) return Object.assign({}, st.rolls.get(slot.idx), { fresh: false });
  const r = Math.floor((rand || Math.random)() * 100);
  const res = { pct: slot.pct, r, pass: r < slot.pct };
  st.rolls.set(slot.idx, res);
  if (!res.pass) st.out.add(slot.idx);
  return Object.assign({}, res, { fresh: true });
}

function repPick(cands, rand) {
  const tot = cands.reduce((a, c) => a + c.p, 0);
  let r = (rand || Math.random)() * tot;
  for (const c of cands) { r -= c.p; if (r <= 0) return c; }
  return cands[cands.length - 1];
}

// The ticked line a move belongs to, for the status line and the move log.
function repLineLabel(R, src) {
  if (!src) return '';
  const s = src.slot, p = src.path;
  const thru = s.lines.filter(L => L.path === p || L.path.startsWith(p + ' '))
                      .sort((a, b) => a.path.length - b.path.length);
  const L = thru[0] || s.lines[0];
  if (!L) return s.fam;
  return (L.name || s.fam) + (L.code ? ' (' + L.code + ')' : '');
}

// This game's repertoire state (reset in botStart) and the prepared lookup,
// rebuilt only when the slots change.
let botRepState = repNewState();
let _botRepCache = { sig: null, R: null };
function botRepPrepared(slots, ecoRows) {
  const sig = JSON.stringify((slots || []).map(s => [s.pct, s.weight, s.lines || null, s.fork || null, s.depth || null,
    s.lines && s.lines.length ? null : [s.exactEco || s.eco || s.code || '', s.name || '']])) +
    '|' + (Array.isArray(ecoRows) ? ecoRows.length : 0);
  if (_botRepCache.sig !== sig) _botRepCache = { sig, R: repPrepare(slots, ecoRows) };
  return _botRepCache.R;
}

// The bot's move, with this move's rules in effect (botRulesInstall) for the
// whole of it, think time included, and the bot's own values back afterwards.
async function botMakeMove() {
  // A move made by voice can still be corrected: the reply waits for that.
  if (typeof voiceHoldBot === 'function' && voiceHoldBot()) return;
  let restore = null;
  try {
    const botColor = botPlayerColor === 'white' ? 'b' : 'w';
    if (botActive && !botThinking && !gameOver && turn === botColor) {
      // The FEN exactly as the move below builds it, so the eval probe a
      // result rule asks for is the one the engine path finds in the cache.
      const fullmove = Math.floor((typeof gameMovesAlgebraic !== 'undefined' ? gameMovesAlgebraic.length : 0) / 2) + 1;
      restore = await botRulesInstall(boardToFen(board, turn, castling, epSq, halfmoveClock, fullmove));
    }
  } catch (e) { console.warn('[Rules] not applied this move:', e); }
  try {
    return await _botMakeMoveRun();
  } finally {
    if (restore) restore();
  }
}

async function _botMakeMoveRun() {
  // A premove still being worked out for this turn goes first: it either fires
  // (and this call then finds the turn already played) or gives way. Bounded,
  // so a stuck inference can never hold the bot's move hostage.
  if (_botPremoveArming) {
    try {
      await Promise.race([_botPremoveArming,
        new Promise(r => setTimeout(r, PREMOVE_ARM_WAIT_MS))]);
    } catch (e) {}
  }
  if (!botActive || botThinking || gameOver) return;
  const botColor = botPlayerColor === 'white' ? 'b' : 'w';
  if (turn !== botColor) return; // not bot's turn

  botThinking = true;
  document.getElementById('botStatus').textContent = '🤔 Thinking...';

  // Game-generation token: botStart/botStop bump _botGameGen, so if the game
  // is restarted or stopped while an engine reply is in flight, every resume
  // point below sees the mismatch and discards the stale move instead of
  // executing it into the new game (the botActive check alone can't tell —
  // a restarted game sets it right back to true).
  const _myGen = _botGameGen;

  // (for inference-time accounting; a voice correction window already counts)
  const _botMoveStartMs = Date.now() - (typeof voiceThinkCredit === 'function' ? voiceThinkCredit() : 0);
  lastBotMoveDetail = '';              // each path below names itself
  if (typeof sfTurnChecks !== 'undefined') sfTurnChecks = [];   // this turn's engine checks
  // Real move counters, not the frozen "0 1": halfmoveClock is maintained by
  // executeMove; fullmove = played-plies/2 + 1. Maia ignores these, but Stockfish
  // uses the halfmove clock for 50-move awareness and any exported FEN needs them.
  const _fullmove = Math.floor((typeof gameMovesAlgebraic !== 'undefined' ? gameMovesAlgebraic.length : 0) / 2) + 1;
  const fen = boardToFen(board, turn, castling, epSq, halfmoveClock, _fullmove);
  const clockMs = botClockMs();
  let uciMove = null;

  try {
    // ── Phase 2: Opening book layer ───────────────────────────────────────
    // Two stages, in this order, each switched per colour in the builder and
    // reset each new game:
    //   preferredOpeningActive — the Repertoire: ECO table lookup, no network
    //   mainLineActive         — the Main Line: the explorer's most popular move
    // Each flips to false for the rest of the game the first time it has no
    // move, and the next stage plays instead — finally the engine below, which
    // may have a Lichess book of its own (lichessExplorerActive).
    //
    // They used to be one-of-three per colour, so a bot could play the Italian
    // or follow the Main Line, never the Italian and then the Main Line.

    if (preferredOpeningActive) {
      // ── Repertoire: the ticked lines (repDecide above) ───────────────────
      const botCol = botPlayerColor === 'white' ? 'black' : 'white';
      const slots  = (botOpeningConfig[botCol] || []).filter(s => s.name);
      // Only a slot from an older config (an ECO code and name, no lines of
      // its own) needs the ECO table.
      const _needsEco = slots.some(s => !(Array.isArray(s.lines) && s.lines.length));
      if (!slots.length) {
        preferredOpeningActive = false;
      } else if (_needsEco && (!_ecoData || !_ecoData.length)) {
        // ECO data may still be loading — await it rather than permanently deactivating
        try { await obLoadEcoData(); } catch(e) {}
        if (!_ecoData || !_ecoData.length) { preferredOpeningActive = false; }
        if (_myGen !== _botGameGen) return; // game restarted during ECO load
        // Release the thinking lock BEFORE re-entering — botMakeMove bails on
        // botThinking, so returning without this leaves the bot frozen forever.
        // Re-enter unconditionally: if the ECO load failed, the next call falls
        // through to the engine path instead of never moving.
        botThinking = false;
        document.getElementById('botStatus').textContent = '';
        if (botActive && !gameOver) setTimeout(botMakeMove, 50);
        return;
      } else {
        const R = botRepPrepared(slots, _ecoData);
        const _plies = (typeof gameMovesAlgebraic !== 'undefined' ? gameMovesAlgebraic.length : 0);
        let d = { kind: 'main', rolls: [] };
        if (!R || !R.slots.length) {
          preferredOpeningActive = false;
        } else if (_plies > R.maxPly + REP_REENTRY_SLACK_PLIES) {
          // Well past the longest ticked line: none of its positions can come
          // back now, so the repertoire is done for this game.
          preferredOpeningActive = false;
        } else {
          d = repDecide(R, botRepState, { bd: board, turn: turn, cst: castling, ep: epSq });
          if (d.ended) console.log('[Opening] Off the repertoire\'s lines; ' +
            (mainLineActive ? 'the Main Line' : 'the engine') + ' plays until a ticked line is one move away');
          (d.rolls || []).forEach(x => {
            if (x.roll.fresh) console.log('[Opening] ' + x.slot.fam + ' is ' +
              (x.via === 'here' ? 'on the board again' : 'one move away') + ': roll ' + x.roll.r +
              ' against its ' + x.roll.pct + '% → ' + (x.roll.pass ? 'back in' : 'stays out for this game'));
          });
        }
        if (d.kind === 'depth-exit') {
          // This opening is known to this depth and no deeper: every book
          // stage is off for the rest of the game, so the move is the bot's
          // own (Maia or the engine), not the next line of the table.
          console.log('[Opening] ' + d.slot.fam + ': left the book after ' + d.played + ' of its own moves (depth drawn ' + d.depth + ')');
          preferredOpeningActive = false;
          mainLineActive = false;
          lichessExplorerActive = false;
          lastBotMoveDetail = 'Left the book after ' + d.played + ' moves (' + d.slot.fam + ')';
        } else if (d.kind === 'line' || d.kind === 'reenter') {
          // Drawn in proportion: on the lines, the opening percentages and the
          // splits at the bot's own branch points; stepping back in, the same
          // among the openings whose roll passed.
          const pick = repPick(d.cands);
          const bestUci = pick ? sqToUci(pick.from, pick.to, pick.promo ? String(pick.promo).toLowerCase() : null) : null;
          if (bestUci) {
            uciMove = bestUci;
            lastBotMoveSource = 'ECO';
            const src = pick.src[0];
            const lineLbl = repLineLabel(R, src);
            const label = '♟ ' + (d.kind === 'reenter' ? 'Back into ' : '') + lineLbl;
            document.getElementById('botStatus').textContent = label;
            lastBotMoveDetail = 'Repertoire' + (d.kind === 'reenter' ? ' (stepped back in)' : '') + ': ' + lineLbl;
            // On the lines from here: the opponent's next move decides whether
            // it stays there (repDecide checks on the bot's next move).
            botRepState.mode = 'line';
            // Scaled to the time control on the clock-based plan; the flat
            // 0.4–1.2 s otherwise (botBookMoveDelayMs).
            const bookDelay = Math.max(0, botBookMoveDelayMs(clockMs) - (Date.now() - _botMoveStartMs));
            await new Promise(r => setTimeout(r, bookDelay));
            if (_myGen !== _botGameGen) return; // game restarted mid-think — discard
            const _tookDraw = await _botAnswerDrawFirst();
            if (_myGen !== _botGameGen) return;
            if (_tookDraw) { botThinking = false; document.getElementById('botStatus').textContent = ''; return; }
            botThinking = false;
            document.getElementById('botStatus').textContent = '';
            if (uciMove && botActive) {
              const mv = uciToSq(uciMove);
              if (mv) {
                const lm = legalMovesFor(mv.from, board, epSq, castling);
                if (lm.includes(mv.to)) {
                  clearGhostPieces();
                  executeMove(mv.from, mv.to, mv.promo || null);
                  const _botSan = gameMovesAlgebraic[gameMovesAlgebraic.length - 1] || null;
                  botRecordMove(uciMove, _botSan);
                  updatePlayerBoxes();
                  const nextMoves = allLegalMoves(board, turn, epSq, castling);
                  if (!nextMoves.length) {
                    gameOverMsg = inCheck(board, turn)
                      ? (turn === 'w' ? 'Black' : 'White') + ' wins by checkmate'
                      : 'Stalemate — draw';
                    gameOver = true;
                    updatePlayerBoxes(); render();
                  }
                }
              }
            }
            return;
          }
        }
        // Nothing to play from the repertoire on this move. It stays on (unless
        // switched off above), so a ticked line one move away later still gets
        // its roll.
      }
      // Fall through to the Main Line if it is on, otherwise the engine.
    }

    if (mainLineActive) {
      // ── Main Line: Lichess/Masters explorer ──────────────────────────────
      // Queried by the moves played, so it takes over from wherever the
      // repertoire left the game — its own opening, or wherever the opponent
      // steered out of it.
      const openingMove = await botGetOpeningMove(botMoveHistory);
      // What that lookup found. Past the book depth it did not ask, and running out
      // of depth is not the human surprising anyone.
      const _bookNow = _openingCache.get(openingCacheKey(botMoveHistory));
      if (_bookNow !== undefined) botNoteBookReply(_bookNow);
      // A book move the board will not play is off book, not a move to sit on:
      // the exit below drops an illegal move without playing anything.
      if (openingMove && _botUciIsLegal(openingMove)) {
        uciMove = openingMove;
        lastBotMoveSource = 'Book';
        const _od = await openingExplorerFetch(botMoveHistory);
        const _m960 = botBook960Mode();
        lastBotMoveDetail = (_m960 === 'top' ? 'Chess960 book (most common move)'
                           : _m960 === 'sample' ? 'Chess960 book (sampled)'
                           : botChatBookStandard() ? 'Book (Lichess, sampled)' : 'Book') +
          (_od && _od.opening && _od.opening.name ? ': ' + _od.opening.name : '');
        _explorerConfidence = explorerConfidenceFromData(_od);
        document.getElementById('botStatus').textContent = botOpeningStatusText(_od);
        // The lookup itself counts toward the move's time (botBookMoveDelayMs).
        const bookDelay = Math.max(0, botBookMoveDelayMs(clockMs, botSurpriseMult()) - (Date.now() - _botMoveStartMs));
        await new Promise(r => setTimeout(r, bookDelay));
        if (_myGen !== _botGameGen) return; // game restarted mid-think — discard
        const _tookDraw = await _botAnswerDrawFirst();
        if (_myGen !== _botGameGen) return;
        if (_tookDraw) { botThinking = false; document.getElementById('botStatus').textContent = ''; return; }
        botThinking = false;
        document.getElementById('botStatus').textContent = '';
        if (uciMove && botActive) {
          const mv = uciToSq(uciMove);
          if (mv) {
            const lm = legalMovesFor(mv.from, board, epSq, castling);
            if (lm.includes(mv.to)) {
              clearGhostPieces();
              executeMove(mv.from, mv.to, mv.promo || null);
              const _botSan = gameMovesAlgebraic[gameMovesAlgebraic.length - 1] || null;
              botRecordMove(uciMove, _botSan);
              // The games behind the move played: the top one, or in a sampled
              // Chess960 book whichever was drawn.
              const _played = _od.moves.find(m => m.uci === uciMove) || _od.moves[0];
              _botLastBookMove = { games: explorerGameCount([_played]), db: _od.db, ply: botMoveHistory.length };
              updatePlayerBoxes();
              const nextMoves = allLegalMoves(board, turn, epSq, castling);
              if (!nextMoves.length) {
                gameOverMsg = inCheck(board, turn)
                  ? (turn === 'w' ? 'Black' : 'White') + ' wins by checkmate'
                  : 'Stalemate — draw';
                gameOver = true;
                updatePlayerBoxes(); render();
              }
            }
          }
        }
        return;
      } else {
        // Off book or past the depth — don't ask again this game. The engine's
        // own book is a separate query (its rating band, not this one's) and
        // finds out for itself.
        mainLineActive = false;
        _explorerConfidence = 0;
      }
    }
    // ── End opening book layer ────────────────────────────────────────────

    // Whatever the last probe left behind belongs to the last position.
    if (typeof sfMoveComplexity !== 'undefined') sfMoveComplexity = null;

    if (botTab === 'sf') {
      // ── Flounder: Stockfish at a target rating ──────────────────────────
      // Sample how much this turn should COST, then play the move nearest that
      // cost. The ladder behind flounderChooseMove is measured against Maia at
      // each rating — 9 points, 756 games, +/-74 — rather than derived from any
      // statistic, because fitting to a statistic (Regan's move-match column)
      // reproduced his numbers exactly and still produced ratings worth about
      // 120 real Elo per 400 labelled.
      uciMove = await botFlounderTurn(fen, clockMs, _botMoveStartMs);

    } else if (botTab === 'maia3') {
      // Pure Maia3 — no LC fallback, SF only if model not downloaded.
      // Temperature cascade matches the LC paths, so the panel's Temperature
      // control (and the Hustler phase override) governs every Maia path —
      // previously this read only #maia3Temp, which the old panel derived
      // from the CP Budget, leaving the visible Temperature slider dead here.
      const m3Temp = botMaiaBaseTemp();
      // Rough think estimate BEFORE inference so the ELO degradation curve
      // uses actual move pace (weaponizer/hustle/fixed included), not the
      // clock/remaining-moves average — same plumbing as the LC paths.
      const m3RoughThinkSec = botThinkTime(null, clockMs, { rough: true }) / 1000;
      let m3Probs = null;
      // Kick off SF complexity probe in parallel with Maia inference (separate workers)
      if (_needsComplexity() && !sfReady) sfInit().catch(() => {}); // warm up SF for next move
      const cplxPromise = (_needsComplexity() && sfReady) ? sfGetComplexity(fen) : null;
      if (botMaiaNetReady()) {
        const savedRating = lcSelectedRating;
        lcSelectedRating = String(pressureEffectiveMaiaEloByThink(m3RoughThinkSec)); // ELO degradation via ctrlA curve
        m3Probs = await maia3GetMoveProbs(fen, undefined, botNet());
        if (m3Probs) { lastBotMoveSource = botNetLabel(); lastBotMoveDetail = (botNet() === 'stoat' ? 'Stoat ' : 'Maia ') + lcSelectedRating; }
        lcSelectedRating = savedRating;
      }
      // Collect complexity result — likely already done while Maia was running
      if (cplxPromise) {
        const cr = await cplxPromise;
        sfCplxScore = cr ? cr.cplx : null;
        sfCplxEval  = cr ? cr.eval  : null;
      } else if (!_needsComplexity()) {
        sfCplxScore = sfCplxEval = null;
      }
      if (m3Probs && Object.keys(m3Probs).length) {
        const effElo = pressureEffectiveMaiaEloByThink(m3RoughThinkSec);
        const allMoves = Object.entries(m3Probs).sort((a,b)=>b[1]-a[1]);
        console.log('[Maia3 FULL] elo:', effElo, 'fen:', fen, 'cplx:', sfCplxScore);
        console.log('[Maia3 FULL] all probs:', allMoves.map(([m,p])=>m+'='+p.toFixed(4)).join(' '));
        const targetDelay = botThinkTime(m3Probs, clockMs);
        const preciseThinkSecM3 = targetDelay / 1000;
        const m3EffTemp = timePressureTempByThink(m3Temp, preciseThinkSecM3);
        const inferenceMs = Date.now() - _botMoveStartMs;
        _botMoveClockMs = clockMs; // clock fallback for the ctrlB cutoff
        _botMoveThinkSec = preciseThinkSecM3; // actual think drives curve B
        const adjTemp = complexityAdjustedTemp(m3EffTemp);
        await _ensureMoveComplexity(fen, m3Probs);
        uciMove = await botPickFromProbs(fen, m3Probs, adjTemp);
        _botMoveThinkSec = null;
        // Pick first, then wait out the rest: the think follows the chosen move.
        const delay = await botWaitOutThink(targetDelay, m3Probs, uciMove, clockMs, _botMoveStartMs);
        console.log('[Maia3 FULL] chose:', uciMove, '| temp:', adjTemp.toFixed(2), '(base:', m3EffTemp.toFixed(2), ')| inf:', inferenceMs, 'ms | extra wait:', delay, 'ms');
      } else {
        // Maia3 not downloaded — Flounder at the rating Maia was asked for.
        // This is the case Flounder was built for: the same rating, no 23MB
        // model. The old code dropped to Stockfish at rating/200 as a "rough
        // mapping", which is the exact substitution the ladder work disproved.
        uciMove = await botFlounderTurn(fen, clockMs, _botMoveStartMs, maia3SelectedRating);
      }

    } else if (botTab === 'maia') {
      // LC Explorer with Maia3 fallback.
      // Skip LC call entirely if we already know we're off-book this game.
      // A Maia temperature from a Lichess chat comes first, as in botMaiaBaseTemp.
      const baseTemp = (botChatMaiaTemp != null && botChatMaiaTemp > 0) ? botChatMaiaTemp
        : window._bcpHustlerTempMode
        ? hustlerPhaseTemp()
        : (typeof botMaiaTempValue !== 'undefined' && botMaiaTempValue > 0)
          ? botMaiaTempValue
          : (parseFloat(document.getElementById('maiaTemp')?.value) || 1.0);

      // Step 1: rough think estimate (no probs yet, entropy defaults to 2) so
      // the ELO degradation curve uses actual move pace, not clock/40 average.
      const roughThinkSec = botThinkTime(null, clockMs, { rough: true }) / 1000;

      let probs = null;
      // Start complexity probe before LC/Maia calls — runs in parallel on sfWorker
      if (_needsComplexity() && !sfReady) sfInit().catch(() => {});
      const cplxPromiseMaia = (_needsComplexity() && sfReady) ? sfGetComplexity(fen) : null;
      if (lichessExplorerActive) {
        probs = await maiaGetMoveProbs(fen);
        if (probs && Object.keys(probs).length) {
          lastBotMoveSource = 'LC Explorer';
          lastBotMoveDetail = 'Opening explorer';
        } else {
          lichessExplorerActive = false; // off-book — don't call again this game
          _explorerConfidence = 0;
          probs = null;
        }
      }
      if (!probs && botMaiaNetReady()) {
        // Step 2: query Maia at ELO degraded by the rough think time
        const savedRatingM = lcSelectedRating;
        lcSelectedRating = String(pressureEffectiveMaiaEloByThink(roughThinkSec));
        probs = await maia3GetMoveProbs(fen, undefined, botNet());
        if (probs) { lastBotMoveSource = botNetLabel(); lastBotMoveDetail = (botNet() === 'stoat' ? 'Stoat ' : 'Maia ') + lcSelectedRating; }
        lcSelectedRating = savedRatingM;
      }
      // Collect complexity result — should be done by now
      if (cplxPromiseMaia) {
        const cr = await cplxPromiseMaia;
        sfCplxScore = cr ? cr.cplx : null;
        sfCplxEval  = cr ? cr.eval  : null;
      } else if (!_needsComplexity()) {
        sfCplxScore = sfCplxEval = null;
      }
      if (probs && Object.keys(probs).length) {
        // Step 3: precise think time now that we have entropy from real probs
        const targetDelay = botThinkTime(probs, clockMs, { book: lastBotMoveSource === 'LC Explorer' });
        const preciseThinkSec = targetDelay / 1000;
        // Step 4: pressure curves keyed on actual think time, not clock average
        const effectiveTemp = timePressureTempByThink(baseTemp, preciseThinkSec);
        _botMoveClockMs = clockMs;
        _botMoveThinkSec = preciseThinkSec;
        await _ensureMoveComplexity(fen, probs);
        uciMove = await botPickFromProbs(fen, probs, complexityAdjustedTemp(effectiveTemp));
        _botMoveThinkSec = null;
        // Pick first, then wait out the rest: the think follows the chosen move.
        await botWaitOutThink(targetDelay, probs, uciMove, clockMs, _botMoveStartMs);
      } else {
        // Off book with no Maia model to hand over to: Flounder at the rating
        // on the dial, the same substitution the pure Maia 3 path makes.
        //
        // This used to read lcFallbackLevel() — a 1–20 slider in the old
        // sidebar that the builder never writes — so an LC+Maia 2000 bot
        // without the model dropped to about 1060 the moment the book ran dry.
        uciMove = await botFlounderTurn(fen, clockMs, _botMoveStartMs, maia3SelectedRating);
      }

    } else if (botTab === 'lcsf') {
      // LC Explorer with Stockfish fallback.
      // Skip LC call entirely if we already know we're off-book this game.
      const lcsfTemp = window._bcpHustlerTempMode
        ? hustlerPhaseTemp()
        : (typeof botMaiaTempValue !== 'undefined' && botMaiaTempValue > 0)
          ? botMaiaTempValue
          : (parseFloat(document.getElementById('maiaTemp')?.value) || 1.0);
      const roughThinkSecLcsf = botThinkTime(null, clockMs, { rough: true }) / 1000;
      // SF probe in parallel with the explorer fetch — needed here for
      // stalemate-seek (which lives outside the personality section, greyed
      // for LC+SF).
      if (_needsComplexity() && !sfReady) sfInit().catch(() => {});
      const cplxPromiseLcsf = (_needsComplexity() && sfReady) ? sfGetComplexity(fen) : null;
      let lcsfProbs = null;
      if (lichessExplorerActive) {
        const savedRating = lcSelectedRating;
        lcSelectedRating = lcsfSelectedRating;
        lcsfProbs = await maiaGetMoveProbs(fen);
        lcSelectedRating = savedRating;
        if (lcsfProbs && Object.keys(lcsfProbs).length) {
          lastBotMoveSource = 'LC Explorer';
          lastBotMoveDetail = 'Opening explorer';
        } else {
          lichessExplorerActive = false; // off-book — don't call again this game
          _explorerConfidence = 0;
          lcsfProbs = null;
        }
      }
      if (cplxPromiseLcsf) {
        const cr = await cplxPromiseLcsf;
        sfCplxScore = cr ? cr.cplx : null;
        sfCplxEval  = cr ? cr.eval  : null;
      } else if (!_needsComplexity()) {
        sfCplxScore = sfCplxEval = null;
      }
      if (lcsfProbs && Object.keys(lcsfProbs).length) {
        const targetDelay = botThinkTime(lcsfProbs, clockMs, { book: true });   // always a book move here
        const preciseThinkSecLcsf = targetDelay / 1000;
        const lcsfEffTemp = timePressureTempByThink(lcsfTemp, preciseThinkSecLcsf);
        const inferenceMs = Date.now() - _botMoveStartMs;
        const delay = Math.max(0, targetDelay - inferenceMs);
        if (delay > 0) await new Promise(r => setTimeout(r, delay));
        _botMoveClockMs = clockMs;
        _botMoveThinkSec = preciseThinkSecLcsf;
        await _ensureMoveComplexity(fen, lcsfProbs);
        // complexityAdjustedTemp was missing here alone, so Front-runner /
        // Swindler did nothing while a Flounder + book bot was still in book.
        uciMove = await botPickFromProbs(fen, lcsfProbs, complexityAdjustedTemp(lcsfEffTemp));
        _botMoveThinkSec = null;
      } else {
        // Off book: exactly the Flounder engine's own move — same dial, same
        // Variety, same curves, same timing. See botFlounderTurn for what this
        // path used to skip.
        uciMove = await botFlounderTurn(fen, clockMs, _botMoveStartMs);
      }

    } else if (botTab === 'hybrid') {
      // The book sits IN FRONT of the blend, not inside it. A slot is a choice
      // of engine; the book is a different source of moves altogether, so it is
      // consulted before any slot is drawn and hands over for good the moment
      // the position leaves the database. Personality still applies — the
      // explorer returns a distribution, which is exactly what the attractors
      // reshape.
      if (botEngineBook && lichessExplorerActive) {
        const bookProbs = await maiaGetMoveProbs(fen);
        if (bookProbs && Object.keys(bookProbs).length) {
          lastBotMoveSource = 'LC Explorer';
          lastBotMoveDetail = 'Opening explorer';
          // The complexity probe every other distribution path runs, for the
          // same readers: Front-runner/Swindler, stalemate-seeking, custom
          // controls gated on winning/losing. This
          // path had none, so those read whatever an earlier move left behind.
          if (_needsComplexity()) {
            if (!sfReady) { try { await sfInit(); } catch (e) {} }
            const cr = sfReady ? await sfGetComplexity(fen) : null;
            sfCplxScore = cr ? cr.cplx : null;
            sfCplxEval  = cr ? cr.eval  : null;
          } else {
            sfCplxScore = sfCplxEval = null;
          }
          const targetDelay = botThinkTime(bookProbs, clockMs, { book: true });
          const preciseThinkSecBk = targetDelay / 1000;
          const bkTemp = complexityAdjustedTemp(
            timePressureTempByThink(botMaiaBaseTemp(), preciseThinkSecBk));
          const spent = Date.now() - _botMoveStartMs;
          const wait  = Math.max(0, targetDelay - spent);
          if (wait > 0) await new Promise(r => setTimeout(r, wait));
          _botMoveClockMs  = clockMs;
          _botMoveThinkSec = preciseThinkSecBk;
          await _ensureMoveComplexity(fen, bookProbs);
          uciMove = await botPickFromProbs(fen, bookProbs, bkTemp);
          _botMoveThinkSec = null;
        } else {
          lichessExplorerActive = false;   // off book — do not ask again this game
          _explorerConfidence = 0;
        }
      }
      const slots = botHybridSlots.filter(s => s.weight > 0);
      if (!uciMove && slots.length) {
        const total = slots.reduce((s, sl) => s + sl.weight, 0);
        let r2 = Math.random() * total;
        let chosen = slots[slots.length - 1];
        for (const sl of slots) { r2 -= sl.weight; if (r2 <= 0) { chosen = sl; break; } }
        // Started for the slots that use it, but a blend whose slots are all
        // Maia must not wait on it: when Stockfish couldn't start, this threw,
        // and every move of a two-Maia blend (Drunken Master) became the last
        // resort although neither slot needs Stockfish.
        try { await sfInit(); } catch (e) {}
        if (chosen.type === 'maia') {
          // Maia slot = the Maia3 neural model at the slot's own ELO.
          // (Previously this called the Lichess explorer and fell back to
          // Stockfish, so "hybrid Maia" never actually used Maia3.)
          // Same temperature cascade as every other Maia path — the panel
          // promises "the Temperature setting applies to every Maia slot".
          const m3Temp = window._bcpHustlerTempMode
            ? hustlerPhaseTemp()
            : (typeof botMaiaTempValue !== 'undefined' && botMaiaTempValue > 0)
              ? botMaiaTempValue
              : parseFloat(document.getElementById('maia3Temp')?.value || '1.0');
          const slotElo = chosen.elo || (chosen.level ? chosen.level * 200 : maia3SelectedRating);
          // Same think-time plumbing as the other Maia paths: rough estimate
          // drives the slot's curve-A drop; the SF probe (chaos/compwin temp,
          // stalemate-seek, result-gated custom controls)
          // runs in parallel with the inference. sfInit() ran just above.
          const hybRoughThinkSec = botThinkTime(null, clockMs, { rough: true }) / 1000;
          const cplxPromiseHyb = (_needsComplexity() && sfReady) ? sfGetComplexity(fen) : null;
          let probs = null;
          if (_maiaReady) {
            const savedRating = lcSelectedRating;
            lcSelectedRating = String(pressureSlotEloByThink(slotElo, hybRoughThinkSec));
            try { probs = await maia3GetMoveProbs(fen); } catch(e) {}
            if (probs && Object.keys(probs).length) {
              lastBotMoveSource = 'Maia3';
              lastBotMoveDetail = 'Maia ' + lcSelectedRating;
            }
            lcSelectedRating = savedRating;
          }
          if (cplxPromiseHyb) {
            const cr = await cplxPromiseHyb;
            sfCplxScore = cr ? cr.cplx : null;
            sfCplxEval  = cr ? cr.eval  : null;
          } else if (!_needsComplexity()) {
            sfCplxScore = sfCplxEval = null;
          }
          if (probs && Object.keys(probs).length) {
            const targetDelay = botThinkTime(probs, clockMs);
            const preciseThinkSecHyb = targetDelay / 1000;
            const effectiveTemp = complexityAdjustedTemp(
              timePressureTempByThink(m3Temp, preciseThinkSecHyb));
            _botMoveClockMs = clockMs;
            _botMoveThinkSec = preciseThinkSecHyb;
            await _ensureMoveComplexity(fen, probs);
            uciMove = await botPickFromProbs(fen, probs, effectiveTemp);
            _botMoveThinkSec = null;
            // Pick first, then wait out the rest: the think follows the chosen move.
            await botWaitOutThink(targetDelay, probs, uciMove, clockMs, _botMoveStartMs);
          } else {
            // Maia3 not downloaded or failed — Flounder at the slot's own ELO,
            // which keeps the blend's identity intact instead of replacing one
            // slot with an unrated engine.
            uciMove = await botFlounderTurn(fen, clockMs, _botMoveStartMs, slotElo);
          }
        } else {
          // A Flounder slot is a rating, exactly like a Maia slot, so it
          // degrades under time pressure through the same curve every other
          // rating uses rather than through skill-level arithmetic — and now
          // through the same turn as the Flounder engine itself, which also
          // gives a slot the complexity probe, stalemate-seeking and blink.
          // (It used to wait out its think time BEFORE a probe that itself
          // takes a few hundred ms, so every Flounder slot ran long.)
          const slotFlounderElo = (chosen.elo != null && chosen.elo > 0)
            ? chosen.elo : flounderEloFromLegacyLevel(chosen.level);
          uciMove = await botFlounderTurn(fen, clockMs, _botMoveStartMs, slotFlounderElo);
        }
      }
    }
  } catch(e) {
    console.warn('Bot move error:', e);
  }

  // Stale check AFTER every engine await: a restart bumped the generation, so
  // this reply belongs to a dead game — leave the new game's state alone.
  if (_myGen !== _botGameGen) return;
  // A Lichess draw offer is answered before the move that would decline it.
  const _tookDraw = await _botAnswerDrawFirst();
  if (_myGen !== _botGameGen) return;
  if (_tookDraw) {
    botThinking = false;
    document.getElementById('botStatus').textContent = '';
    return;
  }

  // LAST RESORT. Every engine path can come back empty: Stockfish failed to
  // load, or each search ran out of time on a slow device. Nothing retries a
  // turn, so an empty one used to freeze the game for good — silently, and on
  // Lichess until the bot lost on time. Any legal move beats that; the warning
  // says why the bot is playing one. botThinking stays set through it, since
  // its quick search is a wait another botMakeMove must not slip into.
  //
  // A pick the board will not play is the same empty turn, and it was harder to
  // see: the legality check below skipped it with no error and a blank status.
  let _lastResortWhy;
  if (uciMove && botActive && !gameOver && turn === botColor && !_botUciIsLegal(uciMove)) {
    console.warn('[engine] pick ' + uciMove + ' (' + lastBotMoveSource + ') is not legal in ' + fen);
    uciMove = null;
    _lastResortWhy = 'The bot chose a move the board wouldn’t accept, so it played a quick move instead.';
  }
  if (!uciMove && botActive && !gameOver && turn === botColor) {
    uciMove = await _botLastResortMove(fen, _lastResortWhy);
    if (_myGen !== _botGameGen) return;
  }
  botThinking = false;
  document.getElementById('botStatus').textContent = '';
  // What the engine's checks cost this turn, on the move's log line: "checked
  // 12 moves in 2.3 s (expected 2.1 s)". The count is the candidates the
  // personality had to score, so it varies move to move.
  const _checks = (typeof sfTurnChecksText === 'function') ? sfTurnChecksText() : '';
  if (_checks) lastBotMoveDetail = (lastBotMoveDetail ? lastBotMoveDetail + ', ' : '') + _checks;

  if (uciMove && botActive) {
    const mv = uciToSq(uciMove);
    if (mv) {
      const lm = legalMovesFor(mv.from, board, epSq, castling);
      if (lm.includes(mv.to)) {
        clearGhostPieces();
        executeMove(mv.from, mv.to, mv.promo || null);
        // botRecordMove(uciMove); // Phase 1: track bot's move
        botRecordMove(uciMove, gameMovesAlgebraic[gameMovesAlgebraic.length - 1] || null); // Phase 1: track bot's move
        updatePlayerBoxes();
        // Check for game over
        const nextMoves = allLegalMoves(board, turn, epSq, castling);
        if (!nextMoves.length) {
          if (inCheck(board, turn)) {
            gameOverMsg = (turn === 'w' ? 'Black' : 'White') + ' wins by checkmate';
          } else {
            gameOverMsg = 'Stalemate — draw';
          }
          gameOver = true;
          updatePlayerBoxes(); render();
        } else if (botOfferDraws) {
          // A draw-offering personality checks the position after its move
          setTimeout(botMaybeOfferDraw, 700);
        }
      }
    }
  }
}

// ── Ghost piece rendering ────────────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════
// GHOST PIECE SYSTEM — clean minimal rewrite
// One sfGhostWorker call per hover square. No caching. No Maia. No shared state.
// ═══════════════════════════════════════════════════════════════════════════

function clearGhostPieces() {
  if (ghostCtx && ghostCv) ghostCtx.clearRect(0, 0, ghostCv.width, ghostCv.height);
}

// Ghost is enabled when the soloGhostDepth dropdown is not "Off"
function ghostEnabled() {
  // Not during a LIVE 2-player game: engine-suggested replies would undercut
  // the "shared vision, own calculation" premise of human-vs-human play.
  // Only the in-progress game is gated — merely holding a room code (waiting
  // in the lobby, or exploring after the game ends) must not disable ghosts.
  if (typeof mpRoomId !== 'undefined' && mpRoomId &&
      typeof mpMode !== 'undefined' && mpMode === 'ingame' && !gameOver) return false;
  var sel = document.getElementById('soloGhostDepth');
  if (!sel) return true; // default on if no selector
  return sel.value === 'maia' || parseInt(sel.value) > 0;
}

// 'maia' (Maia3 2600 + 1500) or 'sf' (Stockfish at ghostDepth())
function ghostMode() {
  var sel = document.getElementById('soloGhostDepth');
  return (sel && sel.value === 'maia') ? 'maia' : 'sf';
}

function ghostDepth() {
  var sel = document.getElementById('soloGhostDepth');
  return sel ? Math.max(4, Math.min(12, parseInt(sel.value) || 8)) : 8;
}

// Run Maia3 inference at a specific Elo. lcSelectedRating is the global the
// inference reads its conditioning from — save/restore around the call.
async function ghostMaiaProbs(fen, elo) {
  var saved = lcSelectedRating;
  lcSelectedRating = String(elo);
  try { return await maia3GetMoveProbs(fen); }
  catch(e) { return null; }
  finally { lcSelectedRating = saved; }
}

// Top-N moves from a probs dict, sorted descending: [[uci, prob], ...]
function ghostTopMoves(probs) {
  return Object.entries(probs).sort(function(a, b) { return b[1] - a[1]; });
}

// Dropdown onchange — when Maia is picked, start the worker (cache check only;
// the 23MB download stays an explicit user action in the bot panel) and show
// a hint if the model isn't available yet.
function ghostModeChanged() {
  clearGhostPieces();
  var hint = document.getElementById('ghostMaiaHint');
  if (ghostMode() !== 'maia') {
    if (hint) hint.style.display = 'none';
    return;
  }
  if (typeof maiaInit === 'function') maiaInit();
  // Give the cache check a moment before declaring the model missing
  setTimeout(function() {
    if (!hint || ghostMode() !== 'maia') return;
    var ready = typeof _maiaReady !== 'undefined' && _maiaReady;
    hint.style.display = ready ? 'none' : '';
  }, 1500);
}

// The one active ghost request — cancel previous if hovering a new square
var _ghostRequestId = 0;
var _ghostFromSq = -1;

async function ghostShowForSquare(fromSq, toSq) {
  // Only show ghosts when human's turn
  if (botActive && botThinking) return;
  if (botActive) {
    var bc = botPlayerColor === 'white' ? 'b' : 'w';
    if (turn === bc) return;
  }

  // Warn if the selected ghost engine isn't loaded
  var _gm = ghostMode();
  if (_gm === 'maia') {
    var _ms = (typeof _maiaStatus !== 'undefined') ? _maiaStatus : 'idle';
    if (!(typeof _maiaReady !== 'undefined' && _maiaReady)) {
      if (_ms === 'no-cache' || _ms === 'idle') {
        if (typeof showEngineWarning === 'function')
          showEngineWarning('⚠ Maia 3 model not downloaded. Open the bot panel to download it.');
      }
      return; // nothing to show
    }
  } else if (_gm === 'sf') {
    if (!sfGhostReady) {
      // sfGhostInit will be called below; just make sure we don't warn every frame
      // Only warn if the worker hasn't been created yet
      if (!sfGhostWorker && typeof showEngineWarning === 'function') {
        showEngineWarning('⚠ Stockfish ghost engine is loading…');
      }
    }
  }

  clearGhostPieces();

  // Validate it's a legal move — always use real board/epSq, never preview state
  var realBoard = board; // board is always the real position
  if (toSq !== fromSq) {
    var lm = legalMovesFor(fromSq, realBoard, epSq, castling);
    if (!lm.includes(toSq)) return;
  }

  // Build position after hypothetical move (Q for pawn promotion — only for FEN)
  var hypBoard = (toSq === fromSq) ? realBoard : applyMove(fromSq, toSq, realBoard, epSq, 'Q');
  var hypTurn  = turn === 'w' ? 'b' : 'w';
  var hypFen   = boardToFen(hypBoard, hypTurn, castling, -1);

  // Tag this request so stale responses don't draw
  var myId = ++_ghostRequestId;

  // ── Maia mode: one inference at 2600 (blue), one at 1500 (purple) ─────────
  // Falls back to Stockfish below if the model isn't downloaded/ready.
  if (ghostMode() === 'maia' && typeof _maiaReady !== 'undefined' && _maiaReady) {
    var probsHi = await ghostMaiaProbs(hypFen, 2600);
    if (myId !== _ghostRequestId) return;
    var probsLo = await ghostMaiaProbs(hypFen, 1500);
    if (myId !== _ghostRequestId) return;
    if (!probsHi || !probsLo) return;

    var topHi = ghostTopMoves(probsHi);
    var topLo = ghostTopMoves(probsLo);
    if (!topHi.length) return;

    var uciHi = topHi[0][0];
    var mvHi = uciToSq(uciHi);
    if (!mvHi || mvHi.from == null || mvHi.to == null) return;
    _drawGhostReply(hypBoard, mvHi.from, mvHi.to, 0);

    // Second ghost: 1500's top move; when both Elos agree, fall back to
    // 1500's runner-up — but only if it's plausible (>10%). When the top
    // move is near-forced, one ghost is the honest display.
    var uciLo = topLo.length ? topLo[0][0] : null;
    if (uciLo === uciHi) {
      uciLo = (topLo.length > 1 && topLo[1][1] > 0.10) ? topLo[1][0] : null;
    }
    if (uciLo) {
      var mvLo = uciToSq(uciLo);
      if (mvLo && mvLo.from != null && mvLo.to != null &&
          !(mvLo.from === mvHi.from && mvLo.to === mvHi.to)) {
        _drawGhostReply(hypBoard, mvLo.from, mvLo.to, 1);
      }
    }
    return;
  }
  // Maia selected but model not ready — start loading it (no-op if cached or
  // already in flight) and use Stockfish for this hover.
  if (ghostMode() === 'maia' && typeof maiaInit === 'function') maiaInit();

  // ── Stockfish mode ─────────────────────────────────────────────────────────
  // Init ghost SF worker if needed (fetch once, reuse)
  try {
    await sfGhostInit();
  } catch(e) {
    console.warn('Ghost SF init failed:', e);
    return;
  }

  if (myId !== _ghostRequestId) return; // superseded

  var uci1 = await sfGhostGetMove(hypFen, ghostDepth());

  if (myId !== _ghostRequestId) return;
  if (!uci1) return;

  var mv1 = uciToSq(uci1);
  if (!mv1 || mv1.from == null || mv1.to == null) return;

  // Draw first response (more opaque — primary suggestion)
  _drawGhostReply(hypBoard, mv1.from, mv1.to, 0);

  // Fetch second response, explicitly excluding first move via UCI searchmoves
  var uci2 = await sfGhostGetMove(hypFen, ghostDepth(), uci1, hypBoard, hypTurn, -1, castling);

  if (myId !== _ghostRequestId) return;

  if (uci2 && uci2 !== uci1) {
    var mv2 = uciToSq(uci2);
    if (mv2 && mv2.from != null && mv2.to != null &&
        !(mv2.from === mv1.from && mv2.to === mv1.to)) {
      // Draw second response (more transparent — secondary suggestion)
      _drawGhostReply(hypBoard, mv2.from, mv2.to, 1);
    }
  }
}

// The two ghosts' looks: the first choice stronger and outlined blue, the
// second fainter and outlined purple. One table, so the tour's demonstration
// of them (_tourGhostDemoStart) can only ever look like the real thing.
var GHOST_STYLES = [
  { alpha: 0.50, outline: 'rgba(74,159,212,0.90)' },
  { alpha: 0.25, outline: 'rgba(180,140,255,0.60)' },
];
function _drawGhostReply(bd, fromSq, toSq, rank) {
  var st = GHOST_STYLES[rank] || GHOST_STYLES[0];
  _drawGhost(bd, fromSq, toSq, st.alpha, st.outline);
}

function _drawGhost(bd, fromSq, toSq, alpha, outlineColor) {
  if (!ghostCtx || !ghostCv) return;
  if (typeof piecesHidden === 'function' && piecesHidden()) return;
  var piece = bd[fromSq];
  if (!piece) return;

  var setKey = (currentPieceSet === 'unicode' ? 'staunton' : currentPieceSet);
  var img = pieceImgCache[setKey + piece.color + piece.piece];
  if (!img || !img.complete) return;

  var destAlpha = alpha || 0.45;
  var origAlpha = destAlpha * 0.4;
  var outline   = outlineColor || 'rgba(74,159,212,0.85)';

  // Logical space, NOT ghostCv.width -- the backing store is now the device
  // resolution (up to 2048) while the ghost context carries a matching scale
  // transform, so deriving SQ from the raster would draw pieces ~3x oversized.
  var SQ  = BOARD_LOGICAL / 8;

  function sqXY(sq) {
    var r = Math.floor(sq / 8), c = sq % 8;
    // Same one answer the board itself uses — a bare boardFlipped here left the
    // ghosts on the unflipped squares when the view was turned round.
    if (boardViewFlipped()) { r = 7 - r; c = 7 - c; }
    return { x: c * SQ, y: r * SQ };
  }

  // Destination: ghost with colored outline
  var dest = sqXY(toSq);
  ghostCtx.save();
  ghostCtx.globalAlpha = destAlpha;
  ghostCtx.drawImage(img, dest.x, dest.y, SQ, SQ);
  ghostCtx.restore();
  ghostCtx.save();
  ghostCtx.strokeStyle = outline;
  ghostCtx.lineWidth = 2.5;
  ghostCtx.strokeRect(dest.x + 1, dest.y + 1, SQ - 2, SQ - 2);
  ghostCtx.restore();

  // Origin: faint ghost (piece is leaving)
  var orig = sqXY(fromSq);
  ghostCtx.save();
  ghostCtx.globalAlpha = origAlpha;
  ghostCtx.drawImage(img, orig.x, orig.y, SQ, SQ);
  ghostCtx.restore();
}

// ── Ghost reply delay ────────────────────────────────────────────────────────
// Ghost replies used to appear the instant you crossed into a square, on top
// of the overlays you moved there to read. The board's own indicators are the
// thing being taught; the engine's opinion is a second opinion, and arriving
// first it pre-empts your own assessment. The pause gives you time to look
// before being told.
var GHOST_DELAY_MS = 1500;
var _ghostDelayTimer = null;

function _ghostCancelPending() {
  if (_ghostDelayTimer) { clearTimeout(_ghostDelayTimer); _ghostDelayTimer = null; }
}

// Called from existing canvas mousemove handler
function ghostOnMouseMove(hSq) {
  if (!ghostEnabled()) { _ghostCancelPending(); clearGhostPieces(); return; }
  // Square-change gating is handled at the call site (inside sq!==hoverSq/dragOver gates)
  // so this function is only called once per new square.
  var fromSq = (dragFrom >= 0) ? dragFrom : selSq;
  // In confirm mode a parked piece has released both dragFrom and selSq while
  // still showing a live preview, so fall back to the preview's own origin —
  // otherwise parking the piece silently killed its ghosts.
  if (fromSq < 0 && typeof awaitingConfirm !== 'undefined' && awaitingConfirm) fromSq = premoveFrom;
  if (fromSq < 0) { _ghostCancelPending(); clearGhostPieces(); return; }
  // Skip if bot's turn
  if (botActive) {
    var bc = botPlayerColor === 'white' ? 'b' : 'w';
    if (turn === bc) { _ghostCancelPending(); clearGhostPieces(); return; }
  }
  botLastHoverSq = hSq;
  _ghostFromSq = fromSq;

  // Moving to a new square restarts the wait and drops whatever was drawn for
  // the old one, so a stale ghost never lingers over a different square.
  _ghostCancelPending();
  _ghostRequestId++;
  clearGhostPieces();
  var _f = fromSq, _h = hSq;
  _ghostDelayTimer = setTimeout(function() {
    _ghostDelayTimer = null;
    // Re-check: the piece may have been dropped or committed while we waited.
    if (!ghostEnabled()) return;
    if (botLastHoverSq !== _h) return;
    ghostShowForSquare(_f, _h);
  }, GHOST_DELAY_MS);
}

// Called from existing canvas mousedown handler
function ghostOnMouseDown(sq) {
  if (!ghostEnabled()) return;
  _ghostCancelPending();
  _ghostFromSq = sq; // set immediately (before 15ms delay fires)
  _ghostRequestId++; // cancel any in-flight request
  botLastHoverSq = -1; // reset so first hover fires
  clearGhostPieces();
}

// Called from existing canvas mouseup handler  
function ghostOnMouseUp() {
  _ghostRequestId++; // cancel any in-flight request
  botLastHoverSq = -1; // reset hover tracking
  setTimeout(function() {
    // A parked piece in confirm mode still has a live preview on the board, so
    // its ghosts must survive the release that parked it.
    if (typeof awaitingConfirm !== 'undefined' && awaitingConfirm) return;
    if (selSq < 0 && dragFrom < 0) {
      _ghostCancelPending();
      _ghostFromSq = -1;
      clearGhostPieces();
    }
  }, 80);
}

// Legacy alias kept so botPostMoveHook still compiles
function ghostIsEnabled() { return ghostEnabled(); }
function ghostSoloDepth() { return ghostDepth(); }

// ── Bot premove ──────────────────────────────────────────────────────────────
// Speed-chess premoving, and the reason to practice against it: a bot that
// premoves has committed to a reply before seeing your move, so a move it did
// not predict can walk its piece into a losing square. Users set traps against
// this. The bot guesses your move with Maia (top move from the CURRENT
// position), applies it hypothetically, then asks Maia what IT should play in
// that predicted position — and locks that answer in. When you actually move,
// the locked reply fires instantly whatever you played, exactly like a human
// premove, and is abandoned only if it turned out illegal.
//
// Config (all from the bot panel — no hidden paths):
//   botPremoveEnabled  master on/off
//   botPremoveRatePct  % of eligible turns it premoves (0-100)
//   botPremoveMinPct   only premove when Maia's prediction is at least this
//                      confident — models a human premoving only on "obvious" replies
//   botPremoveOnlyLowClock
//                      master gate: only premove during a time scramble. Two
//                      independent triggers sit under it, and EITHER one arms
//                      the premove:
//   botPremoveOppClockSecs
//                      the OPPONENT is under this many seconds — premove to
//                      keep the clock running on them and play for the flag.
//                      This is the aggressive trigger: humans premove hardest
//                      when the opponent is about to flag, because every
//                      instant reply costs the opponent time they don't have.
//                      0 = trigger off.
//   botPremoveClockSecs
//                      the BOT ITSELF is under this many seconds — premove out
//                      of its own desperation. 0 = trigger off.
//   botPremoveBustDelayMs
//                      extra think time after the human busts a premove — the
//                      "didn't see that coming" stall, and the clock reward for
//                      setting the trap
var botPremoveEnabled       = false;
var botPremoveRatePct       = 80;
var botPremoveMinPct        = 95;
var botPremoveOnlyLowClock  = false;
var botPremoveOppClockSecs  = 30;
var botPremoveClockSecs     = 30;
var botPremoveBustDelayMs   = 2000;

// Set when a premove is busted; consumed by the next botThinkTime() call
var _botPremoveBusted = false;

// The locked-in premove: {uci, from, to, promo, predictedUci, confidence} | null
var botActivePremove = null;
// Generation guard — a premove computed for a superseded position must never fire
var _botPremoveGen = 0;
// Per-game telemetry so the user can see whether their traps are landing
var botPremoveStats = { armed: 0, fired: 0, busted: 0 };

function botPremoveReset() {
  botActivePremove = null;
  _botPremoveGen++;
  _botPremoveBusted = false;  // a pending tax must not carry into a new game
  botPremoveStats = { armed: 0, fired: 0, busted: 0 };
  botPremoveUpdateBadge();
}

// Does the bot premove on this turn? Rolls the rate and checks clock gating.
function botPremoveShouldArm() {
  if (!botPremoveEnabled || !botActive || gameOver) return false;
  // Maia is the predictor — without the model there is no premove.
  if (!botMaiaNetReady()) return false;
  if (botPremoveOnlyLowClock) {
    // Two independent triggers; EITHER one arms the premove.
    //   • opponent low  → premove to keep their clock burning and play for the
    //                     flag (the aggressive reason humans premove)
    //   • bot low       → premove out of its own time desperation
    // Both clocks read null in untimed games, where neither can ever fire, so
    // the bot simply doesn't premove there.
    var oppMs = (typeof botOppClockMs !== 'undefined') ? botOppClockMs : null;
    var ownMs = botClockMs();
    var oppLow = botPremoveOppClockSecs > 0 && oppMs !== null && isFinite(oppMs) &&
                 oppMs / 1000 <= botPremoveOppClockSecs;
    var ownLow = botPremoveClockSecs > 0 && ownMs !== null && isFinite(ownMs) &&
                 ownMs / 1000 <= botPremoveClockSecs;
    if (!oppLow && !ownLow) return false;
  }
  return Math.random() * 100 < botPremoveRatePct;
}

// The rating a premove is computed at — both the guess at the human's reply and
// the bot's committed answer — or { skip: true } when this turn's move would not
// come from Maia at all.
//
// Maia reads its rating from the lcSelectedRating global, which the normal move
// paths set around each inference and put back. The premove path never set it,
// so a Maia 2200 bot premoved with Maia at 1200 (the global's resting default),
// and an LC+Maia bot premoved at its BOOK rating. The rating is now passed
// straight to the inference instead of borrowing the global, which also keeps a
// premove computed while the bot's own move is in flight from disturbing it.
//
// A Flounder bot has no distribution to premove from (the panel greys the
// section out for it), and a blend premoves only on the turns it deals to a
// Maia slot — at that slot's rating — so a premove never plays an engine the
// blend was not going to play.
//
// A premove is worked out while the opponent thinks and fired the instant they
// move: a human premoving has had the opponent's whole think to see it coming,
// and only does it on a reply that is all but forced (the Min confidence
// default is 95%). So it is played at the rating and temperature the
// time-pressure curves give for PREMOVE_THINK_SEC of thought, 5 s — the same
// curves every other move reads. It was 1 s until Nov 10 2026, when Curve A
// became the Regan model for each Lichess game's clock: at 1 s a bot playing
// like 1775 premoved like Maia 1060 in 10+5. Where time pressure does not apply
// (no clock, or a Fixed / Instantaneous / Mirror pace) that is simply the bot's
// own rating.
const PREMOVE_THINK_SEC = 5;
function botPremoveRating() {
  var tab = (typeof botTab !== 'undefined') ? botTab : null;
  if (tab === 'sf' || tab === 'lcsf') return { skip: true };
  if (tab === 'hybrid') {
    var slots = ((typeof botHybridSlots !== 'undefined') ? botHybridSlots : [])
      .filter(function(s) { return s.weight > 0; });
    if (!slots.length) return { skip: true };
    var total = slots.reduce(function(a, s) { return a + s.weight; }, 0);
    var r = Math.random() * total, chosen = slots[slots.length - 1];
    for (var i = 0; i < slots.length; i++) { r -= slots[i].weight; if (r <= 0) { chosen = slots[i]; break; } }
    if (chosen.type !== 'maia') return { skip: true };
    return { elo: chosen.elo ? pressureSlotEloByThink(chosen.elo, PREMOVE_THINK_SEC) : undefined };
  }
  // Outside the app (the unit-test VM) there is no rating to read; the stubbed
  // inference ignores it anyway.
  return { elo: (typeof maia3SelectedRating !== 'undefined')
                ? pressureEffectiveMaiaEloByThink(PREMOVE_THINK_SEC) : undefined };
}

// The arming in flight, if any. botMakeMove waits for it: arming shapes the
// reply through the same pipeline and guards a normal move uses, and those
// keep per-move state (was this pick reshaped by personality? verified within
// the Budget?) in module globals, so the two must not interleave. It also means
// a premove still being worked out when the human moves gets to finish and
// fire, instead of racing a second, fresh think for the same turn.
var _botPremoveArming = null;
const PREMOVE_ARM_WAIT_MS = 8000;   // never let a stuck arming hold the bot's move

// Compute and arm a premove. Called right after the bot's own move completes,
// while the human is on move. Never blocks the human: fully async, and the
// human moving mid-computation just discards the result via the gen guard.
async function botPremoveArm() {
  if (!botPremoveShouldArm()) return;
  var pmRating = botPremoveRating();
  if (pmRating.skip) return;
  var run = _botPremoveArmRun(pmRating);
  _botPremoveArming = run;
  try { await run; }
  finally { if (_botPremoveArming === run) _botPremoveArming = null; }
}

async function _botPremoveArmRun(pmRating) {
  var myGen = ++_botPremoveGen;
  var myGameGen = _botGameGen;

  try {
    var humanColor = botPlayerColor === 'white' ? 'w' : 'b';
    if (turn !== humanColor) return; // not the human's move — nothing to predict

    var _fullmove = Math.floor((typeof gameMovesAlgebraic !== 'undefined' ? gameMovesAlgebraic.length : 0) / 2) + 1;

    // Snapshot the position we are arming FOR. Two Maia inferences run below,
    // and the human can move at any point during them — after which the live
    // globals describe a different position. Everything from here on must read
    // this snapshot, never the globals, or the premove gets computed from a
    // board the prediction was never based on.
    var snapBoard    = Object.assign({}, board);   // board is an object, not an array
    var snapCastling = { wK: castling.wK, wQ: castling.wQ, bK: castling.bK, bQ: castling.bQ };
    var snapEp       = epSq;
    var snapTurn     = turn;
    var snapPly      = (typeof gameMovesAlgebraic !== 'undefined') ? gameMovesAlgebraic.length : 0;

    var curFen = boardToFen(snapBoard, snapTurn, snapCastling, snapEp, halfmoveClock, _fullmove);

    // Step 1 — predict the human's move. Maia conditioned on the human's own
    // rating band would be ideal; the bot only knows its own, so it guesses
    // with the same model it plays with (a human premoving guesses from their
    // own understanding too).
    var predProbs = await maia3GetMoveProbs(curFen, pmRating.elo, botNet());
    if (myGen !== _botPremoveGen || myGameGen !== _botGameGen) return;
    if (!predProbs) return;

    var predSorted = Object.entries(predProbs).sort(function(a, b) { return b[1] - a[1]; });
    if (!predSorted.length) return;
    var predictedUci = predSorted[0][0];
    var confidence   = predSorted[0][1];

    // Not confident enough that the human is forced/obvious — don't commit.
    if (confidence * 100 < botPremoveMinPct) return;

    // Step 2 — apply the predicted move and ask Maia for the bot's reply in
    // THAT position. This is the move the bot commits to sight-unseen.
    var pm = uciToSq(predictedUci);
    if (!pm || pm.from == null || pm.to == null) return;
    var predPromo = predictedUci.length > 4 ? predictedUci[4].toUpperCase() : null;
    var hypBoard  = applyMove(pm.from, pm.to, snapBoard, snapEp, predPromo || 'Q');
    var hypTurn   = snapTurn === 'w' ? 'b' : 'w';
    var hypEp     = computeEP(pm.from, pm.to, snapBoard);
    var hypCastle = updateCastling(pm.from, pm.to, snapBoard[pm.from], snapCastling);
    var hypFen    = boardToFen(hypBoard, hypTurn, hypCastle, hypEp, halfmoveClock, _fullmove);

    var replyProbs = await maia3GetMoveProbs(hypFen, pmRating.elo, botNet());
    if (myGen !== _botPremoveGen || myGameGen !== _botGameGen) return;
    if (!replyProbs) return;

    if (!Object.keys(replyProbs).length) return;

    // Pick the reply through the SAME pipeline a normal move uses — personality
    // attractors reweight the distribution, then the conviction pick samples it
    // at temperature. Taking a bare argmax here (the original implementation)
    // made premoved moves strictly top-move while ordinary moves were sampled,
    // so the bot visibly changed character whenever it premoved. It also made
    // near-ties decisive: in one real game Maia rated Bxd5 34.4% and Nxd5
    // 32.4%, and argmax always took the former.
    //
    // The temperature is the one curve B gives for the premove's think, like
    // the rating above (PREMOVE_THINK_SEC). The complexity adjustment is left out:
    // it reads the probe of the position before the human's move, which is not
    // this one.
    // applyMoveAttractors scores each candidate by simulating it against the
    // LIVE globals (board/turn/epSq/castling/atkMap). The reply's candidates
    // belong to the hypothetical position, so the globals must point there for
    // the duration of the call — otherwise every candidate is scored against a
    // board where its piece isn't on the from-square. Swap, shape, restore.
    var pmTemp = timePressureTempByThink(botMaiaBaseTemp(), PREMOVE_THINK_SEC);
    var shapedReply = null, blindOrder = null, blindBlend = null;
    var replyUci = _botWithPosition(hypBoard, hypTurn, hypEp, hypCastle, function() {
      // Blind Conviction ranks here, where the attractors can see the
      // position; its Budget check runs below, with the other guards'.
      if (_blindPicks()) {
        var plan = blindConvictionPlan(replyProbs);
        blindOrder = plan.order; blindBlend = plan.blend;
        return blindOrder[0];
      }
      shapedReply = applyMoveAttractors(replyProbs);
      return pickFromProbs(shapedReply, pmTemp);
    });
    if (!replyUci) return;

    // Held to the same limits as a move the bot thinks about: the CP Budget on
    // a personality pick, no upgrade past the popular move under Bad Day or
    // time pressure (judged at the premove's own think time, as pmTemp was),
    // and the Hard Floor on everything. Strict: a check that cannot complete
    // (engine busy) means no premove this turn, never an unchecked one. Each
    // guard is a no-op when the pick is the popular move itself, so the common
    // case costs no engine time at all.
    if (botOptimizePct > 0) {
      replyUci = await botOptimizeMove(hypFen, replyProbs, true);
      if (!replyUci || myGen !== _botPremoveGen || myGameGen !== _botGameGen) return;
    } else if (blindOrder) {
      replyUci = await blindConvictionPick(hypFen, replyProbs, blindOrder, true, undefined, blindBlend);
      if (!replyUci || myGen !== _botPremoveGen || myGameGen !== _botGameGen) return;
    } else {
      replyUci = await applyCpBudgetAcceptance(hypFen, replyUci, replyProbs, shapedReply, true);
      if (!replyUci || myGen !== _botPremoveGen || myGameGen !== _botGameGen) return;
      replyUci = await applyDegradationEvalGuard(hypFen, replyUci, replyProbs, true, PREMOVE_THINK_SEC);
      if (!replyUci || myGen !== _botPremoveGen || myGameGen !== _botGameGen) return;
      replyUci = await applyHardFloorBackstop(hypFen, replyUci, replyProbs, true);
      if (!replyUci || myGen !== _botPremoveGen || myGameGen !== _botGameGen) return;
    }

    var rm = uciToSq(replyUci);
    if (!rm || rm.from == null || rm.to == null) return;

    if (gameOver) return;

    // The human may have moved while the two inferences ran — that is the
    // normal case in fast games, not an error. The premove is still valid: it
    // was computed for the position the human moved FROM, which is exactly what
    // a premove is. Discarding here was making the bot skip premoves whenever
    // the human moved faster than inference (~100-400 ms), which in a game full
    // of quick recaptures is most of them.
    //
    // What must NOT happen is arming a premove that belongs to an older
    // position. Allow at most the single ply the human just played; anything
    // further behind means this computation has been overtaken by the game.
    var pliesNow = (typeof gameMovesAlgebraic !== 'undefined') ? gameMovesAlgebraic.length : 0;
    if (pliesNow > snapPly + 1) return; // stale by more than the awaited move

    botActivePremove = {
      uci: replyUci, from: rm.from, to: rm.to,
      promo: replyUci.length > 4 ? replyUci[4].toUpperCase() : null,
      predictedUci: predictedUci, confidence: confidence
    };
    botPremoveStats.armed++;
    botPremoveUpdateBadge();

    // If the human already moved, the bot's turn is here and nothing else will
    // come along to fire this premove — botPostMoveHook already ran and fell
    // through to scheduling a normal think. Fire it now, which is what
    // "instant" means.
    //
    // botPostMoveHook schedules botMakeMove on a 100 ms timer, so this can land
    // in the gap before that fires. Claim botThinking first: botMakeMove bails
    // on it, so the two can't both play a move. It is released either way —
    // botPremoveTryFire calls executeMove, whose hook re-enters and schedules
    // the next action, and a failed fire must not leave the bot frozen.
    if (turn !== humanColor && botActive && !botThinking && !gameOver) {
      // Check legality against the CURRENT board before touching botThinking,
      // so the lock is only held across the decision — not across executeMove,
      // whose post-move hook needs botThinking clear to schedule what comes
      // next (including arming the following premove).
      var stillLegal = false;
      var pp = board[botActivePremove.from];
      var botCol = botPlayerColor === 'white' ? 'b' : 'w';
      if (pp && pp.color === botCol) {
        stillLegal = legalMovesFor(botActivePremove.from, board, epSq, castling)
                       .includes(botActivePremove.to);
      }
      if (stillLegal) {
        botPremoveTryFire();   // executeMove inside; hook re-enters cleanly
        return;
      }
      // Busted on arrival — count it, take the re-evaluation tax, and let the
      // normal think path play the move.
      botActivePremove = null;
      botPremoveStats.armed--;      // never really got to stand as armed
      botPremoveStats.busted++;
      _botPremoveBusted = true;
      botPremoveUpdateBadge();
      if (botActive && !gameOver && !botThinking) setTimeout(botMakeMove, 50);
    }
  } catch (e) {
    // Loud on purpose: a silent catch here once hid a hard TypeError that made
    // the bot quietly stop premoving in real games while every test passed.
    console.error('[premove] arming threw — premove skipped this turn:', e);
    botPremoveLastError = (e && e.message) || String(e);
  }
}

// Surfaced for diagnostics; null while arming is healthy.
var botPremoveLastError = null;

// Run `fn` with the board globals pointed at a hypothetical position, then put
// the real ones back. Needed because the scoring pipeline (applyMoveAttractors
// and the metrics it calls) reads board/turn/epSq/castling/atkMap directly
// rather than taking a position argument. Synchronous by design: nothing may
// await inside, or the UI would observe the fake position mid-swap.
function _botWithPosition(bd, t, ep, cst, fn) {
  var oldBoard = board, oldTurn = turn, oldEp = epSq, oldCast = castling, oldAtk = atkMap;
  board = bd; turn = t; epSq = ep; castling = cst;
  try {
    atkMap = buildAtk(bd);
  } catch (e) {
    atkMap = oldAtk;
  }
  try {
    return fn();
  } finally {
    board = oldBoard; turn = oldTurn; epSq = oldEp; castling = oldCast; atkMap = oldAtk;
  }
}

// Fire the armed premove — called from botPostMoveHook when it becomes the
// bot's turn. Returns true if the premove executed (caller then skips normal
// thinking entirely, which is the whole point: it is instant).
function botPremoveTryFire() {
  if (!botActivePremove) return false;
  var pre = botActivePremove;
  botActivePremove = null;
  _botPremoveGen++;

  if (!botActive || gameOver) { botPremoveUpdateBadge(); return false; }
  var botColor = botPlayerColor === 'white' ? 'b' : 'w';
  if (turn !== botColor) { botPremoveUpdateBadge(); return false; }

  // A Lichess draw offer came with the human's move: the premove would decline
  // it unread. Set the premove aside — no busted tax, the human did not beat
  // it — and let the normal turn answer the offer, then move.
  // A draw claim the human's move made possible waits on the same turn.
  if ((typeof lichessDrawAwaitingAnswer === 'function' && lichessDrawAwaitingAnswer()) ||
      (typeof lichessClaimAwaiting === 'function' && lichessClaimAwaiting())) {
    botPremoveStats.armed--;
    botPremoveUpdateBadge();
    return false;
  }

  // The trap check: is the committed move still legal after what the human
  // actually played? If not, the premove is busted and the bot must think.
  var p = board[pre.from];
  if (!p || p.color !== botColor) {
    botPremoveStats.busted++;
    _botPremoveBusted = true;   // next think gets the re-evaluation tax
    botPremoveNote(pre, false);
    botPremoveUpdateBadge();
    if (typeof pzOnPremove === 'function') pzOnPremove(pre, false);
    return false;
  }
  var legal = legalMovesFor(pre.from, board, epSq, castling);
  if (!legal.includes(pre.to)) {
    botPremoveStats.busted++;
    _botPremoveBusted = true;   // next think gets the re-evaluation tax
    botPremoveNote(pre, false);
    botPremoveUpdateBadge();
    if (typeof pzOnPremove === 'function') pzOnPremove(pre, false);
    return false;
  }

  var resolvedPromo = pre.promo ||
    (p.piece === 'P' && (Math.floor(pre.to / 8) === 0 || Math.floor(pre.to / 8) === 7) ? 'Q' : null);

  // A premove that would let the game be drawn by repetition stands aside the
  // same way: the normal turn weighs that draw (botSteerClearOfRepetition),
  // and a premove, played without a look at the position, cannot.
  if (botMoveAllowsRepetition(sqToUci(pre.from, pre.to, resolvedPromo ? resolvedPromo.toLowerCase() : null))) {
    botPremoveStats.armed--;
    botPremoveUpdateBadge();
    return false;
  }

  botPremoveStats.fired++;
  lastBotMoveSource = 'PREMOVE';
  lastBotMoveDetail = 'Premove';
  botPremoveNote(pre, true);
  botPremoveUpdateBadge();

  // A premove puzzle judges the human's move — still the last one recorded —
  // before the premove lands on it.
  if (typeof pzOnPremove === 'function') pzOnPremove(pre, true);

  // Record for the bot's own move history, same as any engine move
  var san = null;
  try { san = moveToSAN(pre.from, pre.to, resolvedPromo, board, epSq, castling); } catch (e) {}
  botRecordMove(sqToUci(pre.from, pre.to, resolvedPromo ? resolvedPromo.toLowerCase() : null), san);

  executeMove(pre.from, pre.to, resolvedPromo);
  return true;
}

// Status line feedback — tells the user whether their trap worked.
function botPremoveNote(pre, fired) {
  var el = document.getElementById('botStatus');
  if (!el) return;
  el.textContent = fired
    ? '⚡ Premove'
    : '✗ Premove busted — thinking…';
  if (fired) setTimeout(function() { if (el.textContent === '⚡ Premove') el.textContent = ''; }, 1200);
}

// Push live premove state to the bot panel iframe so the machinery is visible
function botPremoveUpdateBadge() {
  try {
    var f = document.getElementById('botModalFrame');
    if (f && f.contentWindow) {
      f.contentWindow.postMessage({
        type: 'premoveStats',
        armed: botPremoveStats.armed,
        fired: botPremoveStats.fired,
        busted: botPremoveStats.busted,
        pending: !!botActivePremove
      }, location.origin);
    }
  } catch (e) {}
}

// ── Per-move bot state, for takebacks ────────────────────────────────────────
// What the bot knew about the opening after each move: which stages were still
// on, the repertoire's line/off state and rolls, the Main Line's last book
// move. A takeback back to a position restores what was true there, so a
// repertoire the player left and then took back is on its lines again, and a
// roll already lost stays lost only if it was lost before that position.
// Indexed by gameMovesAlgebraic.length; botStart records the first.
let _botPlyStates = [];
function botPlyStateSnapshot() {
  return {
    rep: repCopyState(botRepState),
    preferred: preferredOpeningActive,
    mainLine: mainLineActive,
    explorer: lichessExplorerActive,
    lastBook: (typeof _botLastBookMove !== 'undefined' && _botLastBookMove) ? Object.assign({}, _botLastBookMove) : null,
    confidence: (typeof _explorerConfidence !== 'undefined') ? _explorerConfidence : null,
  };
}
function botRecordPlyState() {
  if (typeof gameMovesAlgebraic === 'undefined') return;
  const n = gameMovesAlgebraic.length;
  _botPlyStates.length = Math.min(_botPlyStates.length, n);
  _botPlyStates[n] = botPlyStateSnapshot();
}
function botRestorePlyState(n) {
  const s = _botPlyStates[n];
  _botPlyStates.length = Math.min(_botPlyStates.length, n + 1);
  if (!s) return false;
  botRepState = repCopyState(s.rep);
  preferredOpeningActive = s.preferred;
  mainLineActive = s.mainLine;
  lichessExplorerActive = s.explorer;
  if (typeof _botLastBookMove !== 'undefined') _botLastBookMove = s.lastBook ? Object.assign({}, s.lastBook) : null;
  if (typeof _explorerConfidence !== 'undefined') _explorerConfidence = s.confidence;
  if (typeof _explorerSurpriseBoost !== 'undefined') _explorerSurpriseBoost = 0;
  return true;
}

// // We register a callback rather than monkey-patching to avoid hoisting issues
function botPostMoveHook() {
  if (botActive) botRecordPlyState();
  clearGhostPieces();
  botGhostResponses = {};
  botLastHoverSq = -1;
  _ghostFromSq = -1; // reset so ghost re-arms on next piece selection
  // Refresh player name to show live engine indicator
  if (botActive) botUpdatePlayerNames(botPlayerColor);

  // Phase 1: record human move and snap opponent clock.
  // lastMoveFrom/lastMoveTo are set by executeMove before this hook fires.
  if (botActive && typeof lastMoveFrom !== 'undefined' && lastMoveFrom >= 0) {
    // Determine if it was the human's move: turn has already flipped, so
    // if it is now the bot's turn, the move that just happened was the human's.
    const botColorLetter = botPlayerColor === 'white' ? 'b' : 'w';
    if (turn === botColorLetter) {
      // ── Mirror mode: record how long the human took on this move ───────────
      // botUserTurnStartMs was set when the previous bot move completed (or game start).
      if (botTimeBehavior === 'mirror' && botUserTurnStartMs !== null) {
        const humanMoveMs = Date.now() - botUserTurnStartMs;
        // Every move from 200 ms up counts, long ones too: Mirror takes the
        // median, so a break away from the board is outvoted rather than
        // dropped, and a long think in a classical game still counts.
        if (humanMoveMs >= 200) {
          botUserMoveTimestamps.push(humanMoveMs);
          if (botUserMoveTimestamps.length > BOT_MIRROR_WINDOW) {
            botUserMoveTimestamps.shift(); // keep rolling window
          }
        }
        botUserTurnStartMs = null; // reset — will be re-armed when bot move finishes
      }

      // Derive UCI from the squares recorded by executeMove.
      // lastMovePromo is not stored globally, so the promotion comes from the
      // move's SAN (e8=Q), which gameMovesAlgebraic already holds. The board
      // can't tell it: a knight leaving d7 looks just like a pawn that left
      // d7 and became one, and was recorded as d7b6n.
      // gameMovesAlgebraic has the SAN for every move including this one
      const humanSan = gameMovesAlgebraic[gameMovesAlgebraic.length - 1] || null;
      const promoSan = humanSan && /=([QRBN])/i.exec(humanSan);
      const promo = promoSan ? promoSan[1].toLowerCase() : null;
      const humanUci = sqToUci(lastMoveFrom, lastMoveTo, promo);
      // Only record if not already pushed (bot move path already called botRecordMove)
      const last = botMoveHistory[botMoveHistory.length - 1];
      if (last !== humanUci) {
        botRecordMove(humanUci, humanSan);
      }
    }
    botSnapOppClock();
  }

  // A premove puzzle shows its verdict once the move it was waiting for has
  // landed. A game that just ended never reaches the branch below.
  if (gameOver && typeof pzAfterMove === 'function') pzAfterMove();

  if (botActive && !botThinking && !gameOver) {
    const botColor = botPlayerColor === 'white' ? 'b' : 'w';
    if (turn === botColor) {
      // A premove committed before the human moved fires instantly — no think
      // time, no engine call. If the human's actual move made it illegal the
      // trap landed, and the bot falls through to thinking normally.
      if (typeof voiceHoldBot === 'function' && voiceHoldBot()) return;
      if (botActivePremove) {
        if (botPremoveTryFire()) return; // executeMove re-enters this hook
      }
      // A premove puzzle holds the bot while its verdict on the player's
      // follow-up is up; Play it out releases it.
      if (typeof pzHoldBot === 'function' && pzHoldBot()) return;
      setTimeout(botMakeMove, 100);
    } else {
      // Player's turn — fire queued premove if any; also arm mirror timer
      botUserTurnStartMs = Date.now(); // start timing the human's current turn
      if(premoveQueue.length) setTimeout(tryFirePremove, 50);
      // Arm the bot's own premove for the reply it will make to this turn.
      // Async and non-blocking — the human can move at any point.
      if (typeof botPremoveArm === 'function') botPremoveArm();
      if (typeof pzAfterMove === 'function') pzAfterMove();
    }
  }
}

// ── Bot UI controls ──────────────────────────────────────────────────────────
