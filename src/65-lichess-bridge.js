
// ══════════════════════════════════════════════════════════════════════════════
// LICHESS BOT BRIDGE — this tab plays on Lichess as a BOT account
// ══════════════════════════════════════════════════════════════════════════════
// Lichess is the transport; Blundermind is the player. The bridge listens for
// challenges to the bot account, accepts the ones its filters allow, and plays
// each game ON THIS BOARD with whatever bot this page is set to. The opponent's
// moves arrive from Lichess and go through executeMove() as if the human had
// played them; the bot answers through its own botMakeMove(), and executeMove()
// hands every move back here (lichessOnLocalMove) so the bot's are posted.
//
// Lichess owns the game: its clock and its result. The page's clock is reset
// from the server's on every update, and the page never ends a Lichess game on
// its own — no local flag, no automatic repetition or fifty-move draw. It
// claims those and waits for the server to say the game is over.
//
// One game at a time: the page has one board. Challenges that arrive while a
// game is on are declined with "later".
//
// Casual games only, and not a setting. A bot's strength can be changed
// between games, so a rated bot could be raised to 2600 at full strength,
// then dialled down and farmed by its owner for rating.
//
// The token belongs to the bot account. It lives in this browser's
// localStorage and is sent to lichess.org only — a stand-in test server is
// honoured on a localhost page and nowhere else, so no link can ever point a
// stored token at another host.
//
// A bot is connected from the Bot Builder. The board's panel shows only while
// this tab hosts one — connecting, connected, or stopped by an error — so a
// player who never uses Lichess never sees it. Only a page opened with
// ?lichess reconnects by itself, so an ordinary Blundermind tab never turns
// into a bot host.

const LB_KEY = 'bm_lichessBot';
const LB_DEFAULTS = {
  token: '', auto: true, bots: false,
  speeds: { bullet: false, blitz: true, rapid: true, classical: true },
  // Chess960 challenges too (off until asked for: how Maia plays it has not
  // been measured). Standard chess is always accepted.
  chess960: false,
  // Games from a set position (Lichess's "From Position"): standard chess from
  // whatever position the challenger set up, so an ending can be played out
  // again. On unless turned off: the engines play it as they play any position.
  fromPosition: true,
};
// Lichess's own order, fastest first — a refusal says which way a speed missed.
const LB_SPEED_ORDER = ['ultraBullet', 'bullet', 'blitz', 'rapid', 'classical', 'correspondence'];
const LB_REASON_TEXT = {
  later: 'busy — one game at a time', loading: 'engines still loading',
  tooFast: 'too fast', tooSlow: 'too slow',
  timeControl: 'needs a clock', casual: 'casual games only',
  standard: 'standard start position only', variant: 'standard chess only',
  variant960: 'standard chess and Chess960 only',
  setPosition: 'set position not valid',
  noBot: 'not playing bots', generic: 'declined',
};
const LB_STATUS_TEXT = {
  off: 'Not connected', connecting: 'Connecting to Lichess…',
  waiting: 'Waiting for challenges', playing: 'Playing', error: 'Error',
};

let lbSettings = null;        // the persisted settings above
let lbAccount = null;         // { id, username } of the connected bot account
let lbState = 'off';          // off | connecting | waiting | playing | error
let lbStateNote = '';         // detail for the error state
let lbWantConnected = false;  // the user asked to be connected (streams reopen)
let lbEventAbort = null;      // aborts the event stream
// The Rematch button's offer, for a short while after a game: { id, name, secs,
// inc, chess960, color, until } or null. Sending it needs the challenge:write
// permission on the token (tokens made before Dec 2026 lack it).
let lbRematch = null, lbRematchTimer = null;
const LB_REMATCH_MS = 90000;
let lbGame = null;            // the game this tab is playing, see _lbNewGame
// Opponent id → the rating they asked for in the game chat. Kept for their
// rematches; goes when this page reloads.
const lbRatingChoices = new Map();
// Opponent id → the CP Budget they asked for (cp100), kept the same way. Its
// range is the builder's Budget slider.
const lbBudgetChoices = new Map();
const LB_CP_MIN = 0, LB_CP_MAX = 300;
// Opponent id → the think time they asked for (think15s), in seconds, kept the
// same way. It runs the builder's Fixed timing at that many seconds a move
// (still capped by the bot's clock, so a short game cannot flag it); "think
// mirror" ('mirror') plays at the opponent's own pace; "think auto" gives the
// bot its own timing back. Blink on forced moves goes with the bot's own
// timing only (Ben, Nov 20): a fixed time is that time, and mirror is their
// pace, so neither blinks.
const lbThinkChoices = new Map();
const LB_THINK_MAX_S = 60;
// Opponent id → the Temp they asked for (temp2, temp 0.5), kept the same way:
// 0 plays the most popular move every time, 10 lets the personality choose
// (Blind Conviction), and between them it blends the two (botBlendTemp,
// src/50-bot-engine.js). The CP Budget still decides which moves may be
// played. "temp auto" gives the bot its own pick back: for a Blind Conviction
// bot that is temp 10, which is why the greeting calls 10 the default. On a
// Maia bot with no personality there is nothing to blend, so there temp is
// Maia's own temperature, 0 to 2 (botChatMaiaTemp, _lbTempIsMaia).
const lbTempChoices = new Map();
// Opponent id → time-pressure degradation (degrade on / off), kept the same
// way: true runs Curve A, the rating Maia is called with, on the Regan model
// for the game's clock (_lbReganCurveA); false runs it not at all; "degrade
// auto" gives the bot its own again. Curve B, the temperature, is never
// touched: degrade moves the rating only (Ben, Nov 20). The curve follows the
// think time, so with a fixed one it does nothing (_timePressureApplies).
const lbDegradeChoices = new Map();
// Opponent id → the opening book (book on / off), kept the same way. Where a
// bot takes it, the chat decides its book instead of the builder: until they
// ask, on in a Chess960 game and off in a standard one (Ben, Nov 22). On is the
// Lichess opening explorer at the bot's rating: in Chess960 the most common
// move, which stays in book longest; in standard chess each move as often as
// it was played. "book auto" gives that default back. botChatBook in the engine.
const lbBookChoices = new Map();
// Opponent id → the takebacks they allow themselves (takebacks on / off / 3),
// kept the same way: -1 every one, 0 none, N the first N of each game, as the
// builder's Draws & Takebacks row counts them (botTakebackLimit). "takebacks
// auto" gives the bot's own back. Asked mid-game, the moves already taken back
// count. Lichess still greys out their button unless both accounts allow
// takebacks in their preferences (lila Takebacker.isAllowedByPrefs).
const lbTakebackChoices = new Map();
const LB_TAKEBACK_MAX = 99;
const LB_TAKEBACK_PREF_NOTE = 'Lichess greys the button out unless both players’ preferences allow takebacks.';
// The commands a bot takes besides the rating: its own list, ticked in the
// builder's Lichess popup (cfg.lichessCommands). A bot saved before there was
// a list takes the three there were then, so Blundermind-01 is as it was.
// Blundermind-M3, plain Maia (Nov 20): think, temp and degrade.
const LB_COMMANDS = ['cp', 'think', 'temp', 'degrade', 'book', 'takeback'];
const LB_COMMANDS_DEFAULT = ['cp', 'think', 'temp'];
const LB_CHAT_COOLDOWN_MS = 3000;
let lbAccepting = null;       // challenge id accepted, its gameStart not yet here
let lbStarting = false;       // botStart() is running on Lichess's behalf
let lbReplaying = false;      // rebuilding a game from the server's move list
let lbLogLines = [];
// Long enough for a whole game: every bot move is a line (what made it — see
// lastBotMoveDetail), alongside the game's events.
const LB_LOG_MAX = 400;
let lbQuickCloses = 0;        // event streams that closed right after opening
let lbLoadingWatch = null;    // redraws the panel once the engines are ready
let _lbQueue = Promise.resolve();

// ── Hooks the rest of the page calls (all guarded with typeof) ─────────────
// A Lichess game is on this board right now.
function lichessGameLive() {
  return !!(lbGame && lbGame.boardReady && !lbGame.ended);
}
// The tab belongs to the bot: local games, resigning and draw offers are off.
function lichessHosting() {
  return lbWantConnected || lichessGameLive();
}
// Hosting, or reconnecting as a host tab that has just (re)loaded. Its board
// belongs to Lichess, so the page's resume-a-live-game snapshot is neither
// written nor restored here: restored, it was a local game in progress, and
// Connect stopped to ask whether to forfeit it — a question a headless host
// never answers. A reload rebuilds from the server's move list instead.
function lichessHostTab() {
  return lichessHosting() || lbState === 'connecting';
}
function lichessStartingGame() { return lbStarting; }
function lichessBoardLocked() { return lichessHosting(); }
// Shown in the human's seat while a Lichess game is on the board.
function lichessOpponentName() {
  const g = lbGame;
  if (!g || !g.boardReady || !g.opponent) return null;
  return _lbWho(g.opponent);
}
function lichessExplainLock() {
  if (typeof showEngineWarning === 'function')
    showEngineWarning('This tab is hosting your Lichess bot. Disconnect it in the Lichess panel to play here.');
}

// Every move made on the board passes through here, called by executeMove()
// after the board, the counters and the end-of-game test are updated.
function lichessOnLocalMove(from, to, promo, piece) {
  const g = lbGame;
  if (!g || !g.boardReady || g.ended) return;
  const isPromo = !!piece && piece.piece === 'P' && (to < 8 || to >= 56);
  let uci = sqToUci(from, to, isPromo ? String(promo || 'Q').toLowerCase() : '');
  // A castle in a set position, as Lichess writes it: king takes rook (e1h1,
  // not the board's e1g1). The board's moves are compared with the server's
  // one by one, and Lichess takes this spelling there too.
  if (g.kxrCastles && piece && piece.piece === 'K' &&
      Math.floor(from / 8) === Math.floor(to / 8) && Math.abs(to - from) === 2)
    uci = sqToUci(from, Math.floor(from / 8) * 8 + (to > from ? 7 : 0), '');
  g.local.push(uci);
  if (lbReplaying) return;
  // The opponent's moves came from the server; only the bot's go back, and not
  // one the server sent (played for the bot elsewhere: _lbApplyServerBotMove).
  const botMoved = !!piece && piece.color === g.colorLetter;
  if (botMoved && !g.fromServer) {
    _lbSendMove(g, uci);
    // What made the move: "27... Rg8  Flounder 1825, depth 8".
    const ply = g.local.length;
    const san = (typeof gameMovesAlgebraic !== 'undefined' && gameMovesAlgebraic[gameMovesAlgebraic.length - 1]) || uci;
    const how = (typeof lastBotMoveDetail !== 'undefined' && lastBotMoveDetail) ||
                (typeof lastBotMoveSource !== 'undefined' && lastBotMoveSource) || '';
    lbLog(Math.ceil(ply / 2) + (ply % 2 ? '. ' : '... ') + san + (how ? '  ' + how : ''));
  }
  _lbCheckClaims(g, botMoved);
}

// The bot's answer to the opponent's standing draw offer, with the reason for
// the log (the host's log — the opponent on Lichess never sees it). An answer
// reached after the offer has gone is dropped: a yes posted then is an OFFER of
// the bot's own, the opposite of what it decided. Returns whether it was sent.
// On a yes the server ends the game; the board waits for it.
function lichessAnswerDraw(yes, why) {
  const g = lbGame;
  if (!g || g.ended) return false;
  if (!g.oppDrawOpen) {
    lbLog('The draw offer was gone before the bot answered' + (why ? ' (it would have ' + (yes ? 'accepted' : 'declined') + ': ' + why + ')' : ''));
    return false;
  }
  g.drawAnswered = true;
  g.drawAccepted = !!yes;
  lbLog((yes ? 'The bot accepts the draw' : 'The bot declines the draw') + (why ? ': ' + why : ''));
  _lbPost('/api/bot/game/' + g.id + '/draw/' + (yes ? 'yes' : 'no')).then(r => {
    if (!r.ok && lbGame === g && !g.ended) lbLog('Lichess refused the bot\'s draw answer: ' + _lbErr(r));
  });
  return true;
}
// The bot's own offer (botMaybeOfferDraw).
function lichessOfferDraw() {
  const g = lbGame;
  if (!g || g.ended) return;
  lbLog('The bot offers a draw');
  _lbPost('/api/bot/game/' + g.id + '/draw/yes');
}
// The opponent's offer is standing and the bot has not answered it. Its move
// would decline it unread, so the engine answers first (_botAnswerDrawFirst)
// and a premove stands aside (botPremoveTryFire).
function lichessDrawAwaitingAnswer() {
  const g = lbGame;
  return !!(g && g.boardReady && !g.ended && g.oppDrawOpen && !g.drawAnswered);
}
// The bot said yes and the server has yet to end the game: no move now.
function lichessDrawAccepted() {
  const g = lbGame;
  return !!(g && !g.ended && g.drawAccepted);
}
// Read from each gameState BEFORE the opponent's move goes onto the board:
// that move can fire the bot's premove or start it thinking.
function _lbNoteDrawOffer(g, st) {
  const open = !!(g.colorLetter === 'w' ? st.bdraw : st.wdraw);
  if (open && !g.oppDrawOpen) { g.drawAnswered = false; g.drawAccepted = false; }   // a new offer
  g.oppDrawOpen = open;
}

// ── Settings and log ────────────────────────────────────────────────────────
function _lbLoadSettings() {
  let s = null;
  try { s = JSON.parse(localStorage.getItem(LB_KEY) || 'null'); } catch (e) { s = null; }
  s = Object.assign({}, LB_DEFAULTS, s || {});
  s.speeds = Object.assign({}, LB_DEFAULTS.speeds, (s && s.speeds) || {});
  // Saved before casual-only: dropped so they are not saved back.
  delete s.casual; delete s.rated;
  return s;
}
function _lbSaveSettings() {
  try { localStorage.setItem(LB_KEY, JSON.stringify(lbSettings)); } catch (e) {}
}

function lbLog(text) {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0'), mm = String(d.getMinutes()).padStart(2, '0');
  lbLogLines.push(hh + ':' + mm + '  ' + text);
  if (lbLogLines.length > LB_LOG_MAX) lbLogLines.shift();
  console.log('[lichess]', text);
  lbRender();
}

function _lbSetState(state, note) {
  lbState = state;
  lbStateNote = note || '';
  lbRender();
}

// ── HTTP ────────────────────────────────────────────────────────────────────
function _lbApiBase() {
  if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
    const q = new URLSearchParams(location.search).get('lichessApi');
    if (q) return q.replace(/\/+$/, '');
  }
  return 'https://lichess.org';
}
function _lbHeaders(extra) {
  return Object.assign({ Authorization: 'Bearer ' + (lbSettings.token || '') }, extra || {});
}
function _lbSleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Lichess asks for one request at a time, and a minute's pause after a 429.
// Every POST goes through this queue, in order — a move always reaches the
// server before the draw claim that follows it. `once` is for what can be lost
// (chat): one try and no waiting, because whatever is queued behind it waits too.
function _lbPost(path, body, once) {
  const run = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      let res;
      try {
        res = await fetch(_lbApiBase() + path, {
          method: 'POST',
          headers: _lbHeaders(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : null),
          body: body || undefined,
        });
      } catch (e) {
        if (once) break;
        await _lbSleep(1000);
        continue;
      }
      if (res.status === 429) {
        if (once) return { ok: false, status: 429, data: { error: 'rate limited' } };
        lbLog('Lichess asked for a pause (429) — waiting a minute');
        await _lbSleep(60000);
        continue;
      }
      let data = null;
      try { data = await res.json(); } catch (e) {}
      return { ok: res.ok, status: res.status, data };
    }
    return { ok: false, status: 0, data: { error: 'network error' } };
  };
  const p = _lbQueue.then(run, run);
  _lbQueue = p.catch(() => {});
  return p;
}
function _lbErr(r) {
  return (r && r.data && r.data.error) || ('HTTP ' + (r ? r.status : '?'));
}

// Read an ndjson stream line by line. Lichess sends an empty line every few
// seconds to keep it open; silence longer than watchdogMs means the
// connection died quietly, so it is cut and the caller reopens it.
async function _lbStream(path, signal, onMsg, watchdogMs) {
  const res = await fetch(_lbApiBase() + path, {
    headers: _lbHeaders({ Accept: 'application/x-ndjson' }), signal,
  });
  if (!res.ok) {
    const err = new Error('HTTP ' + res.status);
    err.status = res.status;
    throw err;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', last = Date.now();
  const dog = setInterval(() => {
    if (Date.now() - last > watchdogMs) { try { reader.cancel(); } catch (e) {} }
  }, 5000);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      last = Date.now();
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (e) { continue; }
        try { onMsg(msg); } catch (e) { console.warn('[lichess] handler error:', e); }
      }
    }
  } finally {
    clearInterval(dog);
  }
}

// ── Connecting ──────────────────────────────────────────────────────────────
// opts.confirmed: the builder's popup already said a game in progress ends.
async function lichessConnect(opts) {
  if (lbWantConnected) return;
  const inp = document.getElementById('lbToken');
  const tok = ((inp && inp.value) || lbSettings.token || '').trim();
  if (!tok) { _lbSetState('error', 'Paste the bot account\'s token first.'); return; }
  // Without the engine this tab would sit "Waiting for challenges" and decline
  // every one (_lbDeclineReason waits for sfReady), never saying why.
  if (typeof sfBrowserSupport === 'function' && sfBrowserSupport()) {
    _lbSetState('error', sfUnsupportedText());
    return;
  }
  // Connecting hands the board to Lichess, so a game in progress here ends.
  if (typeof _isLiveGame === 'function' && _isLiveGame()) {
    if (!(opts && opts.confirmed) &&
        typeof confirmAbandonLiveGame === 'function' && !confirmAbandonLiveGame('Connect as a Lichess bot')) return;
    gameOver = true;
  }
  lbSettings.token = tok;
  _lbSaveSettings();
  if (inp) inp.value = '';
  _lbSetState('connecting');
  let acct = null;
  try {
    const r = await fetch(_lbApiBase() + '/api/account', { headers: _lbHeaders() });
    if (r.status === 401) { _lbDropToken(); _lbSetState('error', 'Lichess rejected this token. Make a new one on the bot account.'); return; }
    if (!r.ok) { _lbSetState('error', 'Lichess answered ' + r.status + ' — try again shortly.'); return; }
    acct = await r.json();
  } catch (e) {
    _lbSetState('error', 'Could not reach Lichess.');
    return;
  }
  if (!acct || acct.title !== 'BOT') {
    _lbSetState('error', '@' + (acct && acct.username) + ' is not a bot account yet. Upgrade it first — it must never have played a game.');
    return;
  }
  lbAccount = { id: acct.id, username: acct.username };
  lbWantConnected = true;
  lbLog('Connected as @' + acct.username);
  _lbWarmEngines();
  _lbEventLoop();
}

