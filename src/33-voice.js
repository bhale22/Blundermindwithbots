// ── Voice moves (Dec 2026) ──────────────────────────────────────────────
// Say a move; the board says what it heard and plays it. Recognition is Vosk
// (vendor/vosk-browser, Apache-2.0) running in this tab: no audio leaves the
// device. The recognizer is only given the phrases that are legal right now,
// plus yes / no / cancel / repeat, so it cannot hear an illegal move.
//
// Who decides, in order:
//   1. Vosk hears a phrase.
//   2. voiceSecondOpinion, if one is plugged in (sherpa-onnx keyword spotter,
//      planned), listens to the same clip when the letter is in doubt.
//   3. Maia (bot games only) puts the alternatives in order: what to offer
//      after "no", or which of two knights to offer first. It never overrides
//      what was heard: on Ben's first 94 recordings every move Maia moved
//      ahead of Vosk's was wrong and Vosk's was right.

const VOICE_MODEL_URL = 'models/vosk-model-small-en-us-0.15.tar.gz';
const VOICE_LIB_URL   = 'vendor/vosk-browser-0.0.8.js';
const VOICE_CLIP_CAP  = 300;

// Plug-in point. Set to async (clip{pcm:Float32Array, rate}, candidates[{uci,san}])
// → the uci it heard, or null. Nothing else needs to change.
let voiceSecondOpinion = null;

// Letters Vosk cannot be trusted to tell apart (Lichess found the same).
const VOICE_ALIKE = /[abcdeg]/g;
const VOICE_LETTERS = { a:['a','alpha','anna'], b:['b','bravo','bella'], c:['c','charlie','caesar'], d:['d','delta','david'],
  e:['e','echo','eva'], f:['f','foxtrot','felix'], g:['g','golf'], h:['h','hotel','hector'] };
const VOICE_PHONETIC = new Set(['alpha','anna','eva','bravo','bella','charlie','caesar','delta','david','echo','foxtrot','felix','golf','hotel','hector']);
const VOICE_RANKS = ['one','two','three','four','five','six','seven','eight'];
const VOICE_PIECES = { K:'king', Q:'queen', R:'rook', B:'bishop', N:'knight' };