function lichessDisconnect() {
  if (lichessGameLive() &&
      !confirm('A Lichess game is in progress. Disconnecting stops the bot from playing it, so it will lose on time. Disconnect anyway?')) return;
  lbWantConnected = false;
  if (lbEventAbort) { try { lbEventAbort.abort(); } catch (e) {} }
  if (lbGame) {
    lbGame.ended = true;
    if (lbGame.abort) { try { lbGame.abort.abort(); } catch (e) {} }
    clearTimeout(lbGame.goneTimer);
    _lbStopStartWatch(lbGame);
    lbGame = null;
  }
  lbAccepting = null;
  if (typeof lbqReset === 'function') lbqReset();
  // An update waiting for the next game is the page's bot now.
  if (lbNextConfig) { botApplyPanelConfig(lbNextConfig, true, { keepModal: true }); lbNextConfig = null; }
  // Local games play the bot as built, not at the last challenger's rating.
  _lbApplyMatchedRating(null);
  // A reload no longer reconnects this tab.
  _lbMarkHostTab(false);
  lbLog('Disconnected');
  _lbSetState('off');
}

function lichessForgetToken() {
  if (lbWantConnected) return;
  _lbDropToken();
  _lbSetState('off');
}
// A token Lichess refuses is never retried; the field comes back for a new one.
function _lbDropToken() {
  lbSettings.token = '';
  _lbSaveSettings();
  lbAccount = null;
}

async function _lbEventLoop() {
  let backoff = 1000;
  while (lbWantConnected) {
    const ctl = new AbortController();
    lbEventAbort = ctl;
    const opened = Date.now();
    try {
      _lbSetState(lbGame ? 'playing' : 'waiting');
      await _lbStream('/api/stream/event', ctl.signal, _lbOnEvent, 25000);
      // Lichess keeps ONE event stream per token and closes the older one, so
      // two tabs on the same bot kick each other off over and over.
      lbQuickCloses = (Date.now() - opened < 10000) ? lbQuickCloses + 1 : 0;
      if (lbQuickCloses >= 2) lbLog('The event stream keeps closing. Is another tab or program connected with this token?');
      backoff = 1000;
    } catch (e) {
      if (!lbWantConnected) break;
      if (e.status === 401) {
        lbWantConnected = false;
        _lbDropToken();
        _lbSetState('error', 'Lichess rejected the token (401). Paste a new one.');
        break;
      }
      if (e.name !== 'AbortError') lbLog('Event stream lost (' + (e.message || e) + ') — reconnecting');
    }
    if (!lbWantConnected) break;
    _lbSetState('connecting');
    await _lbSleep(backoff);
    backoff = Math.min(backoff * 2, 30000);
  }
}

// ── Engines ─────────────────────────────────────────────────────────────────
// Stockfish always; Maia when the configured bot plays through it.
function _lbNeedsMaia() {
  return ['maia3', 'maia', 'lcmaia', 'hybrid'].includes(botTab) ||
    // Confounder and Sharp read Maia on any engine (botMaiaChildProbe).
    (typeof botUsesMaiaChild === 'function' && botUsesMaiaChild());
}
// A Stoat bot waits for Stoat: hosting it on Maia 3 would put
// the wrong engine in front of a Lichess opponent without saying so.
function _lbNeedsStoat() {
  return typeof botMaiaNet !== 'undefined' && botMaiaNet === 'stoat' && ['maia3', 'maia'].includes(botTab);
}
function _lbEnginesReady() {
  if (_lbNeedsStoat()) return !!sfReady && _stoat.ready && (!_lbNeedsMaia() || botMaiaNetReady());
  return !!sfReady && (!_lbNeedsMaia() || !!_maiaReady);
}
function _lbWarmEngines() {
  // The engine measures its speed as it starts; the log says what it found.
  try {
    if (!sfReady) sfInit().then(() => {
      if (typeof sfSpeedLogLine === 'function') lbLog(sfSpeedLogLine());
    }).catch(() => {});
  } catch (e) {}
  if (_lbNeedsStoat()) {
    if (!_stoat.ready && _stoat.status !== 'downloading' && _stoat.status !== 'loading') {
      try { stoatDownloadModel(); } catch (e) {}
    }
  } else if (_lbNeedsMaia() && !_maiaReady && _maiaStatus !== 'downloading' && _maiaStatus !== 'loading') {
    try { maiaDownloadModel(); } catch (e) {}
  }
}

// ── Challenges ──────────────────────────────────────────────────────────────
function _lbOnEvent(ev) {
  if (!ev || !ev.type) return;
  if (ev.type === 'challenge') _lbOnChallenge(ev.challenge);
  else if (ev.type === 'gameStart') _lbOnGameStart(ev.game || {});
  else if (ev.type === 'challengeCanceled' && ev.challenge) lbLog('Challenge from ' + _lbWho(ev.challenge.challenger) + ' withdrawn');
  // gameFinish: the game stream reports the result itself.
}

function _lbDeclineReason(c) {
  const s = lbSettings;
  if (lbGame || lbAccepting || lbStarting) return 'later';
  if (!_lbEnginesReady()) { _lbWarmEngines(); return 'loading'; }
  const v = c.variant && c.variant.key;
  if (v === 'fromPosition') {
    if (!s.fromPosition) return 'standard';
    // Lichess checks the position before it sends the challenge; this checks
    // the board can set it up too. Lichess has no reason for a bad one, so
    // the challenger hears "standard" (start position only) for it.
    if (!_lbSetPositionOk(c.initialFen)) return 'setPosition';
  }
  if (v === 'chess960' && !s.chess960) return 'variant';
  if (v !== 'standard' && v !== 'chess960' && v !== 'fromPosition') return 'variant';
  if (!c.timeControl || c.timeControl.type !== 'clock') return 'timeControl';
  if (c.speed === 'ultraBullet') return 'tooFast';
  if (!s.speeds[c.speed]) {
    const i = LB_SPEED_ORDER.indexOf(c.speed);
    const ok = Object.keys(s.speeds).filter(k => s.speeds[k]).map(k => LB_SPEED_ORDER.indexOf(k));
    if (!ok.length) return 'timeControl';
    return i < Math.min(...ok) ? 'tooFast' : i > Math.max(...ok) ? 'tooSlow' : 'timeControl';
  }
  if (typeof LBQ_MAX_CLOCK_S === 'number' && c.timeControl.limit + 40 * c.timeControl.increment > LBQ_MAX_CLOCK_S) return 'tooSlow';
  if (c.rated) return 'casual';
  if (c.challenger && c.challenger.title === 'BOT' && !s.bots) return 'noBot';
  // Somebody is in line for the next game (66-lichess-next.js).
  if (typeof lbqRefuses === 'function' && lbqRefuses(c.challenger && c.challenger.id)) return 'later';
  return null;
}

// A FEN's board, read here without parseFen, which would set the live game's
// turn and castling rights: { bd, side, castles }, or null unless it is eight
// full ranks of pieces the board knows.
function _lbFenBoard(fen) {
  if (typeof fen !== 'string') return null;
  const f = fen.trim().split(/\s+/);
  if (f.length < 2 || !/^[wb]$/.test(f[1])) return null;
  const rows = f[0].split('/');
  if (rows.length !== 8) return null;
  const bd = {};
  for (let r = 0; r < 8; r++) {
    let c = 0;
    for (const ch of rows[r]) {
      if (/[1-8]/.test(ch)) { c += +ch; continue; }
      if (!/[pnbrqkPNBRQK]/.test(ch) || c > 7) return null;
      const piece = ch.toUpperCase();
      bd[r * 8 + c] = { piece, color: ch === piece ? 'w' : 'b' };
      c++;
    }
    if (c !== 8) return null;
  }
  return { bd, side: f[1], castles: f[2] || '-' };
}

// Can the board set up this position? Eight full ranks, one king a side, no
// pawn on a back rank, castling rights as KQkq or as rook files (which Lichess
// writes for a rook that is not the outermost on its side), and the side not
// to move not in check.
function _lbSetPositionOk(fen) {
  const p = _lbFenBoard(fen);
  if (!p || !/^(-|[KQkqA-Ha-h]{1,4})$/.test(p.castles)) return false;
  let wk = 0, bk = 0;
  for (const sq in p.bd) {
    const { piece, color } = p.bd[sq], r = Math.floor(sq / 8);
    if (piece === 'P' && (r === 0 || r === 7)) return false;
    if (piece === 'K') { if (color === 'w') wk++; else bk++; }
  }
  if (wk !== 1 || bk !== 1) return false;
  try { if (typeof inCheck === 'function' && inCheck(p.bd, p.side === 'w' ? 'b' : 'w')) return false; } catch (e) { return false; }
  return true;
}

// Lichess plays every set position by Chess960's castling rule: the king goes
// to g1 or c1 and the rook beside it, from wherever the two started, as long
// as neither has moved. With the king on e1 and the rook in its corner that is
// ordinary castling. Does any right here castle from anywhere else? Then the
// board plays the game as Chess960. A tester set up a Chess960 position this
// way (Nov 2026): the board, playing it as standard chess, refused the castle
// d1e1 (king takes rook) and lost track of the game.
function _lbCastles960(fen) {
  const p = _lbFenBoard(fen);
  if (!p || typeof parseCastlingField !== 'function') return false;
  const { cst, files } = parseCastlingField(p.castles, p.bd);
  for (const k of ['wK', 'wQ', 'bK', 'bQ']) {
    if (!cst[k]) continue;
    const r = k[0] === 'w' ? 7 : 0;
    let kf = -1;
    for (let c = 0; c < 8; c++) { const q = p.bd[r * 8 + c]; if (q && q.piece === 'K' && q.color === k[0]) kf = c; }
    if (kf < 0) continue;   // no king at home: a right that cannot be used
    if (kf !== 4 || files[k] !== (k[1] === 'K' ? 7 : 0)) return true;
  }
  return false;
}

async function _lbOnChallenge(c) {
  if (!c || !c.id) return;
  // Our own outgoing challenges come down the same stream.
  if (c.direction === 'out' || (lbAccount && c.challenger && c.challenger.id === lbAccount.id)) return;
  const what = _lbWho(c.challenger) + ' (' + _lbChallengeTc(c) + ', ' + (c.rated ? 'rated' : 'casual') +
    (c.variant && c.variant.key && c.variant.key !== 'standard' ? ', ' + (c.variant.name || c.variant.key) : '') + ')';
  const reason = _lbDeclineReason(c);
  if (reason) {
    const why = (reason === 'variant' && lbSettings.chess960) ? 'variant960' : reason;
    lbLog('Declined ' + what + ': ' + (LB_REASON_TEXT[why] || reason));
    // Lichess has no "still loading" reason; "later" is the true answer to them.
    // Nor one for a position the board can't set up: "standard" is the nearest.
    const sent = reason === 'loading' ? 'later' : reason === 'setPosition' ? 'standard' : reason;
    await _lbPost('/api/challenge/' + c.id + '/decline', 'reason=' + sent);
    return;
  }
  lbAccepting = c.id;
  if (typeof lbqAccepted === 'function') lbqAccepted(c.challenger && c.challenger.id);
  lbLog('Accepting ' + what);
  const r = await _lbPost('/api/challenge/' + c.id + '/accept');
  if (!r.ok) {
    lbLog('Accept failed: ' + _lbErr(r));
    if (lbAccepting === c.id) lbAccepting = null;
    return;
  }
  // The game arrives as a gameStart event. If it never does, stop waiting.
  setTimeout(() => { if (lbAccepting === c.id) lbAccepting = null; }, 20000);
}

// ── Games ───────────────────────────────────────────────────────────────────
function _lbOnGameStart(g) {
  const id = g.gameId || g.id;
  if (!id) return;
  if (lbGame && lbGame.id === id) return;   // the event stream reopened mid-game
  if (lbGame) {
    lbLog('Game ' + id + ' started while ' + lbGame.id + ' is on — this tab plays one at a time, aborting it');
    _lbPost('/api/bot/game/' + id + '/abort');
    return;
  }
  lbAccepting = null;
  // A bot updated from the builder during the last game plays from this one.
  if (lbNextConfig) {
    const c = lbNextConfig;
    lbNextConfig = null;
    botApplyPanelConfig(c, true, { keepModal: true });
    _lbWarmEngines();
    lbLog('Playing with the updated bot');
  }
  lbGame = _lbNewGame(id);
  if (typeof lbqStarting === 'function') lbqStarting(id);
  _lbSetState('playing');
  lbLog('Game started: ' + _lbApiBase() + '/' + id);
  // The engine's speed as it stands now (it is re-read through every game).
  if (typeof sfSpeedLogLine === 'function' && sfReady) lbLog(sfSpeedLogLine());
  _lbGameLoop(lbGame);
}

function _lbNewGame(id) {
  return {
    id, startedAt: Date.now(),
    color: null, colorLetter: null, opponent: null, rated: false, speed: '', clock: null,
    boardReady: false,  // the local game is set up; moves flow both ways
    ended: false,
    local: [],          // UCI moves on this board, in order
    abort: null,        // aborts the game stream (a resync reopens it)
    drawPly: -1, claimPly: -1,
    // Takebacks: the opponent's request standing (answered once per request),
    // the move count an accepted one leaves the game at (-1: none on its way),
    // how many this game, and whether the bot has said it has none to give.
    oppTakebackOpen: false, takebackExpect: -1, takebacksUsed: 0, takebackSaid: false,
    // The bot's own offer to replay its move (_lbOfferReplay): the move count
    // an accepted one leaves (-1: none), and the server's move count.
    replayExpect: -1, serverPly: 0,
    claimPending: -1, claimRule: '',   // a draw claim waiting on the bot's turn (_lbCheckClaims)
    oppDrawOpen: false, // the opponent's draw offer is standing
    drawAnswered: false, drawAccepted: false,   // the bot's answer to it
    viewSet: false,     // the board has been turned to the bot's side for this game
    greeted: false, chatAt: 0,   // the opening line is said; when the last command was answered
    chatHeld: null, chatTimer: null,   // a command that came inside the cooldown, and its timer
    goneTimer: null, goneSince: 0,   // the opponent's departure: claim timer, when it was first reported
    startWatch: null,   // waiting for the opponent's first move: { ply, warn, abort } (_lbWatchStart)
    rebuild: null,      // a rebuild waiting to run: { moves, st, timer } (_lbRequestRebuild)
    resyncNow: false,   // the stream was closed to resync: reopen it at once
    fromServer: false,  // the bot's move being played is the server's, not to be sent back
  };
}

async function _lbGameLoop(g) {
  let backoff = 1000;
  while (lbGame === g && !g.ended && lbWantConnected) {
    const ctl = new AbortController();
    g.abort = ctl;
    try {
      await _lbStream('/api/bot/game/stream/' + g.id, ctl.signal, m => _lbOnGameMsg(g, m), 60000);
      backoff = 1000;
    } catch (e) {
      if (g.ended || lbGame !== g) break;
      if (e.status === 404) { lbLog('Game ' + g.id + ' no longer exists'); _lbFinishGame(g, null); break; }
      if (e.name !== 'AbortError') lbLog('Game stream lost (' + (e.message || e) + ') — reconnecting');
    }
    if (g.ended || lbGame !== g || !lbWantConnected) break;
    // Closed on purpose to resync (_lbResync): reopen at once. It used to wait
    // the back-off's second like a lost stream, with the bot's clock running.
    if (g.resyncNow) { g.resyncNow = false; continue; }
    await _lbSleep(backoff);
    backoff = Math.min(backoff * 2, 15000);
  }
}

function _lbOnGameMsg(g, m) {
  if (lbGame !== g || g.ended) return;
  if (m.type === 'gameFull') _lbOnGameFull(g, m);
  else if (m.type === 'gameState') _lbOnGameState(g, m);
  else if (m.type === 'opponentGone') _lbOnOpponentGone(g, m);
  else if (m.type === 'chatLine') _lbOnChatLine(g, m);
}

function _lbMoves(st) {
  return st && st.moves ? st.moves.split(' ').filter(Boolean) : [];
}

// The first line of every game stream — including each reopened one, which is
// what makes a resync: if the server's moves are not the board's, rebuild.
function _lbOnGameFull(g, full) {
  const meWhite = !!(lbAccount && full.white && full.white.id === lbAccount.id);
  g.color = meWhite ? 'white' : 'black';
  g.colorLetter = meWhite ? 'w' : 'b';
  const o = (meWhite ? full.black : full.white) || {};
  g.opponent = {
    id: o.id || '',
    name: o.name || o.id || (o.aiLevel ? 'Lichess AI level ' + o.aiLevel : 'Anonymous'),
    title: o.title || '', rating: o.rating || null, provisional: !!o.provisional,
  };
  g.rated = !!full.rated;
  g.speed = full.speed || '';
  g.clock = full.clock || null;
  const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  // A Chess960 game starts from the position Lichess dealt (initialFen), and
  // writes its castles king takes rook — as the board does in Chess960.
  g.chess960 = !!(full.variant && full.variant.key === 'chess960');
  // Lichess writes castles king takes rook (e1h1) in every game but a standard
  // one: a set position's too, ordinary castling included (scalachess UciDump;
  // the bot API's e1g1 is for standard chess only). In a set position played
  // as standard chess, the board's castles are spelled that way for Lichess
  // (lichessOnLocalMove) and Lichess's read back (_lbMoveOnBoard).
  g.kxrCastles = false;
  const setFen = (full.initialFen && full.initialFen !== 'startpos' && full.initialFen !== START) ? full.initialFen : null;
  g.startFen = null;
  if (g.chess960) {
    g.startFen = setFen || START;
    const n = (typeof chess960NumberOf === 'function') ? chess960NumberOf(g.startFen) : -1;
    if (!g.boardReady) lbLog('Chess960' + (n >= 0 ? ', position ' + n : ''));
  } else if (setFen) {
    // A set position (From Position): standard chess from there on. The
    // challenge was only accepted with the setting on, so this is the last
    // word on a game started some other way.
    if (!lbSettings.fromPosition || !_lbSetPositionOk(setFen)) {
      lbLog('This game starts from a set position, which ' +
        (lbSettings.fromPosition ? 'the board cannot set up' : 'this bot does not play') + ' — aborting');
      _lbPost('/api/bot/game/' + g.id + '/abort');
      return;
    }
    g.startFen = setFen;
    // Castling from anywhere but e1 and the corners: played as Chess960, which
    // castles as Lichess does here (_lbCastles960).
    if (_lbCastles960(setFen)) g.chess960 = true;
    else g.kxrCastles = true;
    if (!g.boardReady) lbLog('From a set position' + (g.chess960 ? ', castling as in Chess960' : '') + ': ' + setFen);
  }
  const moves = _lbMoves(full.state), st = full.state || {};
  // The game's first line on this page: set the board up now.
  if (!g.boardReady) _lbBeginLocalGame(g, moves);
  // A reopened stream: one rebuild, joined with any already waiting.
  else if (g.rebuild || !_lbSameMoves(g.local, moves)) {
    _lbRequestRebuild(g, moves, st, 'Board out of step with Lichess — rebuilding from the server');
    return;
  }
  _lbAfterState(g, st);
}

// A move from Lichess as this board plays it. In Chess960 Lichess writes a
// castle king takes rook, as the board does; a castle written the standard way
// (king onto g1/c1) is taken too, as long as it can only mean the castle. In a
// set position played as standard chess Lichess writes it king takes rook too
// (e1h1), which the board plays as the king's two squares (e1g1): a king never
// takes its own rook otherwise.
function _lbMoveOnBoard(u) {
  const mv = uciToSq(u);
  if (!mv) return mv;
  if (typeof chess960 !== 'undefined' && chess960) {
    if (typeof chess960CastleAlias === 'function')
      mv.to = chess960CastleAlias(board, mv.from, mv.to, epSq, castling);
  } else {
    const p = board[mv.from], t = board[mv.to];
    const home = p ? (p.color === 'w' ? 56 : 0) : -1;   // a1 or a8
    if (p && p.piece === 'K' && t && t.piece === 'R' && t.color === p.color &&
        mv.from === home + 4 && (mv.to === home + 7 || mv.to === home))
      mv.to = mv.to === home + 7 ? home + 6 : home + 2;
  }
  return mv;
}

function _lbSameMoves(a, b) {
  return a.length === b.length && a.every((u, i) => u === b[i]);
}

// Is the page's bot one that moves its rating for each opponent? A quick pick
// on top of the builder's bot replaced it. A blend has no one rating to move:
// each slot has its own.
function _lbMatching() {
  const cfg = window._lastAppliedBotConfig;
  return !!(cfg && cfg.lichessMatchRating && !window._quickBotLastPick && botTab !== 'hybrid');
}

function _lbEloRange() {
  const flounder = botTab === 'sf' || botTab === 'lcsf';
  return { flounder, min: flounder ? FLOUNDER_ELO_MIN : 600, max: flounder ? FLOUNDER_ELO_MAX : 2600 };
}

// The chat commands this bot takes besides the rating, in LB_COMMANDS' order.
function _lbCommands() {
  const c = (window._lastAppliedBotConfig || {}).lichessCommands;
  return Array.isArray(c) ? LB_COMMANDS.filter(k => c.includes(k)) : LB_COMMANDS_DEFAULT.slice();
}
const _lbOffers = k => _lbCommands().includes(k);

// ── Measured strength ───────────────────────────────────────────────────────
// A bot's engine setting is not always how strong it plays: Blind Conviction,
// the guards and the personality all move it. cfg.lichessStrength, filled in the
// builder's Lichess popup, holds what was measured as [setting, plays like]
// rows, or [setting, plays like, cp] for a row measured at another CP Budget
// than the builder's. A matching bot works backwards from it to the setting,
// and the Budget, that play at the rating wanted, so every rating it talks
// about (the greeting, the range, the chat reply) is a playing strength. With
// none, the setting is the strength.
//
// Rows run in rising strength, settings never falling. Two rows can share a
// setting when a Budget is what moves between them: Blundermind-01 runs out of
// Maia at 600 and 2600, and goes on past them by Budget alone (Maia 600 at
// cp300 plays like 600, at its own 150 like 850; Maia 2600 at 150 plays like
// 2025, at cp50 like 2775). Between two rows it reads a straight line in both
// the setting and the Budget; past the ends, the same gap as the nearest row,
// at that row's Budget.
function _lbStrengthTable() {
  const t = (window._lastAppliedBotConfig || {}).lichessStrength;
  if (!Array.isArray(t) || !t.length) return null;
  const rows = t.map(p => Array.isArray(p) && p.length >= 2 ? [+p[0], +p[1], p[2] == null ? null : +p[2]] : null);
  const ok = rows.every((r, i) => r && Number.isFinite(r[0]) && Number.isFinite(r[1]) &&
    (r[2] == null || Number.isFinite(r[2])) &&
    (i === 0 || (r[1] > rows[i - 1][1] && (r[0] > rows[i - 1][0] ||
      (r[0] === rows[i - 1][0] && (r[2] != null || rows[i - 1][2] != null))))));
  return ok ? rows : null;
}
// The rows measured at the builder's Budget, as [setting, plays like]: what a
// setting plays like when nothing else moves (the bot with no rating to
// match, Flounder's dial steps, the time-pressure curve).
function _lbPlainRows(t) {
  const p = t ? t.filter(r => r[2] == null).map(r => [r[0], r[1]]) : [];
  return p.length ? p : null;
}
// Over [setting, plays like] pairs: col 0 → col 1 reads setting → strength;
// col 1 → col 0, strength → setting.
function _lbStrengthMap(v, t, from) {
  if (!t) return v;
  const to = 1 - from, n = t.length - 1;
  if (v <= t[0][from]) return v - t[0][from] + t[0][to];
  if (v >= t[n][from]) return v - t[n][from] + t[n][to];
  let i = 0;
  while (v > t[i + 1][from]) i++;
  return t[i][to] + (v - t[i][from]) * (t[i + 1][to] - t[i][to]) / (t[i + 1][from] - t[i][from]);
}
const _lbPlaysLike = (setting, t) => Math.round(_lbStrengthMap(setting, _lbPlainRows(t), 0));

// The setting and the Budget (cp0, the builder's, for a row without one) that
// play at strength v.
function _lbRowFor(v, t, cp0) {
  const n = t.length - 1, cp = r => r[2] != null ? r[2] : cp0;
  if (v <= t[0][1]) return { setting: v - t[0][1] + t[0][0], cp: cp(t[0]) };
  if (v >= t[n][1]) return { setting: v - t[n][1] + t[n][0], cp: cp(t[n]) };
  let i = 0;
  while (v > t[i + 1][1]) i++;
  const f = (v - t[i][1]) / (t[i + 1][1] - t[i][1]);
  return { setting: t[i][0] + f * (t[i + 1][0] - t[i][0]), cp: cp(t[i]) + f * (cp(t[i + 1]) - cp(t[i])) };
}
// The strength at which the setting reaches x: the first one (lowest) or the
// last (highest), since a run of rows can hold one setting.
function _lbStrengthOf(x, t, last) {
  const n = t.length - 1;
  if (x < t[0][0] || (!last && x === t[0][0])) return x - t[0][0] + t[0][1];
  if (x > t[n][0] || (last && x === t[n][0])) return x - t[n][0] + t[n][1];
  let i;
  if (last) { i = n; while (t[i - 1][0] > x) i--; i--; }
  else { i = 0; while (t[i + 1][0] < x) i++; }
  return t[i][1] + (x - t[i][0]) * (t[i + 1][1] - t[i][1]) / (t[i + 1][0] - t[i][0]);
}

// The setting and the Budget that play at `wanted`, within what this engine
// can be set to: { setting, cp, est (what it plays like), edge ('low' |
// 'high' | null) }. Inside the range est is the strength asked for: Maia takes
// any setting, so it lands on it. At an end it is the end; on Flounder's
// 25-point dial, what that step plays like.
function _lbSettingFor(wanted, t, cp0) {
  const { flounder, min, max } = _lbEloRange(), { lo, hi } = _lbPerfRange();
  const edge = wanted <= lo ? 'low' : wanted >= hi ? 'high' : null;
  const v = Math.max(lo, Math.min(hi, wanted));
  const row = t ? _lbRowFor(v, t, cp0) : { setting: v, cp: cp0 };
  let setting = Math.max(min, Math.min(max, Math.round(row.setting)));
  // Flounder's dial only holds whole steps; Maia takes any rating.
  if (flounder) setting = Math.round(setting / FLOUNDER_ELO_STEP) * FLOUNDER_ELO_STEP;
  const est = flounder ? _lbPlaysLike(setting, t) : Math.round(v);
  return { setting, cp: row.cp != null ? Math.round(row.cp) : row.cp, est, edge };
}

// ── Curve A on the Regan model, for this game's clock ───────────────────────
// The builder's fit (REGAN in bot-control-panel.html): rating lost at s seconds
// per move, D(s) = 339 − 1442·s^−0.283, anchored at the clock's average pace,
// base/60 + increment. Full strength at the anchor and slower, Regan's loss
// below it. The loss is taken off the playing strength, and each point turned
// back into the setting that plays at it, so a measured bot's curve lands on
// the strength it says too. Knots where the builder seeds them. Only the
// setting moves with the clock, never the Budget, so the loss is read off the
// rows at the builder's Budget, starting from what this setting plays like
// there: Maia 2600 at cp50 (2775) loses Regan's points from Maia 2600's 2025,
// down to a lower Maia still at cp50.
const LB_REGAN = { C: 339, K: 1442, ALPHA: 0.283, SMIN: 0.05, EXPECTED_MOVES: 60, X_MIN: 1, X_MAX: 200 };
const _lbReganD = s => LB_REGAN.C - LB_REGAN.K * Math.pow(Math.max(LB_REGAN.SMIN, s), -LB_REGAN.ALPHA);
function _lbReganCurveA(clock, setting, t) {
  const { min, max } = _lbEloRange();
  t = _lbPlainRows(t);
  const est = _lbStrengthMap(setting, t, 0);
  const raw = clock.initial / 1000 / LB_REGAN.EXPECTED_MOVES + clock.increment / 1000;
  const anchor = Math.max(1.001, Math.min(LB_REGAN.X_MAX / 2, Math.max(0.5, raw)));
  const xs = [LB_REGAN.X_MAX, anchor], steps = 5, r = Math.pow(LB_REGAN.X_MIN / anchor, 1 / (steps + 1));
  for (let k = 1; k <= steps; k++) xs.push(anchor * Math.pow(r, k));
  xs.push(LB_REGAN.X_MIN);
  return xs.map(x => {
    const strength = est + Math.min(0, _lbReganD(x) - _lbReganD(anchor));
    return { x: +x.toFixed(3), y: Math.max(min, Math.min(max, Math.round(_lbStrengthMap(strength, t, 1)))) };
  });
}

// A bot set to match (the builder's Lichess popup) plays each game at the
// challenger's Lichess rating for that speed, plus the bot's offset, unless they
// have asked for a rating in the chat. With no rating to go on, or no game (g
// null, on disconnecting), it plays at the rating it was built with. Always
// worked out from the saved config, never from the last game's numbers, so a
// resync can't stack it up, and the saved bot keeps its own rating. The rating
// wanted is a playing strength: a bot with a measured table is set to whatever
// plays at it. Curve A moves too, since it holds absolute ratings and on Maia
// the curve is what runs: in a game with a clock it is rebuilt on the Regan
// model for that clock; with none, the builder's curve is shifted. Whether it
// runs at all is the bot's, or the opponent's (degrade). Returns
// { setting, cp, est, edge, think, temp, degrade }, or null for a bot that
// doesn't match.
function _lbApplyMatchedRating(g) {
  // A bot that doesn't match takes no chat commands, Temp among them.
  if (!_lbMatching()) { botBlendTemp = null; botChatMaiaTemp = null; botChatBook = null; window._bcpCpFromChat = false; return null; }
  const cfg = window._lastAppliedBotConfig;
  const { flounder } = _lbEloRange();
  const t = _lbStrengthTable();
  const base = +(flounder && cfg.flounderElo != null ? cfg.flounderElo : cfg.elo) || 1500;
  const offset = +cfg.lichessMatchOffset || 0;
  const opp = g && g.opponent;
  const chosen = opp && opp.id ? lbRatingChoices.get(opp.id) : undefined;
  const wanted = chosen != null ? chosen : opp && opp.rating ? opp.rating + offset : null;
  const at = wanted != null ? _lbSettingFor(wanted, t, cfg.cpBudget)
    : { setting: base, cp: cfg.cpBudget, est: _lbPlaysLike(base, t), edge: null };
  const elo = at.setting;
  if (flounder) {
    const dial = document.getElementById('flounderElo'), out = document.getElementById('flounderEloVal');
    if (dial) dial.value = elo;
    if (out) out.textContent = elo;
  } else {
    maia3SetRating(elo);
  }
  botPressureCurveA = !_lbCurveAWanted(opp) ? null
    : g && g.clock ? _lbReganCurveA(g.clock, elo, t)
    : Array.isArray(cfg.ctrlA) && cfg.ctrlA.length >= 2 ? cfg.ctrlA.map(p => ({ x: p.x, y: +p.y + elo - base }))
    : null;
  _quickBotSyncBookRating(elo);
  // The CP Budget: the one the measured table gives for this rating (the
  // builder's, but for a row measured at another), unless they asked for one
  // in the chat. The Hard Floor is never under the Budget (the builder's own
  // rule), so a Budget above the bot's Floor lifts the Floor with it. A Budget
  // they ask for leaves the rating where it was: a smaller Budget plays
  // stronger than it says, and that is the opponent's choice.
  const asked = _lbOffers('cp') && opp && opp.id ? lbBudgetChoices.get(opp.id) : undefined;
  const cp = asked != null ? asked : at.cp;
  const floor = cfg.hardFloorCp != null ? cfg.hardFloorCp : cfg.cpBudget;
  window._bcpCpBudget = cp;
  window._bcpCpHardFloor = cp != null && floor != null ? Math.max(+floor, cp) : floor;
  // Rules for the CP Budget (botRulesInstall) leave a Budget asked for in the
  // chat alone.
  window._bcpCpFromChat = asked != null;
  at.cp = cp;
  at.think = _lbApplyThinkChoice(opp);
  at.temp = _lbApplyTempChoice(opp);
  at.degrade = _lbOffers('degrade') && opp && opp.id ? lbDegradeChoices.get(opp.id) : undefined;
  at.book = _lbApplyBookChoice(opp, g);
  at.takebacks = _lbTakebackLimit(g);
  if (opp && !g.matchLogged) {
    g.matchLogged = true;
    if (at.book != null) lbLog('Opening book ' + (at.book ? 'on' : 'off') + ': ' + opp.name + ' asked for it in the chat');
    if (_lbOffers('takeback') && opp.id && lbTakebackChoices.has(opp.id)) {
      lbLog('Takebacks ' + _lbTakebackWord(at.takebacks) + ': ' + opp.name + ' asked for it in the chat');
    }
    if (at.think != null) lbLog('Think time ' + _lbThinkWord(at.think) + ': ' + opp.name + ' asked for it in the chat');
    if (at.temp != null) lbLog('Temp ' + at.temp + ': ' + opp.name + ' asked for it in the chat');
    if (at.degrade != null) lbLog('Time-pressure degradation ' + (at.degrade ? 'on' : 'off') + ': ' + opp.name + ' asked for it in the chat');
    const plays = (flounder ? 'Flounder ' : 'Maia ') + elo + (cp !== cfg.cpBudget ? ', CP budget ' + cp : '') +
      (t ? ' (plays like ' + at.est + ')' : '');
    if (asked != null) lbLog('CP budget ' + asked + ': ' + opp.name + ' asked for it in the chat (built with ' + cfg.cpBudget + ')');
    lbLog(chosen != null
      ? 'Playing at ' + plays + ': ' + opp.name + ' asked for ' + chosen + ' in the chat'
      : opp.rating
      ? 'Playing at ' + plays + ': ' + opp.name + ' is rated ' + opp.rating + (opp.provisional ? '?' : '') +
        (offset ? ', offset ' + (offset > 0 ? '+' : '') + offset : '')
      : opp.name + ' has no rating to match: playing at ' + plays);
  }
  return at;
}