function voiceSoundKey(san){ return san.replace(/[+#]/g, '').replace(VOICE_ALIKE, '?'); }

// Every way of saying one SAN move. Pure.
function voicePhrases(san, victim){
  const s = san.replace(/[+#]/g, '');
  // "kingside" is not a word the model knows; "king side" sounds the same.
  // A bare "castle" means whichever is legal; with both, it is asked about.
  if(s === 'O-O')   return ['castle', 'castles', 'king side', 'castle king side', 'castles king side', 'castle short', 'castles short', 'short castle', 'short castles'];
  if(s === 'O-O-O') return ['castle', 'castles', 'queen side', 'castle queen side', 'castles queen side', 'castle long', 'castles long', 'long castle', 'long castles'];
  const m = s.match(/^([KQRBN])?([a-h])?([1-8])?(x)?([a-h])([1-8])(?:=([QRBN]))?$/);
  if(!m) return [];
  const [, piece, fromFile, fromRank, takes, file, rank, promo] = m;
  const L = f => VOICE_LETTERS[f], R = r => VOICE_RANKS[r - 1];
  let heads = [piece ? VOICE_PIECES[piece] : ''];
  const join = (a, b) => a.flatMap(x => b.map(y => (x + ' ' + y).trim()));
  if(piece && (fromFile || fromRank)){
    if(fromFile) heads = join(heads, ['', 'from'].flatMap(w => L(fromFile).map(l => (w + ' ' + l).trim())));
    if(fromRank) heads = join(heads, fromFile ? [R(fromRank)] : [R(fromRank), 'from ' + R(fromRank)]);
  } else if(fromFile){
    heads = L(fromFile);
  }
  const bare = heads;   // who is moving: "rook", or a pawn's file
  heads = join(heads, takes ? (piece ? ['takes', '', 'to'] : ['takes']) : piece ? ['', 'to'] : ['', 'pawn', 'pawn to']);
  // "pawn" comes before the square, not after nothing.
  let out = join(join(heads, L(file)), [R(rank)]);
  if(takes){
    // A capture may be said as a plain move ("rook to b two"), or by what it
    // takes ("rook takes knight"), with or without saying who takes.
    if(!piece) out = out.concat(join(join(['pawn takes', 'pawn', 'pawn to', ''], L(file)), [R(rank)]));
    out = out.concat(join(join(['takes'], L(file)), [R(rank)]));
    const what = victim === 'P' ? 'pawn' : VOICE_PIECES[victim];
    if(what) out = out.concat(join(join(piece ? bare : bare.concat('pawn'), ['takes']), [what]), ['takes ' + what]);
  }
  return [...new Set(_voicePromoted(out, promo))];
}
function _voicePromoted(out, promo){
  if(!promo) return out;
  const what = VOICE_PIECES[promo];
  return out.flatMap(p => ['', 'promote to ', 'promotes to ', 'equals '].map(w => p + ' ' + w + what))
    .concat(promo === 'Q' ? out : []);   // a bare "e eight" is a queen
}
// Square to square, "a two to a four", which also names a piece exactly.
function voiceFromTo(mv){
  if(mv.from === undefined) return [];
  const kind = _voiceKind(mv), name = kind === 'P' ? 'pawn' : VOICE_PIECES[kind];
  const out = [];
  for(const f of _voiceSquares(mv.from)) for(const t of _voiceSquares(mv.to))
    for(const v of mv.victim ? ['to', '', 'takes'] : ['to', ''])
      for(const h of ['', name]) out.push([h, f, v, t].filter(Boolean).join(' '));
  // The starting file said when nothing needs it: "rook d takes d eight".
  if(kind !== 'P') for(const f of VOICE_LETTERS[_voiceFile(mv.from)]) for(const t of _voiceSquares(mv.to))
    for(const v of mv.victim ? ['to', '', 'takes'] : ['to', '']) out.push([name, f, v, t].filter(Boolean).join(' '));
  return _voicePromoted(out, mv.promo);
}
// What may follow a move: "check" when it is one, "en passant" when it is one.
function voiceTails(mv){
  const checks = /#$/.test(mv.san) ? ['check', 'checkmate', 'mate'] : /\+$/.test(mv.san) || mv.check ? ['check'] : [];
  if(!mv.ep) return checks;
  const passant = ['en passant', 'on passant'];   // said either way
  return [...passant, ...checks, ...passant.flatMap(p => checks.map(c => p + ' ' + c))];
}

// Every piece to every square, legal or not: the second listen, for saying
// back what could not be acted on. Pure.
function voiceAnyPhrases(){
  const squares = Object.values(VOICE_LETTERS).flatMap(ls => ls.flatMap(l => VOICE_RANKS.map(r => l + ' ' + r)));
  const out = ['castle', 'castles', 'king side', 'queen side',
    'castle king side', 'castles king side', 'castle queen side', 'castles queen side',
    'short castle', 'short castles', 'long castle', 'long castles'];
  for(const piece of ['', 'pawn', ...Object.values(VOICE_PIECES)])
    for(const verb of ['', 'to', 'takes'])
      for(const sq of squares) out.push([piece, verb, sq].filter(Boolean).join(' '));
  return out;
}
// Is there a move in this, as opposed to a noise? Pure.
function voiceSoundsLikeMove(text){ return /\b(one|two|three|four|five|six|seven|eight)\b|castle|\b(king|queen) side\b/.test(text); }

// moves: [{uci, san, from, to, promo}] → Map phrase → the moves it could mean.
function voiceBuildPhrases(moves){
  const map = new Map();
  const add = (p, mv) => {
    if(!map.has(p)) map.set(p, []);
    if(!map.get(p).includes(mv)) map.get(p).push(mv);
  };
  for(const mv of moves){
    const group = voiceGroup(mv, moves);
    const said = voicePhrases(mv.san, mv.victim).concat(voiceFromTo(mv),
      group.length > 1 ? voiceWhichPhrases(mv, group) : []);
    // "king takes", with what it takes left unsaid. More than one is asked about.
    if(mv.victim){
      const kind = _voiceKind(mv), name = kind === 'P' ? 'pawn' : VOICE_PIECES[kind];
      said.push(name + ' takes', name + ' take');
    }
    const tails = voiceTails(mv);
    for(const p of said){ add(p, mv); for(const t of tails) add(p + ' ' + t, mv); }
  }
  return map;
}

// The other pieces of the same kind that can reach the same square.
const _voiceKind = m => (/^[KQRBN]/.test(m.san) ? m.san[0] : 'P');
function voiceGroup(mv, moves){
  if(mv.from === undefined) return [mv];
  return moves.filter(o => o.to === mv.to && o.promo === mv.promo && _voiceKind(o) === _voiceKind(mv));
}
const _voiceFile = i => 'abcdefgh'[i % 8], _voiceRank = i => 8 - Math.floor(i / 8);
function _voiceSquares(i){ return VOICE_LETTERS[_voiceFile(i)].map(l => l + ' ' + VOICE_RANKS[_voiceRank(i) - 1]); }

// The ways of saying which piece, as a short answer: "g", "from g eight",
// "queen's knight". Only those that pick this one out of the group.
function voiceWho(mv, group){
  const kind = _voiceKind(mv), name = kind === 'P' ? 'pawn' : VOICE_PIECES[kind];
  const alone = test => group.filter(o => test(o.from)).length === 1;
  const out = [];
  const both = w => out.push(w, 'from ' + w);
  if(alone(i => i % 8 === mv.from % 8)) VOICE_LETTERS[_voiceFile(mv.from)].forEach(both);
  if(alone(i => _voiceRank(i) === _voiceRank(mv.from))) both(VOICE_RANKS[_voiceRank(mv.from) - 1]);
  _voiceSquares(mv.from).forEach(both);
  if(alone(i => (i % 8 < 4) === (mv.from % 8 < 4))){
    const side = mv.from % 8 < 4 ? 'queen' : 'king';
    out.push(side + "'s", side + ' side', side + "'s " + name, side + ' side ' + name);
  }
  return [...new Set(out)];
}
// Whole moves, when more than one piece could be meant: the bare form (which
// is then asked about) and every way of naming the piece.
function voiceWhichPhrases(mv, group){
  const kind = _voiceKind(mv), name = kind === 'P' ? 'pawn' : VOICE_PIECES[kind];
  const to = _voiceSquares(mv.to), out = [];
  const what = mv.victim === 'P' ? 'pawn' : VOICE_PIECES[mv.victim];
  const verbs = mv.victim ? ['takes', 'to', ''] : ['to', ''];
  const join = heads => {
    for(const h of heads){
      for(const v of verbs) for(const t of to) out.push([h, v, t].filter(Boolean).join(' '));
      if(what) out.push(h + ' takes ' + what);
    }
  };
  const who = voiceWho(mv, group);
  const named = who.filter(w => /^(queen|king)('s| side) /.test(w));
  const spots = who.filter(w => !/^(queen|king)('s| side)/.test(w));
  join([name, ...named, ...spots.map(w => name + ' ' + w), ..._voiceSquares(mv.from)]);
  return out;
}

// Saying it back in the player's own words. "pawn to b four", offered d4
// instead, is "pawn to d four". Null when that move has no such form.
const _VOICE_LETTER_WORDS = new Set(Object.values(VOICE_LETTERS).flat());
const _voiceShape = p => p.split(' ').map(w => _VOICE_LETTER_WORDS.has(w) ? '?' : w).join(' ');
function voiceEcho(said, move, map){
  if((map.get(said) || []).includes(move)) return said;
  const shape = _voiceShape(said);
  for(const [p, moves] of map) if(moves.includes(move) && _voiceShape(p) === shape) return p;
  return null;
}
// For the voice: a lone "a" is read as the article.
function voiceEchoSpeech(p){
  return p.split(' ').map(w => w === 'a' ? 'ay' : /^[b-h]$/.test(w) ? w.toUpperCase() : w).join(' ');
}
// For the screen: "d four" → "D4".
function voiceEchoShown(p){
  return p.replace(/\b([a-h]) (one|two|three|four|five|six|seven|eight)\b/g,
    (_, f, r) => f.toUpperCase() + (VOICE_RANKS.indexOf(r) + 1));
}

// What a bare "take" means: the only move there is, else recapturing on the
// square just moved to, else any capture (more than one is asked about). Pure.
const VOICE_TAKE = ['take', 'takes', 'recapture'];
const VOICE_PIECE_TAKES = /^(king|queen|rook|bishop|knight|pawn) takes?$/;
function voiceTakeMoves(legal, lastTo){
  if(legal.length === 1) return legal.slice();
  const caps = legal.filter(m => m.victim);
  const back = caps.filter(m => m.to === lastTo);
  return back.length ? back : caps;
}
function voiceAddTake(map, legal, lastTo){
  const moves = voiceTakeMoves(legal, lastTo);
  if(moves.length) for(const w of VOICE_TAKE) map.set(w, moves);
  return map;
}
// Answers to "which one?": each way of naming a piece that fits only one. Pure.
function voicePickers(moves){
  const seen = new Map();
  const add = (w, m) => seen.set(w, seen.has(w) && seen.get(w) !== m ? null : m);
  for(const m of moves){
    // Both castles are the same king, so they are told apart by side or length.
    if(m.san.startsWith('O-O'))
      for(const w of m.san.startsWith('O-O-O') ? ['queen side', 'long'] : ['king side', 'short']) add(w, m);
    else if(m.from !== undefined) for(const w of voiceWho(m, moves)) add(w, m);
  }
  return new Map([...seen].filter(([, m]) => m));
}
const VOICE_RESIGN = ['resign'], VOICE_DRAW = ['draw', 'offer draw', 'offer a draw'];
// "if <their move> then <my move>" → its two halves, or null. Pure.
function voiceSplitPremove(text){
  const m = String(text).match(/^if (.+?) then (.+)$/);
  return m ? { theirs: m[1], mine: m[2] } : null;
}

// Which move to offer, in what order, and whether to ask first. Pure.
//   heard    the moves the phrase names (more than one: "knight d two")
//   legal    every legal move
//   phonetic a word like "delta" was used, so the letter is not in doubt
//   second   uci from the second opinion, or null
//   probs    Maia's {uci: p}, or null
function voiceDecide({ heard, legal, phonetic, second, probs }){
  if(!heard.length) return { order: [], ask: false, byMaia: false };
  const p = m => (probs && probs[m.uci]) || 0;
  const alike = phonetic ? [] : legal.filter(m => !heard.includes(m) &&
    heard.some(h => voiceSoundKey(h.san) === voiceSoundKey(m.san)));
  let order = heard.slice().sort((a, b) => p(b) - p(a)).concat(alike.sort((a, b) => p(b) - p(a)));
  let byMaia = heard.length > 1 && !!probs;
  // Any legal sound-alike is doubt enough: Vosk, held to a word list, reports
  // full confidence in nearly everything, right or wrong.
  let doubt = heard.length > 1 || alike.length > 0;
  if(second){
    const agreed = order.find(m => m.uci === second);
    if(agreed && heard.includes(agreed)){
      order = [agreed].concat(order.filter(m => m !== agreed));
      return { order, ask: false, byMaia: false };
    }
  }
  return { order, ask: doubt || byMaia, byMaia };
}

// ── The page ────────────────────────────────────────────────────────────
let _voice = { model:null, loading:false, stream:null, ctx:null, node:null, rec:null, key:'',
  phrases:null, legal:[], pending:null, chunks:[], quietUntil:0, note:'', partial:'', partialAt:0, pre:null, armed:null, take:null, asking:null, hold:null };

const _VOICE_PREFS = [['selVoiceMoves', 'bm_voiceMoves'], ['selVoiceConfirm', 'bm_voiceConfirm'], ['selVoiceDelay', 'bm_voiceDelay'], ['selVoiceClips', 'bm_voiceClips']];
// 'off', or how moves are confirmed: 'never', 'always', 'unsure'.
function voiceMode(){
  if(!blindfoldOn() || _speechPref('selVoiceMoves', 'off') !== 'on') return 'off';
  const c = _speechPref('selVoiceConfirm', 'off');
  return c === 'off' ? 'never' : c;
}
// The correction window, for a move that was not confirmed with a "yes".
function _voiceWindowMs(){
  return voiceMode() === 'never' || voiceMode() === 'unsure' ? (Number(_speechPref('selVoiceDelay', '3')) || 0) * 1000 : 0;
}
function _voiceVsBot(){ return typeof botActive !== 'undefined' && !!botActive; }
// A move sent to another device cannot be called back, so it waits out the
// window first. Everywhere else it is played at once and "no, delta four" can
// still change it: a bot holds its reply meanwhile, and a person at this screen
// need not wait at all, since the next move closes the window.
function voiceDelay(){ return _voiceVsPerson() ? _voiceWindowMs() : 0; }
function voiceHoldMs(){ return _voiceVsPerson() ? 0 : _voiceWindowMs(); }

// Your own turn, on a board where the move is yours to make. Not a Lichess
// game: there the board belongs to the bot.
function voiceTurnOpen(){
  if(gameOver || inReplay || promotionPending) return false;
  if(_voiceVsPerson() && !mpIsMyTurn()) return false;
  if(typeof lichessBoardLocked === 'function' && lichessBoardLocked()) return false;
  if(typeof lichessGameLive === 'function' && lichessGameLive()) return false;
  return !botOnMove();
}

function voiceStatus(text){
  const el = document.getElementById('voiceStatus');
  if(!el) return;
  el.textContent = text || '';
  el.style.display = voiceMode() === 'off' ? 'none' : '';
}
// Short beeps, much quicker than words. The microphone is off while they sound.
let _voiceBeepCtx = null;
function voiceChirp(n){
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if(!Ctx) return;
  const ctx = _voice.ctx || (_voiceBeepCtx = _voiceBeepCtx || new Ctx());
  for(let i = 0; i < n; i++){
    const at = ctx.currentTime + i * 0.11;
    const osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.frequency.value = 1320;
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(0.12, at + 0.008);
    gain.gain.linearRampToValueAtTime(0, at + 0.06);
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start(at); osc.stop(at + 0.07);
  }
  _voice.quietUntil = Math.max(_voice.quietUntil, Date.now() + n * 110 + 60);
}
// Not understood, or nothing can be done with it: two chirps, and what was
// heard on screen. Never words, which would hold up the next try.
function _voiceNo(shown){
  voiceStatus(shown);
  voiceChirp(2);
}
// Speech is only for those who have Announce moves on. Without it the text
// line carries everything, and a question gets one chirp to point at it.
function _voiceAloud(spoken, shown){
  if(speechMode() !== 'off') speechSay(spoken);
  else if(shown.endsWith('?') || shown.includes('? ')) voiceChirp(1);
}
function _voiceSay(text){
  voiceStatus(text);
  _voiceAloud(text, text);
}
function _voiceSayAs(spoken, shown){
  voiceStatus(shown);
  _voiceAloud(spoken, shown);
}
// The player's own move, read back the way they said it. "Announce moves" picks
// it up through voiceReadback; otherwise it is said here.
function _voiceReadBack(move, words){
  const tail = /#$/.test(move.san) ? 'checkmate' : /\+$/.test(move.san) || move.check ? 'check' : '';
  const text = words + (tail && !words.includes(tail) ? ', ' + tail : '');
  if(_speechWanted(turn)) _voice.readback = { san: move.san, color: turn, text };
}
function voiceReadback(san, color){
  const r = _voice.readback;
  if(!r || r.san !== san || r.color !== color) return null;
  _voice.readback = null;
  return r.text;
}
// "Is this your move?"
function _voiceAsk(entry, move, suffix){
  const echo = entry.said && voiceEcho(entry.said, move, _voice.phrases);
  const tail = /#$/.test(move.san) ? 'checkmate' : /\+$/.test(move.san) || move.check ? 'check' : '';
  if(echo && tail && !echo.includes(tail)) suffix = ', ' + tail + suffix;
  const spoken = (echo ? voiceEchoSpeech(echo) : _voiceSpoken(move.san)) + suffix;
  const shown = echo ? voiceEchoShown(echo) + suffix : spoken;
  entry.shown = shown;
  // A countdown is not a question: said only if this side's moves are read.
  if(entry.delay && !_speechWanted(turn)) voiceStatus(shown);
  else _voiceSayAs(spoken, shown);
}
function _voiceSpoken(san){ return speechText(san, _speechPref('selSquareNames', 'plain')); }

function _voiceLegal(bd = board, side = turn, ep = epSq, cst = castling){
  const out = [];
  for(const { from, to } of allLegalMoves(bd, side, ep, cst)){
    const pawn = bd[from].piece === 'P';
    const pawnEnd = pawn && (to < 8 || to >= 56);
    const taken = bd[to] && bd[to].color !== side ? bd[to].piece
                : pawn && to === ep && from % 8 !== to % 8 ? 'P' : null;
    const passant = pawn && to === ep && from % 8 !== to % 8;
    for(const promo of (pawnEnd ? ['Q','R','B','N'] : [null]))
      out.push({ from, to, promo, victim: taken, ep: passant, uci: sqToUci(from, to, promo ? promo.toLowerCase() : ''),
                 san: moveToSAN(from, to, promo, bd, ep, cst) });
    // The notation leaves "+" off a castle that checks; the player may say it.
    const last = out[out.length - 1];
    if(last.san.startsWith('O-O'))
      last.check = inCheck(applyMove(from, to, bd, ep, 'Q'), side === 'w' ? 'b' : 'w');
  }
  return out;
}

// A two-player game. Maia must have no say in one: that would be help against
// a person.
function _voiceVsPerson(){ return typeof mpInGame === 'function' && mpInGame(); }

// Their turn: the only thing worth hearing is a conditional
// premove, "if rook takes knight then pawn takes rook".
function _voicePremoveOpen(){
  return !gameOver && !inReplay && ((_voiceVsBot() && botOnMove()) || (_voiceVsPerson() && !mpIsMyTurn())) &&
         !(typeof lichessGameLive === 'function' && lichessGameLive());
}
// Their possible moves, and every way of answering each.
function _voicePremoveLists(){
  const theirs = _voiceLegal(), mine = new Set([...VOICE_TAKE]);
  for(const x of theirs){
    x.after = applyMove(x.from, x.to, board, epSq, x.promo || 'Q');
    x.ep = computeEP(x.from, x.to, board);
    x.cst = updateCastling(x.from, x.to, board[x.from], castling);
    x.replies = _voiceLegal(x.after, turn === 'w' ? 'b' : 'w', x.ep, x.cst);
    for(const p of voiceBuildPhrases(x.replies).keys()) mine.add(p);
  }
  return { theirs, map: voiceAddTake(voiceBuildPhrases(theirs), theirs, lastMoveTo), mine };
}

// A recognizer holds its word list for life, so each new position gets one.
function _voiceRefresh(){
  _voiceCountdown();
  _voiceHoldTick();
  if(!_voice.model || !_voice.ctx) return;
  _voicePlayPremove();
  const held = _voice.hold, H = _voiceVsBot() ? held : null;
  const mine = !H && voiceTurnOpen(), theirs = !H && !mine && _voicePremoveOpen();
  const offer = !H && !mine && !theirs && _voiceOfferButtons().length > 0;
  const key = H ? 'hold ' + H.ply : mine || theirs ? (theirs ? 'pre ' : '') + positionKey(board, turn, castling, epSq) : offer ? 'offer' : '';
  if(key === _voice.key) return;
  // Halfway through "if … then …" when they move: let the sentence finish.
  if(_voice.rec && _voice.partial.startsWith('if') && Date.now() - _voice.partialAt < 2500) return;
  _voice.key = key; _voice.pending = null; _voice.chunks = []; _voice.partial = '';
  if(_voice.rec){ _voice.rec.remove(); _voice.rec = null; }
  if(!key){ if(_voice.stream) voiceStatus(_voice.note + '🎤 Waiting'); return; }
  let words;
  if(offer){
    _voice.pre = null; _voice.phrases = new Map(); _voice.legal = [];
    words = VOICE_ANSWERS;
  } else if(H){
    // The bot's turn already, so a premove may be said as well.
    _voice.pre = _voicePremoveLists();
    _voice.pre.ply = gameMovesAlgebraic.length;
    const which = H.legal.flatMap(m => { const g = voiceGroup(m, H.legal); return g.length > 1 ? voiceWho(m, g) : []; });
    words = [...new Set(['no', 'undo', 'if', 'then', 'yes', 'cancel', 'repeat', ...VOICE_RESIGN, ...VOICE_DRAW,
      ...H.phrases.keys(), ...which, ..._voice.pre.map.keys(), ..._voice.pre.mine])];
  } else if(mine){
    _voice.pre = null;
    _voice.legal = _voiceLegal();
    _voice.phrases = voiceAddTake(voiceBuildPhrases(_voice.legal), _voice.legal, lastMoveTo);
    // Short "which one" answers are listened for only when there is a choice.
    const which = _voice.legal.flatMap(m => { const g = voiceGroup(m, _voice.legal); return g.length > 1 ? voiceWho(m, g) : []; });
    if(_voice.legal.filter(m => m.san.startsWith('O-O')).length > 1) which.push('short', 'long');
    words = [...new Set([..._voice.phrases.keys(), ...which, 'yes', 'no', 'cancel', 'repeat', ...VOICE_RESIGN, ...VOICE_DRAW])];
    // The last move can still be corrected while this one is listened for.
    if(held) words = [...new Set(words.concat('undo', ...held.phrases.keys()))];
  } else {
    _voice.pre = _voicePremoveLists();
    _voice.pre.ply = gameMovesAlgebraic.length;
    words = [...new Set(['if', 'then', 'yes', 'no', 'cancel', 'repeat', ...VOICE_RESIGN, ...VOICE_DRAW, ..._voice.pre.map.keys(), ..._voice.pre.mine])];
  }
  const rec = new _voice.model.KaldiRecognizer(_voice.ctx.sampleRate, JSON.stringify([...new Set(words.concat(VOICE_ANSWERS, '[unk]'))]));
  rec.setWords(true);
  rec.on('result', msg => { if(rec === _voice.rec){ _voice.partial = ''; _voiceHeard(msg.result); } });
  rec.on('partialresult', msg => {
    const p = msg.result.partial || '';
    if(rec === _voice.rec && p !== _voice.partial){ _voice.partial = p; _voice.partialAt = Date.now(); }
  });
  _voice.rec = rec;
  voiceStatus(_voice.note + (H ? '🎤 "no …" changes it' : mine ? '🎤 Listening' : '🎤 Their turn: "if … then …"'));
  _voice.note = '';
}

// Vosk waits for a good silence before it commits. Once what it has is a whole
// phrase and has stopped changing, ask for the answer now.
function _voiceHurry(){
  const p = _voice.partial;
  if(!p || !_voice.rec) return;
  if(_voice.hold && !_voice.pending && (_voiceVsBot() || /^(no|undo)\b/.test(p))){
    // A bare "no" waits longer, in case the move is still coming.
    const fix = /^(?:no|undo)(?: (.+))?$/.exec(p);
    const done = fix ? !fix[1] || _voice.hold.phrases.has(fix[1]) : p === 'repeat';
    const still = fix && fix[1] && (_voice.hold.phrases.has(fix[1] + ' check') || _voice.hold.phrases.has(fix[1] + ' en passant'));
    if(done && !still && Date.now() - _voice.partialAt > (fix && !fix[1] ? 1100 : 300)){
      _voice.partial = '';
      _voice.rec.retrieveFinalResult();
    }
    return;
  }
  // Nothing on the list matches: it would otherwise sit through a long silence.
  if(p.includes('[unk]') && !_voice.pre && Date.now() - _voice.partialAt > 900){
    _voice.partial = '';
    _voice.rec.retrieveFinalResult();
    return;
  }
  const command = VOICE_RESIGN.includes(p) || VOICE_DRAW.includes(p) || (!!_voice.asking && ['yes', 'no', 'cancel'].includes(p));
  const whole = command || (_voice.pre
    ? p === 'cancel' || !!(voiceSplitPremove(p) && _voice.pre.map.has(voiceSplitPremove(p).theirs) && _voice.pre.mine.has(voiceSplitPremove(p).mine))
    : ['yes', 'no', 'cancel', 'repeat'].includes(p) || !!(_voice.phrases && _voice.phrases.has(p)));
  const map = _voice.pre ? _voice.pre.map : _voice.phrases;
  const more = !!map && (map.has(p + ' check') || map.has(p + ' en passant'));   // still coming?
  // Cutting in then would chop it, so the recognizer's own pause decides.
  // "king takes" may be the start of "king takes e two": give it longer.
  const wait = VOICE_PIECE_TAKES.test(p) || /^castles?$/.test(p) ? 900 : VOICE_TAKE.includes(p) ? 450 : 300;
  if(whole && !more && Date.now() - _voice.partialAt > wait){
    _voice.partial = '';
    _voice.rec.retrieveFinalResult();
  }
}

// ── Resign and draw ─────────────────────────────────────────────────────
// Bot games. Both are asked first, like their buttons.
function _voiceCommand(text, clip, conf){
  const A = _voice.asking;
  if(A){
    if(text === 'yes'){
      _voice.asking = null;
      if(A === 'resign'){ confirmResign(); render(); }
      else { _voiceSay('Draw offered'); _voice.note = 'Draw offered · '; _offerDrawNow(); }
      return true;
    }
    if(text === 'no' || text === 'cancel'){ _voice.asking = null; _voiceSay('Cancelled'); return true; }
    _voice.asking = null;
  }
  const what = VOICE_RESIGN.includes(text) ? 'resign' : VOICE_DRAW.includes(text) ? 'draw' : null;
  if(!what) return false;
  if(!(_voiceVsBot() || _voiceVsPerson() || sameScreenGame) || gameOver){ voiceStatus('Heard "' + text + '". No game to ' + what); return true; }
  _voice.asking = what; _voice.pending = null;
  _voiceSay(what === 'resign' ? 'Resign the game?' : 'Offer a draw?');
  return true;
}
// Called by the bot when it turns a draw down.
function voiceOnDrawDeclined(){
  if(voiceMode() !== 'off'){ _voice.note = 'Draw declined · '; voiceStatus('Draw declined'); }
  speechEvent('Draw declined');
}

// ── Answering an offer ──────────────────────────────────────────────────
// A draw from the bot or an opponent, or a rematch: "accept" or "decline"
// presses the button on screen, so it can do nothing the button could not.
const VOICE_ANSWERS = ['accept', 'decline'];
function _voiceOfferButtons(){
  const bot = document.querySelectorAll('#bm-bot-draw button');
  if(bot.length) return gameOver ? [] : bot;
  const mp = document.querySelectorAll('#mpStatus button[onclick^="mp"]');
  const rematch = mp.length && /Rematch/.test(mp[0].getAttribute('onclick'));
  return mp.length && !!gameOver === rematch ? mp : [];
}
function _voiceAnswerOffer(text){
  const buttons = _voiceOfferButtons();
  if(buttons.length < 2){ voiceStatus('Heard "' + text + '". No offer to answer'); return; }
  const yes = text === 'accept';
  buttons[yes ? 0 : 1].click();
  _voiceSay(yes ? 'Accepted' : 'Declined');
}
// What was said and not understood is worth keeping too: it is where the
// recognizer fails.
function _voiceMissed(text, clip, conf, shown, why, where){
  _voiceLog({ clip, text, conf, order:[], byMaia:false, shown, why, where }, null);
}
// The position a clip was said in, and whose move the board was waiting for.
function _voiceWhere(){
  return { fen: boardToFen(board, turn, castling, epSq),
           state: _voice.hold ? 'move still open to correction' : voiceTurnOpen() ? 'your turn' : 'their turn' };
}

// ── What could not be acted on ──────────────────────────────────────────
// The recognizer for the position only knows legal moves, so anything else
// comes out as noise. A second one, knowing every move, hears the same clip
// so it can be said back. Not "illegal": a player who has lost the position
// corrects it themselves.
let _voiceAny = null;
function _voiceHearAny(clip){
  if(!_voice.model) return Promise.resolve('');
  if(!_voiceAny){
    const rec = new _voice.model.KaldiRecognizer(clip.rate, JSON.stringify(voiceAnyPhrases().concat('[unk]')));
    _voiceAny = { rec, heard:null };
    rec.on('result', msg => { if(_voiceAny.heard) _voiceAny.heard(msg.result.text || ''); });
  }
  return new Promise(done => {
    const parts = [];
    let timer = setTimeout(finish, 4000);
    function finish(){
      _voiceAny.heard = null;
      done(parts.join(' ').replace(/\[unk\]/g, '').replace(/\s+/g, ' ').trim());
    }
    // The answer can come in pieces; it is whole when they stop coming.
    _voiceAny.heard = text => { parts.push(text); clearTimeout(timer); timer = setTimeout(finish, 350); };
    _voiceAny.rec.acceptWaveformFloat(clip.pcm.slice(), clip.rate);
    _voiceAny.rec.retrieveFinalResult();
  });
}
async function _voiceCantAct(text, clip, conf){
  const where = _voiceWhere();
  const key = _voice.key;
  let said = await _voiceHearAny(clip);
  if(key !== _voice.key){ _voiceMissed(text, clip, conf, '', 'the position changed', where); return; }
  const own = text.replace(/\[unk\]/g, '').replace(/\s+/g, ' ').trim();
  // What is left of a half-understood phrase could be a different move.
  if(!voiceSoundsLikeMove(said)) said = !text.includes('[unk]') && voiceSoundsLikeMove(own) ? own : '';
  // A cough, not a move: any countdown goes on.
  if(!said && text === '[unk]'){ _voiceMissed(text, clip, conf, '', 'noise', where); return; }
  _voice.pending = null;
  const shown = said ? 'Heard "' + voiceEchoShown(said) + '"' : 'Didn\'t catch that';
  _voiceMissed(text, clip, conf, shown, said ? 'not a legal move here' : 'not understood', where);
  _voiceNo(shown);
}

// ── Play after a pause ──────────────────────────────────────────────────
function _voiceOffer(entry, delay){
  entry.delay = delay; entry.due = Date.now() + delay;
  _voice.pending = entry;
  _voiceAsk(entry, entry.order[entry.i], '');
}
function _voiceCountdown(){
  const P = _voice.pending;
  if(!P || !P.delay) return;
  // The wait starts when the voice finishes, and holds while the player talks.
  const ss = window.speechSynthesis;
  const talking = _voice.partial.replace(/\[unk\]/g, '').trim() && Date.now() - _voice.partialAt < 1500;
  if((ss && (ss.speaking || ss.pending)) || talking){ P.due = Date.now() + P.delay; return; }
  if(Date.now() >= P.due) _voicePlay(P.order[P.i], P);
}

// ── Correcting a move already played ────────────────────────────────────
// Bot games only: there is nobody to be unfair to. It is not a takeback and
// does not count as one.
function voiceHoldBot(){ return !!_voice.hold; }
// The bot's think time counts from the player's move, so the wait is not added
// on top of it. Taken once, by the turn that follows a release.
let _voiceCredit = 0;
function voiceThinkCredit(){ const ms = _voiceCredit; _voiceCredit = 0; return ms; }
// Called before the move is made, so the bot is held from the first moment.
function _voiceHoldStart(){
  const ms = voiceHoldMs();
  if(!ms) return;
  const live = clockActive && _clockAnchorMs
    ? Math.max(0, _clockAnchorSec - Math.floor((Date.now() - _clockAnchorMs) / 1000))
    : (turn === 'w' ? clockTimeW : clockTimeB);
  _voice.hold = { ms, at:Date.now(), due:Date.now() + ms, ply:gameMovesAlgebraic.length + 1, gen:_botGameGen,
    color:turn, clock:live, other:turn === 'w' ? clockTimeB : clockTimeW,
    legal:_voice.legal, phrases:_voice.phrases };
}
function _voiceHoldTick(){
  const H = _voice.hold;
  if(!H) return;
  // Taken back, restarted or over by some other route: nothing left to hold.
  if(H.ply !== gameMovesAlgebraic.length || H.gen !== _botGameGen || gameOver){ _voice.hold = null; return; }
  const ss = window.speechSynthesis;
  const talking = _voice.partial.replace(/\[unk\]/g, '').trim() && Date.now() - _voice.partialAt < 1500;
  if((ss && (ss.speaking || ss.pending)) || talking){ H.due = Date.now() + H.ms; return; }
  if(Date.now() >= H.due) _voiceRelease();
}
function _voiceRelease(){
  const H = _voice.hold;
  if(!H) return;
  _voice.hold = null;
  if(botOnMove() && !(botActivePremove && botPremoveTryFire())){
    _voiceCredit = Date.now() - H.at;
    botMakeMove();
  }
}
// The move comes off and the clock goes back, so the increment is not paid twice.
function _voiceUndo(){
  const H = _voice.hold;
  _voice.hold = null;
  if(_voiceVsBot()){ if(!botRewind(1)) return false; }
  else {
    if(!gameRewindPlies(1)) return false;
    updatePlayerBoxes(); render();
  }
  if(clockActive){
    if(H.color === 'w') clockTimeW = H.clock; else clockTimeB = H.clock;
    // Between two people the other clock has been running on a wrong move.
    if(!_voiceVsBot()){ if(H.color === 'w') clockTimeB = H.other; else clockTimeW = H.other; }
    _clockAnchorMs = Date.now(); _clockAnchorSec = H.clock;
    clockUpdateDisplay();
  }
  _voice.armed = null; _voice.take = null; _voice.readback = null; _voice.pre = null;
  _voice.legal = H.legal; _voice.phrases = H.phrases;
  return true;
}
async function _voiceHeldHeard(text, clip, conf){
  const fix = /^(?:no|undo)(?: (.+))?$/.exec(text);
  if(fix){
    const rest = fix[1];
    if(!_voiceUndo()) return;
    if(!rest){ _voiceSay('Say the move'); return; }
    // The rest is heard as if said on its own, against the position restored.
    _voice.key = positionKey(board, turn, castling, epSq);
    // A whole phrase that is no move here: say that back. A second listen to
    // the clip would hear the "no" as something else ("knight").
    if(!rest.includes('[unk]') && !_voice.phrases.has(rest) && voiceSoundsLikeMove(rest)){
      const shown = 'Heard "' + voiceEchoShown(rest) + '"';
      _voiceMissed(text, clip, conf, shown, 'not a legal move here');
      _voiceNo(shown);
      return;
    }
    _voice.chunks = [clip.pcm];
    await _voiceHeard({ text:rest === '[unk]' ? '[unk] [unk]' : rest, result:[{ conf }] });
    // A fresh word list for the position, unless a question is now open.
    if(!_voice.pending && !_voice.hold) _voice.key = null;
    return;
  }
  if(text === 'repeat'){ speechRepeat(); return; }
  if(_voiceCommand(text, clip, conf)) return;
  if(_voice.pre && (text.startsWith('if') || text === 'cancel')){ _voiceArmLogged(text, clip, conf); return; }
  if(!_voice.hold.phrases.has(text)){ _voiceMissed(text, clip, conf, '', 'no "no" in front, so ignored'); return; }
  const shown = 'Heard "' + voiceEchoShown(text) + '". Say "no" first to change the move';
  _voiceMissed(text, clip, conf, shown, 'needs "no" first');
  _voiceNo(shown);
}

// ── Conditional premoves ────────────────────────────────────────────────
function _voiceArm(text){
  const pre = _voice.pre, split = voiceSplitPremove(text);
  if(text === 'cancel'){ _voice.armed = null; _voiceSay('Premove cancelled'); return; }
  if(text === 'repeat'){ speechRepeat(); return; }
  const cases = [];
  for(const x of (split && pre.map.get(split.theirs)) || []){
    const map = voiceAddTake(voiceBuildPhrases(x.replies), x.replies, x.to);
    const replies = map.get(split.mine) || [];
    if(replies.length === 1) cases.push({ theirs: x, mine: replies[0] });
  }
  if(!cases.length){
    const shown = 'Heard "' + text + '". No premove set';
    _voiceNo(shown);
    return shown;
  }
  _voice.armed = { cases, ply: pre.ply, take: split && VOICE_TAKE.includes(split.mine), said: split.mine };
  _voiceSayAs(voiceEchoSpeech(text), voiceEchoShown(text));
}
function _voiceArmLogged(text, clip, conf){
  const shown = _voiceArm(text);
  if(shown) _voiceMissed(text, clip, conf, shown, 'not a premove that can be set');
}
function _voicePlayPremove(){
  const A = _voice.armed;
  if(!A) return;
  const n = gameMovesAlgebraic.length;
  if(n === A.ply && !gameOver) return;   // they have not moved yet
  _voice.armed = null;
  const hit = n === A.ply + 1 && voiceTurnOpen() &&
    A.cases.find(c => c.theirs.from === lastMoveFrom && c.theirs.to === lastMoveTo &&
                      (!c.theirs.promo || board[lastMoveTo].piece === c.theirs.promo));
  if(!hit){ _voice.note = 'Premove dropped · '; _voice.key = null; return; }
  if(A.take) _voice.take = { square: sqName(hit.mine.to), color: turn };
  _voiceReadBack(hit.mine, voiceEchoSpeech(A.said));
  _voice.note = 'Premove ' + hit.mine.san + ' · ';
  tryCommit(hit.mine.from, hit.mine.to, hit.mine.promo);
}

// After you say "take", a recapture on that square is just "take" back.
function voiceShortReply(san, color){
  const t = _voice.take;
  if(!t || color === t.color) return null;
  _voice.take = null;
  return san.includes('x' + t.square) ? 'Take' + (/#$/.test(san) ? ', checkmate' : /\+$/.test(san) ? ', check' : '') : null;
}

function _voiceClip(){
  const n = _voice.chunks.reduce((a, c) => a + c.length, 0), pcm = new Float32Array(n);
  let i = 0; for(const c of _voice.chunks){ pcm.set(c, i); i += c.length; }
  return { pcm, rate: _voice.ctx ? _voice.ctx.sampleRate : 16000 };
}

async function _voiceMaia(){
  if(_voiceVsPerson() || !(typeof botActive !== 'undefined' && botActive && typeof _maiaReady !== 'undefined' && _maiaReady)) return null;
  return ghostMaiaProbs(boardToFen(board, turn, castling, epSq), lcSelectedRating);
}
async function _voiceHeard(result){
  // "take take take", said in one breath, is one take.
  const text = String(result.text || '').trim().replace(/^(take|takes)( (take|takes))+$/, 'take');
  if(!text) return;
  // A "check" or "en passant" after a pause, when the move has already gone.
  if(/^((en|on)( passant)?|passant)? ?(check|checkmate|mate)?$/.test(text)){ _voice.chunks = []; return; }
  const clip = _voiceClip(); _voice.chunks = [];
  const conf = Math.min(1, ...(result.result || []).map(w => w.conf));
  if(VOICE_ANSWERS.includes(text)){ _voiceAnswerOffer(text); return; }
  // With a bot waiting, everything goes to the correction. With a person, only
  // a "no" does: anything else is their move.
  const fixing = /^(no|undo)\b/.test(text) && !_voice.pending;
  if(_voice.hold && (_voiceVsBot() || fixing)){ await _voiceHeldHeard(text, clip, conf); return; }
  if(fixing && text.includes(' ')){
    _voiceMissed(text, clip, conf, 'Too late to change that', 'the correction window had closed');
    _voiceNo('Too late to change that'); return;
  }
  const key = _voice.key;
  // Part of it was not a phrase on the list. What is left over could be a
  // different move ("bishop c four" with no such move leaves "c four").
  if(text.includes('[unk]')){
    if(!_voice.pre) await _voiceCantAct(text, clip, conf);
    else if(text !== '[unk]'){ _voiceMissed(text, clip, conf, 'Didn\'t catch that', 'not understood'); _voiceNo('Didn\'t catch that'); }
    return;
  }
  if(_voiceCommand(text, clip, conf)) return;
  if(_voice.pre){ _voiceArmLogged(text, clip, conf); return; }

  if(_voice.pending){
    const P = _voice.pending;
    if(text === 'yes'){ P.confirmed = true; _voicePlay(P.order[P.i], P); return; }
    if(text === 'repeat'){
      if(P.delay) _voiceOffer(P, P.delay); else _voiceAsk(P, P.order[P.i], '?');
      return;
    }
    if(text === 'cancel'){ _voiceLog(P, null); _voice.pending = null; _voiceSay('Cancelled'); return; }
    // With a countdown running, "no" only stops it: nothing is played unsaid.
    if(text === 'no' && P.delay){ _voiceLog(P, null); _voice.pending = null; _voiceSay('Say the move'); return; }
    if(text === 'no'){
      if(!P.ranked){
        P.ranked = true;
        const probs = await _voiceMaia();
        if(_voice.pending !== P) return;
        if(probs) P.order = [P.order[0], ...P.order.slice(1).sort((a, b) => (probs[b.uci] || 0) - (probs[a.uci] || 0))];
      }
      if(++P.i < Math.min(P.order.length, 3)){ _voiceAsk(P, P.order[P.i], '?'); return; }
      _voiceLog(P, null); _voice.pending = null; _voiceSay('Say the move again'); return;
    }
    // "g", "from g eight", "queen's knight": which of the two.
    const which = P.pick && P.pick.get(text);
    if(which){
      if(!voiceDelay()){ _voicePlay(which, P); return; }
      P.order = [which]; P.i = 0; P.pick = null; P.said = null;
      _voiceOffer(P, voiceDelay()); return;
    }
    // Anything else is the move said again.
    if(_voice.phrases.has(text)){ _voiceLog(P, null); _voice.pending = null; }
  }
  if(text === 'repeat'){ speechRepeat(); return; }
  const heard = _voice.phrases.get(text);
  if(!heard){ await _voiceCantAct(text, clip, conf); return; }

  // The letter is only in doubt if a bare one was said: not for "delta",
  // "take" or "rook takes knight".
  const phonetic = !text.split(' ').some(w => /^[abcdeg]$/.test(w));
  let second = null, probs = null;
  const doubtful = voiceDecide({ heard, legal:_voice.legal, phonetic }).order.length > 1;
  if(doubtful && voiceSecondOpinion){
    try{ second = await voiceSecondOpinion(clip, _voice.legal); }catch(e){ console.warn('second opinion', e); }
  }
  // Maia only puts choices in order. With two pieces to pick from that is
  // needed now; otherwise not until a "no" asks for the next one.
  if(heard.length > 1) probs = await _voiceMaia();
  if(key !== _voice.key) return;   // the position moved on while we thought
  const d = voiceDecide({ heard, legal:_voice.legal, phonetic, second, probs });
  const entry = { take: VOICE_TAKE.includes(text), order:d.order, i:0, clip, text, conf, byMaia:d.byMaia, key, ranked:heard.length > 1 };
  const which = heard.length > 1;
  // With two pieces to choose from, the question has to say which one.
  // "king takes" is read back in full, so the player hears what was taken where.
  // So is a bare "castle": the side is said.
  if(!which && !VOICE_PIECE_TAKES.test(text) && !/^castles?$/.test(text)) entry.said = text;
  if(voiceDelay() && !which && !(voiceMode() === 'unsure' && d.ask)) _voiceOffer(entry, voiceDelay());
  else if(voiceMode() === 'always' || (voiceMode() === 'unsure' && d.ask) || which){
    if(which) entry.pick = voicePickers(heard);
    _voice.pending = entry;
    _voiceAsk(entry, d.order[0], which ? '? Or say which' : '?');
  } else _voicePlay(d.order[0], entry);
}

function _voicePlay(move, entry){
  _voice.pending = null;
  if(entry.key !== positionKey(board, turn, castling, epSq) || !voiceTurnOpen()) return;
  _voiceLog(entry, move.san);
  const color = turn;
  if(!entry.confirmed) _voiceHoldStart();
  const echo = entry.said && voiceEcho(entry.said, move, _voice.phrases);
  // After a countdown it has been said already.
  if(entry.delay){ if(_speechWanted(color)) _voice.readback = { san: move.san, color, text: ' ' }; }
  else _voiceReadBack(move, echo ? voiceEchoSpeech(echo) : _voiceSpoken(move.san));
  _voice.take = entry.take ? { square: sqName(move.to), color } : null;
  _voice.note = 'Played ' + move.san + ' · ';
  tryCommit(move.from, move.to, move.promo);
}

// ── Saved clips, for measuring the recognizers against real voices ──────
function _voiceDb(){
  return new Promise((res, rej) => {
    const r = indexedDB.open('bm_voicelog', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('clips', { autoIncrement:true });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
// played: the SAN the player accepted, or null when they rejected it.
function _voiceLog(entry, played){
  if(_speechPref('selVoiceClips', 'no') !== 'save') return;
  const pcm = Int16Array.from(entry.clip.pcm, v => Math.max(-1, Math.min(1, v)) * 32767);
  const row = { at:Date.now(), heard:entry.text, conf:entry.conf, offered:entry.order.map(m => m.san),
                played, byMaia:entry.byMaia, rate:entry.clip.rate, pcm,
                shown:entry.shown || '', why:entry.why || '' };
  Object.assign(row, entry.where || _voiceWhere());
  _voiceDb().then(db => {
    const st = db.transaction('clips', 'readwrite').objectStore('clips');
    st.add(row);
    const c = st.count();
    c.onsuccess = () => { let extra = c.result - VOICE_CLIP_CAP; if(extra <= 0) return;
      st.openCursor().onsuccess = e => { const cur = e.target.result; if(cur && extra-- > 0){ cur.delete(); cur.continue(); } }; };
  }).catch(e => console.warn('voice log', e));
}
async function voiceDownloadClips(){
  const db = await _voiceDb();
  const rows = await new Promise((res, rej) => {
    const r = db.transaction('clips').objectStore('clips').getAll();
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  if(!rows.length){ alert('No voice clips saved on this device yet.'); return; }
  const b64 = a => { const u = new Uint8Array(a.buffer); let s = '';
    for(let i = 0; i < u.length; i += 32768) s += String.fromCharCode.apply(null, u.subarray(i, i + 32768));
    return btoa(s); };
  const blob = new Blob([JSON.stringify(rows.map(r => Object.assign({}, r, { pcm:b64(r.pcm) })))], { type:'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = 'blundermind-voice-clips.json'; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ── Microphone and model ────────────────────────────────────────────────
function _voiceLoadLib(){
  if(window.Vosk) return Promise.resolve();
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = VOICE_LIB_URL; s.onload = res; s.onerror = () => rej(new Error('library did not load'));
    document.head.appendChild(s);
  });
}

async function voiceStart(){
  if(_voice.loading || _voice.stream || voiceMode() === 'off') return;
  _voice.loading = true;
  try{
    // The microphone first: the permission prompt belongs to the tap.
    // Noise suppression off: it eats the soft start of "d" and "b".
    _voice.stream = await navigator.mediaDevices.getUserMedia({ audio:{ echoCancellation:true, noiseSuppression:false, autoGainControl:true } });
    _voice.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if(!_voice.model){
      voiceStatus('Getting the voice model (40 MB, first time only)…');
      await _voiceLoadLib();
      _voice.model = await window.Vosk.createModel(new URL(VOICE_MODEL_URL, location.href).href, -1);
    }
    if(voiceMode() === 'off'){ voiceStop(); return; }
    const src = _voice.ctx.createMediaStreamSource(_voice.stream);
    _voice.node = _voice.ctx.createScriptProcessor(2048, 1, 1);
    _voice.node.onaudioprocess = e => {
      // Never listen to our own voice.
      const ss = window.speechSynthesis;
      if(ss && (ss.speaking || ss.pending)) _voice.quietUntil = Date.now() + 150;
      if(!_voice.rec || Date.now() < _voice.quietUntil) return;
      const data = e.inputBuffer.getChannelData(0);
      _voice.chunks.push(data.slice());
      while(_voice.chunks.length > 120) _voice.chunks.shift();   // about 5 s
      try{ _voice.rec.acceptWaveformFloat(data.slice(), _voice.ctx.sampleRate); _voiceHurry(); }catch(err){ console.warn('voice', err); }
    };
    src.connect(_voice.node); _voice.node.connect(_voice.ctx.destination);
    await _voice.ctx.resume();
    _voice.key = null;
    _voiceRefresh();
    if(!_voice.rec) voiceStatus('🎤 On. Listens on your turn');
  }catch(e){
    console.warn('voice start', e);
    voiceStop();
    voiceStatus(e && e.name === 'NotAllowedError' ? 'Microphone blocked. Allow it, then tap here'
              : 'Move by voice could not start. Tap here to retry');
  }finally{ _voice.loading = false; }
}
function voiceStop(){
  _voiceRelease();
  if(_voice.node) _voice.node.disconnect();
  if(_voice.stream) _voice.stream.getTracks().forEach(t => t.stop());
  if(_voice.ctx) _voice.ctx.close().catch(() => {});
  if(_voice.rec) _voice.rec.remove();
  Object.assign(_voice, { stream:null, ctx:null, node:null, rec:null, key:'', pending:null, chunks:[], partial:'', pre:null, armed:null, take:null, asking:null, readback:null });
}

function saveVoicePrefs(){
  for(const [id, key] of _VOICE_PREFS){
    try{ localStorage.setItem(key, document.getElementById(id).value); }catch(e){}
  }
  if(!voiceHoldMs()) _voiceRelease();
  if(voiceMode() === 'off'){ voiceStop(); voiceStatus(''); }
  else voiceStart();
}

// Choices saved before Voice moves and Confirm were two settings.
function _voiceOldPrefs(){
  try{
    const moves = localStorage.getItem('bm_voiceMoves'), delay = localStorage.getItem('bm_voiceDelay') || '';
    if(['always', 'unsure', 'never'].includes(moves)){
      localStorage.setItem('bm_voiceMoves', 'on');
      localStorage.setItem('bm_voiceConfirm', moves === 'never' ? 'off' : moves);
    }
    if(delay.startsWith('hold')) localStorage.setItem('bm_voiceDelay', delay.slice(4));
  }catch(e){}
}
function initVoice(){
  _voiceOldPrefs();
  for(const [id, key] of _VOICE_PREFS){
    const el = document.getElementById(id);
    let v = null; try{ v = localStorage.getItem(key); }catch(e){}
    if(el && v && [...el.options].some(o => o.value === v)) el.value = v;
  }
  // A saved "on" waits for a tap: browsers will not start audio without one.
  if(voiceMode() !== 'off') voiceStatus('🎤 Tap here to start listening');
  setInterval(_voiceRefresh, 100);
}
if(typeof document !== 'undefined') initVoice();