// The think time this opponent asked for, put into effect: the builder's Fixed
// timing at that many seconds a move, or mirror, their own pace — neither with
// blink — or, with none (or no game, or a bot that doesn't take think), the
// timing the bot was built with, blink and all. Returns the choice (seconds
// or 'mirror'), or undefined.
function _lbApplyThinkChoice(opp) {
  const cfg = window._lastAppliedBotConfig || {};
  const ch = _lbOffers('think') && opp && opp.id ? lbThinkChoices.get(opp.id) : undefined;
  // As the builder's config applies it (applyBotConfig).
  const modes = { complexity: 'complexity', instant: 'instant', fixed: 'fixed', mirror: 'mirror' };
  botTimeBehavior = modes[cfg.timingMode] || 'pace';
  botFixedDelayMs = cfg.fixedDelayMs || 5000;
  botBehavBlink = cfg.behavBlink !== false;
  if (typeof ch === 'number') {
    botTimeBehavior = 'fixed';
    botFixedDelayMs = Math.round(ch * 1000);
    botBehavBlink = false;
  } else if (ch === 'mirror') {
    botTimeBehavior = 'mirror';
    botBehavBlink = false;
  }
  return ch;
}
const _lbThinkText = s => (Number.isInteger(s) ? s : s.toFixed(1)) + ' s a move';
// A think choice in a reply or the log: "15 s a move", "mirror (your pace)".
const _lbThinkWord = ch => ch === 'mirror' ? 'mirror (your pace)' : _lbThinkText(ch);

// Is temp Maia's own temperature on this bot? A Maia bot with no personality:
// there Temp's blend would be Maia's distribution whatever its number.
const _lbTempIsMaia = () => !_lbEloRange().flounder && !botWeighsMoves();
const _lbTempMax = () => _lbTempIsMaia() ? CHAT_MAIA_TEMP_MAX : BLEND_TEMP_MAX;
// The Maia temperature the bot was built with, as the chat writes it.
const _lbBuiltMaiaTemp = () => Math.round((+botMaiaTempValue || 1) * 10) / 10;

// The Temp this opponent asked for, put into effect, or none (the bot picks as
// built): the blend's, or on a bot with no personality Maia's temperature.
// Returns it, or undefined.
function _lbApplyTempChoice(opp) {
  const t = _lbOffers('temp') && opp && opp.id ? lbTempChoices.get(opp.id) : undefined;
  botBlendTemp = null;
  botChatMaiaTemp = null;
  if (t == null) return t;
  if (_lbTempIsMaia()) return (botChatMaiaTemp = Math.min(CHAT_MAIA_TEMP_MAX, t));
  return (botBlendTemp = Math.min(BLEND_TEMP_MAX, t));
}
// Whose distribution popularity comes from: Maia's, or Flounder's own.
const _lbTempEngine = () => _lbEloRange().flounder ? 'Flounder\'s' : 'Maia\'s';
// What the dial's marks do, beside the number in a reply (Ben's words for
// Maia's: 0 = Maia's top move, 1 = matches Maia's odds, 4 = wild).
function _lbTempText(t) {
  if (_lbTempIsMaia()) {
    return 'Temp ' + t + (t <= 0 ? ' (Maia\'s top move)' : t === 1 ? ' (matches Maia\'s odds)'
      : t >= CHAT_MAIA_TEMP_MAX ? ' (wild)' : '');
  }
  return 'Temp ' + t + (t <= 0 ? ' (' + _lbTempEngine() + ' top move, no personality)'
    : t >= BLEND_TEMP_MAX ? ' (personality\'s pick)' : '');
}
// A measured bot's ratings were measured picking as it was built. Under a
// Temp they are not what it plays at, and the reply says so when there is room:
// Temp 0, Maia's top move, is likely the strongest it gets.
function _lbTempCaveat(text) {
  if (!_lbStrengthTable()) return text;
  let built;
  if (botChatMaiaTemp != null) {
    built = _lbBuiltMaiaTemp();
    if (botChatMaiaTemp === built) return text;
  } else {
    if (botBlendTemp == null) return text;
    if (botBlindConviction && botBlendTemp >= BLEND_TEMP_MAX) return text;
    built = botBlindConviction ? BLEND_TEMP_MAX : 'auto';
  }
  const more = '. Its ELO was measured at temp ' + built + '.';
  return text.length + more.length <= LB_CHAT_MAX ? text + more : text;
}

// ── The opening book ─────────────────────────────────────────────────────────
// The book this opponent asked for, or this game's default where the bot takes
// "book": on in a Chess960 game, off in a standard one. Read from the game
// itself, as it runs before botStart has set the board's variant. A bot that
// doesn't take it, or no game, plays its book as built (null). Returns what
// they asked for, or undefined.
function _lbApplyBookChoice(opp, g) {
  botChatBook = null;
  if (!g || !_lbOffers('book')) return undefined;
  const asked = opp && opp.id ? lbBookChoices.get(opp.id) : undefined;
  botChatBook = asked != null ? asked : !!g.chess960;
  return asked;
}
// What the book does, in a reply: "on (the most common Lichess move)".
const _lbBookWord = g => botChatBook
  ? 'on (' + (g && g.chess960 ? 'the most common Lichess move' : 'Lichess moves, as often as played') + ')'
  : 'off';

// ── Takebacks ────────────────────────────────────────────────────────────────
// The takebacks this game allows: as the opponent asked (takebacks on / off /
// N), on a matching bot that takes it, or else the builder's setting
// (botTakebackLimit). -1 every one, 0 none, N the first N of the game.
function _lbTakebackLimit(g) {
  const opp = g && g.opponent;
  const asked = _lbMatching() && _lbOffers('takeback') && opp && opp.id ? lbTakebackChoices.get(opp.id) : undefined;
  if (asked != null) return asked;
  return (typeof botTakebackLimit !== 'undefined') ? botTakebackLimit : 0;
}
// "on", "off" or "3 a game", in the state line and the replies.
const _lbTakebackWord = n => n < 0 ? 'on' : n === 0 ? 'off' : n + ' a game';

// ── Time-pressure degradation ────────────────────────────────────────────────
// Does Curve A run for this opponent? As the opponent asked (degrade), on a
// bot that takes it, or as the bot was built: its switch on and a curve drawn.
function _lbCurveAWanted(opp) {
  const cfg = window._lastAppliedBotConfig || {};
  const asked = _lbOffers('degrade') && opp && opp.id ? lbDegradeChoices.get(opp.id) : undefined;
  if (asked != null) return asked;
  const off = cfg.pressureOffA != null ? !!cfg.pressureOffA : !!cfg.pressureOff;
  return !off && Array.isArray(cfg.ctrlA) && cfg.ctrlA.length >= 2;
}
// The curve follows the think time, so a pace set outright (a fixed time, or
// instant) leaves it nothing to follow: it never runs then.
const _lbDegradeRuns = () => botTimeBehavior !== 'fixed' && botTimeBehavior !== 'instant';
// Is the rating dropping with the think time right now?
const _lbDegradeOn = () => !!botPressureCurveA && _lbDegradeRuns();
// Lichess cuts a chat line at this many characters.
const LB_CHAT_MAX = 140;

// A chat line matters less than a move, and every POST shares one queue, so a
// line Lichess won't take at once is dropped rather than held in front of the
// bot's next move. `room`: 'player' (the opponent's chat, the default) or
// 'spectator' (the public one, which anyone watching or replaying sees).
function _lbSay(g, text, room) {
  room = room || 'player';
  _lbPost('/api/bot/game/' + g.id + '/chat', new URLSearchParams({ room, text }).toString(), true)
    .then(r => { if (!r.ok) lbLog('Chat line not sent (' + _lbErr(r) + (room === 'spectator' ? ', spectators' : '') + '): ' + text); });
}
// Said in both chats: what the bot plays at is for anyone watching the game,
// during it and after, not only the opponent (a tester's request, Nov 2026).
function _lbTell(g, text) {
  _lbSay(g, text, 'player');
  _lbSay(g, text, 'spectator');
}

// Every rating the bot says is a playing strength (the measured table's right
// hand column). Beside it goes what runs to play at it, the engine setting
// and the CP Budget, since they can type a Budget too.
const _lbElo = n => Math.round(n).toLocaleString('en-US');
const _lbEdgeText = edge => edge ? ' (its ' + (edge === 'low' ? 'lowest' : 'highest') + ')' : '';
// The Budget only where they can type one: on a bot that doesn't take cp it
// is nothing they can change (and on plain Maia, nothing that runs).
const _lbRunsText = at => (_lbEloRange().flounder ? 'Flounder ' : 'Maia ') + at.setting +
  (at.cp != null && _lbOffers('cp') ? ', CP budget ' + at.cp : '');
// The range they can type, in the same playing strength: where the setting
// reaches the engine's ends, which a row at another Budget can carry past
// what the setting alone would.
function _lbPerfRange() {
  const { min, max } = _lbEloRange(), t = _lbStrengthTable();
  return t ? { lo: Math.round(_lbStrengthOf(min, t, false)), hi: Math.round(_lbStrengthOf(max, t, true)) }
    : { lo: min, hi: max };
}

// Once a game, at its start (Ben's wording, Nov 16 and 20): everything it is
// set to, what can be typed, and the ranges — only for the commands this bot
// takes. Blundermind-01 (cp, think, temp):
//   ELO set to 1,025 (using Maia 855), CP budget 150, think auto, temp 10
//   Type in chat to change strength (ELO), centipawn budget (cp), Move timing (think), Maia temperature (temp).
//   ELO 600-2775, cp 0-300, think 0-60s or auto or mirror, Temp 0 (Maia's top move) - 10 (personality driven)
// Blundermind-M3 (think, temp, degrade; plain Maia, so temp is Maia's own):
//   ELO set to 1,500 (using Maia 1500), think auto, temp 1, degrade off
//   Type in chat to change strength (ELO), Move timing (think), Maia temperature (temp), time-pressure degradation (degrade).
//   ELO 600-2600, think 0-60s or auto or mirror, degrade on/off, temp 0-2: 0 = Maia's top move, 1 = matches Maia's odds, 2 = wild
// Lichess cuts a chat line at 140 characters, so a list that would run past
// it carries on in another line (_lbPack); none of these does. The spectators
// get the first line — what it plays at — without the instructions, which
// only the opponent can use.
//
// Sent LB_GREET_DELAY_MS after the game starts (see _lbBeginLocalGame).
function _lbGreet(g, at) {
  const lines = _lbGreetLines(at);
  for (const l of lines) _lbSay(g, l);
  _lbSay(g, lines[0], 'spectator');
}
const LB_COMMAND_NAMES = {
  cp: 'centipawn budget (cp)', think: 'Move timing (think)', degrade: 'time-pressure degradation (degrade)',
  book: 'opening book (book)', takeback: 'takebacks allowed (takebacks)',
};
// The greeting: what it is set to, the commands and their ranges (the help
// reply's lines), and that every command gets an answer — so no answer means
// Lichess didn't pass the line on (a muted account's lines never reach a bot,
// and its owner sees nothing amiss; Dec 1).
const LB_GREET_ANSWERS = 'Type "help" or "settings" anytime. I answer every command, so no answer means Lichess didn\'t deliver yours.';
function _lbGreetLines(at) {
  return [_lbStateLine(at)].concat(_lbHelpLines(), [LB_GREET_ANSWERS]);
}
// What can be typed, and the ranges: the reply to "help".
function _lbHelpLines() {
  const { lo, hi } = _lbPerfRange();
  const flounder = _lbEloRange().flounder, cmds = _lbCommands();
  const names = ['strength (ELO)'].concat(cmds.map(k =>
    k === 'temp' ? (flounder ? 'Flounder' : 'Maia') + ' temperature (temp)' : LB_COMMAND_NAMES[k]));
  const ranges = ['ELO ' + lo + '-' + hi];
  if (cmds.includes('cp')) ranges.push('cp ' + LB_CP_MIN + '-' + LB_CP_MAX);
  if (cmds.includes('think')) ranges.push('think 0-' + LB_THINK_MAX_S + 's or auto or mirror');
  if (cmds.includes('degrade')) ranges.push('degrade on/off');
  if (cmds.includes('book')) ranges.push('book on/off');
  if (cmds.includes('takeback')) ranges.push('takebacks on/off or 1-' + LB_TAKEBACK_MAX);
  if (cmds.includes('temp')) ranges.push(_lbTempIsMaia()
    ? 'temp 0-' + CHAT_MAIA_TEMP_MAX + ': 0 = Maia\'s top move, 1 = matches Maia\'s odds, ' + CHAT_MAIA_TEMP_MAX + ' = wild'
    : 'Temp 0 (' + _lbTempEngine() + ' top move) - ' + BLEND_TEMP_MAX + ' (personality driven)');
  return _lbPack('Type in chat to change ', names, '.').concat(_lbPack('', ranges, ''));
}
// parts joined with commas after `prefix`, `end` after the last, in as few
// lines as fit a Lichess chat line.
function _lbPack(prefix, parts, end) {
  const lines = [];
  let cur = '';
  parts.forEach((p, i) => {
    const tail = i === parts.length - 1 ? end : '';
    if (cur && (cur + ', ' + p + tail).length > LB_CHAT_MAX) { lines.push(cur + ','); cur = p + tail; }
    else cur = (cur ? cur + ', ' : prefix) + p + tail;
  });
  if (cur) lines.push(cur);
  return lines;
}
// Everything the bot is set to that they can change, in one line: the
// strength it plays at (and where that is the end of its range), the engine
// setting that plays at it, then the CP Budget, think time, Temp and
// degradation as this bot takes them. With no think time asked for it is
// "auto"; with no Temp, a Blind Conviction bot is at 10 (that is what it
// plays), one whose temp is Maia's at the temperature it was built with, and
// any other bot "auto", its own pick. Degradation says whether the rating is
// dropping with the think time now, so it is off with a fixed time whatever
// was asked.
function _lbStateLine(at) {
  const cmds = _lbCommands();
  const edge = at.edge ? 'its ' + (at.edge === 'low' ? 'lowest' : 'highest') + ', ' : '';
  let s = 'ELO set to ' + _lbElo(at.est) + ' (' + edge + 'using ' + (_lbEloRange().flounder ? 'Flounder ' : 'Maia ') + at.setting + ')';
  if (cmds.includes('cp') && at.cp != null) s += ', CP budget ' + at.cp;
  if (cmds.includes('think')) {
    s += ', think ' + (at.think == null ? 'auto'
      : typeof at.think === 'number' ? (Number.isInteger(at.think) ? at.think : at.think.toFixed(1)) + 's' : at.think);
  }
  if (cmds.includes('temp')) s += ', temp ' + _lbTempNow(at);
  if (cmds.includes('degrade')) s += ', degrade ' + (_lbDegradeOn() ? 'on' : 'off');
  if (cmds.includes('book')) s += ', book ' + (botChatBook ? 'on' : 'off');
  if (cmds.includes('takeback')) {
    s += ', takebacks ' + _lbTakebackWord(at.takebacks != null ? at.takebacks
      : (typeof botTakebackLimit !== 'undefined' ? botTakebackLimit : 0));
  }
  return s;
}
// The temperature being played: the one asked for, else the bot's own.
function _lbTempNow(at) {
  return at.temp != null ? at.temp : botBlindConviction ? BLEND_TEMP_MAX : _lbTempIsMaia() ? _lbBuiltMaiaTemp() : 'auto';
}
// Posted the instant Lichess started the game, the greeting's first line could
// land before the opponent's game page had joined the chat: saved, but never
// shown to them live (seen on Blundermind-01, Nov 16).
const LB_GREET_DELAY_MS = 2000;

// The opponent sets the rating from the player chat with a message that is only
// that: ELO1500, or 1500ELO (spaces, lower case and 1,500 are fine). It is the
// playing strength they want; the reply says the strength it is set to, and
// the engine setting that plays at it goes to the host's log. The bot reads its
// rating fresh for each move, so this lands on its next one. Lichess sends the
// bot's own lines back down this stream too. Any number is taken (ELO0 to
// ELO99999); one past the range stops at its end, and the reply says so.
//
// The CP Budget the same way: cp100 or 100cp, alone or beside the rating
// (ELO2000 cp100, either order, a space or comma between). It runs 0 to 300,
// the builder's Budget slider. A Budget they ask for doesn't move the rating
// the bot gives, and stays until they ask for a rating on its own, which
// brings back the Budget that goes with that rating (the measured table's).
//
// The think time too: think15s, think 15 s, think2, think 2.5 seconds — a fixed
// time a move, 0 to 60 s — or think auto for the bot's own timing again. It
// combines with the others (ELO2000 think5s) and is kept until they change it.
// time and speed say the same (time 1, speed 5s, time auto): a player typed
// "time 1" and heard nothing (Ben, Dec 1).
//
// And Temp: temp2, temp 0.5, temp10 — 0 to 10, how far the personality
// rather than popularity picks among the moves the Budget allows (see
// botBlendTemp), or on a Maia bot with no personality Maia's own temperature,
// 0 to 2 — or temp auto for the bot's own pick again. Combines and is kept
// the same way. So do think mirror (their pace) and degrade on / off / auto,
// book on / off / auto, and takebacks on / off / auto or a number (takeback
// works too), the takebacks accepted a game: 0 to 99, on is every one.
//
// A bot takes only the commands ticked for it (_lbCommands): the rest of a
// line is still done, and the reply says what this bot can't change.
//
// What never gets here: Lichess's flood filter (lila Flood.scala) drops a
// player's line within one character of either of their last two (any chat,
// until they have typed nothing for a minute), so ELO2200 straight after
// ELO2100 never reaches the bot; so does more than five lines in ten seconds.
// Bots are exempt, so the replies themselves always go out. Nor does anything
// from an account Lichess has muted (lila GameStateStream passes on only
// lines not marked troll), though that player still sees their own lines.
// Hence the bot answers every line but small talk (_lbReadChat), says so in
// the greeting, and explains the filter after its first answer to each
// opponent (LB_FLOOD_TIP).
function _lbParseCommand(text) {
  const num = '(\\d{1,2},\\d{3}|\\d{1,5})';
  const part = new RegExp('^(?:elo\\s*' + num + '|' + num + '\\s*elo|cp\\s*(\\d{1,5})|(\\d{1,5})\\s*cp' +
    '|(?:think|time|speed)\\s*(\\d{1,5}(?:\\.\\d+)?)\\s*(?:seconds?|secs?|s)?|(?:think|time|speed)\\s*(auto|mirror)' +
    '|temp\\s*(\\d{1,5}(?:\\.\\d+)?|\\.\\d+)|temp\\s*(auto)|degrade\\s*(on|off|auto)|book\\s*(on|off|auto)' +
    '|takebacks?\\s*(on|off|auto|\\d{1,2}))(?:[\\s,]+|$|(?=[a-z]))', 'i');
  // The greeting shows each command in quotes ("ELOXXXX"), so quotes typed
  // around one are dropped rather than making it unreadable.
  let rest = String(text || '').replace(/["'“”‘’]/g, '').trim();
  const cmd = {};
  while (rest) {
    const m = part.exec(rest);
    if (!m) return null;
    if (m[1] || m[2]) {
      if (cmd.elo != null) return null;
      cmd.elo = +String(m[1] || m[2]).replace(',', '');
    } else if (m[3] != null || m[4] != null) {
      if (cmd.cp != null) return null;
      cmd.cp = +(m[3] || m[4]);
    } else if (m[5] != null || m[6] != null) {
      if (cmd.think != null) return null;
      cmd.think = m[6] ? m[6].toLowerCase() : +m[5];
    } else if (m[9] != null) {
      if (cmd.degrade != null) return null;
      cmd.degrade = m[9].toLowerCase();
    } else if (m[10] != null) {
      if (cmd.book != null) return null;
      cmd.book = m[10].toLowerCase();
    } else if (m[11] != null) {
      if (cmd.takeback != null) return null;
      cmd.takeback = /^\d+$/.test(m[11]) ? +m[11] : m[11].toLowerCase();
    } else {
      if (cmd.temp != null) return null;
      cmd.temp = m[8] ? 'auto' : +m[7];
    }
    rest = rest.slice(m[0].length);
  }
  return cmd.elo != null || cmd.cp != null || cmd.think != null || cmd.temp != null || cmd.degrade != null ||
    cmd.book != null || cmd.takeback != null ? cmd : null;
}
// ── Every line gets an answer (Ben, Dec 1) ──────────────────────────────────
// A command as below; "help" with what can be typed and the ranges; "settings"
// with what the bot is set to now; small talk (gg, good luck, Lichess's own
// one-click lines, a smiley) with nothing; anything else with
// LB_NOT_UNDERSTOOD. A bot that takes no commands says so to all of it. The
// first command each opponent sends (while this bot runs) is followed by
// LB_FLOOD_TIP, since the next one they are likely to type (ELO 1300 after
// ELO 1200) is one Lichess will drop.
const LB_NOT_UNDERSTOOD = 'Chat command received, not understood. Type "Help" for list of commands, or "Settings" for current settings.';
const LB_NO_COMMANDS = 'This bot\'s settings can\'t be changed in the chat.';
const LB_FLOOD_TIP = 'Tip: Lichess\'s spam filter drops a line unless 2+ characters differ from your last 2. ' +
  'No reply to "ELO 1300"? Try "1300elo", or vice versa.';
const LB_SMALL_TALK = new Set(('hello hi hey hiya yo gg ggs ggwp wp gl hf glhf good luck have fun you too well played ' +
  'thank thanks ty thx tyvm np bye cya see ya i\'ve got to go gtg brb nice move game sorry oops lol haha hehe ok okay ' +
  'sure cool wow great same and a the for u yes no yeah nope please pls plz welcome lucky rematch again').split(' '));
const lbTipped = new Set();   // opponents already given LB_FLOOD_TIP
// { cmd }, { help: true }, { settings: true }, { unknown: text }, or null for
// small talk.
function _lbReadChat(text) {
  const cmd = _lbParseCommand(text);
  if (cmd) return { cmd };
  const raw = String(text || '');
  const one = raw.toLowerCase().replace(/["'“”‘’]/g, '').replace(/^[\s/!]+|[\s.!?]+$/g, '');
  if (one === 'help' || one === 'commands') return { help: true };
  if (one === 'settings' || one === 'setting') return { settings: true };
  const words = raw.toLowerCase().replace(/[‘’]/g, '\'').replace(/[^a-z0-9' ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length || words.every(w => LB_SMALL_TALK.has(w))) return null;
  return { unknown: raw.trim() };
}
const LB_CMD_KEYS = ['elo', 'cp', 'think', 'temp', 'degrade', 'book', 'takeback'];
// Asks inside the cooldown, kept as one: a newer command replaces what it names
// in a held one (ELO2000, then cp100, holds both).
function _lbMergeAsk(held, ask) {
  const h = held || { cmd: null, help: false, settings: false, unknown: null };
  if (ask.cmd) {
    const was = h.cmd || {};
    h.cmd = {};
    for (const k of LB_CMD_KEYS) h.cmd[k] = ask.cmd[k] != null ? ask.cmd[k] : was[k];
  }
  if (ask.help) h.help = true;
  if (ask.settings) h.settings = true;
  if (ask.unknown) h.unknown = ask.unknown;
  return h;
}
function _lbOnChatLine(g, m) {
  const opp = g.opponent;
  // "next 10+5", from the opponent or a spectator.
  if (g.boardReady && typeof lbqChat === 'function' && lbqChat(g, m)) return;
  if (!g.boardReady || m.room !== 'player' || !opp || !opp.id || String(m.username).toLowerCase() !== opp.id) return;
  const ask = _lbReadChat(m.text);
  if (!ask) return;
  // Too soon after the last answer: held, and answered when the cooldown ends,
  // so a burst gets one answer, to the last thing asked of each, and nothing
  // that arrives goes unanswered.
  const wait = g.chatAt + LB_CHAT_COOLDOWN_MS - Date.now();
  if (wait > 0) {
    g.chatHeld = _lbMergeAsk(g.chatHeld, ask);
    if (!g.chatTimer) g.chatTimer = setTimeout(() => {
      const w = g.chatHeld;
      g.chatTimer = null; g.chatHeld = null;
      if (w && lbGame === g && !g.ended && g.boardReady) _lbAnswerChat(g, w);
    }, wait);
    return;
  }
  _lbAnswerChat(g, _lbMergeAsk(null, ask));
}
function _lbAnswerChat(g, ask) {
  const opp = g.opponent, who = _lbWho(opp);
  g.chatAt = Date.now();
  // Not understood only when it came alone: beside a command, help or
  // settings, that answer says it was heard.
  const lost = ask.unknown && !ask.cmd && !ask.help && !ask.settings;
  if (lost) lbLog(who + ' in the chat, not a command: ' + ask.unknown.slice(0, 80));
  if (!_lbMatching()) {
    const k = ask.cmd && LB_CMD_KEYS.find(k => ask.cmd[k] != null);
    _lbSay(g, k ? _lbCantText([k]) : LB_NO_COMMANDS);
    return;
  }
  if (ask.cmd) _lbChatCommand(g, ask.cmd);
  if (ask.help) {
    lbLog(who + ' asked for help in the chat');
    for (const l of _lbHelpLines()) _lbSay(g, l);
  }
  if (ask.settings) {
    lbLog(who + ' asked for the settings in the chat');
    const at = _lbApplyMatchedRating(g);
    if (at) _lbSay(g, _lbStateLine(at));
  }
  if (lost) _lbSay(g, LB_NOT_UNDERSTOOD);
  if (ask.cmd && opp && opp.id && !lbTipped.has(opp.id)) {
    lbTipped.add(opp.id);
    _lbSay(g, LB_FLOOD_TIP);
  }
}
// What a bot that can't change something says (and its name in a list).
const LB_CANT = { elo: 'rating', cp: 'CP budget', think: 'think time', temp: 'temp', degrade: 'time-pressure degradation',
                  book: 'opening book', takeback: 'takebacks' };
const _lbCantText = ks => 'This bot\'s ' + ks.map(k => LB_CANT[k]).join(' and ') + ' can\'t be changed.';
function _lbChatCommand(g, cmd) {
  const opp = g.opponent;
  g.chatAt = Date.now();
  if (!_lbMatching()) {
    _lbSay(g, _lbCantText([['elo', 'cp', 'think', 'temp', 'degrade', 'book', 'takeback'].find(k => cmd[k] != null)]));
    return;
  }
  // What this bot doesn't take is left out; the reply says so.
  const refused = LB_COMMANDS.filter(k => cmd[k] != null && !_lbOffers(k));
  if (refused.length) {
    cmd = Object.assign({}, cmd);
    for (const k of refused) delete cmd[k];
    if (cmd.elo == null && LB_COMMANDS.every(k => cmd[k] == null)) { _lbSay(g, _lbCantText(refused)); return; }
  }
  // What it played at before this line, to offer the last move again if the
  // strength changes (_lbOfferReplay).
  const before = cmd.elo != null || cmd.cp != null || cmd.temp != null ? _lbApplyMatchedRating(g) : null;
  let think = null;
  if (cmd.think === 'auto') lbThinkChoices.delete(opp.id);
  else if (cmd.think === 'mirror') lbThinkChoices.set(opp.id, think = 'mirror');
  else if (cmd.think != null) {
    think = Math.round(Math.max(0, Math.min(LB_THINK_MAX_S, cmd.think)) * 10) / 10;
    lbThinkChoices.set(opp.id, think);
  }
  let temp = null;
  if (cmd.temp === 'auto') lbTempChoices.delete(opp.id);
  else if (cmd.temp != null) {
    temp = Math.round(Math.max(0, Math.min(_lbTempMax(), cmd.temp)) * 10) / 10;
    lbTempChoices.set(opp.id, temp);
  }
  if (cmd.degrade === 'auto') lbDegradeChoices.delete(opp.id);
  else if (cmd.degrade != null) lbDegradeChoices.set(opp.id, cmd.degrade === 'on');
  if (cmd.book === 'auto') lbBookChoices.delete(opp.id);
  else if (cmd.book != null) lbBookChoices.set(opp.id, cmd.book === 'on');
  if (cmd.takeback === 'auto') lbTakebackChoices.delete(opp.id);
  else if (cmd.takeback != null) {
    lbTakebackChoices.set(opp.id, cmd.takeback === 'on' ? -1 : cmd.takeback === 'off' ? 0
      : Math.max(0, Math.min(LB_TAKEBACK_MAX, cmd.takeback)));
  }
  let cp = null, cpEdge = null;
  if (cmd.elo != null) {
    lbRatingChoices.set(opp.id, cmd.elo);
    // A rating on its own comes with its own Budget.
    if (cmd.cp == null) lbBudgetChoices.delete(opp.id);
  }
  if (cmd.cp != null) {
    cp = Math.max(LB_CP_MIN, Math.min(LB_CP_MAX, cmd.cp));
    cpEdge = cp <= LB_CP_MIN ? 'low' : cp >= LB_CP_MAX ? 'high' : null;
    lbBudgetChoices.set(opp.id, cp);
  }
  const at = _lbApplyMatchedRating(g);
  let said;
  if (cmd.elo != null) {
    const engine = _lbEloRange().flounder ? 'Flounder' : 'Maia3';
    lbLog(_lbWho(opp) + ' asked for ' + cmd.elo + ' in the chat: ' + engine + ' set to ' + at.setting +
      ', CP budget ' + at.cp + ', plays like ' + at.est);
    said = 'Performance set to ' + _lbElo(at.est) + _lbEdgeText(at.edge) + ': ' + _lbRunsText(at) + _lbEdgeText(cpEdge);
  } else if (cmd.cp != null) {
    said = 'CP budget set to ' + cp + _lbEdgeText(cpEdge);
  }
  if (cp != null) lbLog(_lbWho(opp) + ' asked for cp' + cmd.cp + ' in the chat: CP budget ' + cp + ', Hard Floor ' + window._bcpCpHardFloor);
  if (cmd.think != null) {
    const longest = typeof think === 'number' && think >= LB_THINK_MAX_S ? ' (its longest)' : '';
    lbLog(_lbWho(opp) + ' asked for think ' + (typeof think === 'number' ? cmd.think + ' s' : cmd.think) + ' in the chat: ' +
      (think === 'mirror' ? 'Mirror timing, at their pace, no blink'
        : think != null ? 'Fixed timing, ' + _lbThinkText(think) + ', no blink' : 'back to the bot\'s own timing'));
    const t = think != null ? _lbThinkWord(think) + longest : null;
    said = said ? said + (t ? ', think time ' + t : ', think time back to human-like timing')
                : (t ? 'Think time set to ' + t : 'Think time back to human-like timing');
  }
  if (cmd.temp != null) {
    const own = _lbTempIsMaia() ? 'back to its own, ' + _lbBuiltMaiaTemp() : null;
    lbLog(_lbWho(opp) + ' asked for temp ' + cmd.temp + ' in the chat: ' +
      (temp != null ? (_lbTempIsMaia() ? 'Maia temperature ' : 'Temp ') + temp : own || 'back to the bot\'s own pick'));
    // Alone, the marks say what they do; beside other replies, just the number.
    said = said ? said + (temp != null ? ', temp ' + temp : ', temp ' + (own || 'back to its own'))
                : (temp != null ? _lbTempText(temp).replace('Temp', 'Temp set to')
                  : own ? 'Temp ' + own : 'Temp back to the bot\'s own pick');
  }
  if (cmd.degrade != null) {
    // On or off is what runs now: with a fixed think time it is off, whatever
    // they asked, and the reply says why.
    const on = _lbDegradeOn();
    const word = cmd.degrade === 'auto' ? 'back to its own (' + (on ? 'on' : 'off') + ')' : cmd.degrade;
    const note = cmd.degrade === 'on' && !_lbDegradeRuns() ? ' (not with a fixed think time)' : '';
    lbLog(_lbWho(opp) + ' asked for degrade ' + cmd.degrade + ' in the chat: Curve A ' +
      (botPressureCurveA ? 'on, Regan model for this clock' : 'off') + (note ? ', but the think time is fixed' : ''));
    said = said ? said + ', degrade ' + word + note : 'Time-pressure degradation ' + word + note;
  }
  if (cmd.book != null) {
    // This game too, from the bot's next move: a book is only ever its
    // opening, so a choice kept for the next game would come too late.
    botApplyChatBookNow();
    const word = cmd.book === 'auto' ? 'back to its own, ' + _lbBookWord(g) : _lbBookWord(g);
    lbLog(_lbWho(opp) + ' asked for book ' + cmd.book + ' in the chat: ' + (botChatBook
      ? 'Lichess explorer at ' + _openingBookQuery().ratings + ', ' +
        (g.chess960 ? 'the most common move' : 'each move as often as played') + ', until fewer than ' + bookMinGames() + ' games'
      : 'no opening book'));
    said = said ? said + ', book ' + word : 'Opening book ' + word;
  }
  if (cmd.takeback != null) {
    // This game too: the takebacks already used count against a new number.
    const limit = _lbTakebackLimit(g);
    const used = limit > 0 && g.takebacksUsed ? ' (' + g.takebacksUsed + ' used)' : '';
    const word = (cmd.takeback === 'auto' ? 'back to its own, ' : '') + _lbTakebackWord(limit) + used;
    // A decline under the new terms says so again.
    g.takebackSaid = false;
    lbLog(_lbWho(opp) + ' asked for takebacks ' + cmd.takeback + ' in the chat: ' +
      (limit < 0 ? 'every one accepted' : limit === 0 ? 'none accepted' : 'the first ' + limit + ' of the game accepted') + used);
    said = said ? said + ', takebacks ' + word
      : 'Takebacks ' + (typeof cmd.takeback === 'number' && cmd.takeback > 0 ? 'set to ' : '') + word;
  }
  // Both chats: what the bot plays at is for spectators too. A reply that
  // gives a rating or a Temp says when the rating wasn't measured at this Temp.
  said = cmd.elo != null || cmd.temp != null ? _lbTempCaveat(said) : said;
  // And what this bot can't change, where there's room.
  if (refused.length) {
    const cant = (said.endsWith('.') ? ' ' : '. ') + _lbCantText(refused);
    if ((said + cant).length <= LB_CHAT_MAX) said += cant;
  }
  // Takebacks they can now ask for may still be out of reach: Lichess greys
  // the button out unless both accounts' preferences allow them.
  if (cmd.takeback != null && _lbTakebackLimit(g) !== 0) {
    const pref = (said.endsWith('.') ? ' ' : '. ') + LB_TAKEBACK_PREF_NOTE;
    if ((said + pref).length <= LB_CHAT_MAX) said += pref;
  }
  _lbTell(g, said);
  if (before) _lbOfferReplay(g, cmd, before, at);
  if (typeof botUpdatePlayerNames === 'function') botUpdatePlayerNames(botPlayerColor);
  lbRender();
}

// The strength or Temp changed just after the bot moved: it offers a takeback,
// so it can choose that move again (a user's idea, Dec 2026). Only while the
// opponent hasn't replied, so only the bot's move comes back; ignoring the
// offer and moving plays on. It doesn't count against the takebacks the
// opponent may ask for, and a bot that never takes moves back doesn't offer.
function _lbOfferReplay(g, cmd, before, at) {
  if (lbGame !== g || g.ended || !g.boardReady || g.rebuild || gameOver || g.oppTakebackOpen) return;
  // The bot's move is the last one, and Lichess has it.
  if (g.local.length < 2 || turn === g.colorLetter || g.serverPly !== g.local.length) return;
  if (_lbTakebackLimit(g) === 0) return;
  const changed = [];
  const cpMoved = at.cp !== before.cp;
  if (at.setting !== before.setting || (cmd.cp == null && cpMoved)) changed.push('ELO ' + _lbElo(at.est));
  if (cmd.cp != null && cpMoved) changed.push('CP budget ' + at.cp);
  if (_lbTempNow(at) !== _lbTempNow(before)) changed.push('temp ' + _lbTempNow(at));
  if (!changed.length) return;
  const expect = g.local.length - 1;
  g.replayExpect = expect;   // before asking: the shorter list may beat the answer
  _lbPost('/api/bot/game/' + g.id + '/takeback/yes').then(r => {
    if (lbGame !== g || g.ended) return;
    if (!r.ok) {
      if (g.replayExpect === expect) g.replayExpect = -1;
      lbLog('Takeback not offered (' + _lbErr(r) + ')');
      return;
    }
    lbLog('Offered to replay the last move');
    _lbSay(g, 'Want me to replay my last move at ' + changed.join(', ') + '? Accept the takeback, or just play on.');
  });
}

// Set the board up for this game with the page's bot, then replay whatever
// has already been played (a reopened stream, or a resync). The user's own
// colour and clock choices are borrowed for botStart() and put back after.
function _lbBeginLocalGame(g, moves) {
  const humanColor = g.color === 'white' ? 'black' : 'white';
  const savedPref = botColorPref, savedTC = botSelectedTC;
  if (g.clock) {
    const t = g.clock.initial / 1000, inc = g.clock.increment / 1000;
    TIME_CONTROLS.lichess = { label: _lbTcText(t, inc), time: t, inc: inc };
  }
  // Whatever the board held is finished: Lichess decides what is on it now.
  if (botActive && !gameOver) gameOver = true;
  g.boardReady = false;
  const matched = _lbApplyMatchedRating(g);
  // Once a game, and not on coming back to one already under way.
  // Held LB_GREET_DELAY_MS so the opponent's page is in the chat to see it,
  // and read afresh then, in case a command has already changed something.
  if (matched && !g.greeted && moves.length < 2) {
    setTimeout(() => {
      if (lbGame !== g || g.ended || !g.boardReady) return;
      const at = _lbApplyMatchedRating(g);
      if (at) _lbGreet(g, at);
    }, LB_GREET_DELAY_MS);
  }
  if (!g.greeted && moves.length < 2 && typeof lbqInvite === 'function') lbqInvite(g);
  g.greeted = true;
  lbStarting = true;
  // The game's start: Lichess's Chess960 position, the challenger's set
  // position, or the standard one. A position staged on this page ("Play from
  // here") is not the game's.
  const savedPending = window._pendingStartPos;
  window._pendingStartPos = !g.startFen ? null
    : g.chess960 ? { fen: g.startFen, sans: [], chess960: true }
    : { fen: g.startFen, sans: [] };
  // Which way round the host's board is drawn. botStart() seats the opponent,
  // as the page's "human", and resets the view; the host watches from the
  // bot's side instead, its pieces at the bottom. Once a game: a flip made
  // during it (either board's ⇅) is kept through a rebuild.
  const drawn = g.viewSet && typeof boardViewFlipped === 'function' ? boardViewFlipped() : g.color === 'black';
  try {
    botColorPref = humanColor;
    botSelectedTC = g.clock ? 'lichess' : 'untimed';
    botStart();
  } finally {
    lbStarting = false;
    botColorPref = savedPref;
    botSelectedTC = savedTC;
    window._pendingStartPos = savedPending;
  }
  _lbSetView(drawn);
  g.viewSet = true;
  g.local = [];
  g.boardReady = true;
  if (moves.length) _lbReplay(g, moves);
  if (typeof botUpdatePlayerNames === 'function') botUpdatePlayerNames(botPlayerColor);
  const st = document.getElementById('botStatus');
  if (st) st.textContent = 'Lichess · vs ' + _lbWho(g.opponent);
  lbRender();
}

// Draw the board flipped (Black at the bottom) or not, whatever the seat: the
// view flip is the difference. Only the view — the seat, whose clock is whose
// and the colour the bot plays are botStart's and stay as they are.
function _lbSetView(flipped) {
  if (typeof boardViewFlipped !== 'function') return;
  viewFlip = false;
  viewFlip = boardViewFlipped() !== !!flipped;
  if (typeof syncBoardOrientation === 'function') syncBoardOrientation();
  if (typeof syncCommitChipMount === 'function') syncCommitChipMount();
  if (typeof resizeBoard === 'function') resizeBoard();
  if (typeof render === 'function') render();
  if (typeof proSync === 'function') proSync();
}

// Play the server's moves onto the board without the bot answering them:
// quietly (no sound, no drawing per move: quietMoves in 30-board-ui.js), then
// drawn once.
function _lbReplay(g, moves) {
  const wasActive = botActive;
  botActive = false;
  lbReplaying = true;
  quietMoves = true;
  const played = [];   // as the board writes them (a set position's castle: e1g1)
  try {
    for (const u of moves) {
      const mv = _lbMoveOnBoard(u);
      if (!mv || !board[mv.from]) { lbLog('Could not replay ' + u); break; }
      played.push(sqToUci(mv.from, mv.to, u.slice(4)));
      executeMove(mv.from, mv.to, mv.promo);
    }
  } finally {
    quietMoves = false;
    lbReplaying = false;
    botActive = wasActive;
  }
  quietMovesDone();
  // The bot's memory of the game (opening book, explorer) is the move list.
  botMoveHistory = played;
  botSanHistory  = gameMovesAlgebraic.slice();
  if (!gameOver) {
    if (turn === g.colorLetter) setTimeout(botMakeMove, 100);
    else botUserTurnStartMs = Date.now();
  }
}

function _lbOnGameState(g, st) {
  if (!g.boardReady) return;
  _lbNoteDrawOffer(g, st);
  const moves = _lbMoves(st), local = g.local;
  // A rebuild is waiting: it will take these moves instead of the ones it has.
  if (g.rebuild) { _lbRequestRebuild(g, moves, st); return; }
  // The server may trail the board by the bot's move in flight, never lead
  // it by more than the opponent's one reply, and must agree on the rest.
  const n = Math.min(moves.length, local.length);
  let agree = true;
  for (let i = 0; i < n; i++) if (moves[i] !== local[i]) { agree = false; break; }
  const fresh = moves.length - local.length;
  // A takeback the bot accepted: the server's moves are the board's, less the
  // ones it took back. Only then: one move short is also the server trailing
  // the bot's move in flight, which is not a takeback.
  // The opponent moved instead of taking the bot's offer.
  if (g.replayExpect >= 0 && moves.length > g.replayExpect + 1) g.replayExpect = -1;
  if (agree && fresh < 0 && (moves.length === g.takebackExpect || moves.length === g.replayExpect)) {
    _lbApplyTakeback(g, moves, st);
    return;
  }
  if (!agree || fresh > 1 || fresh < -1) {
    _lbRequestRebuild(g, moves, st, 'Board out of step with Lichess — rebuilding from the server');
    return;
  }
  if (fresh === 1) {
    const u = moves[moves.length - 1];
    const mv = _lbMoveOnBoard(u);
    const p = mv && board[mv.from];
    if (!p || gameOver || p.color !== turn ||
        !legalMovesFor(mv.from, board, epSq, castling).includes(mv.to)) {
      _lbRequestRebuild(g, moves, st, 'Unexpected move ' + u + ' from Lichess — rebuilding');
      return;
    }
    if (p.color === g.colorLetter) _lbApplyServerBotMove(g, u, mv);
    // → botPostMoveHook → the bot replies (or its premove fires)
    else executeMove(mv.from, mv.to, mv.promo);
  }
  _lbAfterState(g, st);
}

// The bot's own move, made somewhere else: the bot account playing in another
// browser, as a tester did to finish a won game by hand (Nov 2026). It used to
// read as "unexpected", and the whole game was rebuilt, while the bot went on
// thinking about a move already played: its move was refused, and the refusal
// rebuilt the game again. Now the bot stops thinking, and the move goes on the
// board as if the bot had played it — with nothing sent back.
function _lbApplyServerBotMove(g, u, mv) {
  _lbCancelBotTurn();
  g.fromServer = true;
  try {
    if (typeof clearGhostPieces === 'function') clearGhostPieces();
    executeMove(mv.from, mv.to, mv.promo);
  } finally {
    g.fromServer = false;
  }
  // As botMakeMove records its own.
  const san = (typeof gameMovesAlgebraic !== 'undefined' && gameMovesAlgebraic[gameMovesAlgebraic.length - 1]) || u;
  if (typeof botRecordMove === 'function') botRecordMove(sqToUci(mv.from, mv.to, u.slice(4)), san);
  const ply = g.local.length;
  lbLog(Math.ceil(ply / 2) + (ply % 2 ? '. ' : '... ') + san + '  played for the bot elsewhere');
}

// Stop the bot's work on a turn it will not play. botMakeMove checks
// _botGameGen after every engine wait, so the reply still on its way is
// dropped when it lands; a premove being worked out is dropped the same way.
// The premove's tally for the game is kept (botPremoveReset would clear it).
function _lbCancelBotTurn() {
  _botGameGen++;
  botThinking = false;
  if (typeof botActivePremove !== 'undefined') botActivePremove = null;
  if (typeof _botPremoveGen !== 'undefined') _botPremoveGen++;
  if (typeof botPremoveUpdateBadge === 'function') botPremoveUpdateBadge();
  const s = document.getElementById('botStatus');
  if (s && /Thinking/.test(s.textContent)) s.textContent = '';
}

// Rebuilds come in bursts: the server's move and the refusal of the bot's own
// arrive together, and a stream reopens a moment after a state. Each used to
// rebuild the whole game by itself. Now the first waits LB_REBUILD_SETTLE_MS,
// the bot stops meanwhile (a move it made would be made on the wrong board),
// and the rest only bring it the newest moves: one rebuild, from the latest.
// A game the server says is over is rebuilt at once, for the final position.
const LB_REBUILD_SETTLE_MS = 250;
function _lbRequestRebuild(g, moves, st, why) {
  if (g.rebuild) {
    g.rebuild.moves = moves;
    if (st) g.rebuild.st = st;
  } else {
    if (why) lbLog(why);
    _lbCancelBotTurn();
    g.rebuild = { moves, st: st || null, timer: setTimeout(() => _lbFlushRebuild(g), LB_REBUILD_SETTLE_MS) };
  }
  if (st && st.status && st.status !== 'started' && st.status !== 'created') _lbFlushRebuild(g);
}
function _lbFlushRebuild(g) {
  const r = g.rebuild;
  if (!r) return;
  clearTimeout(r.timer);
  g.rebuild = null;
  if (lbGame !== g || g.ended) return;
  // A takeback that landed while a rebuild was waiting is still one of the game's.
  if (g.takebackExpect >= 0 && r.moves.length === g.takebackExpect && r.moves.length < g.local.length) {
    g.takebacksUsed++;
    g.takebackExpect = -1;
  }
  if (r.moves.length === g.replayExpect) g.replayExpect = -1;
  if (!_lbSameMoves(g.local, r.moves)) _lbBeginLocalGame(g, r.moves);
  // Nothing to rebuild after all: the bot was stopped, so it starts again.
  else if (!gameOver && turn === g.colorLetter) setTimeout(botMakeMove, 100);
  if (r.st) _lbAfterState(g, r.st);
}

function _lbAfterState(g, st) {
  if (lbGame !== g || g.ended) return;
  _lbWatchStart(g, st);
  _lbSyncClock(st);
  const ply = _lbMoves(st).length;
  g.serverPly = ply;
  const wasAccepted = g.drawAccepted;
  _lbNoteDrawOffer(g, st);
  if (g.oppDrawOpen && g.drawPly !== ply && !gameOver && typeof botConsiderDrawOffer === 'function') {
    g.drawPly = ply;
    lbLog(_lbWho(g.opponent) + ' offers a draw');
    // Answers through lichessAnswerDraw — now if the bot is free, else just
    // before its move goes out.
    if (!g.drawAnswered) botConsiderDrawOffer();
  }
  // The bot took a draw that the server then did not end the game on (the
  // offer was withdrawn first): it held its move for nothing, so it moves now.
  if (wasAccepted && !g.oppDrawOpen && (!st.status || st.status === 'started')) {
    g.drawAccepted = false;
    if (turn === g.colorLetter && !botThinking && !gameOver) setTimeout(botMakeMove, 100);
  }
  // Each request is answered once, when it appears: a request asked again at
  // the same move is a new one (it used to be ignored, and sat unanswered).
  const oppTakeback = !!(g.colorLetter === 'w' ? st.btakeback : st.wtakeback);
  if (oppTakeback && !g.oppTakebackOpen && !gameOver) _lbOnTakebackAsk(g, st);
  g.oppTakebackOpen = oppTakeback;
  if (st.status && st.status !== 'started' && st.status !== 'created') _lbFinishGame(g, st);
  else lbRender();
}

// ── Takebacks (Nov 2026) ────────────────────────────────────────────────────
// The opponent asks for a takeback. The bot answers by the builder's setting,
// as in a game on the site (botTakebackLimit): every one, never, or the first
// N of the game. The count is kept per Lichess game here (g.takebacksUsed): a
// rebuild restarts the page's own game, and its count with it.
//
// Lichess takes back the opponent's last move, and the bot's reply too if it
// has made one. So the bot stops thinking before it says yes (a move sent
// then would answer a position about to go), and it notes the move count the
// takeback will leave, so the shorter move list that follows is read as the
// takeback and not as the server trailing the bot's own move.
function _lbOnTakebackAsk(g, st) {
  // The builder's setting, or what this opponent asked for in the chat.
  const limit = _lbTakebackLimit(g);
  const left = limit < 0 ? Infinity : Math.max(0, limit - g.takebacksUsed);
  const serverPly = _lbMoves(st).length;
  const oppLetter = g.colorLetter === 'w' ? 'b' : 'w';
  // The opponent on move: the bot has replied, so two plies go; else one.
  // (By the position, not the move count: a set position can start with
  // Black to move, and read by the count every takeback in it went wrong.)
  const k = _lbToMove(g, serverPly) === oppLetter ? 2 : 1;
  if (!(left > 0) || serverPly < k) {
    lbLog('Takeback request declined' + (limit === 0 ? ' (this bot never takes moves back)'
      : serverPly < k ? '' : ' (all ' + limit + ' used)'));
    _lbPost('/api/bot/game/' + g.id + '/takeback/no');
    if (serverPly >= k && !g.takebackSaid) {
      g.takebackSaid = true;
      // A bot that lets them choose says how.
      const can = _lbMatching() && _lbOffers('takeback');
      _lbSay(g, limit === 0 ? 'Sorry, I don’t take moves back' + (can ? ' (type takebacks on to change that).' : '.')
        : 'No more takebacks this game: I allow ' + limit + (limit === 1 ? '' : ' a game') +
          (can ? ' (type takebacks on, or a number, to change that).' : '.'));
    }
    return;
  }
  if (turn === g.colorLetter) _lbCancelBotTurn();
  g.takebackExpect = serverPly - k;
  lbLog('Takeback accepted' + (limit > 0 ? ' (' + (g.takebacksUsed + 1) + ' of ' + limit + ')' : ''));
  _lbPost('/api/bot/game/' + g.id + '/takeback/yes').then(r => {
    if (lbGame !== g || g.ended) return;
    if (!r.ok) {
      lbLog('Lichess did not take the moves back (' + _lbErr(r) + ')');
      _lbTakebackFell(g);
      return;
    }
    // Lichess answers with the shorter move list. Should it never come, the
    // bot was stopped for nothing: it moves.
    setTimeout(() => { if (g.takebackExpect === serverPly - k) _lbTakebackFell(g); }, 5000);
  });
}
function _lbTakebackFell(g) {
  g.takebackExpect = -1;
  if (lbGame === g && !g.ended && !gameOver && !g.rebuild && turn === g.colorLetter && !botThinking) setTimeout(botMakeMove, 100);
}
// The shorter move list: rewind the board by the moves taken back (the same
// rewind as a takeback on the site, gameRewindPlies), and the bot's memory of
// the game with it.
function _lbApplyTakeback(g, moves, st) {
  const k = g.local.length - moves.length;
  // The bot's own offer is not one of the opponent's takebacks.
  const own = moves.length === g.replayExpect;
  g.replayExpect = -1;
  _lbCancelBotTurn();
  const n = (typeof gameRewindPlies === 'function') ? gameRewindPlies(k) : 0;
  g.takebackExpect = -1;
  if (n !== k) {
    _lbRequestRebuild(g, moves, st, 'Takeback did not replay on the board — rebuilding from the server');
    if (!own) g.takebacksUsed++;
    return;
  }
  g.local.length = moves.length;
  botMoveHistory = g.local.slice();
  botSanHistory  = gameMovesAlgebraic.slice();
  if (typeof botRestorePlyState === 'function') botRestorePlyState(gameMovesAlgebraic.length);
  if (!own) g.takebacksUsed++;
  g.claimPly = -1; g.claimPending = -1;
  const limit = _lbTakebackLimit(g);
  lbLog('Took back ' + k + ' move' + (k === 1 ? '' : 's') +
    (own ? ' (the bot\'s own offer)' : limit > 0 ? ' (' + g.takebacksUsed + ' of ' + limit + ' this game)' : ''));
  const s = document.getElementById('botStatus');
  if (s) s.textContent = 'Lichess · took back ' + k + ' move' + (k === 1 ? '' : 's');
  updatePlayerBoxes();
  if (!gameOver) {
    if (turn === g.colorLetter) setTimeout(botMakeMove, 100);
    else botUserTurnStartMs = Date.now();
  }
  _lbAfterState(g, st);
}

// The server's clock is the clock. Its times are as of the last move, so the
// side to move is re-anchored to "now".
function _lbSyncClock(st) {
  if (clockControl !== 'lichess' || typeof st.wtime !== 'number' || typeof st.btime !== 'number') return;
  clockTimeW = Math.max(0, st.wtime / 1000);
  clockTimeB = Math.max(0, st.btime / 1000);
  if (typeof st.winc === 'number') clockInc = st.winc / 1000;
  if (!gameOver) {
    if (clockActive) {
      _clockAnchorMs  = Date.now();
      _clockAnchorSec = turn === 'w' ? clockTimeW : clockTimeB;
    } else if (clockTimeW > 0 && clockTimeB > 0) {
      clockStart();
    }
  }
  clockUpdateDisplay();
  if (typeof botSnapOppClock === 'function') botSnapOppClock();
}

function _lbSendMove(g, uci) {
  const ply = g.local.length - 1;   // where the move stands in the game
  _lbPost('/api/bot/game/' + g.id + '/move/' + uci).then(r => {
    if (r.ok || lbGame !== g || g.ended) return;
    // The server's own move at that ply has already replaced it (another move
    // was played for the bot meanwhile): a rebuild did, or is about to. A
    // resync on top of it was a second rebuild.
    if (g.rebuild || g.local[ply] !== uci) {
      lbLog('Lichess refused ' + uci + ' (' + _lbErr(r) + '): the board already follows the server');
      return;
    }
    lbLog('Lichess refused ' + uci + ' (' + _lbErr(r) + ') — resyncing');
    _lbResync(g);
  });
}

// Reopening the game stream brings a fresh gameFull, which rebuilds the
// board if it disagrees with the server. Reopened at once (_lbGameLoop).
function _lbResync(g) {
  g.resyncNow = true;
  if (g.abort) { try { g.abort.abort(); } catch (e) {} }
}

// Blundermind ends a game on threefold repetition and the fifty-move rule by
// itself; Lichess waits for a claim. Saying yes to a draw is the claim.
//
// The bot claims on the same terms it takes a draw offer (botDecideClaim: the
// Draws setting, its margin, the clock). It used to claim every time, so a bot
// 8 pawns up against a shuffling opponent drew the won game itself (a tester's
// game, Nov 2026). Not claiming costs nothing: the opponent can still claim.
//
// After the bot's own move the opponent is to move, so it decides at once.
// After the opponent's, the bot is about to think; the decision waits for the
// end of that thinking (lichessClaimFirst, from _botAnswerDrawFirst), as the
// answer to a draw offer does, so its look at the position never takes
// Stockfish away from the bot's move. A premove stands aside for it.
function _lbCheckClaims(g, botMoved) {
  if (gameOver) return;
  const ply = g.local.length;
  const rep = (positionCounts[positionKey(board, turn, castling, epSq)] || 0) >= 3;
  const fifty = halfmoveClock >= 100;
  if (!(rep || fifty) || g.claimPly === ply) return;
  g.claimPly = ply;
  g.claimRule = rep ? 'threefold repetition' : 'fifty-move rule';
  // Once this move has been recorded (botRecordMove runs just after), so the
  // look at the position is made with the game's moves.
  if (botMoved) setTimeout(() => { _lbDecideClaim(g, ply); }, 0);
  else g.claimPending = ply;
}

// Decide, and claim if the bot wants the draw. Resolves whether a claim went
// to Lichess. Dropped if the game moved on while the bot was deciding: a yes
// then would be a draw OFFER, not a claim.
async function _lbDecideClaim(g, ply) {
  const rule = g.claimRule || 'repetition';
  let v = { yes: true, why: '' };
  if (typeof botDecideClaim === 'function') {
    try { v = await botDecideClaim(); } catch (e) { v = { yes: true, why: '' }; }
  }
  if (lbGame !== g || g.ended) return false;
  if (g.local.length !== ply) {
    if (v.yes) lbLog('A draw by ' + rule + ' was there to claim, but the game moved on before the bot decided');
    return false;
  }
  if (!v.yes) { lbLog('Not claiming the draw by ' + rule + (v.why ? ': ' + v.why : '')); return false; }
  lbLog('Claiming a draw (' + rule + ')' + (v.why ? ': ' + v.why : ''));
  let r = null;
  try { r = await _lbPost('/api/bot/game/' + g.id + '/draw/yes'); } catch (e) { r = null; }
  if (!r || !r.ok) {
    if (lbGame === g && !g.ended) lbLog('Lichess refused the claim' + (r ? ': ' + _lbErr(r) : ''));
    return false;
  }
  return true;
}

// A claim is waiting on the bot's turn (the opponent's move made it possible).
function lichessClaimAwaiting() {
  const g = lbGame;
  return !!(g && g.boardReady && !g.ended && g.claimPending === g.local.length);
}
// Just before the bot's move goes out: decide a waiting claim. True when the
// game is over and the move must not be played. A valid claim ends the game
// at once; if Lichess does not end it (it did not see the repetition the board
// did), the yes stands as an offer and the bot plays on.
async function lichessClaimFirst() {
  const g = lbGame;
  if (!lichessClaimAwaiting()) return false;
  const ply = g.claimPending;
  g.claimPending = -1;
  if (!(await _lbDecideClaim(g, ply))) return false;
  for (let i = 0; i < 30 && lbGame === g && !g.ended; i++) await _lbSleep(100);
  return lbGame !== g || g.ended;
}

// ── A game nobody starts (Nov 2026) ─────────────────────────────────────────
// Lichess aborts a game from the lobby whose first moves never come, but not
// a challenge. Ben challenged his bot one night, never moved, and the bot sat
// in that game until morning, turning everyone else away as busy. So the bot
// aborts it itself: LB_NO_START_MS after the opponent's first move fell due,
// with a word in the chat LB_NO_START_WARN_MS before. Lichess allows an abort
// only until both sides have moved, which is as long as it is needed: from
// then the clocks run, and a player who leaves loses on time or, after a wait,
// has the win claimed against them (_lbOnOpponentGone).
let LB_NO_START_MS = 180000;   // 3 minutes (Ben, Nov 23)
let LB_NO_START_WARN_MS = 20000;
// Whose move it is after `ply` moves of this game, by the server: a set
// position can start with Black to move, so an even count is not White's.
function _lbToMove(g, ply) {
  const first = g.startFen && g.startFen.split(/\s+/)[1] === 'b' ? 'b' : 'w';
  return ply % 2 === 0 ? first : (first === 'w' ? 'b' : 'w');
}
function _lbWatchStart(g, st) {
  const ply = _lbMoves(st).length;
  const over = st.status && st.status !== 'started' && st.status !== 'created';
  const toMove = _lbToMove(g, ply);
  if (over || ply >= 2 || toMove === g.colorLetter) { _lbStopStartWatch(g); return; }
  if (g.startWatch && g.startWatch.ply === ply) return;   // already counting for this move
  _lbStopStartWatch(g);
  const w = g.startWatch = { ply, warn: null, abort: null };
  const live = () => lbGame === g && !g.ended && g.startWatch === w;
  w.warn = setTimeout(() => {
    if (live()) _lbSay(g, 'No move yet: this game will be aborted in ' + Math.round(LB_NO_START_WARN_MS / 1000) +
      ' seconds, so that others can play.');
  }, Math.max(0, LB_NO_START_MS - LB_NO_START_WARN_MS));
  w.abort = setTimeout(() => {
    if (!live()) return;
    lbLog(_lbWho(g.opponent) + ' made no first move in ' + Math.round(LB_NO_START_MS / 1000) +
      ' s — aborting the game, so that others can play');
    _lbPost('/api/bot/game/' + g.id + '/abort').then(r => { if (!r.ok) lbLog('Abort refused: ' + _lbErr(r)); });
  }, LB_NO_START_MS);
}
function _lbStopStartWatch(g) {
  if (!g || !g.startWatch) return;
  clearTimeout(g.startWatch.warn);
  clearTimeout(g.startWatch.abort);
  g.startWatch = null;
}

// ── An opponent who leaves (Nov 30) ─────────────────────────────────────────
// Lichess lets the bot claim the win once a player has been disconnected for
// its own short timeout (30 s to 5 min by speed: claimWinInSeconds counts it
// down, a line every 5 s), and the claim stays open for as long as they stay
// away. A dropped connection is often back within a couple of minutes, and
// the bot used to claim the moment Lichess allowed it: wolfeskate lost games
// that way (Nov 29). So it waits the greater of LB_CLAIM_WAIT_MS and the
// game's starting clock, counted from when Lichess first said they had gone,
// and claims only if they are still away then (Ben). Their own clock runs
// meanwhile, so in most games it runs out first and the server ends the game
// on time. The bot turns other challengers away while it waits.
let LB_CLAIM_WAIT_MS = 7 * 60 * 1000;   // 7 minutes (Ben, Nov 30)
function _lbClaimWaitMs(g) {
  return Math.max(LB_CLAIM_WAIT_MS, g && g.clock ? g.clock.initial || 0 : 0);
}
function _lbOnOpponentGone(g, m) {
  clearTimeout(g.goneTimer);
  g.goneTimer = null;
  if (!m.gone) {
    // Lichess also says "back" when a game's stream opens; only a return
    // from a departure the log reported is news.
    if (g.goneSince) lbLog(_lbWho(g.opponent) + ' is back');
    g.goneSince = 0;
    return;
  }
  const secs = typeof m.claimWinInSeconds === 'number' ? m.claimWinInSeconds : null;
  if (secs === null) return;
  const now = Date.now(), first = !g.goneSince;
  if (first) g.goneSince = now;
  // Never before Lichess allows it, and never before the wait is over (half a
  // second past both, so the server agrees it is due).
  const due = Math.max(g.goneSince + _lbClaimWaitMs(g), now + secs * 1000);
  if (first) {
    lbLog(_lbWho(g.opponent) + ' left the game — claiming the win in ' + _lbWaitText(due - now) +
      ' unless they return (or their clock runs out first)');
  }
  g.goneTimer = setTimeout(() => {
    if (lbGame !== g || g.ended) return;
    lbLog(_lbWho(g.opponent) + ' has been gone ' + _lbWaitText(Date.now() - g.goneSince) + ' — claiming the win');
    _lbPost('/api/bot/game/' + g.id + '/claim-victory').then(r => {
      if (!r.ok && lbGame === g && !g.ended) lbLog('Lichess refused the claim: ' + _lbErr(r));
    });
  }, due - now + 500);
}
// 420000 → "7 min", 95000 → "1 min 35 s", 9000 → "9 s" (whole seconds, down)
function _lbWaitText(ms) {
  const s = Math.max(0, Math.floor(ms / 1000)), m = Math.floor(s / 60), r = s % 60;
  return m ? m + ' min' + (r ? ' ' + r + ' s' : '') : s + ' s';
}

function _lbFinishGame(g, st) {
  if (g.ended) return;
  g.ended = true;
  clearTimeout(g.goneTimer);
  _lbStopStartWatch(g);
  const msg = _lbResultText(g, st);
  if (g.boardReady) {
    gameOver = true;
    gameOverMsg = msg;
    clockStop();
    updatePlayerBoxes();
    render();
    if (typeof updateActionBtn === 'function') updateActionBtn();
  }
  lbLog('Game over: ' + msg);
  if (typeof lbqFinished === 'function') lbqFinished(g);
  _lbOfferRematch(g, st);
  if (g.chatTimer) { clearTimeout(g.chatTimer); g.chatTimer = null; g.chatHeld = null; }
  if (g.abort) { try { g.abort.abort(); } catch (e) {} }
  if (lbGame === g) lbGame = null;
  if (lbWantConnected) _lbSetState('waiting');
  else lbRender();
}

// After a finished game, Rematch is on offer: the same person, the same clock,
// casual, and the other colour. Past LB_REMATCH_MS the button reads "Return
// challenge" and stays until another game finishes. Not after an abort, against
// the Lichess AI or an anonymous player (nobody to challenge), or from a set
// position (a plain rematch would not be the same game).
function _lbOfferRematch(g, st) {
  _lbClearRematch();
  const o = g.opponent, c = g.clock;
  if (!o || !o.id || !c || !c.initial) return;
  if (st && (st.status === 'aborted' || st.status === 'noStart')) return;
  if (g.startFen && !g.chess960) return;
  lbRematch = {
    id: o.id, name: o.name, secs: Math.round(c.initial / 1000), inc: Math.round((c.increment || 0) / 1000),
    chess960: !!g.chess960, color: g.color === 'white' ? 'black' : 'white', until: Date.now() + LB_REMATCH_MS,
  };
  lbRematchTimer = setTimeout(() => { lbRematchTimer = null; lbRender(); }, LB_REMATCH_MS);
}
function _lbRematchIsLate(r) { return Date.now() >= r.until; }
function _lbClearRematch() {
  lbRematch = null;
  if (lbRematchTimer) { clearTimeout(lbRematchTimer); lbRematchTimer = null; }
}
async function lichessRematch() {
  const r = lbRematch;
  if (!r || lbGame) return;
  _lbClearRematch();
  lbRender();
  const what = _lbRematchIsLate(r) ? 'return challenge' : 'rematch';
  lbLog('Offering ' + r.name + ' a ' + what + ' (' + _lbTcText(r.secs, r.inc) + ', casual' + (r.chess960 ? ', Chess960' : '') + ')…');
  const body = new URLSearchParams({
    rated: 'false', 'clock.limit': String(r.secs), 'clock.increment': String(r.inc),
    color: r.color, variant: r.chess960 ? 'chess960' : 'standard',
  }).toString();
  const res = await _lbPost('/api/challenge/' + encodeURIComponent(r.id), body, true);
  const What = what[0].toUpperCase() + what.slice(1);
  if (res.ok) lbLog(What + ' sent — the game starts if ' + r.name + ' accepts');
  else if (res.status === 401 || res.status === 403) {
    lbLog('Lichess refused the ' + what + ': this token cannot send challenges. Make a new token from the Bot Builder link (it now includes the challenge permission) and connect with it.');
  } else lbLog('Lichess refused the ' + what + ': ' + _lbErr(res));
}

function _lbResultText(g, st) {
  const status = st && st.status, winner = st && st.winner;
  const W = c => c === 'white' ? 'White' : 'Black';
  const loser = winner === 'white' ? 'black' : 'white';
  switch (status) {
    case 'mate':      return W(winner) + ' wins by checkmate';
    case 'resign':    return W(loser) + ' resigned — ' + W(winner) + ' wins';
    case 'stalemate': return 'Stalemate — draw ½-½';
    case 'timeout':   return W(loser) + ' left the game — ' + W(winner) + ' wins';
    case 'outoftime': return winner ? W(loser) + ' ran out of time — ' + W(winner) + ' wins'
                                    : 'Out of time — draw ½-½';
    case 'draw':      return 'Draw ½-½';
    case 'insufficientMaterialClaim': return 'Draw — insufficient material ½-½';
    case 'aborted':   return 'Game aborted';
    case 'noStart':   return 'Game aborted — no first move';
    default:          return status ? 'Game over (' + status + ')' : 'Game over';
  }
}

// ── Text helpers ────────────────────────────────────────────────────────────
function _lbWho(u) {
  if (!u) return 'someone';
  const name = u.name || u.username || u.id || 'someone';
  return (u.title ? u.title + ' ' : '') + name + (u.rating ? ' (' + u.rating + ')' : '');
}
function _lbTcText(secs, inc) {
  const m = secs / 60;
  const base = m >= 1 && Number.isInteger(m) ? String(m)
             : m === 0.25 ? '¼' : m === 0.5 ? '½' : m === 0.75 ? '¾' : (Math.round(m * 10) / 10).toString();
  return base + '+' + inc;
}
function _lbChallengeTc(c) {
  const tc = c.timeControl || {};
  if (tc.type === 'clock') return _lbTcText(tc.limit, tc.increment);
  if (tc.type === 'correspondence') return tc.daysPerTurn + ' days/move';
  return 'no clock';
}

// ── Panel ───────────────────────────────────────────────────────────────────
// Shows what runs: which account, which bot (the one this page is set to),
// what it accepts, the game on the board, and what has happened. It sits over
// the sidebar's game buttons, which are locked while the tab hosts anyway,
// and starts folded on a phone so the board stays in view. It is there only
// while the tab hosts a bot (_lbPanelShown); connecting starts in the builder.
function _lbPanelShown() {
  return lbWantConnected || lichessGameLive() || lbState === 'connecting' || lbState === 'error';
}
function _lbBuildPanel() {
  if (document.getElementById('lbPanel')) return;
  const css = document.createElement('style');
  css.textContent = `
#lbPanel{position:fixed;right:16px;bottom:16px;z-index:5000;width:290px;max-width:calc(100vw - 32px);
  background:var(--bg-panel);color:var(--text-primary);border:1px solid var(--border);border-radius:8px;
  box-shadow:0 6px 24px rgba(0,0,0,0.25);font-size:12px;line-height:1.45;}
#lbPanel .lb-head{display:flex;align-items:center;gap:7px;padding:7px 10px;cursor:pointer;user-select:none;}
#lbPanel .lb-title{font-weight:700;white-space:nowrap;}
#lbPanel .lb-acct{color:var(--text-secondary);flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
#lbPanel .lb-chev{color:var(--text-dim);font-size:10px;}
#lbPanel .lb-dot{width:9px;height:9px;border-radius:50%;background:#9a948c;flex-shrink:0;}
#lbPanel .lb-dot.connecting{background:#d8a030;} #lbPanel .lb-dot.waiting{background:#2fa35a;}
#lbPanel .lb-dot.playing{background:#4a9fd4;} #lbPanel .lb-dot.error{background:#c03030;}
#lbPanel .lb-body{padding:0 10px 9px;display:flex;flex-direction:column;gap:6px;}
#lbPanel.lb-min .lb-body{display:none;}
#lbPanel .lb-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}
#lbPanel .lb-k{color:var(--text-dim);min-width:52px;}
#lbPanel .lb-set{display:none;flex-direction:column;gap:6px;padding:6px 0;border-top:1px solid var(--border2);border-bottom:1px solid var(--border2);}
#lbPanel.lb-edit .lb-set{display:flex;}
#lbPanel input[type=password]{flex:1;min-width:0;font:inherit;padding:4px 6px;border:1px solid var(--border);
  border-radius:4px;background:var(--bg-page);color:var(--text-primary);}
#lbPanel button{font:inherit;padding:3px 9px;border-radius:4px;border:1px solid var(--border);
  background:var(--bg-panel2);color:var(--text-primary);cursor:pointer;}
#lbPanel button.lb-go{background:#2fa35a;border-color:#2fa35a;color:#fff;}
#lbPanel button.lb-stop{background:#c03030;border-color:#c03030;color:#fff;}
#lbPanel label{display:inline-flex;align-items:center;gap:3px;cursor:pointer;}
#lbPanel .lb-note{color:var(--text-secondary);}
#lbPanel .lb-err{color:#c03030;}
#lbPanel .lb-log{font-family:'Courier New',monospace;font-size:10.5px;color:var(--text-secondary);
  max-height:140px;overflow:auto;white-space:pre-wrap;border-top:1px solid var(--border2);padding-top:5px;}
#lbPanel a{color:var(--accent);white-space:nowrap;}
#lbPanel .lb-link{background:none;border:none;padding:0;color:var(--accent);text-decoration:underline;}`;
  document.head.appendChild(css);

  const p = document.createElement('div');
  p.id = 'lbPanel';
  if (window.innerWidth < 700) p.classList.add('lb-min');
  p.innerHTML = `
<div class="lb-head" onclick="lichessToggleMin()">
  <span class="lb-dot" id="lbDot"></span><span class="lb-title">Lichess bot</span>
  <span class="lb-acct" id="lbAcct"></span><span class="lb-chev" id="lbChev"></span>
</div>
<div class="lb-body">
  <div class="lb-row" id="lbStatus"></div>
  <div class="lb-row" id="lbGameRow" style="display:none"></div>
  <div class="lb-row"><span class="lb-k">Plays as</span><span id="lbBot"></span>
    <button class="lb-link" onclick="if(typeof openBotModal==='function')openBotModal()">change</button></div>
  <div class="lb-row"><span class="lb-k">Accepts</span><span id="lbRules"></span>
    <button class="lb-link" id="lbEditBtn" onclick="lichessToggleEdit()">edit</button></div>
  <div class="lb-set">
    <div class="lb-row">
      <label><input type="checkbox" id="lbBots" onchange="lichessSetOpt('bots',this.checked)">Bots</label></div>
    <div class="lb-row">
      <label><input type="checkbox" id="lbSp-bullet" onchange="lichessSetSpeed('bullet',this.checked)">Bullet</label>
      <label><input type="checkbox" id="lbSp-blitz" onchange="lichessSetSpeed('blitz',this.checked)">Blitz</label>
      <label><input type="checkbox" id="lbSp-rapid" onchange="lichessSetSpeed('rapid',this.checked)">Rapid</label>
      <label><input type="checkbox" id="lbSp-classical" onchange="lichessSetSpeed('classical',this.checked)">Classical</label></div>
    <div class="lb-row">
      <label><input type="checkbox" id="lb960" onchange="lichessSetOpt('chess960',this.checked)">Chess960 too</label>
      <label><input type="checkbox" id="lbFromPos" onchange="lichessSetOpt('fromPosition',this.checked)">Set positions too</label></div>
    <div class="lb-row"><label><input type="checkbox" id="lbAuto" onchange="lichessSetOpt('auto',this.checked)">Reconnect when this page opens</label></div>
  </div>
  <div class="lb-log" id="lbLog"></div>
  <div class="lb-row">
    <button class="lb-go" id="lbConnect" onclick="lichessOpenSetup()">Connect…</button>
    <button id="lbClose" onclick="lichessClosePanel()">Close</button>
    <button class="lb-go" id="lbRematch" onclick="lichessRematch()" style="display:none">Rematch</button>
    <button class="lb-stop" id="lbDisconnect" onclick="lichessDisconnect()" style="display:none">Disconnect</button>
    <span id="lbGameBtns" style="display:none">
      <button onclick="lichessResignGame()">Resign</button>
      <button onclick="lichessAbortGame()">Abort</button>
    </span>
    <button class="lb-link" id="lbForget" onclick="lichessForgetToken()">forget token</button>
  </div>
</div>`;
  document.body.appendChild(p);
}

// The accept rules in one line, as the challenger would meet them.
function _lbRulesText() {
  const s = lbSettings;
  const speeds = ['bullet', 'blitz', 'rapid', 'classical'].filter(k => s.speeds[k]);
  if (!speeds.length) return 'nothing — every challenge is declined';
  return 'casual only · ' + speeds.join(', ') +
    (typeof LBQ_MAX_CLOCK_S === 'number' ? ' · up to ' + LBQ_MAX_CLOCK_S / 60 + ' min a side' : '') + (s.chess960 ? ' · Chess960 too' : '') +
    (s.fromPosition ? ' · set positions too' : '') +
    (s.bots ? ' · bots too' : ' · no bots');
}

function lbRender() {
  _lbPushState();
  const p = document.getElementById('lbPanel');
  if (!p || !lbSettings) return;
  p.style.display = _lbPanelShown() ? '' : 'none';
  const $ = id => document.getElementById(id);
  const on = lbWantConnected;
  const g = lbGame && lbGame.boardReady ? lbGame : null;
  $('lbDot').className = 'lb-dot ' + lbState;
  $('lbAcct').textContent = lbAccount ? '@' + lbAccount.username
    : (lbSettings.token ? 'token saved' : '');
  $('lbChev').textContent = p.classList.contains('lb-min') ? '▲' : '▼';
  let status = LB_STATUS_TEXT[lbState] || lbState;
  if (lbState === 'waiting' && !_lbEnginesReady()) {
    status = 'Loading engines — challenges are declined until they are ready';
    // Nothing else redraws the panel when they finish, so watch for it. One
    // redraw only: each one also rebuilds the builder's popup, if it's open.
    if (!lbLoadingWatch) lbLoadingWatch = setInterval(() => {
      if (!_lbEnginesReady()) return;
      clearInterval(lbLoadingWatch);
      lbLoadingWatch = null;
      lbRender();
    }, 1000);
  }
  if (g && g.opponent && !g.ended) status = 'Playing ' + _lbWho(g.opponent);
  $('lbStatus').innerHTML = '';
  const s = document.createElement('span');
  s.className = lbState === 'error' ? 'lb-err' : 'lb-note';
  s.textContent = lbState === 'error' ? lbStateNote : status;
  $('lbStatus').appendChild(s);
  const gr = $('lbGameRow');
  if (g) {
    gr.style.display = '';
    gr.innerHTML = '';
    const t = document.createElement('span');
    t.textContent = (g.clock ? _lbTcText(g.clock.initial / 1000, g.clock.increment / 1000) + ' ' : '') +
      (g.rated ? 'rated' : 'casual') + ' · bot is ' + g.color;
    const a = document.createElement('a');
    a.href = _lbApiBase() + '/' + g.id; a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'watch on Lichess ↗';
    gr.append(t, a);
  } else {
    gr.style.display = 'none';
  }
  $('lbBot').textContent = ((typeof botGenerateName === 'function') ? botGenerateName() : 'this page\'s bot') +
    (_lbMatching() ? ' · matches each challenger’s rating' : '') +
    (lbNextConfig ? ' — your update plays from the next game' : '');
  $('lbRules').textContent = _lbRulesText();
  // The accept rules fold behind "edit" — connecting sets them in the popup.
  p.classList.toggle('lb-edit', p.dataset.edit === '1');
  $('lbEditBtn').textContent = p.dataset.edit === '1' ? 'done' : 'edit';
  $('lbBots').checked = !!lbSettings.bots;
  $('lb960').checked = !!lbSettings.chess960;
  $('lbFromPos').checked = !!lbSettings.fromPosition;
  $('lbAuto').checked = !!lbSettings.auto;
  ['bullet', 'blitz', 'rapid', 'classical'].forEach(k => { $('lbSp-' + k).checked = !!lbSettings.speeds[k]; });
  // Not connected, the panel is only up to show why connecting failed: try
  // again (the builder's popup) or close it.
  $('lbConnect').style.display = on ? 'none' : '';
  $('lbClose').style.display = on ? 'none' : '';
  $('lbDisconnect').style.display = on ? '' : 'none';
  $('lbForget').style.display = (!on && lbSettings.token) ? '' : 'none';
  $('lbGameBtns').style.display = g && !g.ended ? '' : 'none';
  $('lbRematch').style.display = (lbRematch && !lbGame && on) ? '' : 'none';
  if (lbRematch) $('lbRematch').textContent = _lbRematchIsLate(lbRematch) ? 'Return challenge' : 'Rematch';
  if (lbRematch) $('lbRematch').title = 'Challenge ' + lbRematch.name + ' to another ' + _lbTcText(lbRematch.secs, lbRematch.inc) + ' casual game, as ' + lbRematch.color;
  // The whole log, scrollable. It follows new lines only while it is scrolled
  // to the bottom, so scrolling back to read a move is not yanked away by the
  // next one.
  const logEl = $('lbLog');
  const atEnd = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 24;
  logEl.textContent = lbLogLines.join('\n');
  if (atEnd) logEl.scrollTop = 1e6;
}

function lichessSetOpt(key, val) { lbSettings[key] = !!val; _lbSaveSettings(); lbRender(); }
function lichessSetSpeed(key, val) { lbSettings.speeds[key] = !!val; _lbSaveSettings(); lbRender(); }
function lichessToggleMin() {
  const p = document.getElementById('lbPanel');
  if (p) { p.classList.toggle('lb-min'); lbRender(); }
}
// A failed connect, put away: the tab is an ordinary one again.
function lichessClosePanel() {
  if (lbWantConnected) return;
  _lbMarkHostTab(false);
  _lbSetState('off');
}
function lichessToggleEdit() {
  const p = document.getElementById('lbPanel');
  if (p) { p.dataset.edit = p.dataset.edit === '1' ? '' : '1'; lbRender(); }
}
function lichessResignGame() {
  const g = lbGame;
  if (!g || g.ended || !confirm('Resign this game on Lichess?')) return;
  lbLog('Resigning on Lichess');
  _lbPost('/api/bot/game/' + g.id + '/resign');
}
function lichessAbortGame() {
  const g = lbGame;
  if (!g || g.ended) return;
  lbLog('Asking Lichess to abort (only possible before both sides have moved)');
  _lbPost('/api/bot/game/' + g.id + '/abort').then(r => { if (!r.ok) lbLog('Abort refused: ' + _lbErr(r)); });
}

// ── The Bot Builder's side ──────────────────────────────────────────────────
// The builder (bot-control-panel.html, a same-origin iframe) is where a bot is
// set up, so it is also where a tab becomes that bot's Lichess host: its popup
// checks the token here — and can upgrade a fresh account to a bot account —
// then hands over the bot, the token and the accept rules in one step. While
// the tab hosts, the builder's Start becomes "Update Lichess bot", and the bot
// it sends plays from the NEXT game: a game in progress finishes with the bot
// it started with.
let lbNextConfig = null;      // the builder's update, waiting for the next game

function lichessBuilderState() {
  const s = lbSettings || _lbLoadSettings();
  const g = lbGame && lbGame.boardReady && !lbGame.ended ? lbGame : null;
  return {
    connected: lbWantConnected, state: lbState, note: lbStateNote,
    account: lbAccount ? lbAccount.username : null,
    tokenSaved: !!s.token,
    playing: !!g, opponent: g && g.opponent ? _lbWho(g.opponent) : null,
    nextPending: !!lbNextConfig,
    localGame: !lbWantConnected && typeof _isLiveGame === 'function' && _isLiveGame(),
    settings: { bots: !!s.bots, chess960: !!s.chess960, fromPosition: !!s.fromPosition, speeds: Object.assign({}, s.speeds) },
  };
}
// Tell an open builder, so its Lichess pill and Start button say what is true.
function _lbPushState() {
  try {
    const f = document.getElementById('botModalFrame');
    if (f && f.contentWindow) {
      f.contentWindow.postMessage(Object.assign({ type: 'lichessState' }, lichessBuilderState()), location.origin);
    }
  } catch (e) {}
}

// Whose token this is, and whether that account is a bot already or could
// become one — Lichess only upgrades an account that has never played.
// No token given: the one saved in this browser.
async function lichessCheckToken(tok) {
  tok = String(tok || (lbSettings && lbSettings.token) || '').trim();
  if (!tok) return { ok: false, reason: 'empty' };
  let r;
  try { r = await fetch(_lbApiBase() + '/api/account', { headers: { Authorization: 'Bearer ' + tok } }); }
  catch (e) { return { ok: false, reason: 'unreachable' }; }
  if (r.status === 401) return { ok: false, reason: 'badToken' };
  let a = null;
  try { a = await r.json(); } catch (e) {}
  if (!r.ok || !a || !a.id) return { ok: false, reason: 'http', status: r.status };
  const games = a.count && typeof a.count.all === 'number' ? a.count.all : null;
  // The bot's takeback preference (1 Never, 2 casual only, 3 Always), or null
  // when the token has no preference:read scope (tokens made before Dec 11) or
  // Lichess won't say. Lichess greys the takeback button out for everyone who
  // plays the bot when it is Never. Never blocks connecting.
  let takeback = null;
  try {
    const pr = await fetch(_lbApiBase() + '/api/account/preferences', { headers: { Authorization: 'Bearer ' + tok } });
    if (pr.ok) { const pj = await pr.json(); const t = pj && pj.prefs && +pj.prefs.takeback; if (t >= 1 && t <= 3) takeback = t; }
  } catch (e) {}
  return { ok: true, username: a.username || a.id, bot: a.title === 'BOT', games, takeback };
}

// Sets the account's takeback preference to Always. Lichess's own default, so
// this only undoes a change. The endpoint is undocumented (lila
// PrefSingleChange) and needs the preference:write scope, so a refusal says
// where to do it by hand.
async function lichessSetTakeback(tok) {
  tok = String(tok || (lbSettings && lbSettings.token) || '').trim();
  let r;
  try {
    r = await fetch(_lbApiBase() + '/api/account/preferences/takeback', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'takeback=3',
    });
  } catch (e) { return { ok: false, error: 'Could not reach Lichess.' }; }
  if (r.ok) return { ok: true };
  return { ok: false, scope: r.status === 401 || r.status === 403, error: 'Lichess answered ' + r.status };
}

// Permanent, and Lichess's own rules apply (no games played). The builder
// asks twice before calling this.
async function lichessUpgradeAccount(tok) {
  tok = String(tok || (lbSettings && lbSettings.token) || '').trim();
  let r;
  try {
    r = await fetch(_lbApiBase() + '/api/bot/account/upgrade', {
      method: 'POST', headers: { Authorization: 'Bearer ' + tok },
    });
  } catch (e) { return { ok: false, error: 'Could not reach Lichess.' }; }
  let d = null;
  try { d = await r.json(); } catch (e) {}
  return r.ok ? { ok: true } : { ok: false, error: (d && d.error) || ('Lichess answered ' + r.status) };
}

// The board panel's Connect opens the same popup the builder's Lichess pill
// does — one place that shows the bot, the account steps and the rules. The
// builder opens only to hold it; Cancel there comes straight back here.
function lichessOpenSetup() {
  if (typeof openBotModal !== 'function') return;
  openBotModal();
  const f = document.getElementById('botModalFrame');
  let tries = 0;
  const go = () => {
    try {
      if (f && f.contentWindow && typeof f.contentWindow.lbcOpen === 'function') {
        f.contentWindow.lbcOpen({ fromBoard: true });
        return;
      }
    } catch (e) {}
    if (++tries < 40) setTimeout(go, 150);
  };
  go();
}

// The builder's Connect: this bot, this token, these rules — then the board.
function lichessConnectFromBuilder(o) {
  o = o || {};
  if (!lbSettings) lbSettings = _lbLoadSettings();
  const st = o.settings || {};
  if ('bots' in st) lbSettings.bots = !!st.bots;
  if ('chess960' in st) lbSettings.chess960 = !!st.chess960;
  if ('fromPosition' in st) lbSettings.fromPosition = !!st.fromPosition;
  if (st.speeds) Object.keys(lbSettings.speeds).forEach(k => { if (k in st.speeds) lbSettings.speeds[k] = !!st.speeds[k]; });
  if (o.token) lbSettings.token = String(o.token).trim();
  _lbSaveSettings();
  // The bot the tab hosts, applied and remembered as the page's bot — what
  // Start does, without starting a local game. (Closes the builder.)
  if (o.config) {
    lbNextConfig = null;
    botApplyPanelConfig(Object.assign({}, o.config), true);
    if (typeof bmLastBotSave === 'function') bmLastBotSave();
  }
  _lbMarkHostTab(true);
  lichessOpenPanel();
  if (typeof closeBotModal === 'function') closeBotModal();
  lichessConnect({ confirmed: true });
}

// The builder's "Update Lichess bot" (and its Start, while the tab hosts).
function lichessUpdateBot(cfg) {
  const c = Object.assign({}, cfg);
  delete c._applyOnly;
  // Remembered at once, so a reload hosts the updated bot.
  if (typeof bmLastBotSave === 'function') bmLastBotSave(c);
  if (lichessGameLive()) {
    lbNextConfig = c;
    if (typeof closeBotModal === 'function') closeBotModal();
    lbLog('Bot updated — it plays from the next game');
  } else {
    lbNextConfig = null;
    botApplyPanelConfig(c, true);   // closes the builder
    _lbWarmEngines();
    lbLog('Bot updated');
  }
}

// The address says what the tab is: a reload of a host tab reconnects it
// (start-up, below), and no other Blundermind tab ever does.
function _lbMarkHostTab(on) {
  try {
    const u = new URL(location.href);
    if (on === u.searchParams.has('lichess')) return;
    if (on) u.searchParams.set('lichess', ''); else u.searchParams.delete('lichess');
    const q = u.search.replace(/([?&])lichess=(?=&|$)/, '$1lichess');
    history.replaceState(history.state, '', u.pathname + q + u.hash);
  } catch (e) {}
}

// ── Start-up ────────────────────────────────────────────────────────────────
function lichessOpenPanel() {
  _lbBuildPanel();
  lbRender();
}

document.addEventListener('DOMContentLoaded', () => {
  lbSettings = _lbLoadSettings();
  if (!new URLSearchParams(location.search).has('lichess')) return;
  // A host that reloads (or a headless one starting up) picks up where it was.
  // With nothing to reconnect with, the tab is an ordinary one.
  if (!(lbSettings.auto && lbSettings.token)) { _lbMarkHostTab(false); return; }
  lichessOpenPanel();
  _lbSetState('connecting');
  setTimeout(lichessConnect, 1500);
});
