// ── Last-move tracking — declared early to avoid TDZ ────────────────────────
let lastMoveFrom = -1; // square the last-moved piece came FROM
let lastMoveTo   = -1; // square the last-moved piece went TO
// ── Custom start positions (replay "play from here" / loaded PGN with FEN) ──
let replayBaseFen   = null; // FEN the current replay starts from (null = standard start)
let _replayHalfmove = 0;    // halfmove clock reconstructed at the current replay position
let _gameStartFen   = null; // custom starting FEN of the live game (null = standard)
let _gameStartSans  = [];   // SAN move prefix that led to _gameStartFen (for full-PGN saves)
let _gameStartBase  = null; // where that prefix starts (null = standard start): a set
                            // position or a Chess960 deal reviewed, then "Play from here"
let mpStartFen      = null; // agreed custom start position for the current MP room
let mpStartSans     = [];
let mpStartBase     = null;
let mpChess960      = false; // the room plays Chess960 (mpStartFen is its position)

// ── Bot & SF state — declared first to avoid TDZ errors ─────────────────────
// These let variables must be declared before loadPos()/render() runs at startup.
let botActive = false;
let botPlayerColor = 'white';
// The PREFERENCE, which is the only place 'random' is allowed to live.
// botPlayerColor itself stays a concrete colour at all times, because
// everything downstream of it — board flip, clocks, ghost gating, SAN sides —
// reads it directly and has no meaning for 'random'. botStart() re-rolls from
// this, so Random is random every game rather than once when the menu was
// last touched (which is what the old resolve-on-click behaviour gave).
let botColorPref = 'random';
let botTab = 'sf';
// The network behind the Maia engine: 'maia3', or 'stoat' for our own model,
// on a server that has it (botSetMaiaNet, 40-engines.js).
let botMaiaNet = 'maia3';
let botTimePressure = 'steady';   // saved with a bot, not shown; botTempPressureMult is what runs
// How far curve B's temperature escalation goes: 0 = unaffected by time
// pressure (fully Calm), 1 = the curve as drawn, 2.5 = fully Panicky. Set from
// the Calm ↔ Panicky slider by the botConfig handler (tempPressureMult).
let botTempPressureMult = 1;
let botSelectedTC = 'untimed';
let botHybridSlots = [];
let sfWorker = null;
let sfReady = false;
let _sfInitPromise = null;
let botMaiaTempValue = 1.0; // raw T from bot panel slider; used by Maia sampling
let sfPendingResolve = null;
let sfBestmovesOwed = 0;  // bestmoves still owed by abandoned (stopped/timed-out) searches —
                          // they must be discarded or they resolve the WRONG request
let sfCurrentSkillLevel = -1; // tracks last set skill level — avoids redundant setoption calls
let sfMovePv = null;          // first move of the running sfGetMove search's best line so far
// ── MultiPV complexity probe state ───────────────────────────────────────────
let sfCplxActive    = false;  // true while a MultiPV depth-12 probe is running
let sfCplxPending   = null;   // resolve callback for sfGetComplexity()
let sfCplxInfoLines = [];     // info lines collected during the probe
let sfCplxScore     = null;   // last computed complexity 0..1 (null = unavailable)
let sfCplxEval      = null;   // last computed eval cp from probe (+= current player)
let sfCplxFen       = null;   // FEN of the cached position (one-move cache)
let sfGhostWorker = null;
let sfGhostReady = false;
let sfGhostPending = null;
let sfGhostBestmovesOwed = 0; // same discard accounting as sfBestmovesOwed, for the ghost worker
let botThinking = false;
let botLastHoverSq = -1;
let botGhostResponses = {};
let botPrecomputePending = false;
let lastBotMoveSource = ''; // 'LC', 'SF', etc.
// The long form of the same, for the host's Lichess log (one line a move):
// the engine, the rating it played at, how deep it looked — e.g.
// "Flounder 1825, depth 8" or "Fallback: quick Stockfish, depth 3". Cleared at
// the start of each bot move, so a path that sets none never logs the last one.
let lastBotMoveDetail = '';

// ── Phase 1: Move history & clock fraction tracking ──────────────────────────
// botMoveHistory: ordered list of every UCI move played this game (both sides).
// Used by: opening book (play= param), degradation logic (move number), post-game logging.
let botMoveHistory = [];  // UCI move list, e.g. ["e2e4","c7c5",...]
let botSanHistory  = [];  // SAN move list, e.g. ["e4","c5",...] — for ECO PGN matching

// ── Phase 2: Opening book state ───────────────────────────────────────────────
// A summary of this game's opening stages for the legacy slide-in panel and
// the saved session: 'none' | 'mainline' | 'preferred' (repertoire first).
// Play reads the three flags below, never this.
let botOpeningMode = 'none';
// The opening runs in stages, in this order, each switched per colour in the
// builder: the Repertoire (ECO lines), then the Main Line (the explorer's most
// popular move), then the engine — which may itself sit behind the Lichess
// book. Each flag starts the game on or off and only ever turns off.
//
// preferredOpeningActive: the Repertoire. On until the played moves leave every
// slot's ECO lines — or, with the Main Line on, until a slot's opening is on
// the board, so the Main Line carries on from it (see botMakeMove).
let preferredOpeningActive = false;
// mainLineActive: the Main Line. On until the explorer has no move here or the
// book depth is reached.
let mainLineActive = false;
// lichessExplorerActive: the engine's own book ("Lichess Opening Book" in the
// builder, the lcsf / maia tabs, a blend's book). On until the explorer returns
// nothing for the position. It used to be switched on by the opening mode, so
// that book did nothing at all unless Opening Behavior was also on.
let lichessExplorerActive = false;
let botOpeningConfig = {
  source: 'masters',       // 'masters' | 'lichess'
  maxBookDepth: 20,        // stop using book after this many MOVES (each side; plies = ×2)
  minGames: 4,             // a position with fewer games than this is out of book (bookMinGames)
  fallbackToEngine: true,
  // loyalty-specific
  ecoPrefix: '',
  openingName: '',
  deviationResponse: 'engine',
  // repertoire-specific (arrays per color)
  white: [],
  black: [],
  // per-colour opening stages (builder): Repertoire, then Main Line. Either,
  // both or neither. These replace a one-of-three mode per colour
  // (modeWhite/modeBlack), so the Italian could never lead into the Main Line.
  repWhite: false,
  repBlack: false,
  mainLineWhite: false,
  mainLineBlack: false,
  // Chess960 games (Nov 21 2026, Ben): the stages above are standard chess and
  // sit out. This is the whole opening instead, one setting for both colours:
  //   'off'    — the engine plays from move 1
  //   'top'    — the Lichess 960 database's most common move (temperature 0)
  //   'sample' — a move drawn in proportion to its games (temperature 1)
  // Played on the Main Line's path (botGetOpeningMove), so Min games ends it.
  book960: 'off',
  // The Main Line's Database (source above) 'band', "Lichess DB, custom band":
  // Lichess games in this band of the explorer's rating groups, in standard
  // and Chess960 games alike. Each end a group's floor (0, 1000 … 2500), or
  // null for the group the engine's rating is in (lcRatingBandParam).
  ratingFrom: null,
  ratingTo: null,
  // The Chess960 book's own band, which overrides the Database's for 960 games
  // when either end is set (Dec 2026).
  ratingFrom960: null,
  ratingTo960: null,
  strictness: 0.8,
};
// Configs and sessions saved before the stages were separate carry one mode per
// colour — 'off' | 'mainline' | 'repertoire'. Each maps to exactly the stage it
// used to run, so an old bot plays as it did.
function botOpeningStagesFromMode(m) {
  return { rep: m === 'repertoire', mainLine: m === 'mainline' };
}
// 0–100: percentage of games where the bot follows its preferred opening.
// Roll happens in botStart; if skipped, preferredOpeningActive stays false.
let botOpeningFrequencyPct = 100;
// "No opening sequence" (Nov 11 2026): a slot in the builder's repertoire list,
// with a percentage like any opening. Its share of a colour's slots is the
// share of games that colour skips the opening sequence, the Repertoire and
// the Main Line both, and plays its own move selection from move 1. The
// engine's own book (part of the engine, not of Opening Behavior) still plays.
// botOpeningConfig.noneWhite / noneBlack hold the share, 0–1; botStart rolls it.
let botNoOpeningThisGame = false;
function botOpeningNoneShare(slots) {
  slots = Array.isArray(slots) ? slots : [];
  var total = 0, none = 0;
  slots.forEach(function(s) { var p = Math.max(0, +(s && s.pct) || 0); total += p; if (s && s.none) none += p; });
  return total > 0 ? none / total : 0;
}
function botOpeningSkipsThisGame(stageCol) {
  var share = +botOpeningConfig['none' + stageCol] || 0;
  return share > 0 && Math.random() < share;
}
// In-memory cache: move-history key → explorer result. No TTL needed.
const _openingCache = new Map();
// Starting clock in ms — captured when botStart() initialises the clock.
// Needed to compute fracRemaining = current / start.
let botStartClockMs = null;
// Last known opponent clock in ms — updated after each move, used by diffModifier.
let botOppClockMs = null;

// ── Bot time behavior ─────────────────────────────────────────────────────────
// 'pace'    — existing behavior: entropy-based delay derived from botPace slider
// 'instant' — no artificial delay (engine still runs, result played immediately)
// 'mirror'  — bot wait time ≈ rolling average of human's recent move times (±20% jitter)
let botTimeBehavior = 'pace'; // 'pace' | 'instant' | 'mirror' | 'fixed'
let botFixedDelayMs = 5000;        // ms for 'fixed' timing mode (default 5 s)
let botMirrorOffsetPct = 0;        // % speed offset for 'mirror' mode (-100..+100)
// 'complexity' is the builder's Entropy scaled mode (the internal name stays so
// saved bots keep working): think time from Maia's entropy, the game stage and
// the clock, fitted to people's own think times (botEntropyTypicalMs).
let botCplxBase = 3;               // Entropy scaled: typical think time (s) with Fixed seconds
// Entropy scaled: where the typical think time comes from — 'clock' (time left
// ÷ moves left, shaped by the game stage) or 'fixed' (botCplxBase).
let botCplxBaseMode     = 'fixed';
// Entropy scaled: the Slower–Faster slider, −1 … +1. Think time × 2^(−pace):
// −1 is twice as long as a typical person, +1 half as long (botThinkPaceMult).
let botThinkPace        = 0;
let botBehavReconsider  = true;    // human behaviour: reconsideration pauses
let botBehavBlink       = true;    // human behaviour: instant play on forced moves
let botBehavClockMirror = true;    // human behaviour: speed up when the opponent is in time trouble
let botCanFlag   = true;           // whether bot is allowed to flag (run clock to 0)
// ── Time-pressure feel ───────────────────────────────────────────────────────
// How hard the bot hurries as its own time-per-remaining-move budget tightens
// (0 = ignores its clock entirely until the safety caps bite, 1 = collapses to
// near-instant when out of budget). Distinct from botBehavClockMirror, which is
// about the OPPONENT being low; this is the bot feeling its own clock.
let botPressureDepth  = 0.85;
// How much being behind on the clock relative to the opponent hurries the bot.
// The most recognisable human time-pressure tell, and previously absent: the
// old code only ever reacted to the opponent being low, never to itself.
let botDeficitWeight  = 0.5;
let botDayLower  = 0;              // probability-band range: lower percentile (0 = highest-probability end)
let botDayUpper  = 100;            // probability-band range: upper percentile (100 = all)
let botSfTempLevel = 2;            // temperature tier 0-4 (legacy; superseded by botSfVar1/2)
let botSfVar1 = 0;                 // % of SF calls at ±1 level (0–50)
let botSfVar2 = 0;                 // % of SF calls at ±2 level (0–20)
let botTimePressureMaxDrop = null; // max ELO drop from r-drop; null = use DOM slider
// Lichess opening book in front of the engine. The lcsf/lcmaia modes encode it
// in the mode itself; a blend cannot, because its slots are already the engine
// choice — so the flag rides alongside for that case.
let botEngineBook = false;
let botMinProbPct       = 0;      // min absolute probability % — 0 = off (default); set by panel
let botBadDayMode       = false;  // Grandmaster Bad Day: pick lowest-probability move above minProbPct threshold
let botPressureCurveA   = null;   // ctrlA points [{x,y}] — ELO degradation vs think-time (s); seeded on the Regan model by the panel
let _botGameGen         = 0;      // bumped by botStart/botStop — in-flight botMakeMove awaits compare against it and discard stale engine replies
let botPressureCurveB   = null;   // ctrlB points [{x,y}] — confidence floor % vs think-time (s)
let botWeaponizerEnabled = false; // weaponizer: fast play when opponent is low on clock
let botWeaponizerTriggerMs = 15000; // activate once the opponent's clock is at or below this (ms)
let botWeaponizerMinMs   = 0;     // floor (ms) on weaponizer move time; 0 = instant, as if pre-moved
// ── Draw behaviour ───────────────────────────────────────────────────────────
// Bots take a draw unless they are more than 200 cp ahead — Ben, Oct 2026: a
// bot that refuses a draw in a level position reads as broken, not stubborn.
// (Builder default and quick start agree; see DRAW_ACCEPT_DEFAULT_CP.)
let botAcceptDraws      = true;   // bot accepts draw offers when not clearly ahead
let botDrawAcceptMargin = 200;    // accept if bot's advantage ≤ this many cp (engine eval)
// ── Takebacks (Nov 2026, Ben) ────────────────────────────────────────────────
// How many of the player's takeback requests the bot accepts in one game:
// -1 = every one (the default, so quick-start bots and bots saved before the
// setting take moves back), 0 = never (the button is not shown), N = the first
// N. Builder: Personality → Draws & takebacks. botTakebacksUsed counts this
// game's (botStart resets it; the saved session keeps it across a reload).
let botTakebackLimit = -1;
let botTakebacksUsed = 0;
// Which eval the accept decision reads. A built bot judges the position at its
// OWN strength (botPerceivedAdvantageCp), noise and all — that is the point of
// a personality, and at 600 ELO the noise is ~700cp, so the answer is close to
// a coin flip. A quick-start Stockfish has no personality to honour, so it
// reads the objective eval instead and the 400cp promise actually holds.
let botDrawUseObjectiveEval = false;
let botOfferDraws       = false;  // bot proactively offers draws in level positions
let botOfferDrawThresh  = 50;     // |advantage| ≤ this cp → position counts as level
let botOfferDrawMove    = 20;     // no offers before this full-move number
let _botLastDrawOfferPly = -99;   // ply of the bot's last draw offer (anti-spam)
// ── Stalemate seeking (desperation) ──────────────────────────────────────────
let botStaleSeek     = false;     // seek stalemate when losing badly
let botStaleSeekMove = 30;        // active from this full-move number
let botStaleSeekCp   = 500;       // and only when the bot is worse than −this cp

// Rolling window of the human player's move durations (ms), capped at N=6.
// x domain: 0–∞ ms (practically 200–30000 ms for most games)
// Reset each botStart(); mutated by botPostMoveHook() on human turns only.
const BOT_MIRROR_WINDOW = 6;   // how many recent human moves Mirror takes the median of
let botUserMoveTimestamps = []; // circular buffer of human move durations (ms)
let botUserTurnStartMs   = null; // wall-clock ms when the human's current turn began



// ── Board sizing ──────────────────────────────────────────────────────
// Every board drawing routine works in a fixed 480x480 LOGICAL space (SQ = 60),
// and the pointer math in 30-board-ui.js maps CSS pixels back through the same
// 480. syncBoardRaster() preserves that contract exactly: only the canvas
// BACKING STORE grows, with a matching scale transform, so nothing that draws
// or hit-tests has to change.
//
// Why: the canvas was pinned at 480x480 while CSS stretched it up to 900px, so
// on a 718px board at dpr 2 the finished bitmap was resampled ~3x. That is
// destructive for this piece set specifically -- Cburnett white pieces are a
// white fill (1.29:1 against a light square) whose entire figure-ground
// separation is a 1.5-unit outline stroke, i.e. 1.8px in logical space. The
// upscale smeared the one feature carrying the shape.
const BOARD_LOGICAL = 480;
// Caps the backing store at ~16MB/canvas -- dpr is clamped to 2 because the
// visible gain from 2->3 is small and the memory cost is 2.25x on phones.
const BOARD_MAX_RASTER = 2048;

function _applyCanvasRaster(canvasEl, cssPx) {
  if (!canvasEl) return false;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const target = Math.min(BOARD_MAX_RASTER,
                          Math.max(BOARD_LOGICAL, Math.round(cssPx * dpr)));
  // Assigning width/height CLEARS the canvas and resets the transform, so only
  // assign on a real change -- but re-apply the transform unconditionally,
  // since any assignment anywhere would have dropped it.
  let changed = false;
  if (canvasEl.width !== target || canvasEl.height !== target) {
    canvasEl.width = target; canvasEl.height = target; changed = true;
  }
  const c = canvasEl.getContext('2d');
  if (c) {
    const s = target / BOARD_LOGICAL;
    c.setTransform(s, 0, 0, s, 0, 0);
    c.imageSmoothingQuality = 'high';
  }
  return changed;
}

// Returns true when a backing store actually changed size -- callers must
// re-render in that case, because the resize cleared the canvas.
function syncBoardRaster() {
  const cv = document.getElementById('cv');
  if (!cv) return false;
  const cssPx = parseFloat(cv.style.width)
             || cv.getBoundingClientRect().width
             || BOARD_LOGICAL;
  const a = _applyCanvasRaster(cv, cssPx);
  const b = _applyCanvasRaster(document.getElementById('ghostCanvas'), cssPx);
  return a || b;
}

function resizeBoard() {
  const pageWrap = document.getElementById('page-wrap');
  const wrapW = pageWrap ? pageWrap.clientWidth : (window.innerWidth - 40);

  // Below the breakpoint the sidebar sits BELOW the board rather than beside
  // it, so its width is no longer competing for horizontal space — subtracting
  // it (as the desktop path does) yields a negative budget and pins the board
  // at its 280px floor. On phones the board gets the full column width, and
  // only the viewport height limits it.
  const stacked = window.matchMedia('(max-width:760px)').matches;
  const sidebar = document.getElementById('sidebar');
  const sidebarW = sidebar ? sidebar.offsetWidth : 240;
  // clientWidth includes padding, so subtract it — otherwise the board is sized
  // wider than the column that holds it. Stacked, that made the canvas render
  // non-square (CSS capped the width, the inline height kept the un-capped
  // value); side-by-side, it pushed #app past the viewport on narrow desktops
  // and tablets (~820px portrait), which is where the horizontal scroll there
  // came from.
  let padX = 0;
  if (pageWrap) {
    const cs = getComputedStyle(pageWrap);
    padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  }
  const avail = wrapW - padX;
  // 24 (not the gap's 12) leaves room for the canvas border and sub-pixel
  // rounding — at exactly 768px the old reserve overflowed the page by 4px.
  const maxFromWidth = stacked ? avail : (avail - sidebarW - 24);

  // Vertical space: measure header, use fixed estimates for player/footer
  const headerEl = document.getElementById('site-header');
  const topH     = (headerEl && headerEl.offsetHeight > 0 ? headerEl.offsetHeight : 40) + 8;
  const playerH  = 44 * 2 + 8; // two player boxes, fixed height
  const footerH  = 30;
  // Stacked, the board no longer scrolls: the controls are in a sheet over the
  // top of it, so everything else on the page has to fit above the fold at
  // once. That is the clocks, the pinned strip and the game bar. Measured
  // rather than guessed — the strip appears and disappears with its chips, and
  // a constant would be wrong half the time.
  //
  // Except on a viewport too short to fit any of it. Turn the phone sideways
  // and the screen is ~360px tall: two clocks (96), the pinned strip (44) and
  // the game bar (46) come to 186 before the board gets a pixel, and the
  // board's own floor is 280. Reserving space that cannot exist just pins the
  // board at its floor and overflows anyway, so below the line the page simply
  // scrolls — the same call the old sticky layout made at the same 520px.
  const shortVp = window.innerHeight <= 520;
  let phoneChrome = 0;
  if (stacked && !shortVp) {
    ['pinStrip', 'phoneBar'].forEach(id => {
      const el = document.getElementById(id);
      if (el && el.offsetParent !== null) phoneChrome += el.offsetHeight + 8;
    });
  }
  // A review adds the replay controls to the column, between the board and
  // the lower clock. Unreserved, they pushed that clock below the fold for the
  // whole of every review. (Not on the Expert board, which has its own column
  // and no board-column clocks to protect.)
  let replayH = 0;
  const rcEl = document.getElementById('replayControls');
  const isPro = typeof proMode !== 'undefined' && proMode;
  if (rcEl && rcEl.offsetParent !== null && !isPro && !(stacked && shortVp)) {
    replayH = rcEl.offsetHeight + 8;
  }
  // In a review the Maia odds sit directly under the review controls, on both
  // boards (distPlace, Nov 2026). The board makes room for them, as for the
  // controls, so the panel is read without scrolling. On the Expert board the
  // controls, the panel and the end-of-game row share the 96px its column does
  // not spend on clocks.
  let distH = 0;
  const dpEl = document.getElementById('distPanel');
  if (dpEl && document.body.classList.contains('dist-review') && dpEl.offsetParent !== null && !(stacked && shortVp)) {
    distH = dpEl.offsetHeight + 8;
    if (isPro && !stacked) {
      const hOf = id => { const el = document.getElementById(id); return el && el.offsetParent !== null ? el.offsetHeight + 6 : 0; };
      distH = Math.max(0, distH + hOf('replayControls') + hOf('proPostGame') - playerH);
    }
  }
  const maxFromHeight = stacked
    ? window.innerHeight - topH - playerH - 8 - phoneChrome - replayH - distH
    : window.innerHeight - topH - playerH - footerH - 12 - replayH - distH;
  const boardPx = Math.max(280, Math.min(maxFromWidth, maxFromHeight, 900));
  const bpx = boardPx + 'px';
  const cv = document.getElementById('cv');
  if (cv) { cv.style.width = bpx; cv.style.height = bpx; }
  // Ghost canvas must match exactly
  const ghostEl = document.getElementById('ghostCanvas');
  if (ghostEl) { ghostEl.style.width = bpx; ghostEl.style.height = bpx; }
  // Player boxes must match exactly — use same value, no rounding difference
  ['playerBoxW','playerBoxB'].forEach(id => {
    const el = document.getElementById(id);
    if (el) { el.style.width = bpx; el.style.maxWidth = bpx; }
  });
  document.documentElement.style.setProperty('--board-size', bpx);

  // Match the raster to the new CSS size. This clears the canvas when it
  // changes, so re-render -- resizeBoard() previously never had to.
  if (syncBoardRaster() && typeof render === 'function') render();
}
window.addEventListener('resize', resizeBoard);

// ═══════════════════════════════════════════════════════════════════
// BLUNDERMIND — Complete chess engine + UI
// © 2026 Blundermind — free software, GPL-3.0-or-later; see LICENSE and /credits.
// ═══════════════════════════════════════════════════════════════════

// ── Piece set data ──────────────────────────────────────────────────
// Staunton chess pieces (react-chess-pieces package, ISC license)
// ISC = MIT equivalent — safe for commercial use and donations
const PIECES_STAUNTON = {
  'wK': 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0NSA0NSIgd2lkdGg9IjQ1IiBoZWlnaHQ9IjQ1Ij4KICA8ZyBzdHlsZT0iZmlsbDogbm9uZTsgZmlsbC1vcGFjaXR5OiAxOyBmaWxsLXJ1bGU6IGV2ZW5vZGQ7IHN0cm9rZTogIzAwMDAwMDsgc3Ryb2tlLXdpZHRoOiAxLjU7IHN0cm9rZS1saW5lY2FwOiByb3VuZDsgc3Ryb2tlLWxpbmVqb2luOiByb3VuZDsgc3Ryb2tlLW1pdGVybGltaXQ6IDQ7IHN0cm9rZS1kYXNoYXJyYXk6IG5vbmU7IHN0cm9rZS1vcGFjaXR5OiAxIj4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAyMi41LDI1IEMgMjIuNSwyNSAyNywxNy41IDI1LjUsMTQuNSBDIDI1LjUsMTQuNSAyNC41LDEyIDIyLjUsMTIgQyAyMC41LDEyIDE5LjUsMTQuNSAxOS41LDE0LjUgQyAxOCwxNy41IDIyLjUsMjUgMjIuNSwyNSIKICAgICAgICBzdHlsZT0iZmlsbDogI2ZmZmZmZjsgc3Ryb2tlOiAjMDAwMDAwOyBzdHJva2UtbGluZWNhcDogYnV0dDsgc3Ryb2tlLWxpbmVqb2luOiBtaXRlciIgLz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAxMS41LDM3IEMgMTcsNDAuNSAyNyw0MC41IDMyLjUsMzcgTCAzMi41LDMwIEMgMzIuNSwzMCA0MS41LDI1LjUgMzguNSwxOS41IEMgMzQuNSwxMyAyNSwxNiAyMi41LDIzLjUgTCAyMi41LDI3IEwgMjIuNSwyMy41IEMgMTksMTYgOS41LDEzIDYuNSwxOS41IEMgMy41LDI1LjUgMTEuNSwyOS41IDExLjUsMjkuNSBMIDExLjUsMzcgeiAiCiAgICAgICAgc3R5bGU9ImZpbGw6ICNmZmZmZmY7IHN0cm9rZTogIzAwMDAwMCIgLz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAxMS41LDMwIEMgMTcsMjcgMjcsMjcgMzIuNSwzMCIKICAgICAgICBzdHlsZT0iZmlsbDogbm9uZTsgc3Ryb2tlOiAjMDAwMDAwIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDExLjUsMzMuNSBDIDE3LDMwLjUgMjcsMzAuNSAzMi41LDMzLjUiCiAgICAgICAgc3R5bGU9ImZpbGw6IG5vbmU7IHN0cm9rZTogIzAwMDAwMCIgLz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAxMS41LDM3IEMgMTcsMzQgMjcsMzQgMzIuNSwzNyIKICAgICAgICBzdHlsZT0iZmlsbDogbm9uZTsgc3Ryb2tlOiAjMDAwMDAwIiAvPgogICAgPHBhdGggZD0iTSAyNSA4IEEgMi41IDIuNSAwIDEgMSAgMjAsOCBBIDIuNSAyLjUgMCAxIDEgIDI1IDggeiIgc3R5bGU9ImZpbGw6IG5vbmU7IHN0cm9rZTogIzAwMDAwMCIgLz4KICA8L2c+Cjwvc3ZnPgo=',
  'wQ': 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0NSA0NSIgd2lkdGg9IjQ1IiBoZWlnaHQ9IjQ1Ij4KICA8ZyBzdHlsZT0ib3BhY2l0eTogMTsgIGZpbGw6ICNmZmZmZmY7IGZpbGwtb3BhY2l0eTogMTsgZmlsbC1ydWxlOiBldmVub2RkOyBzdHJva2U6ICMwMDAwMDA7IHN0cm9rZS13aWR0aDogMS41OyBzdHJva2UtbGluZWNhcDogcm91bmQ7IHN0cm9rZS1saW5lam9pbjogcm91bmQ7IHN0cm9rZS1taXRlcmxpbWl0OiA0OyBzdHJva2UtZGFzaGFycmF5OiBub25lOyBzdHJva2VPcGFjaXR5OiAxIj4KICAgIDxwYXRoCiAgICAgICAgZD0iTSA5IDEzIEEgMiAyIDAgMSAxICA1LDEzIEEgMiAyIDAgMSAxICA5IDEzIHoiCiAgICAgICAgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoLTEsLTEpIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDkgMTMgQSAyIDIgMCAxIDEgIDUsMTMgQSAyIDIgMCAxIDEgIDkgMTMgeiIKICAgICAgICB0cmFuc2Zvcm09InRyYW5zbGF0ZSgxNS41LC01LjUpIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDkgMTMgQSAyIDIgMCAxIDEgIDUsMTMgQSAyIDIgMCAxIDEgIDkgMTMgeiIKICAgICAgICB0cmFuc2Zvcm09InRyYW5zbGF0ZSgzMiwtMSkiIC8+CiAgICA8cGF0aAogICAgICAgIGQ9Ik0gOSAxMyBBIDIgMiAwIDEgMSAgNSwxMyBBIDIgMiAwIDEgMSAgOSAxMyB6IgogICAgICAgIHRyYW5zZm9ybT0idHJhbnNsYXRlKDcsLTQuNSkiIC8+CiAgICA8cGF0aAogICAgICAgIGQ9Ik0gOSAxMyBBIDIgMiAwIDEgMSAgNSwxMyBBIDIgMiAwIDEgMSAgOSAxMyB6IgogICAgICAgIHRyYW5zZm9ybT0idHJhbnNsYXRlKDI0LC00KSIgLz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSA5LDI2IEMgMTcuNSwyNC41IDMwLDI0LjUgMzYsMjYgTCAzOCwxNCBMIDMxLDI1IEwgMzEsMTEgTCAyNS41LDI0LjUgTCAyMi41LDkuNSBMIDE5LjUsMjQuNSBMIDE0LDEwLjUgTCAxNCwyNSBMIDcsMTQgTCA5LDI2IHogIgogICAgICAgIHN0eWxlPSJzdHJva2UtbGluZWNhcDogYnV0dCIgLz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSA5LDI2IEMgOSwyOCAxMC41LDI4IDExLjUsMzAgQyAxMi41LDMxLjUgMTIuNSwzMSAxMiwzMy41IEMgMTAuNSwzNC41IDEwLjUsMzYgMTAuNSwzNiBDIDksMzcuNSAxMSwzOC41IDExLDM4LjUgQyAxNy41LDM5LjUgMjcuNSwzOS41IDM0LDM4LjUgQyAzNCwzOC41IDM1LjUsMzcuNSAzNCwzNiBDIDM0LDM2IDM0LjUsMzQuNSAzMywzMy41IEMgMzIuNSwzMSAzMi41LDMxLjUgMzMuNSwzMCBDIDM0LjUsMjggMzYsMjggMzYsMjYgQyAyNy41LDI0LjUgMTcuNSwyNC41IDksMjYgeiAiCiAgICAgICAgc3R5bGU9InN0cm9rZS1saW5lY2FwOiBidXR0IiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDExLjUsMzAgQyAxNSwyOSAzMCwyOSAzMy41LDMwIgogICAgICAgIHN0eWxlPSJmaWxsOiBub25lIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDEyLDMzLjUgQyAxOCwzMi41IDI3LDMyLjUgMzMsMzMuNSIKICAgICAgICBzdHlsZT0iZmlsbDogbm9uZSIvPgogIDwvZz4KPC9zdmc+Cg==',
  'wR': 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0NSA0NSIgd2lkdGg9IjQ1IiBoZWlnaHQ9IjQ1Ij4KICA8ZyBzdHlsZT0ib3BhY2l0eTogMTsgZmlsbDogI2ZmZmZmZjsgZmlsbC1vcGFjaXR5OiAxOyBmaWxsLXJ1bGU6IGV2ZW5vZGQ7IHN0cm9rZTogIzAwMDAwMDsgc3Ryb2tlLXdpZHRoOiAxLjU7IHN0cm9rZS1saW5lY2FwOiByb3VuZDsgc3Ryb2tlLWxpbmVqb2luOiByb3VuZDsgc3Ryb2tlLW1pdGVybGltaXQ6IDQ7IHN0cm9rZS1kYXNoYXJyYXk6IG5vbmU7IHN0cm9rZS1vcGFjaXR5OiAxIj4KICAgIDxwYXRoCiAgICAgICAgZD0iTSA5LDM5IEwgMzYsMzkgTCAzNiwzNiBMIDksMzYgTCA5LDM5IHogIgogICAgICAgIHN0eWxlPSJzdHJva2UtbGluZWNhcDogYnV0dCIgLz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAxMiwzNiBMIDEyLDMyIEwgMzMsMzIgTCAzMywzNiBMIDEyLDM2IHogIgogICAgICAgIHN0eWxlPSJzdHJva2UtbGluZWNhcDogYnV0dCIgLz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAxMSwxNCBMIDExLDkgTCAxNSw5IEwgMTUsMTEgTCAyMCwxMSBMIDIwLDkgTCAyNSw5IEwgMjUsMTEgTCAzMCwxMSBMIDMwLDkgTCAzNCw5IEwgMzQsMTQiCiAgICAgICAgc3R5bGU9InN0cm9rZS1saW5lY2FwOiBidXR0IiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDM0LDE0IEwgMzEsMTcgTCAxNCwxNyBMIDExLDE0IiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDMxLDE3IEwgMzEsMjkuNSBMIDE0LDI5LjUgTCAxNCwxNyIKICAgICAgICBzdHlsZT0ic3Ryb2tlTC1saW5lY2FwOiBidXR0OyBzdHJva2UtbGluZWpvaW46IG1pdGVyIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDMxLDI5LjUgTCAzMi41LDMyIEwgMTIuNSwzMiBMIDE0LDI5LjUiIC8+CiAgICA8cGF0aAogICAgICAgIGQ9Ik0gMTEsMTQgTCAzNCwxNCIKICAgICAgICBzdHlsZT0iZmlsbDogbm9uZTsgc3Ryb2tlOiAjMDAwMDAwOyBzdHJva2UtbGluZWpvaW46IG1pdGVyIiAvPgogIDwvZz4KPC9zdmc+Cg==',
  'wB': 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0NSA0NSIgd2lkdGg9IjQ1IiBoZWlnaHQ9IjQ1Ij4KICA8ZyBzdHlsZT0ib3BhY2l0eTogMTsgZmlsbDogbm9uZTsgZmlsbC1ydWxlOiBldmVub2RkOyBmaWxsLW9wYWNpdHk6IDE7IHN0cm9rZTogIzAwMDAwMDsgc3Ryb2tlLXdpZHRoOiAxLjU7IHN0cm9rZS1saW5lY2FwOiByb3VuZDsgc3Ryb2tlLWxpbmVqb2luOiByb3VuZDsgc3Ryb2tlLW1pdGVybGltaXQ6IDQ7IHN0cm9rZS1kYXNoYXJyYXk6IG5vbmU7IHN0cm9rZS1vcGFjaXR5OiAxIj4KICAgIDxnIHN0eWxlPSJmaWxsOiAjZmZmZmZmOyBzdHJva2U6ICMwMDAwMDA7IHN0cm9rZS1saW5lY2FwOiBidXR0Ij4gCiAgICAgIDxwYXRoIGQ9Ik0gOSwzNiBDIDEyLjM5LDM1LjAzIDE5LjExLDM2LjQzIDIyLjUsMzQgQyAyNS44OSwzNi40MyAzMi42MSwzNS4wMyAzNiwzNiBDIDM2LDM2IDM3LjY1LDM2LjU0IDM5LDM4IEMgMzguMzIsMzguOTcgMzcuMzUsMzguOTkgMzYsMzguNSBDIDMyLjYxLDM3LjUzIDI1Ljg5LDM4Ljk2IDIyLjUsMzcuNSBDIDE5LjExLDM4Ljk2IDEyLjM5LDM3LjUzIDksMzguNSBDIDcuNjQ2LDM4Ljk5IDYuNjc3LDM4Ljk3IDYsMzggQyA3LjM1NCwzNi4wNiA5LDM2IDksMzYgeiIvPgogICAgICA8cGF0aCBkPSJNIDE1LDMyIEMgMTcuNSwzNC41IDI3LjUsMzQuNSAzMCwzMiBDIDMwLjUsMzAuNSAzMCwzMCAzMCwzMCBDIDMwLDI3LjUgMjcuNSwyNiAyNy41LDI2IEMgMzMsMjQuNSAzMy41LDE0LjUgMjIuNSwxMC41IEMgMTEuNSwxNC41IDEyLDI0LjUgMTcuNSwyNiBDIDE3LjUsMjYgMTUsMjcuNSAxNSwzMCBDIDE1LDMwIDE0LjUsMzAuNSAxNSwzMiB6Ii8+CiAgICAgIDxwYXRoIGQ9Ik0gMjUgOCBBIDIuNSAyLjUgMCAxIDEgIDIwLDggQSAyLjUgMi41IDAgMSAxICAyNSA4IHoiLz4KICAgIDwvZz4KICAgIDxwYXRoIGQ9Ik0gMTcuNSwyNiBMIDI3LjUsMjYgTSAxNSwzMCBMIDMwLDMwIE0gMjUgMTYgQSAyLjUgMi41IDAgMSAxICAyMCwxNiBBIDIuNSAyLjUgMCAxIDEgIDI1IDE2IHoiIHN0eWxlPSJmaWxsOiBub25lOyBzdHJva2U6ICMwMDAwMDA7IHN0cm9rZS1saW5lam9pbjogbWl0ZXIiLz4KICA8L2c+Cjwvc3ZnPgo=',
  'wN': 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0NSA0NSIgd2lkdGg9IjQ1IiBoZWlnaHQ9IjQ1Ij4KICA8ZyBzdHlsZT0ib3BhY2l0eTogMTsgZmlsbDogbm9uZTsgZmlsbC1vcGFjaXR5OiAxOyBmaWxsLXJ1bGU6IGV2ZW5vZGQ7IHN0cm9rZTogIzAwMDAwMDsgc3Ryb2tlLXdpZHRoOiAxLjU7IHN0cm9rZS1saW5lY2FwOiByb3VuZDsgc3Ryb2tlLWxpbmVqb2luOiByb3VuZDsgc3Ryb2tlLW1pdGVybGltaXQ6IDQ7IHN0cm9rZS1kYXNoYXJyYXk6IG5vbmU7IHN0cm9rZS1vcGFjaXR5OiAxIj4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAyMiwxMCBDIDMyLjUsMTEgMzguNSwxOCAzOCwzOSBMIDE1LDM5IEMgMTUsMzAgMjUsMzIuNSAyMywxOCIKICAgICAgICBzdHlsZT0iZmlsbDogI2ZmZmZmZjsgc3Ryb2tlOiAjMDAwMDAwIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDI0LDE4IEMgMjQuMzgsMjAuOTEgMTguNDUsMjUuMzcgMTYsMjcgQyAxMywyOSAxMy4xOCwzMS4zNCAxMSwzMSBDIDkuOTU4LDMwLjA2IDEyLjQxLDI3Ljk2IDExLDI4IEMgMTAsMjggMTEuMTksMjkuMjMgMTAsMzAgQyA5LDMwIDUuOTk3LDMxIDYsMjYgQyA2LDI0IDEyLDE0IDEyLDE0IEMgMTIsMTQgMTMuODksMTIuMSAxNCwxMC41IEMgMTMuMjcsOS41MDYgMTMuNSw4LjUgMTMuNSw3LjUgQyAxNC41LDYuNSAxNi41LDEwIDE2LjUsMTAgTCAxOC41LDEwIEMgMTguNSwxMCAxOS4yOCw4LjAwOCAyMSw3IEMgMjIsNyAyMiwxMCAyMiwxMCIKICAgICAgICBzdHlsZT0iZmlsbDogI2ZmZmZmZjsgc3Ryb2tlOiAjMDAwMDAwIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDkuNSAyNS41IEEgMC41IDAuNSAwIDEgMSA4LjUsMjUuNSBBIDAuNSAwLjUgMCAxIDEgOS41IDI1LjUgeiIKICAgICAgICBzdHlsZT0iZmlsbDogIzAwMDAwMDsgc3Ryb2tlOiAjMDAwMDAwIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDE1IDE1LjUgQSAwLjUgMS41IDAgMSAxICAxNCwxNS41IEEgMC41IDEuNSAwIDEgMSAgMTUgMTUuNSB6IgogICAgICAgIHRyYW5zZm9ybT0ibWF0cml4KDAuODY2LDAuNSwtMC41LDAuODY2LDkuNjkzLC01LjE3MykiCiAgICAgICAgc3R5bGU9ImZpbGw6ICMwMDAwMDA7IHN0cm9rZTogIzAwMDAwMCIgLz4KICA8L2c+Cjwvc3ZnPgo=',
  'wP': 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0NSA0NSIgd2lkdGg9IjQ1IiBoZWlnaHQ9IjQ1Ij4KICA8Zz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAyMiw5IEMgMTkuNzksOSAxOCwxMC43OSAxOCwxMyBDIDE4LDEzLjg5IDE4LjI5LDE0LjcxIDE4Ljc4LDE1LjM4IEMgMTYuODMsMTYuNSAxNS41LDE4LjU5IDE1LjUsMjEgQyAxNS41LDIzLjAzIDE2LjQ0LDI0Ljg0IDE3LjkxLDI2LjAzIEMgMTQuOTEsMjcuMDkgMTAuNSwzMS41OCAxMC41LDM5LjUgTCAzMy41LDM5LjUgQyAzMy41LDMxLjU4IDI5LjA5LDI3LjA5IDI2LjA5LDI2LjAzIEMgMjcuNTYsMjQuODQgMjguNSwyMy4wMyAyOC41LDIxIEMgMjguNSwxOC41OSAyNy4xNywxNi41IDI1LjIyLDE1LjM4IEMgMjUuNzEsMTQuNzEgMjYsMTMuODkgMjYsMTMgQyAyNiwxMC43OSAyNC4yMSw5IDIyLDkgeiAiCiAgICAgICAgc3R5bGU9Im9wYWNpdHk6IDE7IGZpbGw6ICNmZmZmZmY7IGZpbGwtb3BhY2l0eTogMTsgZmlsbC1ydWxlOiBub256ZXJvOyBzdHJva2U6ICMwMDAwMDA7IHN0cm9rZS13aWR0aDogMS41OyBzdHJva2UtbGluZWNhcDogcm91bmQ7IHN0cm9rZS1saW5lam9pbjogbWl0ZXI7IHN0cm9rZS1taXRlcmxpbWl0OiA0OyBzdHJva2UtZGFzaGFycmF5OiBub25lOyBzdHJva2Utb3BhY2l0eTogMSIgLz4KICA8L2c+Cjwvc3ZnPgo=',
  'bK': 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0NSA0NSIgd2lkdGg9IjQ1IiBoZWlnaHQ9IjQ1Ij4KICA8ZyBzdHlsZT0iZmlsbDogbm9uZTsgZmlsbC1vcGFjaXR5OiAxOyBmaWxsLXJ1bGU6IGV2ZW5vZGQ7IHN0cm9rZTogIzAwMDAwMDsgc3Ryb2tlLXdpZHRoOiAxLjU7IHN0cm9rZS1saW5lY2FwOiByb3VuZDsgc3Ryb2tlLWxpbmVqb2luOiByb3VuZDsgc3Ryb2tlLW1pdGVybGltaXQ6IDQ7IHN0cm9rZS1kYXNoYXJyYXk6IG5vbmU7IHN0cm9rZS1vcGFjaXR5OiAxIj4KICAgIDxwYXRoIGQ9Ik0gMjIuNSwyNSBDIDIyLjUsMjUgMjcsMTcuNSAyNS41LDE0LjUgQyAyNS41LDE0LjUgMjQuNSwxMiAyMi41LDEyIEMgMjAuNSwxMiAxOS41LDE0LjUgMTkuNSwxNC41IEMgMTgsMTcuNSAyMi41LDI1IDIyLjUsMjUiIHN0eWxlPSJmaWxsOiAjMDAwMDAwLCBmaWxsLW9wYWNpdHk6IDEsIHN0cm9rZS1saW5lY2FwOiBidXR0LCBzdHJva2UtbGluZWpvaW46IG1pdGVyIiAvPgogICAgPHBhdGggZD0iTSAxMS41LDM3IEMgMTcsNDAuNSAyNyw0MC41IDMyLjUsMzcgTCAzMi41LDMwIEMgMzIuNSwzMCA0MS41LDI1LjUgMzguNSwxOS41IEMgMzQuNSwxMyAyNSwxNiAyMi41LDIzLjUgTCAyMi41LDI3IEwgMjIuNSwyMy41IEMgMTksMTYgOS41LDEzIDYuNSwxOS41IEMgMy41LDI1LjUgMTEuNSwyOS41IDExLjUsMjkuNSBMIDExLjUsMzcgeiAiIHN0eWxlPSJmaWxsOiAjMDAwMDAwOyBzdHJva2U6ICMwMDAwMDAiLz4KICAgIDxwYXRoIGQ9Ik0gMzIsMjkuNSBDIDMyLDI5LjUgNDAuNSwyNS41IDM4LjAzLDE5Ljg1IEMgMzQuMTUsMTQgMjUsMTggMjIuNSwyNC41IEwgMjIuNTEsMjYuNiBMIDIyLjUsMjQuNSBDIDIwLDE4IDkuOTA2LDE0IDYuOTk3LDE5Ljg1IEMgNC41LDI1LjUgMTEuODUsMjguODUgMTEuODUsMjguODUiIHN0eWxlPSJmaWxsOiBub25lOyBzdHJva2U6ICNmZmZmZmYiIC8+CiAgICA8cGF0aCBkPSJNIDExLjUsMzAgQyAxNywyNyAyNywyNyAzMi41LDMwIE0gMTEuNSwzMy41IEMgMTcsMzAuNSAyNywzMC41IDMyLjUsMzMuNSBNIDExLjUsMzcgQyAxNywzNCAyNywzNCAzMi41LDM3IiBzdHlsZT0iZmlsbDogbm9uZTsgc3Ryb2tlOiAjZmZmZmZmIiAvPgogICAgPHBhdGggZD0iTSAyNSA4IEEgMi41IDIuNSAwIDEgMSAgMjAsOCBBIDIuNSAyLjUgMCAxIDEgIDI1IDggeiIgc3R5bGU9ImZpbGw6ICNmZmZmZmY7IHN0cm9rZTogIzAwMDAwMCIgLz4KICA8L2c+Cjwvc3ZnPgo=',
  'bQ': 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0NSA0NSIgd2lkdGg9IjQ1IiBoZWlnaHQ9IjQ1Ij4KICA8ZyBzdHlsZT0ib3BhY2l0eTogMTsgZmlsbDogIzAwMDAwMDsgZmlsbC1vcGFjaXR5OiAxOyBmaWxsLXJ1bGU6IGV2ZW5vZGQ7IHN0cm9rZTogIzAwMDAwMDsgc3Ryb2tlLXdpZHRoOiAxLjU7IHN0cm9rZS1saW5lY2FwOiByb3VuZDsgc3Ryb2tlLWxpbmVqb2luOiByb3VuZDsgc3Ryb2tlLW1pdGVybGltaXQ6IDQ7IHN0cm9rZS1kYXNoYXJyYXk6IG5vbmU7IHN0cm9rZS1vcGFjaXR5OiAxIj4KICAgIDxnIHN0eWxlPSJmaWxsOiAjMDAwMDAwOyBzdHJva2U6IG5vbmUiPgogICAgICA8Y2lyY2xlIGN4PSI2IiAgICBjeT0iMTIiIHI9IjIuNzUiIC8+CiAgICAgIDxjaXJjbGUgY3g9IjE0IiAgIGN5PSI5IiAgcj0iMi43NSIgLz4KICAgICAgPGNpcmNsZSBjeD0iMjIuNSIgY3k9IjgiICByPSIyLjc1IiAvPgogICAgICA8Y2lyY2xlIGN4PSIzMSIgICBjeT0iOSIgIHI9IjIuNzUiIC8+CiAgICAgIDxjaXJjbGUgY3g9IjM5IiAgIGN5PSIxMiIgcj0iMi43NSIgLz4KICAgIDwvZz4KICAgIDxwYXRoIGQ9Ik0gOSwyNiBDIDE3LjUsMjQuNSAzMCwyNC41IDM2LDI2IEwgMzguNSwxMy41IEwgMzEsMjUgTCAzMC43LDEwLjkgTCAyNS41LDI0LjUgTCAyMi41LDEwIEwgMTkuNSwyNC41IEwgMTQuMywxMC45IEwgMTQsMjUgTCA2LjUsMTMuNSBMIDksMjYgeiIKICAgICAgICAgIHN0eWxlPSJzdHJva2UtbGluZWNhcDogYnV0dDsgc3Ryb2tlOiAjMDAwMDAwIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDksMjYgQyA5LDI4IDEwLjUsMjggMTEuNSwzMCBDIDEyLjUsMzEuNSAxMi41LDMxIDEyLDMzLjUgQyAxMC41LDM0LjUgMTAuNSwzNiAxMC41LDM2IEMgOSwzNy41IDExLDM4LjUgMTEsMzguNSBDIDE3LjUsMzkuNSAyNy41LDM5LjUgMzQsMzguNSBDIDM0LDM4LjUgMzUuNSwzNy41IDM0LDM2IEMgMzQsMzYgMzQuNSwzNC41IDMzLDMzLjUgQyAzMi41LDMxIDMyLjUsMzEuNSAzMy41LDMwIEMgMzQuNSwyOCAzNiwyOCAzNiwyNiBDIDI3LjUsMjQuNSAxNy41LDI0LjUgOSwyNiB6IgogICAgICAgIHN0eWxlPSJzdHJva2UtbGluZWNhcDogYnV0dCIgLz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAxMSwzOC41IEEgMzUsMzUgMSAwIDAgMzQsMzguNSIKICAgICAgICBzdHlsZT0iZmlsbDogbm9uZTsgc3Ryb2tlOiAjMDAwMDAwOyBzdHJva2UtbGluZWNhcDogYnV0dCIgLz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAxMSwyOSBBIDM1LDM1IDEgMCAxIDM0LDI5IgogICAgICAgIHN0eWxlPSJmaWxsOiBub25lOyBzdHJva2U6ICNmZmZmZmYiIC8+CiAgICA8cGF0aAogICAgICAgIGQ9Ik0gMTIuNSwzMS41IEwgMzIuNSwzMS41IgogICAgICAgIHN0eWxlPSJmaWxsOiBub25lOyBzdHJva2U6ICNmZmZmZmYiIC8+CiAgICA8cGF0aAogICAgICAgIGQ9Ik0gMTEuNSwzNC41IEEgMzUsMzUgMSAwIDAgMzMuNSwzNC41IgogICAgICAgIHN0eWxlPSJmaWxsOiBub25lOyBzdHJva2U6ICNmZmZmZmYiIC8+CiAgICA8cGF0aAogICAgICAgIGQ9Ik0gMTAuNSwzNy41IEEgMzUsMzUgMSAwIDAgMzQuNSwzNy41IgogICAgICAgIHN0eWxlPSJmaWxsOiBub25lOyBzdHJva2U6ICNmZmZmZmYiIC8+CiAgPC9nPgo8L3N2Zz4K',
  'bR': 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0NSA0NSIgd2lkdGg9IjQ1IiBoZWlnaHQ9IjQ1Ij4KICA8ZyBzdHlsZT0ib3BhY2l0eTogMTsgZmlsbDogIzAwMDAwMDsgZmlsbC1vcGFjaXR5OiAxOyBmaWxsLXJ1bGU6IGV2ZW5vZGQ7IHN0cm9rZTogIzAwMDAwMDsgc3Ryb2tlLXdpZHRoOiAxLjU7IHN0cm9rZS1saW5lY2FwOiByb3VuZDsgc3Ryb2tlLWxpbmVqb2luOiByb3VuZDsgc3Ryb2tlLW1pdGVybGltaXQ6IDQ7IHN0cm9rZS1kYXNoYXJyYXk6IG5vbmU7IHN0cm9rZS1vcGFjaXR5OiAxIj4KICAgIDxwYXRoCiAgICAgICAgZD0iTSA5LDM5IEwgMzYsMzkgTCAzNiwzNiBMIDksMzYgTCA5LDM5IHogIgogICAgICAgIHN0eWxlPSJzdHJva2UtbGluZWNhcDogYnV0dCIgLz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAxMi41LDMyIEwgMTQsMjkuNSBMIDMxLDI5LjUgTCAzMi41LDMyIEwgMTIuNSwzMiB6ICIKICAgICAgICBzdHlsZT0ic3Ryb2tlLWxpbmVjYXA6IGJ1dHQiIC8+CiAgICA8cGF0aAogICAgICAgIGQ9Ik0gMTIsMzYgTCAxMiwzMiBMIDMzLDMyIEwgMzMsMzYgTCAxMiwzNiB6ICIKICAgICAgICBzdHlsZT0ic3Ryb2tlLWxpbmVjYXA6IGJ1dHQiIC8+CiAgICA8cGF0aAogICAgICAgIGQ9Ik0gMTQsMjkuNSBMIDE0LDE2LjUgTCAzMSwxNi41IEwgMzEsMjkuNSBMIDE0LDI5LjUgeiAiCiAgICAgICAgc3R5bGU9InN0cm9rZS1saW5lY2FwOiBidXR0OyBzdHJva2UtbGluZWpvaW46IG1pdGVyIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDE0LDE2LjUgTCAxMSwxNCBMIDM0LDE0IEwgMzEsMTYuNSBMIDE0LDE2LjUgeiAiCiAgICAgICAgc3R5bGU9InN0cm9rZS1saW5lY2FwOiBidXR0IiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDExLDE0IEwgMTEsOSBMIDE1LDkgTCAxNSwxMSBMIDIwLDExIEwgMjAsOSBMIDI1LDkgTCAyNSwxMSBMIDMwLDExIEwgMzAsOSBMIDM0LDkgTCAzNCwxNCBMIDExLDE0IHogIgogICAgICAgIHN0eWxlPSJzdHJva2UtbGluZWNhcDogYnV0dCIgLz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAxMiwzNS41IEwgMzMsMzUuNSBMIDMzLDM1LjUiCiAgICAgICAgc3R5bGU9ImZpbGw6IG5vbmU7IHN0cm9rZTogI2ZmZmZmZjsgc3Ryb2tlLXdpZHRoOiAxOyBzdHJva2UtbGluZWpvaW46IG1pdGVyIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDEzLDMxLjUgTCAzMiwzMS41IgogICAgICAgIHN0eWxlPSJmaWxsOiBub25lOyBzdHJva2U6ICNmZmZmZmY7IHN0cm9rZS13aWR0aDogMTsgc3Ryb2tlLWxpbmVqb2luOiBtaXRlciIgLz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAxNCwyOS41IEwgMzEsMjkuNSIKICAgICAgICBzdHlsZT0iZmlsbDogbm9uZTsgc3Ryb2tlOiAjZmZmZmZmOyBzdHJva2Utd2lkdGg6IDE7IHN0cm9rZS1saW5lam9pbjogbWl0ZXIiIC8+CiAgICA8cGF0aAogICAgICAgIGQ9Ik0gMTQsMTYuNSBMIDMxLDE2LjUiCiAgICAgICAgc3R5bGU9ImZpbGw6IG5vbmU7IHN0cm9rZTogI2ZmZmZmZjsgc3Ryb2tlLXdpZHRoOiAxOyBzdHJva2UtbGluZWpvaW46IG1pdGVyIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDExLDE0IEwgMzQsMTQiCiAgICAgICAgc3R5bGU9ImZpbGw6IG5vbmU7IHN0cm9rZTogI2ZmZmZmZjsgc3Ryb2tlLXdpZHRoOiAxOyBzdHJva2UtbGluZWpvaW46IG1pdGVyIiAvPgogIDwvZz4KPC9zdmc+Cg==',
  'bB': 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0NSA0NSIgd2lkdGg9IjQ1IiBoZWlnaHQ9IjQ1Ij4KICA8ZyBzdHlsZT0ib3BhY2l0eTogMTsgZmlsbDogbm9uZTsgZmlsbC1ydWxlOiBldmVub2RkOyBmaWxsLW9wYWNpdHk6IDE7IHN0cm9rZTogIzAwMDAwMDsgc3Ryb2tlLXdpZHRoOiAxLjU7IHN0cm9rZS1saW5lY2FwOiByb3VuZDsgc3Ryb2tlLWxpbmVqb2luOiByb3VuZDsgc3Ryb2tlLW1pdGVybGltaXQ6IDQ7IHN0cm9rZS1kYXNoYXJyYXk6IG5vbmU7IHN0cm9rZS1vcGFjaXR5OiAxIj4KICAgIDxnIHN0eWxlPSJmaWxsOiAjMDAwMDAwOyBzdHJva2U6ICMwMDAwMDA7IHN0cm9rZS1saW5lY2FwOiBidXR0Ij4gCiAgICAgIDxwYXRoIGQ9Ik0gOSwzNiBDIDEyLjM5LDM1LjAzIDE5LjExLDM2LjQzIDIyLjUsMzQgQyAyNS44OSwzNi40MyAzMi42MSwzNS4wMyAzNiwzNiBDIDM2LDM2IDM3LjY1LDM2LjU0IDM5LDM4IEMgMzguMzIsMzguOTcgMzcuMzUsMzguOTkgMzYsMzguNSBDIDMyLjYxLDM3LjUzIDI1Ljg5LDM4Ljk2IDIyLjUsMzcuNSBDIDE5LjExLDM4Ljk2IDEyLjM5LDM3LjUzIDksMzguNSBDIDcuNjQ2LDM4Ljk5IDYuNjc3LDM4Ljk3IDYsMzggQyA3LjM1NCwzNi4wNiA5LDM2IDksMzYgeiIvPgogICAgICA8cGF0aCBkPSJNIDE1LDMyIEMgMTcuNSwzNC41IDI3LjUsMzQuNSAzMCwzMiBDIDMwLjUsMzAuNSAzMCwzMCAzMCwzMCBDIDMwLDI3LjUgMjcuNSwyNiAyNy41LDI2IEMgMzMsMjQuNSAzMy41LDE0LjUgMjIuNSwxMC41IEMgMTEuNSwxNC41IDEyLDI0LjUgMTcuNSwyNiBDIDE3LjUsMjYgMTUsMjcuNSAxNSwzMCBDIDE1LDMwIDE0LjUsMzAuNSAxNSwzMiB6Ii8+CiAgICAgIDxwYXRoIGQ9Ik0gMjUgOCBBIDIuNSAyLjUgMCAxIDEgIDIwLDggQSAyLjUgMi41IDAgMSAxICAyNSA4IHoiLz4KICAgIDwvZz4KICAgIDxwYXRoIGQ9Ik0gMTcuNSwyNiBMIDI3LjUsMjYgTSAxNSwzMCBMIDMwLDMwIE0gMjUgMTYgQSAyLjUgMi41IDAgMSAxICAyMCwxNiBBIDIuNSAyLjUgMCAxIDEgIDI1IDE2IHoiIHN0eWxlPSJmaWxsOiBub25lOyBzdHJva2U6ICNmZmZmZmY7IHN0cm9rZS1saW5lam9pbjogbWl0ZXIiLz4KICA8L2c+Cjwvc3ZnPgo=',
  'bN': 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0NSA0NSIgd2lkdGg9IjQ1IiBoZWlnaHQ9IjQ1Ij4KICA8ZyBzdHlsZT0ib3BhY2l0eTogMTsgZmlsbDogbm9uZTsgZmlsbC1vcGFjaXR5OiAxOyBmaWxsLXJ1bGU6IGV2ZW5vZGQ7IHN0cm9rZTogIzAwMDAwMDsgc3Ryb2tlLXdpZHRoOiAxLjU7IHN0cm9rZS1saW5lY2FwOiByb3VuZDsgc3Ryb2tlLWxpbmVqb2luOiByb3VuZDsgc3Ryb2tlLW1pdGVybGltaXQ6IDQ7IHN0cm9rZS1kYXNoYXJyYXk6IG5vbmU7IHN0cm9rZS1vcGFjaXR5OiAxIj4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAyMiwxMCBDIDMyLjUsMTEgMzguNSwxOCAzOCwzOSBMIDE1LDM5IEMgMTUsMzAgMjUsMzIuNSAyMywxOCIKICAgICAgICBzdHlsZT0iZmlsbDogIzAwMDAwMDsgc3Ryb2tlOiAjMDAwMDAwIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDI0LDE4IEMgMjQuMzgsMjAuOTEgMTguNDUsMjUuMzcgMTYsMjcgQyAxMywyOSAxMy4xOCwzMS4zNCAxMSwzMSBDIDkuOTU4LDMwLjA2IDEyLjQxLDI3Ljk2IDExLDI4IEMgMTAsMjggMTEuMTksMjkuMjMgMTAsMzAgQyA5LDMwIDUuOTk3LDMxIDYsMjYgQyA2LDI0IDEyLDE0IDEyLDE0IEMgMTIsMTQgMTMuODksMTIuMSAxNCwxMC41IEMgMTMuMjcsOS41MDYgMTMuNSw4LjUgMTMuNSw3LjUgQyAxNC41LDYuNSAxNi41LDEwIDE2LjUsMTAgTCAxOC41LDEwIEMgMTguNSwxMCAxOS4yOCw4LjAwOCAyMSw3IEMgMjIsNyAyMiwxMCAyMiwxMCIKICAgICAgICBzdHlsZT0iZmlsbDogIzAwMDAwMDsgc3Ryb2tlOiAjMDAwMDAwIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDkuNSAyNS41IEEgMC41IDAuNSAwIDEgMSA4LjUsMjUuNSBBIDAuNSAwLjUgMCAxIDEgOS41IDI1LjUgeiIKICAgICAgICBzdHlsZT0iZmlsbDogI2ZmZmZmZjsgc3Ryb2tlOiAjZmZmZmZmIiAvPgogICAgPHBhdGgKICAgICAgICBkPSJNIDE1IDE1LjUgQSAwLjUgMS41IDAgMSAxICAxNCwxNS41IEEgMC41IDEuNSAwIDEgMSAgMTUgMTUuNSB6IgogICAgICAgIHRyYW5zZm9ybT0ibWF0cml4KDAuODY2LDAuNSwtMC41LDAuODY2LDkuNjkzLC01LjE3MykiCiAgICAgICAgc3R5bGU9ImZpbGw6ICNmZmZmZmY7IHN0cm9rZTogI2ZmZmZmZiIgLz4KICAgIDxwYXRoCiAgICAgICAgZD0iTSAyNC41NSwxMC40IEwgMjQuMSwxMS44NSBMIDI0LjYsMTIgQyAyNy43NSwxMyAzMC4yNSwxNC40OSAzMi41LDE4Ljc1IEMgMzQuNzUsMjMuMDEgMzUuNzUsMjkuMDYgMzUuMjUsMzkgTCAzNS4yLDM5LjUgTCAzNy40NSwzOS41IEwgMzcuNSwzOSBDIDM4LDI4Ljk0IDM2LjYyLDIyLjE1IDM0LjI1LDE3LjY2IEMgMzEuODgsMTMuMTcgMjguNDYsMTEuMDIgMjUuMDYsMTAuNSBMIDI0LjU1LDEwLjQgeiAiCiAgICAgICAgc3R5bGU9ImZpbGw6ICNmZmZmZmY7IHN0cm9rZTogbm9uZSIgLz4KICA8L2c+Cjwvc3ZnPgo=',
  'bP': 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0NSA0NSIgd2lkdGg9IjQ1IiBoZWlnaHQ9IjQ1Ij4KICA8Zz4KICAgIDxwYXRoIGQ9Ik0gMjIsOSBDIDE5Ljc5LDkgMTgsMTAuNzkgMTgsMTMgQyAxOCwxMy44OSAxOC4yOSwxNC43MSAxOC43OCwxNS4zOCBDIDE2LjgzLDE2LjUgMTUuNSwxOC41OSAxNS41LDIxIEMgMTUuNSwyMy4wMyAxNi40NCwyNC44NCAxNy45MSwyNi4wMyBDIDE0LjkxLDI3LjA5IDEwLjUsMzEuNTggMTAuNSwzOS41IEwgMzMuNSwzOS41IEMgMzMuNSwzMS41OCAyOS4wOSwyNy4wOSAyNi4wOSwyNi4wMyBDIDI3LjU2LDI0Ljg0IDI4LjUsMjMuMDMgMjguNSwyMSBDIDI4LjUsMTguNTkgMjcuMTcsMTYuNSAyNS4yMiwxNS4zOCBDIDI1LjcxLDE0LjcxIDI2LDEzLjg5IDI2LDEzIEMgMjYsMTAuNzkgMjQuMjEsOSAyMiw5IHogIiBzdHlsZT0ib3BhY2l0eTogMTsgZmlsbDogIzAwMDAwMDsgZmlsbC1vcGFjaXR5OiAxOyBmaWxsLXJ1bGU6IG5vbnplcm87IHN0cm9rZTogIzAwMDAwMDsgc3Ryb2tlLXdpZHRoOiAxLjU7IHN0cm9rZS1saW5lY2FwOiByb3VuZDsgc3Ryb2tlLWxpbmVqb2luOiBtaXRlcjsgc3Ryb2tlLW1pdGVybGltaXQ6IDQ7IHN0cm9rZS1kYXNoYXJyYXk6IG5vbmU7IHN0cm9rZS1vcGFjaXR5OiAxIi8+CiAgPC9nPgo8L3N2Zz4K',
};






// RhosGFX Vector Chess Pieces — CC0 Public Domain
// https://creativecommons.org/publicdomain/zero/1.0/
// Credits appreciated: RhosGFX (@RhosGFX on Twitter)
// Four piece styles: Solid, Outline, Wood, Flat
// Three board styles: Blue, Brown, Green

const PIECES_RHOSGFX_SOLID = {
  'wK': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNjZWY7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CiAgICA8L3N0eWxlPgogIDwvZGVmcz4KICA8ZyBpZD0iUm91Z2giPgogICAgPGc+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMyIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxnPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTMzLjkzLDguNWg0LjEzYzEuMSwwLDIsLjksMiwyVjI3LjgyaC04LjEzVjEwLjVjMC0xLjEsLjktMiwyLTJaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNMzYsMjcuMTZjLTcuMjgsMC0xMy44LDEuMzItMTguMjYsMy40Mi0xLjI3LC42LTEuOTMsMi4wMi0xLjU4LDMuMzhsNS4zLDIwLjY4aDI5LjA3bDUuMy0yMC42OGMuMzUtMS4zNi0uMzEtMi43OC0xLjU4LTMuMzgtNC40NS0yLjEtMTAuOTgtMy40Mi0xOC4yNi0zLjQyWiIvPgogICAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMzEuOTMiIHk9IjkuMjYiIHdpZHRoPSI4LjEzIiBoZWlnaHQ9IjE5LjMyIiByeD0iMiIgcnk9IjIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDU0LjkzIC0xNy4wNykgcm90YXRlKDkwKSIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTM2LDQ5LjM1Yy02LjE2LDAtMTEuOTQtMS41My0xNi45Ny00LjIxbDIuNDQsOS41MWgyOS4wN2wyLjQ0LTkuNTFjLTUuMDMsMi42OC0xMC44MSw0LjIxLTE2Ljk3LDQuMjFaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNTMuOCw1Ny43OGwtMy4yNy0zLjE0SDIxLjQ3bC0zLjI3LDMuMTRjLS4wNSwuMDUtLjA5LC4xMS0uMTMsLjE2SDUzLjk0Yy0uMDUtLjA1LS4wOC0uMTEtLjEzLS4xNloiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik0xNy40Nyw2Mi4zM2MwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTMuMzVjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjU3LS4yMi0xLjExLS41OS0xLjU0SDE4LjA2Yy0uMzcsLjQzLS41OSwuOTctLjU5LDEuNTR2Mi44NVoiLz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'wQ': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNjZWY7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CiAgICA8L3N0eWxlPgogIDwvZGVmcz4KICA8ZyBpZD0iUm91Z2giPgogICAgPGc+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMyIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxnPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTQ4Ljc5LDI3LjcxYzAsNy4wNi01LjczLDEyLjc5LTEyLjc5LDEyLjc5cy0xMi43OS01LjczLTEyLjc5LTEyLjc5LDUuNzMtOS44NSwxMi43OS05Ljg1LDEyLjc5LDIuNzksMTIuNzksOS44NVoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01OC44NSwyNy42N2MtMi45Mi0yLjg3LTEwLjgyLTcuNjctMjIuODUsNy4wMi0xMi4wMy0xNC42OS0xOS45Mi05Ljg5LTIyLjg1LTcuMDItLjgyLC44LTEuMDcsMi4wMi0uNjYsMy4xbDguOTcsMjMuODhoMjkuMDdsOC45Ny0yMy44OGMuNC0xLjA3LC4xNi0yLjI5LS42Ni0zLjFaIi8+CiAgICAgICAgPGNpcmNsZSBjbGFzcz0iY2xzLTEiIGN4PSIzNiIgY3k9IjE0LjM5IiByPSI1Ljg5Ii8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMzYsNDkuMzVjLTYuNzUsMC0xMy4wNi0xLjg0LTE4LjQxLTUuMDJsMy44OCwxMC4zMWgyOS4wN2wzLjg4LTEwLjMxYy01LjM1LDMuMTgtMTEuNjYsNS4wMi0xOC40MSw1LjAyWiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTUzLjgsNTcuNzhsLTMuMjctMy4xNEgyMS40N2wtMy4yNywzLjE0Yy0uMDUsLjA1LS4wOSwuMTEtLjEzLC4xNkg1My45NGMtLjA1LS4wNS0uMDgtLjExLS4xMy0uMTZaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMTcuNDgsNjIuMzNjMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3SDUzLjM1Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi44NWMwLS41Ny0uMjItMS4xMS0uNTktMS41NEgxOC4wNmMtLjM3LC40My0uNTksLjk3LS41OSwxLjU0djIuODVaIi8+CiAgICAgIDwvZz4KICAgIDwvZz4KICA8L2c+Cjwvc3ZnPg==',
  'wR': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNjZWY7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CiAgICA8L3N0eWxlPgogIDwvZGVmcz4KICA8ZyBpZD0iUm91Z2giPgogICAgPGc+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMyIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxnPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTUzLjgsNTcuNjJsLTMuMjctMy4xNEgyMS40NmwtMy4yNywzLjE0Yy0uMTEsLjExLS4yMSwuMjItLjI5LC4zNEg1NC4wOWMtLjA5LS4xMi0uMTgtLjI0LS4yOS0uMzRaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMTcuNDcsNjIuMTdjMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3SDUzLjM1Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi44NWMwLS40OS0uMTUtLjk2LS40My0xLjM1SDE3LjljLS4yOCwuMzktLjQzLC44Ni0uNDMsMS4zNXYyLjg1WiIvPgogICAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMjEuNDYiIHk9IjMzLjc0IiB3aWR0aD0iMjkuMDciIGhlaWdodD0iMjAuNzQiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik0yMS40NiwzMy43NGwtMy40OC00LjM2Yy0uMzMtLjQyLS41MS0uOTMtLjUxLTEuNDZ2LTcuMTRINTQuNTN2Ny4xNGMwLC41My0uMTgsMS4wNS0uNTEsMS40NmwtMy40OCw0LjM2SDIxLjQ2WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTE5LjQ3LDE1LjU2aDQuNjVjMS4xLDAsMiwuOSwyLDJ2My4yMmgtOC42NXYtMy4yMmMwLTEuMSwuOS0yLDItMloiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik00Ny44OCwxNS41Nmg0LjY1YzEuMSwwLDIsLjksMiwydjMuMjJoLTguNjV2LTMuMjJjMC0xLjEsLjktMiwyLTJaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNMzMuNjcsMTUuNTZoNC42NWMxLjEsMCwyLC45LDIsMnYzLjIyaC04LjY1di0zLjIyYzAtMS4xLC45LTIsMi0yWiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTU0LjUzLDI3LjkySDE3LjQ3YzAsLjUzLC4xOCwxLjA1LC41MSwxLjQ2bDMuNDgsNC4zNmgyOS4wN2wzLjQ4LTQuMzZjLjMzLS40MiwuNTEtLjkzLC41MS0xLjQ2WiIvPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'wB': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNjZWY7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTQgewogICAgICAgIGZpbGw6ICM5NmRiZmY7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0zIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNMTkuNjgsNDEuNGMwLDkuMDEsNy4zMSwxNi4zMiwxNi4zMiwxNi4zMnMxNi4zMi03LjMxLDE2LjMyLTE2LjMyUzM2LDE0LjM5LDM2LDE0LjM5YzAsMC0xNi4zMiwxOC0xNi4zMiwyNy4wMVoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik01MS44MSwzOC4yN2MtMS40Nyw2Ljk0LTcuOTksMTIuMTctMTUuODEsMTIuMTdzLTE0LjM0LTUuMjMtMTUuODEtMTIuMTdjLS4zMywxLjEyLS41MiwyLjE4LS41MiwzLjEzLDAsOS4wMSw3LjMxLDE2LjMyLDE2LjMyLDE2LjMyczE2LjMyLTcuMzEsMTYuMzItMTYuMzJjMC0uOTUtLjE5LTIuMDEtLjUyLTMuMTNaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNTMuOCw1Ny43OGwtMS45MS0xLjgzYy0uODctLjg0LTIuMDQtMS4zMS0zLjI1LTEuMzFIMjMuMzVjLTEuMjEsMC0yLjM4LC40Ny0zLjI1LDEuMzFsLTEuOTEsMS44M2MtLjExLC4xMS0uMjEsLjIyLS4yOSwuMzRINTQuMWMtLjA5LS4xMi0uMTgtLjI0LS4yOS0uMzRaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMTcuNDcsNjIuMzNjMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3SDUzLjM1Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi44NWMwLS40OS0uMTUtLjk2LS40My0xLjM1SDE3LjljLS4yOCwuMzktLjQzLC44Ni0uNDMsMS4zNXYyLjg1WiIvPgogICAgICAgIDxjaXJjbGUgY2xhc3M9ImNscy0xIiBjeD0iMzYiIGN5PSIxNC4zOSIgcj0iNS44OSIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtNCIgZD0iTTM2LDM0Ljk0YzMuODgsMCw3LjQ4LDEuMzIsMTAuNDksMy42LC45LC42OCwyLjExLS4zNCwxLjYxLTEuMzUtMi45Ny02LjAzLTcuMjktOS44My0xMi4xLTkuODNzLTkuMTMsMy44LTEyLjEsOS44M2MtLjUsMS4wMSwuNzEsMi4wMywxLjYxLDEuMzUsMy4wMS0yLjI3LDYuNjEtMy42LDEwLjQ5LTMuNloiLz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'wN': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNjZWY7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTQgewogICAgICAgIGZpbGw6ICM5NmRiZmY7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0zIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNTUuMjMsNTcuNjJsLTMuMjctMy4xNEgyMi44OWwtMy4yNywzLjE0Yy0uMDUsLjA1LS4wOSwuMTEtLjEzLC4xNkg1NS4zN2MtLjA1LS4wNS0uMDgtLjExLS4xMy0uMTZaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMTguOSw2Mi4xN2MwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTQuNzhjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjU3LS4yMi0xLjExLS41OS0xLjU0SDE5LjQ5Yy0uMzcsLjQzLS41OSwuOTctLjU5LDEuNTR2Mi44NVoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik00Ni43NCwxNy4zOWMtNS40Ny00LjYyLTEzLjktMy44NC0xOS4yLS40MmgwYy0yLjk3LDEuOTMtMy41OSw1LjA5LTMuNTksNS4wOWwtMS4zMiw0LjI5Yy0uMzMsMS4wNi0uOSwyLjAyLTEuNjcsMi44MWwtMy44NSwzLjkzYy0xLjY3LDEuNzEtMS4zMiw0LjUyLC43MSw1Ljc3bC43OCwuNDJjMS41NiwuODYsMy40NiwuODMsNS0uMDYsLjgxLS41NSwxLjgyLS42NywyLjc2LS4zOSw1LjI3LDEuNTYsOS41Mi0yLjY3LDkuNTItMi42Ny0uNDUsNC43Ni0yLjk0LDYuMDUtNC44Myw3LjA0LTguMjksNC4zMi04LjE1LDExLjI5LTguMTUsMTEuMjloMjkuMDdjNi4xLTIxLjE5LDEuMDUtMzEuOC01LjIzLTM3LjA5WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTMyLjYsOS4zMmMtLjU4LS44MS0xLjc2LS44OS0yLjQzLS4xNC0xLjM2LDEuNTEtMi45Myw0LjM1LS45Niw4LjQ1bDguOC0uNzItNS40MS03LjU4WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtNCIgZD0iTTMzLjc0LDIzLjk4Yy0uMDQtLjUzLS40Ny0uOTYtMS0xLTEuMDQtLjA5LTIuMTUsLjI5LTIuOTksMS4xMy0uODQsLjg0LTEuMjIsMS45NC0xLjEzLDIuOTksLjA0LC41MywuNDcsLjk2LDEsMSwxLjA0LC4wOSwyLjE1LS4yOSwyLjk5LTEuMTMsLjg0LS44NCwxLjIyLTEuOTQsMS4xMy0yLjk5WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTM3LjQzLDUwLjgxYy00LjM3LDAtOC40Ni0xLjExLTExLjk3LTMuMDQtMi42MywzLjQ1LTIuNTcsNi43Mi0yLjU3LDYuNzJoMjkuMDdjMS4wNy0zLjcyLDEuNzktNy4xMiwyLjIzLTEwLjIxLTQuMjcsNC4wMy0xMC4yLDYuNTQtMTYuNzcsNi41NFoiLz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'wP': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNjZWY7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CiAgICA8L3N0eWxlPgogIDwvZGVmcz4KICA8ZyBpZD0iUm91Z2giPgogICAgPGc+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMyIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxnPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTQ5LjY5LDU3LjMzbC05LjEzLTE0LjQyaC05LjExbC05LjEzLDE0LjQyYy0uMTIsLjItLjIzLC40LS4zMiwuNjFoMjguMDFjLS4wOS0uMjEtLjE5LS40Mi0uMzItLjYxWiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTIxLjU4LDU5Ljg0djIuNDljMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3aDI2LjQ4Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi40OWMwLS4xMi0uMDItLjI0LS4wMy0uMzYtLjA0LS41My0uMTctMS4wNS0uMzgtMS41NEgyMS45OWMtLjIxLC40OS0uMzQsMS4wMS0uMzgsMS41NCwwLC4xMi0uMDMsLjI0LS4wMywuMzZaIi8+CiAgICAgICAgPGNpcmNsZSBjbGFzcz0iY2xzLTEiIGN4PSIzNiIgY3k9IjMyLjM0IiByPSIxMC40NCIvPgogICAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMjYuOTUiIHk9IjQwLjUiIHdpZHRoPSIxOC4xMSIgaGVpZ2h0PSI2LjA1IiByeD0iMiIgcnk9IjIiLz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'bK': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjNWQ3YzhjOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICM0NzY0NzU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzMyNDY1MjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMzMuOTMsOC41aDQuMTNjMS4xLDAsMiwuOSwyLDJWMjcuODJoLTguMTNWMTAuNWMwLTEuMSwuOS0yLDItMloiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik0zNiwyNy4xNmMtNy4yOCwwLTEzLjgsMS4zMi0xOC4yNiwzLjQyLTEuMjcsLjYtMS45MywyLjAyLTEuNTgsMy4zOGw1LjMsMjAuNjhoMjkuMDdsNS4zLTIwLjY4Yy4zNS0xLjM2LS4zMS0yLjc4LTEuNTgtMy4zOC00LjQ1LTIuMS0xMC45OC0zLjQyLTE4LjI2LTMuNDJaIi8+CiAgICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIzMS45MyIgeT0iOS4yNiIgd2lkdGg9IjguMTMiIGhlaWdodD0iMTkuMzIiIHJ4PSIyIiByeT0iMiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTQuOTMgLTE3LjA3KSByb3RhdGUoOTApIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMzYsNDkuMzVjLTYuMTYsMC0xMS45NC0xLjUzLTE2Ljk3LTQuMjFsMi40NCw5LjUxaDI5LjA3bDIuNDQtOS41MWMtNS4wMywyLjY4LTEwLjgxLDQuMjEtMTYuOTcsNC4yMVoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01My44LDU3Ljc4bC0zLjI3LTMuMTRIMjEuNDdsLTMuMjcsMy4xNGMtLjA1LC4wNS0uMDksLjExLS4xMywuMTZINTMuOTRjLS4wNS0uMDUtLjA4LS4xMS0uMTMtLjE2WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMyIgZD0iTTE3LjQ3LDYyLjMzYzAsLjY1LC41MywxLjE3LDEuMTcsMS4xN0g1My4zNWMuNjUsMCwxLjE3LS41MywxLjE3LTEuMTd2LTIuODVjMC0uNTctLjIyLTEuMTEtLjU5LTEuNTRIMTguMDZjLS4zNywuNDMtLjU5LC45Ny0uNTksMS41NHYyLjg1WiIvPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'bQ': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjNWQ3YzhjOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICM0NzY0NzU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzMyNDY1MjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNDguNzksMjcuNzFjMCw3LjA2LTUuNzMsMTIuNzktMTIuNzksMTIuNzlzLTEyLjc5LTUuNzMtMTIuNzktMTIuNzksNS43My05Ljg1LDEyLjc5LTkuODUsMTIuNzksMi43OSwxMi43OSw5Ljg1WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTU4Ljg1LDI3LjY3Yy0yLjkyLTIuODctMTAuODItNy42Ny0yMi44NSw3LjAyLTEyLjAzLTE0LjY5LTE5LjkyLTkuODktMjIuODUtNy4wMi0uODIsLjgtMS4wNywyLjAyLS42NiwzLjFsOC45NywyMy44OGgyOS4wN2w4Ljk3LTIzLjg4Yy40LTEuMDcsLjE2LTIuMjktLjY2LTMuMVoiLz4KICAgICAgICA8Y2lyY2xlIGNsYXNzPSJjbHMtMSIgY3g9IjM2IiBjeT0iMTQuMzkiIHI9IjUuODkiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik0zNiw0OS4zNWMtNi43NSwwLTEzLjA2LTEuODQtMTguNDEtNS4wMmwzLjg4LDEwLjMxaDI5LjA3bDMuODgtMTAuMzFjLTUuMzUsMy4xOC0xMS42Niw1LjAyLTE4LjQxLDUuMDJaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNTMuOCw1Ny43OGwtMy4yNy0zLjE0SDIxLjQ3bC0zLjI3LDMuMTRjLS4wNSwuMDUtLjA5LC4xMS0uMTMsLjE2SDUzLjk0Yy0uMDUtLjA1LS4wOC0uMTEtLjEzLS4xNloiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTMiIGQ9Ik0xNy40OCw2Mi4zM2MwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTMuMzVjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjU3LS4yMi0xLjExLS41OS0xLjU0SDE4LjA2Yy0uMzcsLjQzLS41OSwuOTctLjU5LDEuNTR2Mi44NVoiLz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'bR': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjNWQ3YzhjOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICM0NzY0NzU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzMyNDY1MjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNTMuOCw1Ny42MmwtMy4yNy0zLjE0SDIxLjQ2bC0zLjI3LDMuMTRjLS4xMSwuMTEtLjIxLC4yMi0uMjksLjM0SDU0LjA5Yy0uMDktLjEyLS4xOC0uMjQtLjI5LS4zNFoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTMiIGQ9Ik0xNy40Nyw2Mi4xN2MwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTMuMzVjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjQ5LS4xNS0uOTYtLjQzLTEuMzVIMTcuOWMtLjI4LC4zOS0uNDMsLjg2LS40MywxLjM1djIuODVaIi8+CiAgICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIyMS40NiIgeT0iMzMuNzQiIHdpZHRoPSIyOS4wNyIgaGVpZ2h0PSIyMC43NCIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTIxLjQ2LDMzLjc0bC0zLjQ4LTQuMzZjLS4zMy0uNDItLjUxLS45My0uNTEtMS40NnYtNy4xNEg1NC41M3Y3LjE0YzAsLjUzLS4xOCwxLjA1LS41MSwxLjQ2bC0zLjQ4LDQuMzZIMjEuNDZaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNMTkuNDcsMTUuNTZoNC42NWMxLjEsMCwyLC45LDIsMnYzLjIyaC04LjY1di0zLjIyYzAtMS4xLC45LTIsMi0yWiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTQ3Ljg4LDE1LjU2aDQuNjVjMS4xLDAsMiwuOSwyLDJ2My4yMmgtOC42NXYtMy4yMmMwLTEuMSwuOS0yLDItMloiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik0zMy42NywxNS41Nmg0LjY1YzEuMSwwLDIsLjksMiwydjMuMjJoLTguNjV2LTMuMjJjMC0xLjEsLjktMiwyLTJaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNTQuNTMsMjcuOTJIMTcuNDdjMCwuNTMsLjE4LDEuMDUsLjUxLDEuNDZsMy40OCw0LjM2aDI5LjA3bDMuNDgtNC4zNmMuMzMtLjQyLC41MS0uOTMsLjUxLTEuNDZaIi8+CiAgICAgIDwvZz4KICAgIDwvZz4KICA8L2c+Cjwvc3ZnPg==',
  'bB': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjNWQ3YzhjOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICM0NzY0NzU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzMyNDY1MjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNMTkuNjgsNDEuNGMwLDkuMDEsNy4zMSwxNi4zMiwxNi4zMiwxNi4zMnMxNi4zMi03LjMxLDE2LjMyLTE2LjMyUzM2LDE0LjM5LDM2LDE0LjM5YzAsMC0xNi4zMiwxOC0xNi4zMiwyNy4wMVoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik01MS44MSwzOC4yN2MtMS40Nyw2Ljk0LTcuOTksMTIuMTctMTUuODEsMTIuMTdzLTE0LjM0LTUuMjMtMTUuODEtMTIuMTdjLS4zMywxLjEyLS41MiwyLjE4LS41MiwzLjEzLDAsOS4wMSw3LjMxLDE2LjMyLDE2LjMyLDE2LjMyczE2LjMyLTcuMzEsMTYuMzItMTYuMzJjMC0uOTUtLjE5LTIuMDEtLjUyLTMuMTNaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNTMuOCw1Ny43OGwtMS45MS0xLjgzYy0uODctLjg0LTIuMDQtMS4zMS0zLjI1LTEuMzFIMjMuMzVjLTEuMjEsMC0yLjM4LC40Ny0zLjI1LDEuMzFsLTEuOTEsMS44M2MtLjExLC4xMS0uMjEsLjIyLS4yOSwuMzRINTQuMWMtLjA5LS4xMi0uMTgtLjI0LS4yOS0uMzRaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNMTcuNDcsNjIuMzNjMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3SDUzLjM1Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi44NWMwLS40OS0uMTUtLjk2LS40My0xLjM1SDE3LjljLS4yOCwuMzktLjQzLC44Ni0uNDMsMS4zNXYyLjg1WiIvPgogICAgICAgIDxjaXJjbGUgY2xhc3M9ImNscy0xIiBjeD0iMzYiIGN5PSIxNC4zOSIgcj0iNS44OSIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMyIgZD0iTTM2LDM0Ljk0YzMuODgsMCw3LjQ4LDEuMzIsMTAuNDksMy42LC45LC42OCwyLjExLS4zNCwxLjYxLTEuMzUtMi45Ny02LjAzLTcuMjktOS44My0xMi4xLTkuODNzLTkuMTMsMy44LTEyLjEsOS44M2MtLjUsMS4wMSwuNzEsMi4wMywxLjYxLDEuMzUsMy4wMS0yLjI3LDYuNjEtMy42LDEwLjQ5LTMuNloiLz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'bN': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjNWQ3YzhjOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICM0NzY0NzU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzMyNDY1MjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNTUuMjMsNTcuNjJsLTMuMjctMy4xNEgyMi44OWwtMy4yNywzLjE0Yy0uMDUsLjA1LS4wOSwuMTEtLjEzLC4xNkg1NS4zN2MtLjA1LS4wNS0uMDgtLjExLS4xMy0uMTZaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNMTguOSw2Mi4xN2MwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTQuNzhjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjU3LS4yMi0xLjExLS41OS0xLjU0SDE5LjQ5Yy0uMzcsLjQzLS41OSwuOTctLjU5LDEuNTR2Mi44NVoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik00Ni43NCwxNy4zOWMtNS40Ny00LjYyLTEzLjktMy44NC0xOS4yLS40MmgwYy0yLjk3LDEuOTMtMy41OSw1LjA5LTMuNTksNS4wOWwtMS4zMiw0LjI5Yy0uMzMsMS4wNi0uOSwyLjAyLTEuNjcsMi44MWwtMy44NSwzLjkzYy0xLjY3LDEuNzEtMS4zMiw0LjUyLC43MSw1Ljc3bC43OCwuNDJjMS41NiwuODYsMy40NiwuODMsNS0uMDYsLjgxLS41NSwxLjgyLS42NywyLjc2LS4zOSw1LjI3LDEuNTYsOS41Mi0yLjY3LDkuNTItMi42Ny0uNDUsNC43Ni0yLjk0LDYuMDUtNC44Myw3LjA0LTguMjksNC4zMi04LjE1LDExLjI5LTguMTUsMTEuMjloMjkuMDdjNi4xLTIxLjE5LDEuMDUtMzEuOC01LjIzLTM3LjA5WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTMyLjYsOS4zMmMtLjU4LS44MS0xLjc2LS44OS0yLjQzLS4xNC0xLjM2LDEuNTEtMi45Myw0LjM1LS45Niw4LjQ1bDguOC0uNzItNS40MS03LjU4WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMyIgZD0iTTMzLjc0LDIzLjk4Yy0uMDQtLjUzLS40Ny0uOTYtMS0xLTEuMDQtLjA5LTIuMTUsLjI5LTIuOTksMS4xMy0uODQsLjg0LTEuMjIsMS45NC0xLjEzLDIuOTksLjA0LC41MywuNDcsLjk2LDEsMSwxLjA0LC4wOSwyLjE1LS4yOSwyLjk5LTEuMTMsLjg0LS44NCwxLjIyLTEuOTQsMS4xMy0yLjk5WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTM3LjQzLDUwLjgxYy00LjM3LDAtOC40Ni0xLjExLTExLjk3LTMuMDQtMi42MywzLjQ1LTIuNTcsNi43Mi0yLjU3LDYuNzJoMjkuMDdjMS4wNy0zLjcyLDEuNzktNy4xMiwyLjIzLTEwLjIxLTQuMjcsNC4wMy0xMC4yLDYuNTQtMTYuNzcsNi41NFoiLz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'bP': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjNWQ3YzhjOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICM0NzY0NzU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzMyNDY1MjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNDkuNjksNTcuMzNsLTkuMTMtMTQuNDJoLTkuMTFsLTkuMTMsMTQuNDJjLS4xMiwuMi0uMjMsLjQtLjMyLC42MWgyOC4wMWMtLjA5LS4yMS0uMTktLjQyLS4zMi0uNjFaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNMjEuNTgsNTkuODR2Mi40OWMwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdoMjYuNDhjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjQ5YzAtLjEyLS4wMi0uMjQtLjAzLS4zNi0uMDQtLjUzLS4xNy0xLjA1LS4zOC0xLjU0SDIxLjk5Yy0uMjEsLjQ5LS4zNCwxLjAxLS4zOCwxLjU0LDAsLjEyLS4wMywuMjQtLjAzLC4zNloiLz4KICAgICAgICA8Y2lyY2xlIGNsYXNzPSJjbHMtMSIgY3g9IjM2IiBjeT0iMzIuMzQiIHI9IjEwLjQ0Ii8+CiAgICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIyNi45NSIgeT0iNDAuNSIgd2lkdGg9IjE4LjExIiBoZWlnaHQ9IjYuMDUiIHJ4PSIyIiByeT0iMiIvPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
};

const PIECES_RHOSGFX_OUTLINE = {
  'wK': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNjZWY7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgb3BhY2l0eTogMDsKICAgICAgfQoKICAgICAgLmNscy0zLCAuY2xzLTQgewogICAgICAgIGZpbGw6ICMxYTFhMWE7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0zIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy00IiBkPSJNNTUuOTYsMjYuOTZjLTIuMTctMS4wMi00LjY3LTEuODUtNy40My0yLjQ3LC43MS0uOTksMS4xMy0yLjIsMS4xMy0zLjV2LTQuMTNjMC0zLjE3LTIuNDgtNS43OC01LjYtNS45OXYtLjM3YzAtMy4zMS0yLjY5LTYtNi02aC00LjEzYy0zLjMxLDAtNiwyLjY5LTYsNnYuMzdjLTMuMTIsLjIxLTUuNiwyLjgxLTUuNiw1Ljk5djQuMTNjMCwxLjMxLC40MiwyLjUyLDEuMTMsMy41LTIuNzYsLjYyLTUuMjYsMS40NS03LjQzLDIuNDctMywxLjQxLTQuNTgsNC43OC0zLjc2LDhsNC43MiwxOC40Mi0xLjU4LDEuNTJjLS4xNiwuMTUtLjMsLjMxLS40NCwuNDgtLjk4LDEuMTUtMS41MSwyLjYtMS41MSw0LjF2Mi44NWMwLDIuODUsMi4zMiw1LjE3LDUuMTcsNS4xN0g1My4zNWMyLjg1LDAsNS4xNy0yLjMyLDUuMTctNS4xN3YtMi44NWMwLTEuNDktLjU0LTIuOTQtMS41MS00LjEtLjE0LS4xOC0uMjktLjM1LS40NC0uNDhsLTEuNTgtMS41Miw0LjcyLTE4LjQyYy44My0zLjIyLS43NS02LjU4LTMuNzUtNy45OVoiLz4KICAgICAgICA8Zz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTMzLjkzLDguNWg0LjEzYzEuMSwwLDIsLjksMiwyVjI3LjgyaC04LjEzVjEwLjVjMC0xLjEsLjktMiwyLTJaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik0zNiwyNy4xNmMtNy4yOCwwLTEzLjgsMS4zMi0xOC4yNiwzLjQyLTEuMjcsLjYtMS45MywyLjAyLTEuNTgsMy4zOGw1LjMsMjAuNjhoMjkuMDdsNS4zLTIwLjY4Yy4zNS0xLjM2LS4zMS0yLjc4LTEuNTgtMy4zOC00LjQ1LTIuMS0xMC45OC0zLjQyLTE4LjI2LTMuNDJaIi8+CiAgICAgICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjMxLjkzIiB5PSI5LjI2IiB3aWR0aD0iOC4xMyIgaGVpZ2h0PSIxOS4zMiIgcng9IjIiIHJ5PSIyIiB0cmFuc2Zvcm09InRyYW5zbGF0ZSg1NC45MyAtMTcuMDcpIHJvdGF0ZSg5MCkiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTM2LDQ5LjM1Yy02LjE2LDAtMTEuOTQtMS41My0xNi45Ny00LjIxbDIuNDQsOS41MWgyOS4wN2wyLjQ0LTkuNTFjLTUuMDMsMi42OC0xMC44MSw0LjIxLTE2Ljk3LDQuMjFaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01My44LDU3Ljc4bC0zLjI3LTMuMTRIMjEuNDdsLTMuMjcsMy4xNGMtLjA1LC4wNS0uMDksLjExLS4xMywuMTZINTMuOTRjLS4wNS0uMDUtLjA4LS4xMS0uMTMtLjE2WiIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMTcuNDcsNjIuMzNjMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3SDUzLjM1Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi44NWMwLS41Ny0uMjItMS4xMS0uNTktMS41NEgxOC4wNmMtLjM3LC40My0uNTksLjk3LS41OSwxLjU0djIuODVaIi8+CiAgICAgICAgPC9nPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'wQ': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNjZWY7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgb3BhY2l0eTogMDsKICAgICAgfQoKICAgICAgLmNscy0zLCAuY2xzLTQgewogICAgICAgIGZpbGw6ICMxYTFhMWE7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0zIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy00IiBkPSJNNTEuNTgsMjAuNTdjLS4yMywwLS40NiwwLS42OSwuMDItMS4xOS0xLjk1LTIuOTMtMy41Mi01LjEzLTQuNjUsLjA4LS41MSwuMTItMS4wMywuMTItMS41NSwwLTUuNDUtNC40My05Ljg5LTkuODktOS44OXMtOS44OSw0LjQzLTkuODksOS44OWMwLC41MiwuMDQsMS4wNCwuMTIsMS41NS0yLjIsMS4xMy0zLjk0LDIuNy01LjEzLDQuNjUtLjIzLS4wMS0uNDYtLjAyLS42OS0uMDItMy43LDAtNy4yOCwxLjUxLTEwLjA3LDQuMjUtMS45NCwxLjktMi41Nyw0Ljc5LTEuNiw3LjM2bDguMDUsMjEuNDEtMS4zNywxLjMxYy0uMTUsLjE1LS4yOSwuMy0uNDMsLjQ3LS45OCwxLjE2LTEuNTIsMi42MS0xLjUyLDQuMTF2Mi44NWMwLDIuODUsMi4zMiw1LjE3LDUuMTcsNS4xN0g1My4zNWMyLjg1LDAsNS4xNy0yLjMyLDUuMTctNS4xN3YtMi44NWMwLTEuNS0uNTQtMi45Ni0xLjUzLTQuMTEtLjEzLS4xNi0uMjctLjMyLS40My0uNDdsLTEuMzctMS4zMSw4LjA0LTIxLjQxYy45Ni0yLjU3LC4zMy01LjQ2LTEuNi03LjM2LTIuNzktMi43NC02LjM2LTQuMjUtMTAuMDctNC4yNVoiLz4KICAgICAgICA8Zz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTQ4Ljc5LDI3LjcxYzAsNy4wNi01LjczLDEyLjc5LTEyLjc5LDEyLjc5cy0xMi43OS01LjczLTEyLjc5LTEyLjc5LDUuNzMtOS44NSwxMi43OS05Ljg1LDEyLjc5LDIuNzksMTIuNzksOS44NVoiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTU4Ljg1LDI3LjY3Yy0yLjkyLTIuODctMTAuODItNy42Ny0yMi44NSw3LjAyLTEyLjAzLTE0LjY5LTE5LjkyLTkuODktMjIuODUtNy4wMi0uODIsLjgtMS4wNywyLjAyLS42NiwzLjFsOC45NywyMy44OGgyOS4wN2w4Ljk3LTIzLjg4Yy40LTEuMDcsLjE2LTIuMjktLjY2LTMuMVoiLz4KICAgICAgICAgIDxjaXJjbGUgY2xhc3M9ImNscy0xIiBjeD0iMzYiIGN5PSIxNC4zOSIgcj0iNS44OSIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMzYsNDkuMzVjLTYuNzUsMC0xMy4wNi0xLjg0LTE4LjQxLTUuMDJsMy44OCwxMC4zMWgyOS4wN2wzLjg4LTEwLjMxYy01LjM1LDMuMTgtMTEuNjYsNS4wMi0xOC40MSw1LjAyWiIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNTMuOCw1Ny43OGwtMy4yNy0zLjE0SDIxLjQ3bC0zLjI3LDMuMTRjLS4wNSwuMDUtLjA5LC4xMS0uMTMsLjE2SDUzLjk0Yy0uMDUtLjA1LS4wOC0uMTEtLjEzLS4xNloiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTE3LjQ4LDYyLjMzYzAsLjY1LC41MywxLjE3LDEuMTcsMS4xN0g1My4zNWMuNjUsMCwxLjE3LS41MywxLjE3LTEuMTd2LTIuODVjMC0uNTctLjIyLTEuMTEtLjU5LTEuNTRIMTguMDZjLS4zNywuNDMtLjU5LC45Ny0uNTksMS41NHYyLjg1WiIvPgogICAgICAgIDwvZz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'wR': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNjZWY7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgb3BhY2l0eTogMDsKICAgICAgfQoKICAgICAgLmNscy0zLCAuY2xzLTQgewogICAgICAgIGZpbGw6ICMxYTFhMWE7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0zIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy00IiBkPSJNNTIuNTMsMTEuNTZoLTQuNjVjLTEuOTUsMC0zLjY4LC45My00Ljc4LDIuMzctMS4xLTEuNDQtMi44My0yLjM3LTQuNzgtMi4zN2gtNC42NWMtMS45NSwwLTMuNjgsLjkzLTQuNzgsMi4zNy0xLjEtMS40NC0yLjgzLTIuMzctNC43OC0yLjM3aC00LjY1Yy0zLjMxLDAtNiwyLjY5LTYsNnYxMC4zNWMwLDEuNDMsLjQ5LDIuODMsMS4zOCwzLjk2bDIuNjEsMy4yN3YxNy42NGwtMi4wMywxLjk1Yy0uMjksLjI4LS41NiwuNTktLjgsLjk0LS43NiwxLjA4LTEuMTYsMi4zNC0xLjE2LDMuNjV2Mi44NWMwLDIuODUsMi4zMiw1LjE3LDUuMTcsNS4xN0g1My4zNWMyLjg1LDAsNS4xNy0yLjMyLDUuMTctNS4xN3YtMi44NWMwLTEuMzEtLjQtMi41OC0xLjE2LTMuNjUtLjI1LS4zNS0uNTItLjY3LS43OS0uOTNsLTIuMDQtMS45NnYtMTcuNjRsMi42LTMuMjdjLjg5LTEuMTIsMS4zOS0yLjUzLDEuMzktMy45NnYtMTAuMzVjMC0zLjMxLTIuNjktNi02LTZaIi8+CiAgICAgICAgPGc+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01My44LDU3LjYybC0zLjI3LTMuMTRIMjEuNDZsLTMuMjcsMy4xNGMtLjExLC4xMS0uMjEsLjIyLS4yOSwuMzRINTQuMDljLS4wOS0uMTItLjE4LS4yNC0uMjktLjM0WiIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMTcuNDcsNjIuMTdjMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3SDUzLjM1Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi44NWMwLS40OS0uMTUtLjk2LS40My0xLjM1SDE3LjljLS4yOCwuMzktLjQzLC44Ni0uNDMsMS4zNXYyLjg1WiIvPgogICAgICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIyMS40NiIgeT0iMzMuNzQiIHdpZHRoPSIyOS4wNyIgaGVpZ2h0PSIyMC43NCIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNMjEuNDYsMzMuNzRsLTMuNDgtNC4zNmMtLjMzLS40Mi0uNTEtLjkzLS41MS0xLjQ2di03LjE0SDU0LjUzdjcuMTRjMCwuNTMtLjE4LDEuMDUtLjUxLDEuNDZsLTMuNDgsNC4zNkgyMS40NloiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTE5LjQ3LDE1LjU2aDQuNjVjMS4xLDAsMiwuOSwyLDJ2My4yMmgtOC42NXYtMy4yMmMwLTEuMSwuOS0yLDItMloiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTQ3Ljg4LDE1LjU2aDQuNjVjMS4xLDAsMiwuOSwyLDJ2My4yMmgtOC42NXYtMy4yMmMwLTEuMSwuOS0yLDItMloiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTMzLjY3LDE1LjU2aDQuNjVjMS4xLDAsMiwuOSwyLDJ2My4yMmgtOC42NXYtMy4yMmMwLTEuMSwuOS0yLDItMloiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTU0LjUzLDI3LjkySDE3LjQ3YzAsLjUzLC4xOCwxLjA1LC41MSwxLjQ2bDMuNDgsNC4zNmgyOS4wN2wzLjQ4LTQuMzZjLjMzLS40MiwuNTEtLjkzLC41MS0xLjQ2WiIvPgogICAgICAgIDwvZz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'wB': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNjZWY7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgb3BhY2l0eTogMDsKICAgICAgfQoKICAgICAgLmNscy0zLCAuY2xzLTQgewogICAgICAgIGZpbGw6ICMxYTFhMWE7CiAgICAgIH0KCiAgICAgIC5jbHMtNSB7CiAgICAgICAgZmlsbDogIzk2ZGJmZjsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTMiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8Zz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTQiIGQ9Ik01Ni41Nyw1NC45bC0xLjkxLTEuODNjLS40Mi0uNC0uODctLjc2LTEuMzUtMS4wNiwxLjk0LTMuMTYsMy4wMS02LjgyLDMuMDEtMTAuNiwwLTUuMjYtMy44Ni0xMi44Ny0xMS40Ny0yMi42MiwuNjctMS4zNSwxLjAzLTIuODUsMS4wMy00LjM5LDAtNS40NS00LjQzLTkuODktOS44OC05Ljg5cy05Ljg5LDQuNDMtOS44OSw5Ljg5YzAsMS41NCwuMzYsMy4wNCwxLjAzLDQuMzktNy42MSw5Ljc2LTExLjQ3LDE3LjM2LTExLjQ3LDIyLjYyLDAsMy43OCwxLjA3LDcuNDUsMy4wMSwxMC42LS40OCwuMzEtLjkzLC42Ni0xLjM1LDEuMDdsLTEuODgsMS44MWMtLjMsLjI4LS41NywuNi0uODIsLjk1LS43NiwxLjA4LTEuMTYsMi4zNC0xLjE2LDMuNjV2Mi44NWMwLDIuODUsMi4zMiw1LjE3LDUuMTcsNS4xN0g1My4zNWMyLjg1LDAsNS4xNy0yLjMyLDUuMTctNS4xN3YtMi44NWMwLTEuMzEtLjQtMi41Ny0xLjE3LTMuNjctLjI0LS4zNC0uNS0uNjQtLjc4LS45MVoiLz4KICAgICAgICA8Zz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTE5LjY4LDQxLjRjMCw5LjAxLDcuMzEsMTYuMzIsMTYuMzIsMTYuMzJzMTYuMzItNy4zMSwxNi4zMi0xNi4zMlMzNiwxNC4zOSwzNiwxNC4zOWMwLDAtMTYuMzIsMTgtMTYuMzIsMjcuMDFaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik01MS44MSwzOC4yN2MtMS40Nyw2Ljk0LTcuOTksMTIuMTctMTUuODEsMTIuMTdzLTE0LjM0LTUuMjMtMTUuODEtMTIuMTdjLS4zMywxLjEyLS41MiwyLjE4LS41MiwzLjEzLDAsOS4wMSw3LjMxLDE2LjMyLDE2LjMyLDE2LjMyczE2LjMyLTcuMzEsMTYuMzItMTYuMzJjMC0uOTUtLjE5LTIuMDEtLjUyLTMuMTNaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01My44LDU3Ljc4bC0xLjkxLTEuODNjLS44Ny0uODQtMi4wNC0xLjMxLTMuMjUtMS4zMUgyMy4zNWMtMS4yMSwwLTIuMzgsLjQ3LTMuMjUsMS4zMWwtMS45MSwxLjgzYy0uMTEsLjExLS4yMSwuMjItLjI5LC4zNEg1NC4xYy0uMDktLjEyLS4xOC0uMjQtLjI5LS4zNFoiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTE3LjQ3LDYyLjMzYzAsLjY1LC41MywxLjE3LDEuMTcsMS4xN0g1My4zNWMuNjUsMCwxLjE3LS41MywxLjE3LTEuMTd2LTIuODVjMC0uNDktLjE1LS45Ni0uNDMtMS4zNUgxNy45Yy0uMjgsLjM5LS40MywuODYtLjQzLDEuMzV2Mi44NVoiLz4KICAgICAgICAgIDxjaXJjbGUgY2xhc3M9ImNscy0xIiBjeD0iMzYiIGN5PSIxNC4zOSIgcj0iNS44OSIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy01IiBkPSJNMzYsMzQuOTRjMy44OCwwLDcuNDgsMS4zMiwxMC40OSwzLjYsLjksLjY4LDIuMTEtLjM0LDEuNjEtMS4zNS0yLjk3LTYuMDMtNy4yOS05LjgzLTEyLjEtOS44M3MtOS4xMywzLjgtMTIuMSw5LjgzYy0uNSwxLjAxLC43MSwyLjAzLDEuNjEsMS4zNSwzLjAxLTIuMjcsNi42MS0zLjYsMTAuNDktMy42WiIvPgogICAgICAgIDwvZz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'wN': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNjZWY7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgb3BhY2l0eTogMDsKICAgICAgfQoKICAgICAgLmNscy0zLCAuY2xzLTQgewogICAgICAgIGZpbGw6ICMxYTFhMWE7CiAgICAgIH0KCiAgICAgIC5jbHMtNSB7CiAgICAgICAgZmlsbDogIzk2ZGJmZjsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTMiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8Zz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTQiIGQ9Ik01OCw1NC43NGwtMS41NS0xLjQ5YzUuNzYtMjIuMjItLjYxLTMzLjQxLTcuMTMtMzguOTEtMy4wMy0yLjU2LTYuODgtMy45OC0xMS4xOC00LjE1bC0yLjI4LTMuMmMtMS4wNC0xLjQ2LTIuNzQtMi4zMy00LjUzLTIuMzMtMS41NywwLTMuMDcsLjY3LTQuMTIsMS44My0yLjAzLDIuMjQtMy4wMiw1LjAxLTIuOSw3Ljg5LTMsMi40NC0zLjk4LDUuNjMtNC4yMyw2LjY0bC0xLjI4LDQuMTVjLS4xNCwuNDUtLjM4LC44Ni0uNzEsMS4xOWwtMy44NCwzLjkzYy0xLjY1LDEuNjktMi40Myw0LTIuMTQsNi4zNCwuMjksMi4zNCwxLjYxLDQuNCwzLjYyLDUuNjMsLjA2LC4wNCwuMTEsLjA3LC4xNywuMWwuNzcsLjQyYzEuMzMsLjczLDIuODQsMS4xMiw0LjM3LDEuMTJoMGMuOTksMCwxLjk3LS4xNiwyLjktLjQ4LTMuMzYsMy4zNC00LjQ4LDYuOTgtNC44NSw5LjE1bC0yLjIzLDIuMTRjLS4xNiwuMTUtLjMsLjMxLS40NCwuNDgtLjk4LDEuMTUtMS41MSwyLjYtMS41MSw0LjF2Mi44NWMwLDIuODUsMi4zMiw1LjE3LDUuMTcsNS4xN0g1NC43OGMyLjg1LDAsNS4xNy0yLjMyLDUuMTctNS4xN3YtMi44NWMwLTEuNDktLjU0LTIuOTQtMS41MS00LjA5LS4xNC0uMTctLjI4LS4zMy0uNDQtLjQ4WiIvPgogICAgICAgIDxnPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNTUuMjMsNTcuNjJsLTMuMjctMy4xNEgyMi44OWwtMy4yNywzLjE0Yy0uMDUsLjA1LS4wOSwuMTEtLjEzLC4xNkg1NS4zN2MtLjA1LS4wNS0uMDgtLjExLS4xMy0uMTZaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik0xOC45LDYyLjE3YzAsLjY1LC41MywxLjE3LDEuMTcsMS4xN0g1NC43OGMuNjUsMCwxLjE3LS41MywxLjE3LTEuMTd2LTIuODVjMC0uNTctLjIyLTEuMTEtLjU5LTEuNTRIMTkuNDljLS4zNywuNDMtLjU5LC45Ny0uNTksMS41NHYyLjg1WiIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNDYuNzQsMTcuMzljLTUuNDctNC42Mi0xMy45LTMuODQtMTkuMi0uNDJoMGMtMi45NywxLjkzLTMuNTksNS4wOS0zLjU5LDUuMDlsLTEuMzIsNC4yOWMtLjMzLDEuMDYtLjksMi4wMi0xLjY3LDIuODFsLTMuODUsMy45M2MtMS42NywxLjcxLTEuMzIsNC41MiwuNzEsNS43N2wuNzgsLjQyYzEuNTYsLjg2LDMuNDYsLjgzLDUtLjA2LC44MS0uNTUsMS44Mi0uNjcsMi43Ni0uMzksNS4yNywxLjU2LDkuNTItMi42Nyw5LjUyLTIuNjctLjQ1LDQuNzYtMi45NCw2LjA1LTQuODMsNy4wNC04LjI5LDQuMzItOC4xNSwxMS4yOS04LjE1LDExLjI5aDI5LjA3YzYuMS0yMS4xOSwxLjA1LTMxLjgtNS4yMy0zNy4wOVoiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTMyLjYsOS4zMmMtLjU4LS44MS0xLjc2LS44OS0yLjQzLS4xNC0xLjM2LDEuNTEtMi45Myw0LjM1LS45Niw4LjQ1bDguOC0uNzItNS40MS03LjU4WiIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy01IiBkPSJNMzMuNzQsMjMuOThjLS4wNC0uNTMtLjQ3LS45Ni0xLTEtMS4wNC0uMDktMi4xNSwuMjktMi45OSwxLjEzLS44NCwuODQtMS4yMiwxLjk0LTEuMTMsMi45OSwuMDQsLjUzLC40NywuOTYsMSwxLDEuMDQsLjA5LDIuMTUtLjI5LDIuOTktMS4xMywuODQtLjg0LDEuMjItMS45NCwxLjEzLTIuOTlaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik0zNy40Myw1MC44MWMtNC4zNywwLTguNDYtMS4xMS0xMS45Ny0zLjA0LTIuNjMsMy40NS0yLjU3LDYuNzItMi41Nyw2LjcyaDI5LjA3YzEuMDctMy43MiwxLjc5LTcuMTIsMi4yMy0xMC4yMS00LjI3LDQuMDMtMTAuMiw2LjU0LTE2Ljc3LDYuNTRaIi8+CiAgICAgICAgPC9nPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'wP': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNjZWY7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgb3BhY2l0eTogMDsKICAgICAgfQoKICAgICAgLmNscy0zLCAuY2xzLTQgewogICAgICAgIGZpbGw6ICMxYTFhMWE7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0zIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy00IiBkPSJNNTQuMzgsNTkuMTdjLS4wOC0uOTctLjMxLTEuOTItLjctMi44Mi0uMTktLjQzLS4zOC0uODEtLjYxLTEuMTdsLTQuODMtNy42MmMuNTItLjg5LC44MS0xLjkyLC44MS0zLjAydi0yLjA1YzAtLjk5LS4yNC0xLjkyLS42Ni0yLjc0LDEuMzMtMi4yMSwyLjA1LTQuNzYsMi4wNS03LjQyLDAtNy45Ni02LjQ4LTE0LjQ0LTE0LjQ0LTE0LjQ0cy0xNC40NCw2LjQ4LTE0LjQ0LDE0LjQ0YzAsMi42NiwuNzIsNS4yMSwyLjA1LDcuNDItLjQyLC44Mi0uNjYsMS43NS0uNjYsMi43NHYyLjA1YzAsMS4xLC4zLDIuMTMsLjgyLDMuMDJsLTQuODMsNy42M2MtLjIyLC4zNS0uNDIsLjczLS42LDEuMTUtLjM5LC45LS42MywxLjg1LS43MSwyLjg2LS4wMiwuMjEtLjAzLC40Mi0uMDMsLjY0djIuNDljMCwyLjg1LDIuMzIsNS4xNyw1LjE3LDUuMTdoMjYuNDhjMi44NSwwLDUuMTctMi4zMiw1LjE3LTUuMTd2LTIuNDljMC0uMjEtLjAxLS40MS0uMDQtLjY3WiIvPgogICAgICAgIDxnPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNDkuNjksNTcuMzNsLTkuMTMtMTQuNDJoLTkuMTFsLTkuMTMsMTQuNDJjLS4xMiwuMi0uMjMsLjQtLjMyLC42MWgyOC4wMWMtLjA5LS4yMS0uMTktLjQyLS4zMi0uNjFaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik0yMS41OCw1OS44NHYyLjQ5YzAsLjY1LC41MywxLjE3LDEuMTcsMS4xN2gyNi40OGMuNjUsMCwxLjE3LS41MywxLjE3LTEuMTd2LTIuNDljMC0uMTItLjAyLS4yNC0uMDMtLjM2LS4wNC0uNTMtLjE3LTEuMDUtLjM4LTEuNTRIMjEuOTljLS4yMSwuNDktLjM0LDEuMDEtLjM4LDEuNTQsMCwuMTItLjAzLC4yNC0uMDMsLjM2WiIvPgogICAgICAgICAgPGNpcmNsZSBjbGFzcz0iY2xzLTEiIGN4PSIzNiIgY3k9IjMyLjM0IiByPSIxMC40NCIvPgogICAgICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIyNi45NSIgeT0iNDAuNSIgd2lkdGg9IjE4LjExIiBoZWlnaHQ9IjYuMDUiIHJ4PSIyIiByeT0iMiIvPgogICAgICAgIDwvZz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'bK': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjNWQ3YzhjOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICM0NzY0NzU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzMyNDY1MjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTQsIC5jbHMtNSB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8Zz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTUiIGQ9Ik01NS45NiwyNi45NmMtMi4xNy0xLjAyLTQuNjctMS44NS03LjQzLTIuNDcsLjcxLS45OSwxLjEzLTIuMiwxLjEzLTMuNXYtNC4xM2MwLTMuMTctMi40OC01Ljc4LTUuNi01Ljk5di0uMzdjMC0zLjMxLTIuNjktNi02LTZoLTQuMTNjLTMuMzEsMC02LDIuNjktNiw2di4zN2MtMy4xMiwuMjEtNS42LDIuODEtNS42LDUuOTl2NC4xM2MwLDEuMzEsLjQyLDIuNTIsMS4xMywzLjUtMi43NiwuNjItNS4yNiwxLjQ1LTcuNDMsMi40Ny0zLDEuNDEtNC41OCw0Ljc4LTMuNzYsOGw0LjcyLDE4LjQyLTEuNTgsMS41MmMtLjE2LC4xNS0uMywuMzEtLjQ0LC40OC0uOTgsMS4xNS0xLjUxLDIuNi0xLjUxLDQuMXYyLjg1YzAsMi44NSwyLjMyLDUuMTcsNS4xNyw1LjE3SDUzLjM1YzIuODUsMCw1LjE3LTIuMzIsNS4xNy01LjE3di0yLjg1YzAtMS40OS0uNTQtMi45NC0xLjUxLTQuMS0uMTQtLjE4LS4yOS0uMzUtLjQ0LS40OGwtMS41OC0xLjUyLDQuNzItMTguNDJjLjgzLTMuMjItLjc1LTYuNTgtMy43NS03Ljk5WiIvPgogICAgICAgIDxnPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMzMuOTMsOC41aDQuMTNjMS4xLDAsMiwuOSwyLDJWMjcuODJoLTguMTNWMTAuNWMwLTEuMSwuOS0yLDItMloiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTM2LDI3LjE2Yy03LjI4LDAtMTMuOCwxLjMyLTE4LjI2LDMuNDItMS4yNywuNi0xLjkzLDIuMDItMS41OCwzLjM4bDUuMywyMC42OGgyOS4wN2w1LjMtMjAuNjhjLjM1LTEuMzYtLjMxLTIuNzgtMS41OC0zLjM4LTQuNDUtMi4xLTEwLjk4LTMuNDItMTguMjYtMy40MloiLz4KICAgICAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMzEuOTMiIHk9IjkuMjYiIHdpZHRoPSI4LjEzIiBoZWlnaHQ9IjE5LjMyIiByeD0iMiIgcnk9IjIiIHRyYW5zZm9ybT0idHJhbnNsYXRlKDU0LjkzIC0xNy4wNykgcm90YXRlKDkwKSIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMzYsNDkuMzVjLTYuMTYsMC0xMS45NC0xLjUzLTE2Ljk3LTQuMjFsMi40NCw5LjUxaDI5LjA3bDIuNDQtOS41MWMtNS4wMywyLjY4LTEwLjgxLDQuMjEtMTYuOTcsNC4yMVoiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTUzLjgsNTcuNzhsLTMuMjctMy4xNEgyMS40N2wtMy4yNywzLjE0Yy0uMDUsLjA1LS4wOSwuMTEtLjEzLC4xNkg1My45NGMtLjA1LS4wNS0uMDgtLjExLS4xMy0uMTZaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTMiIGQ9Ik0xNy40Nyw2Mi4zM2MwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTMuMzVjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjU3LS4yMi0xLjExLS41OS0xLjU0SDE4LjA2Yy0uMzcsLjQzLS41OSwuOTctLjU5LDEuNTR2Mi44NVoiLz4KICAgICAgICA8L2c+CiAgICAgIDwvZz4KICAgIDwvZz4KICA8L2c+Cjwvc3ZnPg==',
  'bQ': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjNWQ3YzhjOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICM0NzY0NzU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzMyNDY1MjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTQsIC5jbHMtNSB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8Zz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTUiIGQ9Ik01MS41OCwyMC41N2MtLjIzLDAtLjQ2LDAtLjY5LC4wMi0xLjE5LTEuOTUtMi45My0zLjUyLTUuMTMtNC42NSwuMDgtLjUxLC4xMi0xLjAzLC4xMi0xLjU1LDAtNS40NS00LjQzLTkuODktOS44OS05Ljg5cy05Ljg5LDQuNDMtOS44OSw5Ljg5YzAsLjUyLC4wNCwxLjA0LC4xMiwxLjU1LTIuMiwxLjEzLTMuOTQsMi43LTUuMTMsNC42NS0uMjMtLjAxLS40Ni0uMDItLjY5LS4wMi0zLjcsMC03LjI4LDEuNTEtMTAuMDcsNC4yNS0xLjk0LDEuOS0yLjU3LDQuNzktMS42LDcuMzZsOC4wNSwyMS40MS0xLjM3LDEuMzFjLS4xNSwuMTUtLjI5LC4zLS40MywuNDctLjk4LDEuMTYtMS41MiwyLjYxLTEuNTIsNC4xMXYyLjg1YzAsMi44NSwyLjMyLDUuMTcsNS4xNyw1LjE3SDUzLjM1YzIuODUsMCw1LjE3LTIuMzIsNS4xNy01LjE3di0yLjg1YzAtMS41LS41NC0yLjk2LTEuNTMtNC4xMS0uMTMtLjE2LS4yNy0uMzItLjQzLS40N2wtMS4zNy0xLjMxLDguMDQtMjEuNDFjLjk2LTIuNTcsLjMzLTUuNDYtMS42LTcuMzYtMi43OS0yLjc0LTYuMzYtNC4yNS0xMC4wNy00LjI1WiIvPgogICAgICAgIDxnPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNDguNzksMjcuNzFjMCw3LjA2LTUuNzMsMTIuNzktMTIuNzksMTIuNzlzLTEyLjc5LTUuNzMtMTIuNzktMTIuNzksNS43My05Ljg1LDEyLjc5LTkuODUsMTIuNzksMi43OSwxMi43OSw5Ljg1WiIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNTguODUsMjcuNjdjLTIuOTItMi44Ny0xMC44Mi03LjY3LTIyLjg1LDcuMDItMTIuMDMtMTQuNjktMTkuOTItOS44OS0yMi44NS03LjAyLS44MiwuOC0xLjA3LDIuMDItLjY2LDMuMWw4Ljk3LDIzLjg4aDI5LjA3bDguOTctMjMuODhjLjQtMS4wNywuMTYtMi4yOS0uNjYtMy4xWiIvPgogICAgICAgICAgPGNpcmNsZSBjbGFzcz0iY2xzLTEiIGN4PSIzNiIgY3k9IjE0LjM5IiByPSI1Ljg5Ii8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik0zNiw0OS4zNWMtNi43NSwwLTEzLjA2LTEuODQtMTguNDEtNS4wMmwzLjg4LDEwLjMxaDI5LjA3bDMuODgtMTAuMzFjLTUuMzUsMy4xOC0xMS42Niw1LjAyLTE4LjQxLDUuMDJaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01My44LDU3Ljc4bC0zLjI3LTMuMTRIMjEuNDdsLTMuMjcsMy4xNGMtLjA1LC4wNS0uMDksLjExLS4xMywuMTZINTMuOTRjLS4wNS0uMDUtLjA4LS4xMS0uMTMtLjE2WiIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNMTcuNDgsNjIuMzNjMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3SDUzLjM1Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi44NWMwLS41Ny0uMjItMS4xMS0uNTktMS41NEgxOC4wNmMtLjM3LC40My0uNTksLjk3LS41OSwxLjU0djIuODVaIi8+CiAgICAgICAgPC9nPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'bR': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjNWQ3YzhjOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICM0NzY0NzU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzMyNDY1MjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTQsIC5jbHMtNSB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8Zz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTUiIGQ9Ik01Mi41MywxMS41NmgtNC42NWMtMS45NSwwLTMuNjgsLjkzLTQuNzgsMi4zNy0xLjEtMS40NC0yLjgzLTIuMzctNC43OC0yLjM3aC00LjY1Yy0xLjk1LDAtMy42OCwuOTMtNC43OCwyLjM3LTEuMS0xLjQ0LTIuODMtMi4zNy00Ljc4LTIuMzdoLTQuNjVjLTMuMzEsMC02LDIuNjktNiw2djEwLjM1YzAsMS40MywuNDksMi44MywxLjM4LDMuOTZsMi42MSwzLjI3djE3LjY0bC0yLjAzLDEuOTVjLS4yOSwuMjgtLjU2LC41OS0uOCwuOTQtLjc2LDEuMDgtMS4xNiwyLjM0LTEuMTYsMy42NXYyLjg1YzAsMi44NSwyLjMyLDUuMTcsNS4xNyw1LjE3SDUzLjM1YzIuODUsMCw1LjE3LTIuMzIsNS4xNy01LjE3di0yLjg1YzAtMS4zMS0uNC0yLjU4LTEuMTYtMy42NS0uMjUtLjM1LS41Mi0uNjctLjc5LS45M2wtMi4wNC0xLjk2di0xNy42NGwyLjYtMy4yN2MuODktMS4xMiwxLjM5LTIuNTMsMS4zOS0zLjk2di0xMC4zNWMwLTMuMzEtMi42OS02LTYtNloiLz4KICAgICAgICA8Zz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTUzLjgsNTcuNjJsLTMuMjctMy4xNEgyMS40NmwtMy4yNywzLjE0Yy0uMTEsLjExLS4yMSwuMjItLjI5LC4zNEg1NC4wOWMtLjA5LS4xMi0uMTgtLjI0LS4yOS0uMzRaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTMiIGQ9Ik0xNy40Nyw2Mi4xN2MwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTMuMzVjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjQ5LS4xNS0uOTYtLjQzLTEuMzVIMTcuOWMtLjI4LC4zOS0uNDMsLjg2LS40MywxLjM1djIuODVaIi8+CiAgICAgICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjIxLjQ2IiB5PSIzMy43NCIgd2lkdGg9IjI5LjA3IiBoZWlnaHQ9IjIwLjc0Ii8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik0yMS40NiwzMy43NGwtMy40OC00LjM2Yy0uMzMtLjQyLS41MS0uOTMtLjUxLTEuNDZ2LTcuMTRINTQuNTN2Ny4xNGMwLC41My0uMTgsMS4wNS0uNTEsMS40NmwtMy40OCw0LjM2SDIxLjQ2WiIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNMTkuNDcsMTUuNTZoNC42NWMxLjEsMCwyLC45LDIsMnYzLjIyaC04LjY1di0zLjIyYzAtMS4xLC45LTIsMi0yWiIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNDcuODgsMTUuNTZoNC42NWMxLjEsMCwyLC45LDIsMnYzLjIyaC04LjY1di0zLjIyYzAtMS4xLC45LTIsMi0yWiIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNMzMuNjcsMTUuNTZoNC42NWMxLjEsMCwyLC45LDIsMnYzLjIyaC04LjY1di0zLjIyYzAtMS4xLC45LTIsMi0yWiIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNTQuNTMsMjcuOTJIMTcuNDdjMCwuNTMsLjE4LDEuMDUsLjUxLDEuNDZsMy40OCw0LjM2aDI5LjA3bDMuNDgtNC4zNmMuMzMtLjQyLC41MS0uOTMsLjUxLTEuNDZaIi8+CiAgICAgICAgPC9nPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'bB': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjNWQ3YzhjOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICM0NzY0NzU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzMyNDY1MjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTQsIC5jbHMtNSB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8Zz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTUiIGQ9Ik01Ni41Nyw1NC45bC0xLjkxLTEuODNjLS40Mi0uNC0uODctLjc2LTEuMzUtMS4wNiwxLjk0LTMuMTYsMy4wMS02LjgyLDMuMDEtMTAuNiwwLTUuMjYtMy44Ni0xMi44Ny0xMS40Ny0yMi42MiwuNjctMS4zNSwxLjAzLTIuODUsMS4wMy00LjM5LDAtNS40NS00LjQzLTkuODktOS44OC05Ljg5cy05Ljg5LDQuNDMtOS44OSw5Ljg5YzAsMS41NCwuMzYsMy4wNCwxLjAzLDQuMzktNy42MSw5Ljc2LTExLjQ3LDE3LjM2LTExLjQ3LDIyLjYyLDAsMy43OCwxLjA3LDcuNDUsMy4wMSwxMC42LS40OCwuMzEtLjkzLC42Ni0xLjM1LDEuMDdsLTEuODgsMS44MWMtLjMsLjI4LS41NywuNi0uODIsLjk1LS43NiwxLjA4LTEuMTYsMi4zNC0xLjE2LDMuNjV2Mi44NWMwLDIuODUsMi4zMiw1LjE3LDUuMTcsNS4xN0g1My4zNWMyLjg1LDAsNS4xNy0yLjMyLDUuMTctNS4xN3YtMi44NWMwLTEuMzEtLjQtMi41Ny0xLjE3LTMuNjctLjI0LS4zNC0uNS0uNjQtLjc4LS45MVoiLz4KICAgICAgICA8Zz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTE5LjY4LDQxLjRjMCw5LjAxLDcuMzEsMTYuMzIsMTYuMzIsMTYuMzJzMTYuMzItNy4zMSwxNi4zMi0xNi4zMlMzNiwxNC4zOSwzNiwxNC4zOWMwLDAtMTYuMzIsMTgtMTYuMzIsMjcuMDFaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik01MS44MSwzOC4yN2MtMS40Nyw2Ljk0LTcuOTksMTIuMTctMTUuODEsMTIuMTdzLTE0LjM0LTUuMjMtMTUuODEtMTIuMTdjLS4zMywxLjEyLS41MiwyLjE4LS41MiwzLjEzLDAsOS4wMSw3LjMxLDE2LjMyLDE2LjMyLDE2LjMyczE2LjMyLTcuMzEsMTYuMzItMTYuMzJjMC0uOTUtLjE5LTIuMDEtLjUyLTMuMTNaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01My44LDU3Ljc4bC0xLjkxLTEuODNjLS44Ny0uODQtMi4wNC0xLjMxLTMuMjUtMS4zMUgyMy4zNWMtMS4yMSwwLTIuMzgsLjQ3LTMuMjUsMS4zMWwtMS45MSwxLjgzYy0uMTEsLjExLS4yMSwuMjItLjI5LC4zNEg1NC4xYy0uMDktLjEyLS4xOC0uMjQtLjI5LS4zNFoiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMyIgZD0iTTE3LjQ3LDYyLjMzYzAsLjY1LC41MywxLjE3LDEuMTcsMS4xN0g1My4zNWMuNjUsMCwxLjE3LS41MywxLjE3LTEuMTd2LTIuODVjMC0uNDktLjE1LS45Ni0uNDMtMS4zNUgxNy45Yy0uMjgsLjM5LS40MywuODYtLjQzLDEuMzV2Mi44NVoiLz4KICAgICAgICAgIDxjaXJjbGUgY2xhc3M9ImNscy0xIiBjeD0iMzYiIGN5PSIxNC4zOSIgcj0iNS44OSIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNMzYsMzQuOTRjMy44OCwwLDcuNDgsMS4zMiwxMC40OSwzLjYsLjksLjY4LDIuMTEtLjM0LDEuNjEtMS4zNS0yLjk3LTYuMDMtNy4yOS05LjgzLTEyLjEtOS44M3MtOS4xMywzLjgtMTIuMSw5LjgzYy0uNSwxLjAxLC43MSwyLjAzLDEuNjEsMS4zNSwzLjAxLTIuMjcsNi42MS0zLjYsMTAuNDktMy42WiIvPgogICAgICAgIDwvZz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'bN': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjNWQ3YzhjOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICM0NzY0NzU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzMyNDY1MjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTQsIC5jbHMtNSB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8Zz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTUiIGQ9Ik01OCw1NC43NGwtMS41NS0xLjQ5YzUuNzYtMjIuMjItLjYxLTMzLjQxLTcuMTMtMzguOTEtMy4wMy0yLjU2LTYuODgtMy45OC0xMS4xOC00LjE1bC0yLjI4LTMuMmMtMS4wNC0xLjQ2LTIuNzQtMi4zMy00LjUzLTIuMzMtMS41NywwLTMuMDcsLjY3LTQuMTIsMS44My0yLjAzLDIuMjQtMy4wMiw1LjAxLTIuOSw3Ljg5LTMsMi40NC0zLjk4LDUuNjMtNC4yMyw2LjY0bC0xLjI4LDQuMTVjLS4xNCwuNDUtLjM4LC44Ni0uNzEsMS4xOWwtMy44NCwzLjkzYy0xLjY1LDEuNjktMi40Myw0LTIuMTQsNi4zNCwuMjksMi4zNCwxLjYxLDQuNCwzLjYyLDUuNjMsLjA2LC4wNCwuMTEsLjA3LC4xNywuMWwuNzcsLjQyYzEuMzMsLjczLDIuODQsMS4xMiw0LjM3LDEuMTJoMGMuOTksMCwxLjk3LS4xNiwyLjktLjQ4LTMuMzYsMy4zNC00LjQ4LDYuOTgtNC44NSw5LjE1bC0yLjIzLDIuMTRjLS4xNiwuMTUtLjMsLjMxLS40NCwuNDgtLjk4LDEuMTUtMS41MSwyLjYtMS41MSw0LjF2Mi44NWMwLDIuODUsMi4zMiw1LjE3LDUuMTcsNS4xN0g1NC43OGMyLjg1LDAsNS4xNy0yLjMyLDUuMTctNS4xN3YtMi44NWMwLTEuNDktLjU0LTIuOTQtMS41MS00LjA5LS4xNC0uMTctLjI4LS4zMy0uNDQtLjQ4WiIvPgogICAgICAgIDxnPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNTUuMjMsNTcuNjJsLTMuMjctMy4xNEgyMi44OWwtMy4yNywzLjE0Yy0uMDUsLjA1LS4wOSwuMTEtLjEzLC4xNkg1NS4zN2MtLjA1LS4wNS0uMDgtLjExLS4xMy0uMTZaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTMiIGQ9Ik0xOC45LDYyLjE3YzAsLjY1LC41MywxLjE3LDEuMTcsMS4xN0g1NC43OGMuNjUsMCwxLjE3LS41MywxLjE3LTEuMTd2LTIuODVjMC0uNTctLjIyLTEuMTEtLjU5LTEuNTRIMTkuNDljLS4zNywuNDMtLjU5LC45Ny0uNTksMS41NHYyLjg1WiIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNDYuNzQsMTcuMzljLTUuNDctNC42Mi0xMy45LTMuODQtMTkuMi0uNDJoMGMtMi45NywxLjkzLTMuNTksNS4wOS0zLjU5LDUuMDlsLTEuMzIsNC4yOWMtLjMzLDEuMDYtLjksMi4wMi0xLjY3LDIuODFsLTMuODUsMy45M2MtMS42NywxLjcxLTEuMzIsNC41MiwuNzEsNS43N2wuNzgsLjQyYzEuNTYsLjg2LDMuNDYsLjgzLDUtLjA2LC44MS0uNTUsMS44Mi0uNjcsMi43Ni0uMzksNS4yNywxLjU2LDkuNTItMi42Nyw5LjUyLTIuNjctLjQ1LDQuNzYtMi45NCw2LjA1LTQuODMsNy4wNC04LjI5LDQuMzItOC4xNSwxMS4yOS04LjE1LDExLjI5aDI5LjA3YzYuMS0yMS4xOSwxLjA1LTMxLjgtNS4yMy0zNy4wOVoiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTMyLjYsOS4zMmMtLjU4LS44MS0xLjc2LS44OS0yLjQzLS4xNC0xLjM2LDEuNTEtMi45Myw0LjM1LS45Niw4LjQ1bDguOC0uNzItNS40MS03LjU4WiIvPgogICAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNMzMuNzQsMjMuOThjLS4wNC0uNTMtLjQ3LS45Ni0xLTEtMS4wNC0uMDktMi4xNSwuMjktMi45OSwxLjEzLS44NCwuODQtMS4yMiwxLjk0LTEuMTMsMi45OSwuMDQsLjUzLC40NywuOTYsMSwxLDEuMDQsLjA5LDIuMTUtLjI5LDIuOTktMS4xMywuODQtLjg0LDEuMjItMS45NCwxLjEzLTIuOTlaIi8+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik0zNy40Myw1MC44MWMtNC4zNywwLTguNDYtMS4xMS0xMS45Ny0zLjA0LTIuNjMsMy40NS0yLjU3LDYuNzItMi41Nyw2LjcyaDI5LjA3YzEuMDctMy43MiwxLjc5LTcuMTIsMi4yMy0xMC4yMS00LjI3LDQuMDMtMTAuMiw2LjU0LTE2Ljc3LDYuNTRaIi8+CiAgICAgICAgPC9nPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'bP': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjNWQ3YzhjOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICM0NzY0NzU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogIzMyNDY1MjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTQsIC5jbHMtNSB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8Zz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTUiIGQ9Ik01NC4zOCw1OS4xN2MtLjA4LS45Ny0uMzEtMS45Mi0uNy0yLjgyLS4xOS0uNDMtLjM4LS44MS0uNjEtMS4xN2wtNC44My03LjYyYy41Mi0uODksLjgxLTEuOTIsLjgxLTMuMDJ2LTIuMDVjMC0uOTktLjI0LTEuOTItLjY2LTIuNzQsMS4zMy0yLjIxLDIuMDUtNC43NiwyLjA1LTcuNDIsMC03Ljk2LTYuNDgtMTQuNDQtMTQuNDQtMTQuNDRzLTE0LjQ0LDYuNDgtMTQuNDQsMTQuNDRjMCwyLjY2LC43Miw1LjIxLDIuMDUsNy40Mi0uNDIsLjgyLS42NiwxLjc1LS42NiwyLjc0djIuMDVjMCwxLjEsLjMsMi4xMywuODIsMy4wMmwtNC44Myw3LjYzYy0uMjIsLjM1LS40MiwuNzMtLjYsMS4xNS0uMzksLjktLjYzLDEuODUtLjcxLDIuODYtLjAyLC4yMS0uMDMsLjQyLS4wMywuNjR2Mi40OWMwLDIuODUsMi4zMiw1LjE3LDUuMTcsNS4xN2gyNi40OGMyLjg1LDAsNS4xNy0yLjMyLDUuMTctNS4xN3YtMi40OWMwLS4yMS0uMDEtLjQxLS4wNC0uNjdaIi8+CiAgICAgICAgPGc+CiAgICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik00OS42OSw1Ny4zM2wtOS4xMy0xNC40MmgtOS4xMWwtOS4xMywxNC40MmMtLjEyLC4yLS4yMywuNC0uMzIsLjYxaDI4LjAxYy0uMDktLjIxLS4xOS0uNDItLjMyLS42MVoiLz4KICAgICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMyIgZD0iTTIxLjU4LDU5Ljg0djIuNDljMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3aDI2LjQ4Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi40OWMwLS4xMi0uMDItLjI0LS4wMy0uMzYtLjA0LS41My0uMTctMS4wNS0uMzgtMS41NEgyMS45OWMtLjIxLC40OS0uMzQsMS4wMS0uMzgsMS41NCwwLC4xMi0uMDMsLjI0LS4wMywuMzZaIi8+CiAgICAgICAgICA8Y2lyY2xlIGNsYXNzPSJjbHMtMSIgY3g9IjM2IiBjeT0iMzIuMzQiIHI9IjEwLjQ0Ii8+CiAgICAgICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjI2Ljk1IiB5PSI0MC41IiB3aWR0aD0iMTguMTEiIGhlaWdodD0iNi4wNSIgcng9IjIiIHJ5PSIyIi8+CiAgICAgICAgPC9nPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
};

const PIECES_RHOSGFX_WOOD = {
  'wK': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZkZmI1OwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNmNGMzOGU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogI2ZmZjJkNDsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMzMuOTMsOC41aDQuMTNjMS4xLDAsMiwuOSwyLDJWMjcuODJoLTguMTNWMTAuNWMwLTEuMSwuOS0yLDItMloiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTMiIGQ9Ik0zNiwyNy4xNmMtNy4yOCwwLTEzLjgsMS4zMi0xOC4yNiwzLjQyLTEuMjcsLjYtMS45MywyLjAyLTEuNTgsMy4zOGw1LjMsMjAuNjhoMjkuMDdsNS4zLTIwLjY4Yy4zNS0xLjM2LS4zMS0yLjc4LTEuNTgtMy4zOC00LjQ1LTIuMS0xMC45OC0zLjQyLTE4LjI2LTMuNDJaIi8+CiAgICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIzMS45MyIgeT0iOS4yNiIgd2lkdGg9IjguMTMiIGhlaWdodD0iMTkuMzIiIHJ4PSIyIiByeT0iMiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTQuOTMgLTE3LjA3KSByb3RhdGUoOTApIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNMzYsNDkuMzVjLTYuMTYsMC0xMS45NC0xLjUzLTE2Ljk3LTQuMjFsMi40NCw5LjUxaDI5LjA3bDIuNDQtOS41MWMtNS4wMywyLjY4LTEwLjgxLDQuMjEtMTYuOTcsNC4yMVoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTMiIGQ9Ik01My44LDU3Ljc4bC0zLjI3LTMuMTRIMjEuNDdsLTMuMjcsMy4xNGMtLjA1LC4wNS0uMDksLjExLS4xMywuMTZINTMuOTRjLS4wNS0uMDUtLjA4LS4xMS0uMTMtLjE2WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTE3LjQ3LDYyLjMzYzAsLjY1LC41MywxLjE3LDEuMTcsMS4xN0g1My4zNWMuNjUsMCwxLjE3LS41MywxLjE3LTEuMTd2LTIuODVjMC0uNTctLjIyLTEuMTEtLjU5LTEuNTRIMTguMDZjLS4zNywuNDMtLjU5LC45Ny0uNTksMS41NHYyLjg1WiIvPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'wQ': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZkZmI1OwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNmNGMzOGU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogI2ZmZjJkNDsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNNDguNzksMjcuNzFjMCw3LjA2LTUuNzMsMTIuNzktMTIuNzksMTIuNzlzLTEyLjc5LTUuNzMtMTIuNzktMTIuNzksNS43My05Ljg1LDEyLjc5LTkuODUsMTIuNzksMi43OSwxMi43OSw5Ljg1WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMyIgZD0iTTU4Ljg1LDI3LjY3Yy0yLjkyLTIuODctMTAuODItNy42Ny0yMi44NSw3LjAyLTEyLjAzLTE0LjY5LTE5LjkyLTkuODktMjIuODUtNy4wMi0uODIsLjgtMS4wNywyLjAyLS42NiwzLjFsOC45NywyMy44OGgyOS4wN2w4Ljk3LTIzLjg4Yy40LTEuMDcsLjE2LTIuMjktLjY2LTMuMVoiLz4KICAgICAgICA8Y2lyY2xlIGNsYXNzPSJjbHMtMyIgY3g9IjM2IiBjeT0iMTQuMzkiIHI9IjUuODkiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik0zNiw0OS4zNWMtNi43NSwwLTEzLjA2LTEuODQtMTguNDEtNS4wMmwzLjg4LDEwLjMxaDI5LjA3bDMuODgtMTAuMzFjLTUuMzUsMy4xOC0xMS42Niw1LjAyLTE4LjQxLDUuMDJaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNTMuOCw1Ny43OGwtMy4yNy0zLjE0SDIxLjQ3bC0zLjI3LDMuMTRjLS4wNSwuMDUtLjA5LC4xMS0uMTMsLjE2SDUzLjk0Yy0uMDUtLjA1LS4wOC0uMTEtLjEzLS4xNloiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik0xNy40OCw2Mi4zM2MwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTMuMzVjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjU3LS4yMi0xLjExLS41OS0xLjU0SDE4LjA2Yy0uMzcsLjQzLS41OSwuOTctLjU5LDEuNTR2Mi44NVoiLz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'wR': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZkZmI1OwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNmNGMzOGU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogI2ZmZjJkNDsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNTMuOCw1Ny42MmwtMy4yNy0zLjE0SDIxLjQ2bC0zLjI3LDMuMTRjLS4xMSwuMTEtLjIxLC4yMi0uMjksLjM0SDU0LjA5Yy0uMDktLjEyLS4xOC0uMjQtLjI5LS4zNFoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik0xNy40Nyw2Mi4xN2MwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTMuMzVjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjQ5LS4xNS0uOTYtLjQzLTEuMzVIMTcuOWMtLjI4LC4zOS0uNDMsLjg2LS40MywxLjM1djIuODVaIi8+CiAgICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIyMS40NiIgeT0iMzMuNzQiIHdpZHRoPSIyOS4wNyIgaGVpZ2h0PSIyMC43NCIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMyIgZD0iTTIxLjQ2LDMzLjc0bC0zLjQ4LTQuMzZjLS4zMy0uNDItLjUxLS45My0uNTEtMS40NnYtNy4xNEg1NC41M3Y3LjE0YzAsLjUzLS4xOCwxLjA1LS41MSwxLjQ2bC0zLjQ4LDQuMzZIMjEuNDZaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNMTkuNDcsMTUuNTZoNC42NWMxLjEsMCwyLC45LDIsMnYzLjIyaC04LjY1di0zLjIyYzAtMS4xLC45LTIsMi0yWiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMyIgZD0iTTQ3Ljg4LDE1LjU2aDQuNjVjMS4xLDAsMiwuOSwyLDJ2My4yMmgtOC42NXYtMy4yMmMwLTEuMSwuOS0yLDItMloiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTMiIGQ9Ik0zMy42NywxNS41Nmg0LjY1YzEuMSwwLDIsLjksMiwydjMuMjJoLTguNjV2LTMuMjJjMC0xLjEsLjktMiwyLTJaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNNTQuNTMsMjcuOTJIMTcuNDdjMCwuNTMsLjE4LDEuMDUsLjUxLDEuNDZsMy40OCw0LjM2aDI5LjA3bDMuNDgtNC4zNmMuMzMtLjQyLC41MS0uOTMsLjUxLTEuNDZaIi8+CiAgICAgIDwvZz4KICAgIDwvZz4KICA8L2c+Cjwvc3ZnPg==',
  'wB': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZkZmI1OwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNmNGMzOGU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogI2ZmZjJkNDsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNMTkuNjgsNDEuNGMwLDkuMDEsNy4zMSwxNi4zMiwxNi4zMiwxNi4zMnMxNi4zMi03LjMxLDE2LjMyLTE2LjMyUzM2LDE0LjM5LDM2LDE0LjM5YzAsMC0xNi4zMiwxOC0xNi4zMiwyNy4wMVoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01MS44MSwzOC4yN2MtMS40Nyw2Ljk0LTcuOTksMTIuMTctMTUuODEsMTIuMTdzLTE0LjM0LTUuMjMtMTUuODEtMTIuMTdjLS4zMywxLjEyLS41MiwyLjE4LS41MiwzLjEzLDAsOS4wMSw3LjMxLDE2LjMyLDE2LjMyLDE2LjMyczE2LjMyLTcuMzEsMTYuMzItMTYuMzJjMC0uOTUtLjE5LTIuMDEtLjUyLTMuMTNaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNTMuOCw1Ny43OGwtMS45MS0xLjgzYy0uODctLjg0LTIuMDQtMS4zMS0zLjI1LTEuMzFIMjMuMzVjLTEuMjEsMC0yLjM4LC40Ny0zLjI1LDEuMzFsLTEuOTEsMS44M2MtLjExLC4xMS0uMjEsLjIyLS4yOSwuMzRINTQuMWMtLjA5LS4xMi0uMTgtLjI0LS4yOS0uMzRaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMTcuNDcsNjIuMzNjMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3SDUzLjM1Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi44NWMwLS40OS0uMTUtLjk2LS40My0xLjM1SDE3LjljLS4yOCwuMzktLjQzLC44Ni0uNDMsMS4zNXYyLjg1WiIvPgogICAgICAgIDxjaXJjbGUgY2xhc3M9ImNscy0zIiBjeD0iMzYiIGN5PSIxNC4zOSIgcj0iNS44OSIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTM2LDM0Ljk0YzMuODgsMCw3LjQ4LDEuMzIsMTAuNDksMy42LC45LC42OCwyLjExLS4zNCwxLjYxLTEuMzUtMi45Ny02LjAzLTcuMjktOS44My0xMi4xLTkuODNzLTkuMTMsMy44LTEyLjEsOS44M2MtLjUsMS4wMSwuNzEsMi4wMywxLjYxLDEuMzUsMy4wMS0yLjI3LDYuNjEtMy42LDEwLjQ5LTMuNloiLz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'wN': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZkZmI1OwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNmNGMzOGU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogI2ZmZjJkNDsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNTUuMjMsNTcuNjJsLTMuMjctMy4xNEgyMi44OWwtMy4yNywzLjE0Yy0uMDUsLjA1LS4wOSwuMTEtLjEzLC4xNkg1NS4zN2MtLjA1LS4wNS0uMDgtLjExLS4xMy0uMTZaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMTguOSw2Mi4xN2MwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTQuNzhjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjU3LS4yMi0xLjExLS41OS0xLjU0SDE5LjQ5Yy0uMzcsLjQzLS41OSwuOTctLjU5LDEuNTR2Mi44NVoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTMiIGQ9Ik00Ni43NCwxNy4zOWMtNS40Ny00LjYyLTEzLjktMy44NC0xOS4yLS40MmgwYy0yLjk3LDEuOTMtMy41OSw1LjA5LTMuNTksNS4wOWwtMS4zMiw0LjI5Yy0uMzMsMS4wNi0uOSwyLjAyLTEuNjcsMi44MWwtMy44NSwzLjkzYy0xLjY3LDEuNzEtMS4zMiw0LjUyLC43MSw1Ljc3bC43OCwuNDJjMS41NiwuODYsMy40NiwuODMsNS0uMDYsLjgxLS41NSwxLjgyLS42NywyLjc2LS4zOSw1LjI3LDEuNTYsOS41Mi0yLjY3LDkuNTItMi42Ny0uNDUsNC43Ni0yLjk0LDYuMDUtNC44Myw3LjA0LTguMjksNC4zMi04LjE1LDExLjI5LTguMTUsMTEuMjloMjkuMDdjNi4xLTIxLjE5LDEuMDUtMzEuOC01LjIzLTM3LjA5WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMyIgZD0iTTMyLjYsOS4zMmMtLjU4LS44MS0xLjc2LS44OS0yLjQzLS4xNC0xLjM2LDEuNTEtMi45Myw0LjM1LS45Niw4LjQ1bDguOC0uNzItNS40MS03LjU4WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTMzLjc0LDIzLjk4Yy0uMDQtLjUzLS40Ny0uOTYtMS0xLTEuMDQtLjA5LTIuMTUsLjI5LTIuOTksMS4xMy0uODQsLjg0LTEuMjIsMS45NC0xLjEzLDIuOTksLjA0LC41MywuNDcsLjk2LDEsMSwxLjA0LC4wOSwyLjE1LS4yOSwyLjk5LTEuMTMsLjg0LS44NCwxLjIyLTEuOTQsMS4xMy0yLjk5WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTM3LjQzLDUwLjgxYy00LjM3LDAtOC40Ni0xLjExLTExLjk3LTMuMDQtMi42MywzLjQ1LTIuNTcsNi43Mi0yLjU3LDYuNzJoMjkuMDdjMS4wNy0zLjcyLDEuNzktNy4xMiwyLjIzLTEwLjIxLTQuMjcsNC4wMy0xMC4yLDYuNTQtMTYuNzcsNi41NFoiLz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'wP': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZkZmI1OwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNmNGMzOGU7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogI2ZmZjJkNDsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNDkuNjksNTcuMzNsLTkuMTMtMTQuNDJoLTkuMTFsLTkuMTMsMTQuNDJjLS4xMiwuMi0uMjMsLjQtLjMyLC42MWgyOC4wMWMtLjA5LS4yMS0uMTktLjQyLS4zMi0uNjFaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMjEuNTgsNTkuODR2Mi40OWMwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdoMjYuNDhjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjQ5YzAtLjEyLS4wMi0uMjQtLjAzLS4zNi0uMDQtLjUzLS4xNy0xLjA1LS4zOC0xLjU0SDIxLjk5Yy0uMjEsLjQ5LS4zNCwxLjAxLS4zOCwxLjU0LDAsLjEyLS4wMywuMjQtLjAzLC4zNloiLz4KICAgICAgICA8Y2lyY2xlIGNsYXNzPSJjbHMtMyIgY3g9IjM2IiBjeT0iMzIuMzQiIHI9IjEwLjQ0Ii8+CiAgICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIyNi45NSIgeT0iNDAuNSIgd2lkdGg9IjE4LjExIiBoZWlnaHQ9IjYuMDUiIHJ4PSIyIiByeT0iMiIvPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'bK': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjOWMzZDI5OwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNiYjU5Mzg7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogI2QxNzc0YjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMzMuOTMsOC41aDQuMTNjMS4xLDAsMiwuOSwyLDJWMjcuODJoLTguMTNWMTAuNWMwLTEuMSwuOS0yLDItMloiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTMiIGQ9Ik0zNiwyNy4xNmMtNy4yOCwwLTEzLjgsMS4zMi0xOC4yNiwzLjQyLTEuMjcsLjYtMS45MywyLjAyLTEuNTgsMy4zOGw1LjMsMjAuNjhoMjkuMDdsNS4zLTIwLjY4Yy4zNS0xLjM2LS4zMS0yLjc4LTEuNTgtMy4zOC00LjQ1LTIuMS0xMC45OC0zLjQyLTE4LjI2LTMuNDJaIi8+CiAgICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIzMS45MyIgeT0iOS4yNiIgd2lkdGg9IjguMTMiIGhlaWdodD0iMTkuMzIiIHJ4PSIyIiByeT0iMiIgdHJhbnNmb3JtPSJ0cmFuc2xhdGUoNTQuOTMgLTE3LjA3KSByb3RhdGUoOTApIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0yIiBkPSJNMzYsNDkuMzVjLTYuMTYsMC0xMS45NC0xLjUzLTE2Ljk3LTQuMjFsMi40NCw5LjUxaDI5LjA3bDIuNDQtOS41MWMtNS4wMywyLjY4LTEwLjgxLDQuMjEtMTYuOTcsNC4yMVoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTMiIGQ9Ik01My44LDU3Ljc4bC0zLjI3LTMuMTRIMjEuNDdsLTMuMjcsMy4xNGMtLjA1LC4wNS0uMDksLjExLS4xMywuMTZINTMuOTRjLS4wNS0uMDUtLjA4LS4xMS0uMTMtLjE2WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTE3LjQ3LDYyLjMzYzAsLjY1LC41MywxLjE3LDEuMTcsMS4xN0g1My4zNWMuNjUsMCwxLjE3LS41MywxLjE3LTEuMTd2LTIuODVjMC0uNTctLjIyLTEuMTEtLjU5LTEuNTRIMTguMDZjLS4zNywuNDMtLjU5LC45Ny0uNTksMS41NHYyLjg1WiIvPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'bQ': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjOWMzZDI5OwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNiYjU5Mzg7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogI2QxNzc0YjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNDguNzksMjcuNzFjMCw3LjA2LTUuNzMsMTIuNzktMTIuNzksMTIuNzlzLTEyLjc5LTUuNzMtMTIuNzktMTIuNzksNS43My05Ljg1LDEyLjc5LTkuODUsMTIuNzksMi43OSwxMi43OSw5Ljg1WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMyIgZD0iTTU4Ljg1LDI3LjY3Yy0yLjkyLTIuODctMTAuODItNy42Ny0yMi44NSw3LjAyLTEyLjAzLTE0LjY5LTE5LjkyLTkuODktMjIuODUtNy4wMi0uODIsLjgtMS4wNywyLjAyLS42NiwzLjFsOC45NywyMy44OGgyOS4wN2w4Ljk3LTIzLjg4Yy40LTEuMDcsLjE2LTIuMjktLjY2LTMuMVoiLz4KICAgICAgICA8Y2lyY2xlIGNsYXNzPSJjbHMtMyIgY3g9IjM2IiBjeT0iMTQuMzkiIHI9IjUuODkiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik0zNiw0OS4zNWMtNi43NSwwLTEzLjA2LTEuODQtMTguNDEtNS4wMmwzLjg4LDEwLjMxaDI5LjA3bDMuODgtMTAuMzFjLTUuMzUsMy4xOC0xMS42Niw1LjAyLTE4LjQxLDUuMDJaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNTMuOCw1Ny43OGwtMy4yNy0zLjE0SDIxLjQ3bC0zLjI3LDMuMTRjLS4wNSwuMDUtLjA5LC4xMS0uMTMsLjE2SDUzLjk0Yy0uMDUtLjA1LS4wOC0uMTEtLjEzLS4xNloiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik0xNy40OCw2Mi4zM2MwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTMuMzVjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjU3LS4yMi0xLjExLS41OS0xLjU0SDE4LjA2Yy0uMzcsLjQzLS41OSwuOTctLjU5LDEuNTR2Mi44NVoiLz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'bR': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjOWMzZDI5OwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNiYjU5Mzg7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogI2QxNzc0YjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNTMuOCw1Ny42MmwtMy4yNy0zLjE0SDIxLjQ2bC0zLjI3LDMuMTRjLS4xMSwuMTEtLjIxLC4yMi0uMjksLjM0SDU0LjA5Yy0uMDktLjEyLS4xOC0uMjQtLjI5LS4zNFoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik0xNy40Nyw2Mi4xN2MwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTMuMzVjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjQ5LS4xNS0uOTYtLjQzLTEuMzVIMTcuOWMtLjI4LC4zOS0uNDMsLjg2LS40MywxLjM1djIuODVaIi8+CiAgICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIyMS40NiIgeT0iMzMuNzQiIHdpZHRoPSIyOS4wNyIgaGVpZ2h0PSIyMC43NCIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMyIgZD0iTTIxLjQ2LDMzLjc0bC0zLjQ4LTQuMzZjLS4zMy0uNDItLjUxLS45My0uNTEtMS40NnYtNy4xNEg1NC41M3Y3LjE0YzAsLjUzLS4xOCwxLjA1LS41MSwxLjQ2bC0zLjQ4LDQuMzZIMjEuNDZaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNMTkuNDcsMTUuNTZoNC42NWMxLjEsMCwyLC45LDIsMnYzLjIyaC04LjY1di0zLjIyYzAtMS4xLC45LTIsMi0yWiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMyIgZD0iTTQ3Ljg4LDE1LjU2aDQuNjVjMS4xLDAsMiwuOSwyLDJ2My4yMmgtOC42NXYtMy4yMmMwLTEuMSwuOS0yLDItMloiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTMiIGQ9Ik0zMy42NywxNS41Nmg0LjY1YzEuMSwwLDIsLjksMiwydjMuMjJoLTguNjV2LTMuMjJjMC0xLjEsLjktMiwyLTJaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNNTQuNTMsMjcuOTJIMTcuNDdjMCwuNTMsLjE4LDEuMDUsLjUxLDEuNDZsMy40OCw0LjM2aDI5LjA3bDMuNDgtNC4zNmMuMzMtLjQyLC41MS0uOTMsLjUxLTEuNDZaIi8+CiAgICAgIDwvZz4KICAgIDwvZz4KICA8L2c+Cjwvc3ZnPg==',
  'bB': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjOWMzZDI5OwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNiYjU5Mzg7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogI2QxNzc0YjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNMTkuNjgsNDEuNGMwLDkuMDEsNy4zMSwxNi4zMiwxNi4zMiwxNi4zMnMxNi4zMi03LjMxLDE2LjMyLTE2LjMyUzM2LDE0LjM5LDM2LDE0LjM5YzAsMC0xNi4zMiwxOC0xNi4zMiwyNy4wMVoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik01MS44MSwzOC4yN2MtMS40Nyw2Ljk0LTcuOTksMTIuMTctMTUuODEsMTIuMTdzLTE0LjM0LTUuMjMtMTUuODEtMTIuMTdjLS4zMywxLjEyLS41MiwyLjE4LS41MiwzLjEzLDAsOS4wMSw3LjMxLDE2LjMyLDE2LjMyLDE2LjMyczE2LjMyLTcuMzEsMTYuMzItMTYuMzJjMC0uOTUtLjE5LTIuMDEtLjUyLTMuMTNaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNTMuOCw1Ny43OGwtMS45MS0xLjgzYy0uODctLjg0LTIuMDQtMS4zMS0zLjI1LTEuMzFIMjMuMzVjLTEuMjEsMC0yLjM4LC40Ny0zLjI1LDEuMzFsLTEuOTEsMS44M2MtLjExLC4xMS0uMjEsLjIyLS4yOSwuMzRINTQuMWMtLjA5LS4xMi0uMTgtLjI0LS4yOS0uMzRaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNMTcuNDcsNjIuMzNjMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3SDUzLjM1Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi44NWMwLS40OS0uMTUtLjk2LS40My0xLjM1SDE3LjljLS4yOCwuMzktLjQzLC44Ni0uNDMsMS4zNXYyLjg1WiIvPgogICAgICAgIDxjaXJjbGUgY2xhc3M9ImNscy0zIiBjeD0iMzYiIGN5PSIxNC4zOSIgcj0iNS44OSIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTM2LDM0Ljk0YzMuODgsMCw3LjQ4LDEuMzIsMTAuNDksMy42LC45LC42OCwyLjExLS4zNCwxLjYxLTEuMzUtMi45Ny02LjAzLTcuMjktOS44My0xMi4xLTkuODNzLTkuMTMsMy44LTEyLjEsOS44M2MtLjUsMS4wMSwuNzEsMi4wMywxLjYxLDEuMzUsMy4wMS0yLjI3LDYuNjEtMy42LDEwLjQ5LTMuNloiLz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'bN': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjOWMzZDI5OwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNiYjU5Mzg7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogI2QxNzc0YjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNTUuMjMsNTcuNjJsLTMuMjctMy4xNEgyMi44OWwtMy4yNywzLjE0Yy0uMDUsLjA1LS4wOSwuMTEtLjEzLC4xNkg1NS4zN2MtLjA1LS4wNS0uMDgtLjExLS4xMy0uMTZaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNMTguOSw2Mi4xN2MwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTQuNzhjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjU3LS4yMi0xLjExLS41OS0xLjU0SDE5LjQ5Yy0uMzcsLjQzLS41OSwuOTctLjU5LDEuNTR2Mi44NVoiLz4KICAgICAgICA8cGF0aCBjbGFzcz0iY2xzLTMiIGQ9Ik00Ni43NCwxNy4zOWMtNS40Ny00LjYyLTEzLjktMy44NC0xOS4yLS40MmgwYy0yLjk3LDEuOTMtMy41OSw1LjA5LTMuNTksNS4wOWwtMS4zMiw0LjI5Yy0uMzMsMS4wNi0uOSwyLjAyLTEuNjcsMi44MWwtMy44NSwzLjkzYy0xLjY3LDEuNzEtMS4zMiw0LjUyLC43MSw1Ljc3bC43OCwuNDJjMS41NiwuODYsMy40NiwuODMsNS0uMDYsLjgxLS41NSwxLjgyLS42NywyLjc2LS4zOSw1LjI3LDEuNTYsOS41Mi0yLjY3LDkuNTItMi42Ny0uNDUsNC43Ni0yLjk0LDYuMDUtNC44Myw3LjA0LTguMjksNC4zMi04LjE1LDExLjI5LTguMTUsMTEuMjloMjkuMDdjNi4xLTIxLjE5LDEuMDUtMzEuOC01LjIzLTM3LjA5WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMyIgZD0iTTMyLjYsOS4zMmMtLjU4LS44MS0xLjc2LS44OS0yLjQzLS4xNC0xLjM2LDEuNTEtMi45Myw0LjM1LS45Niw4LjQ1bDguOC0uNzItNS40MS03LjU4WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMSIgZD0iTTMzLjc0LDIzLjk4Yy0uMDQtLjUzLS40Ny0uOTYtMS0xLTEuMDQtLjA5LTIuMTUsLjI5LTIuOTksMS4xMy0uODQsLjg0LTEuMjIsMS45NC0xLjEzLDIuOTksLjA0LC41MywuNDcsLjk2LDEsMSwxLjA0LC4wOSwyLjE1LS4yOSwyLjk5LTEuMTMsLjg0LS44NCwxLjIyLTEuOTQsMS4xMy0yLjk5WiIvPgogICAgICAgIDxwYXRoIGNsYXNzPSJjbHMtMiIgZD0iTTM3LjQzLDUwLjgxYy00LjM3LDAtOC40Ni0xLjExLTExLjk3LTMuMDQtMi42MywzLjQ1LTIuNTcsNi43Mi0yLjU3LDYuNzJoMjkuMDdjMS4wNy0zLjcyLDEuNzktNy4xMiwyLjIzLTEwLjIxLTQuMjcsNC4wMy0xMC4yLDYuNTQtMTYuNzcsNi41NFoiLz4KICAgICAgPC9nPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'bP': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjOWMzZDI5OwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICNiYjU5Mzg7CiAgICAgIH0KCiAgICAgIC5jbHMtMyB7CiAgICAgICAgZmlsbDogI2QxNzc0YjsKICAgICAgfQoKICAgICAgLmNscy00IHsKICAgICAgICBmaWxsOiAjMWExYTFhOwogICAgICAgIG9wYWNpdHk6IDA7CiAgICAgIH0KICAgIDwvc3R5bGU+CiAgPC9kZWZzPgogIDxnIGlkPSJSb3VnaCI+CiAgICA8Zz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy00IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPGc+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0zIiBkPSJNNDkuNjksNTcuMzNsLTkuMTMtMTQuNDJoLTkuMTFsLTkuMTMsMTQuNDJjLS4xMiwuMi0uMjMsLjQtLjMyLC42MWgyOC4wMWMtLjA5LS4yMS0uMTktLjQyLS4zMi0uNjFaIi8+CiAgICAgICAgPHBhdGggY2xhc3M9ImNscy0xIiBkPSJNMjEuNTgsNTkuODR2Mi40OWMwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdoMjYuNDhjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjQ5YzAtLjEyLS4wMi0uMjQtLjAzLS4zNi0uMDQtLjUzLS4xNy0xLjA1LS4zOC0xLjU0SDIxLjk5Yy0uMjEsLjQ5LS4zNCwxLjAxLS4zOCwxLjU0LDAsLjEyLS4wMywuMjQtLjAzLC4zNloiLz4KICAgICAgICA8Y2lyY2xlIGNsYXNzPSJjbHMtMyIgY3g9IjM2IiBjeT0iMzIuMzQiIHI9IjEwLjQ0Ii8+CiAgICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIyNi45NSIgeT0iNDAuNSIgd2lkdGg9IjE4LjExIiBoZWlnaHQ9IjYuMDUiIHJ4PSIyIiByeT0iMiIvPgogICAgICA8L2c+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
};

const PIECES_RHOSGFX_FLAT = {
  'wK': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICMxYTFhMWE7CiAgICAgICAgb3BhY2l0eTogMDsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01NC4yNiwzMC41OGMtMy42LTEuNy04LjU3LTIuODctMTQuMTktMy4yNnYtNC4zM2gzLjZjMS4xLDAsMi0uOSwyLTJ2LTQuMTNjMC0xLjEtLjktMi0yLTJoLTMuNnYtNC4zNmMwLTEuMS0uOS0yLTItMmgtNC4xM2MtMS4xLDAtMiwuOS0yLDJ2NC4zNmgtMy42Yy0xLjEsMC0yLC45LTIsMnY0LjEzYzAsMS4xLC45LDIsMiwyaDMuNnY0LjMzYy01LjYyLC4zOS0xMC41OSwxLjU3LTE0LjE5LDMuMjYtMS4yNywuNi0xLjkzLDIuMDItMS41OCwzLjM4bDUuMywyMC42OGgwcy0zLjI3LDMuMTQtMy4yNywzLjE0Yy0uMDUsLjA1LS4wOSwuMTEtLjEzLC4xNi0uMzcsLjQzLS41OSwuOTctLjU5LDEuNTR2Mi44NWMwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTMuMzVjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjU3LS4yMi0xLjExLS41OS0xLjU0LS4wNS0uMDUtLjA4LS4xMS0uMTMtLjE2bC0zLjI2LTMuMTYsNS4zLTIwLjY2Yy4zNS0xLjM2LS4zMS0yLjc4LTEuNTgtMy4zOFoiLz4KICAgIDwvZz4KICA8L2c+Cjwvc3ZnPg==',
  'wQ': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICMxYTFhMWE7CiAgICAgICAgb3BhY2l0eTogMDsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01OC44NSwyNy42N2MtMS43NS0xLjcyLTUuMjctNC4xMi0xMC4zOC0yLjY0LS45Ni0zLjgtNC4wNC01LjkxLTguMDYtNi43NCwuOTItMS4wNCwxLjQ4LTIuNCwxLjQ4LTMuOSwwLTMuMjUtMi42My01Ljg5LTUuODktNS44OXMtNS44OSwyLjYzLTUuODksNS44OWMwLDEuNSwuNTYsMi44NiwxLjQ4LDMuOS00LjAyLC44My03LjEsMi45NS04LjA2LDYuNzQtNS4xMi0xLjQ3LTguNjQsLjkzLTEwLjM4LDIuNjQtLjgyLC44LTEuMDcsMi4wMi0uNjYsMy4xbDguOTcsMjMuODhoMGwtMy4yNywzLjE0cy0uMDksLjExLS4xMywuMTZoMGMtLjM3LC40My0uNTksLjk3LS41OSwxLjU0djIuODVjMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3SDUzLjM1Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi44NWMwLS41Ny0uMjItMS4xMS0uNTktMS41NGgwYy0uMDUtLjA1LS4wOC0uMTEtLjEzLS4xNmwtMy4yNy0zLjE0aDBsOC45Ny0yMy44OGMuNC0xLjA3LC4xNi0yLjI5LS42Ni0zLjFaIi8+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'wR': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICMxYTFhMWE7CiAgICAgICAgb3BhY2l0eTogMDsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01Mi41MywxNS41NmgtNC42NWMtMS4xLDAtMiwuOS0yLDJ2My4yMmgtNS41NXYtMy4yMmMwLTEuMS0uOS0yLTItMmgtNC42NWMtMS4xLDAtMiwuOS0yLDJ2My4yMmgtNS41NXYtMy4yMmMwLTEuMS0uOS0yLTItMmgtNC42NWMtMS4xLDAtMiwuOS0yLDJ2MTAuMzVjMCwuNTMsLjE4LDEuMDUsLjUxLDEuNDZsMy40OCw0LjM2djIwLjc0aDBsLTMuMjcsMy4xNGMtLjExLC4xMS0uMjEsLjIyLS4yOSwuMzQtLjI4LC4zOS0uNDMsLjg2LS40MywxLjM1djIuODVjMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3SDUzLjM1Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi44NWMwLS40OS0uMTUtLjk2LS40My0xLjM1LS4wOS0uMTItLjE4LS4yNC0uMjktLjM0bC0zLjI3LTMuMTRoMHYtMjAuNzRoMGwzLjQ4LTQuMzZjLjMzLS40MiwuNTEtLjkzLC41MS0xLjQ2di0xMC4zNWMwLTEuMS0uOS0yLTItMloiLz4KICAgIDwvZz4KICA8L2c+Cjwvc3ZnPg==',
  'wB': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICMxYTFhMWE7CiAgICAgICAgb3BhY2l0eTogMDsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01NC4xLDU4LjEzYy0uMDktLjEyLS4xOC0uMjQtLjI5LS4zNGwtMS45MS0xLjgzYy0uODctLjg0LTIuMDQtMS4zMS0zLjI1LTEuMzFoLTMuMTNjNC4xMi0yLjk2LDYuODEtNy43OSw2LjgxLTEzLjI1LDAtNi4xOS03LjY5LTE2LjYxLTEyLjUxLTIyLjUzLDEuMjctMS4wOCwyLjA3LTIuNjgsMi4wNy00LjQ4LDAtMy4yNS0yLjYzLTUuODktNS44OS01Ljg5cy01Ljg5LDIuNjMtNS44OSw1Ljg5YzAsMS44LC44MSwzLjQsMi4wNyw0LjQ4LTQuODIsNS45My0xMi41MSwxNi4zNS0xMi41MSwyMi41MywwLDUuNDYsMi42OSwxMC4yOCw2LjgxLDEzLjI1aC0zLjEzYy0xLjIxLDAtMi4zOCwuNDctMy4yNSwxLjMxbC0xLjkxLDEuODNjLS4xMSwuMTEtLjIxLC4yMi0uMjksLjM0LS4yOCwuMzktLjQzLC44Ni0uNDMsMS4zNXYyLjg1YzAsLjY1LC41MywxLjE3LDEuMTcsMS4xN0g1My4zNWMuNjUsMCwxLjE3LS41MywxLjE3LTEuMTd2LTIuODVjMC0uNDktLjE1LS45Ni0uNDMtMS4zNVptLTE4LjEtMjIuNjRjLTMuMzIsMC02LjQsMS4xMy04Ljk4LDMuMDgtLjc3LC41OC0xLjgtLjI5LTEuMzgtMS4xNiwyLjU0LTUuMTYsNi4yNC04LjQxLDEwLjM2LTguNDFzNy44MiwzLjI1LDEwLjM2LDguNDFjLjQyLC44Ni0uNjEsMS43NC0xLjM4LDEuMTYtMi41OC0xLjk1LTUuNjYtMy4wOC04Ljk4LTMuMDhaIi8+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'wN': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICMxYTFhMWE7CiAgICAgICAgb3BhY2l0eTogMDsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01NS4zNyw1Ny43OGMtLjA1LS4wNS0uMDgtLjExLS4xMy0uMTZsLTMuMjYtMy4xNmM2LjA5LTIxLjE4LDEuMDQtMzEuNzctNS4yMy0zNy4wNy0yLjk5LTIuNTMtNi44Ny0zLjQzLTEwLjY0LTMuMThsLTMuNDktNC45Yy0uNTgtLjgxLTEuNzYtLjg5LTIuNDMtLjE0LTEuMjEsMS4zNC0yLjU4LDMuNzQtMS40OSw3LjEzLS40LC4yMS0uNzgsLjQzLTEuMTUsLjY3aDBjLTIuOTcsMS45My0zLjU5LDUuMDktMy41OSw1LjA5bC0xLjMyLDQuMjljLS4zMywxLjA2LS45LDIuMDItMS42NywyLjgxbC0zLjg1LDMuOTNjLTEuNjcsMS43MS0xLjMyLDQuNTIsLjcxLDUuNzdsLjc4LC40MmMxLjU2LC44NiwzLjQ2LC44Myw1LS4wNiwuODEtLjU1LDEuODItLjY3LDIuNzYtLjM5LDUuMjcsMS41Niw5LjUyLTIuNjcsOS41Mi0yLjY3LS40NSw0Ljc2LTIuOTQsNi4wNS00LjgzLDcuMDQtOC4yOSw0LjMyLTguMTUsMTEuMjktOC4xNSwxMS4yOWgwcy0zLjI3LDMuMTQtMy4yNywzLjE0Yy0uMDUsLjA1LS4wOSwuMTEtLjEzLC4xNi0uMzcsLjQzLS41OSwuOTctLjU5LDEuNTR2Mi44NWMwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTQuNzhjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjU3LS4yMi0xLjExLS41OS0xLjU0Wm0tMjIuNzUtMzAuODJjLS44NCwuODQtMS45NCwxLjIyLTIuOTksMS4xMy0uNTMtLjA0LS45Ni0uNDctMS0xLS4wOS0xLjA0LC4yOS0yLjE1LDEuMTMtMi45OXMxLjk0LTEuMjIsMi45OS0xLjEzYy41MywuMDQsLjk2LC40NywxLDEsLjA5LDEuMDQtLjI5LDIuMTUtMS4xMywyLjk5WiIvPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'wP': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBmaWxsOiAjZmZmOwogICAgICB9CgogICAgICAuY2xzLTIgewogICAgICAgIGZpbGw6ICMxYTFhMWE7CiAgICAgICAgb3BhY2l0eTogMDsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cGF0aCBjbGFzcz0iY2xzLTEiIGQ9Ik01MC4zOSw1OS40OGMtLjA0LS41My0uMTctMS4wNS0uMzgtMS41NC0uMDktLjIxLS4xOS0uNDItLjMyLS42MWwtNi44My0xMC43OGguMTljMS4xLDAsMi0uOSwyLTJ2LTIuMDVjMC0xLjEtLjktMi0yLTJoLS41NWMyLjQtMS45MSwzLjk0LTQuODUsMy45NC04LjE2LDAtNS43Ny00LjY3LTEwLjQ0LTEwLjQ0LTEwLjQ0cy0xMC40NCw0LjY3LTEwLjQ0LDEwLjQ0YzAsMy4zLDEuNTQsNi4yNSwzLjk0LDguMTZoLS41NWMtMS4xLDAtMiwuOS0yLDJ2Mi4wNWMwLDEuMSwuOSwyLDIsMmguMTlsLTYuODMsMTAuNzhjLS4xMiwuMi0uMjMsLjQtLjMyLC42MS0uMjEsLjQ5LS4zNCwxLjAxLS4zOCwxLjU0LDAsLjEyLS4wMywuMjQtLjAzLC4zNnYyLjQ5YzAsLjY1LC41MywxLjE3LDEuMTcsMS4xN2gyNi40OGMuNjUsMCwxLjE3LS41MywxLjE3LTEuMTd2LTIuNDljMC0uMTItLjAyLS4yNC0uMDMtLjM2WiIvPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'bK': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTEsIC5jbHMtMiB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik01NC4yNiwzMC41OGMtMy42LTEuNy04LjU3LTIuODctMTQuMTktMy4yNnYtNC4zM2gzLjZjMS4xLDAsMi0uOSwyLTJ2LTQuMTNjMC0xLjEtLjktMi0yLTJoLTMuNnYtNC4zNmMwLTEuMS0uOS0yLTItMmgtNC4xM2MtMS4xLDAtMiwuOS0yLDJ2NC4zNmgtMy42Yy0xLjEsMC0yLC45LTIsMnY0LjEzYzAsMS4xLC45LDIsMiwyaDMuNnY0LjMzYy01LjYyLC4zOS0xMC41OSwxLjU3LTE0LjE5LDMuMjYtMS4yNywuNi0xLjkzLDIuMDItMS41OCwzLjM4bDUuMywyMC42OGgwcy0zLjI3LDMuMTQtMy4yNywzLjE0Yy0uMDUsLjA1LS4wOSwuMTEtLjEzLC4xNi0uMzcsLjQzLS41OSwuOTctLjU5LDEuNTR2Mi44NWMwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTMuMzVjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjU3LS4yMi0xLjExLS41OS0xLjU0LS4wNS0uMDUtLjA4LS4xMS0uMTMtLjE2bC0zLjI2LTMuMTYsNS4zLTIwLjY2Yy4zNS0xLjM2LS4zMS0yLjc4LTEuNTgtMy4zOFoiLz4KICAgIDwvZz4KICA8L2c+Cjwvc3ZnPg==',
  'bQ': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTEsIC5jbHMtMiB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik01OC44NSwyNy42N2MtMS43NS0xLjcyLTUuMjctNC4xMi0xMC4zOC0yLjY0LS45Ni0zLjgtNC4wNC01LjkxLTguMDYtNi43NCwuOTItMS4wNCwxLjQ4LTIuNCwxLjQ4LTMuOSwwLTMuMjUtMi42My01Ljg5LTUuODktNS44OXMtNS44OSwyLjYzLTUuODksNS44OWMwLDEuNSwuNTYsMi44NiwxLjQ4LDMuOS00LjAyLC44My03LjEsMi45NS04LjA2LDYuNzQtNS4xMi0xLjQ3LTguNjQsLjkzLTEwLjM4LDIuNjQtLjgyLC44LTEuMDcsMi4wMi0uNjYsMy4xbDguOTcsMjMuODhoMGwtMy4yNywzLjE0cy0uMDksLjExLS4xMywuMTZoMGMtLjM3LC40My0uNTksLjk3LS41OSwxLjU0djIuODVjMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3SDUzLjM1Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi44NWMwLS41Ny0uMjItMS4xMS0uNTktMS41NGgwYy0uMDUtLjA1LS4wOC0uMTEtLjEzLS4xNmwtMy4yNy0zLjE0aDBsOC45Ny0yMy44OGMuNC0xLjA3LC4xNi0yLjI5LS42Ni0zLjFaIi8+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'bR': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTEsIC5jbHMtMiB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik01Mi41MywxNS41NmgtNC42NWMtMS4xLDAtMiwuOS0yLDJ2My4yMmgtNS41NXYtMy4yMmMwLTEuMS0uOS0yLTItMmgtNC42NWMtMS4xLDAtMiwuOS0yLDJ2My4yMmgtNS41NXYtMy4yMmMwLTEuMS0uOS0yLTItMmgtNC42NWMtMS4xLDAtMiwuOS0yLDJ2MTAuMzVjMCwuNTMsLjE4LDEuMDUsLjUxLDEuNDZsMy40OCw0LjM2djIwLjc0aDBsLTMuMjcsMy4xNGMtLjExLC4xMS0uMjEsLjIyLS4yOSwuMzQtLjI4LC4zOS0uNDMsLjg2LS40MywxLjM1djIuODVjMCwuNjUsLjUzLDEuMTcsMS4xNywxLjE3SDUzLjM1Yy42NSwwLDEuMTctLjUzLDEuMTctMS4xN3YtMi44NWMwLS40OS0uMTUtLjk2LS40My0xLjM1LS4wOS0uMTItLjE4LS4yNC0uMjktLjM0bC0zLjI3LTMuMTRoMHYtMjAuNzRoMGwzLjQ4LTQuMzZjLjMzLS40MiwuNTEtLjkzLC41MS0xLjQ2di0xMC4zNWMwLTEuMS0uOS0yLTItMloiLz4KICAgIDwvZz4KICA8L2c+Cjwvc3ZnPg==',
  'bB': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTEsIC5jbHMtMiB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik01NC4xLDU4LjEzYy0uMDktLjEyLS4xOC0uMjQtLjI5LS4zNGwtMS45MS0xLjgzYy0uODctLjg0LTIuMDQtMS4zMS0zLjI1LTEuMzFoLTMuMTNjNC4xMi0yLjk2LDYuODEtNy43OSw2LjgxLTEzLjI1LDAtNi4xOS03LjY5LTE2LjYxLTEyLjUxLTIyLjUzLDEuMjctMS4wOCwyLjA3LTIuNjgsMi4wNy00LjQ4LDAtMy4yNS0yLjYzLTUuODktNS44OS01Ljg5cy01Ljg5LDIuNjMtNS44OSw1Ljg5YzAsMS44LC44MSwzLjQsMi4wNyw0LjQ4LTQuODIsNS45My0xMi41MSwxNi4zNS0xMi41MSwyMi41MywwLDUuNDYsMi42OSwxMC4yOCw2LjgxLDEzLjI1aC0zLjEzYy0xLjIxLDAtMi4zOCwuNDctMy4yNSwxLjMxbC0xLjkxLDEuODNjLS4xMSwuMTEtLjIxLC4yMi0uMjksLjM0LS4yOCwuMzktLjQzLC44Ni0uNDMsMS4zNXYyLjg1YzAsLjY1LC41MywxLjE3LDEuMTcsMS4xN0g1My4zNWMuNjUsMCwxLjE3LS41MywxLjE3LTEuMTd2LTIuODVjMC0uNDktLjE1LS45Ni0uNDMtMS4zNVptLTE4LjEtMjIuNjRjLTMuMzIsMC02LjQsMS4xMy04Ljk4LDMuMDgtLjc3LC41OC0xLjgtLjI5LTEuMzgtMS4xNiwyLjU0LTUuMTYsNi4yNC04LjQxLDEwLjM2LTguNDFzNy44MiwzLjI1LDEwLjM2LDguNDFjLjQyLC44Ni0uNjEsMS43NC0xLjM4LDEuMTYtMi41OC0xLjk1LTUuNjYtMy4wOC04Ljk4LTMuMDhaIi8+CiAgICA8L2c+CiAgPC9nPgo8L3N2Zz4=',
  'bN': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTEsIC5jbHMtMiB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik01NS4zNyw1Ny43OGMtLjA1LS4wNS0uMDgtLjExLS4xMy0uMTZsLTMuMjYtMy4xNmM2LjA5LTIxLjE4LDEuMDQtMzEuNzctNS4yMy0zNy4wNy0yLjk5LTIuNTMtNi44Ny0zLjQzLTEwLjY0LTMuMThsLTMuNDktNC45Yy0uNTgtLjgxLTEuNzYtLjg5LTIuNDMtLjE0LTEuMjEsMS4zNC0yLjU4LDMuNzQtMS40OSw3LjEzLS40LC4yMS0uNzgsLjQzLTEuMTUsLjY3aDBjLTIuOTcsMS45My0zLjU5LDUuMDktMy41OSw1LjA5bC0xLjMyLDQuMjljLS4zMywxLjA2LS45LDIuMDItMS42NywyLjgxbC0zLjg1LDMuOTNjLTEuNjcsMS43MS0xLjMyLDQuNTIsLjcxLDUuNzdsLjc4LC40MmMxLjU2LC44NiwzLjQ2LC44Myw1LS4wNiwuODEtLjU1LDEuODItLjY3LDIuNzYtLjM5LDUuMjcsMS41Niw5LjUyLTIuNjcsOS41Mi0yLjY3LS40NSw0Ljc2LTIuOTQsNi4wNS00LjgzLDcuMDQtOC4yOSw0LjMyLTguMTUsMTEuMjktOC4xNSwxMS4yOWgwcy0zLjI3LDMuMTQtMy4yNywzLjE0Yy0uMDUsLjA1LS4wOSwuMTEtLjEzLC4xNi0uMzcsLjQzLS41OSwuOTctLjU5LDEuNTR2Mi44NWMwLC42NSwuNTMsMS4xNywxLjE3LDEuMTdINTQuNzhjLjY1LDAsMS4xNy0uNTMsMS4xNy0xLjE3di0yLjg1YzAtLjU3LS4yMi0xLjExLS41OS0xLjU0Wm0tMjIuNzUtMzAuODJjLS44NCwuODQtMS45NCwxLjIyLTIuOTksMS4xMy0uNTMtLjA0LS45Ni0uNDctMS0xLS4wOS0xLjA0LC4yOS0yLjE1LDEuMTMtMi45OXMxLjk0LTEuMjIsMi45OS0xLjEzYy41MywuMDQsLjk2LC40NywxLDEsLjA5LDEuMDQtLjI5LDIuMTUtMS4xMywyLjk5WiIvPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
  'bP': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA3MiA3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIj4KICA8ZGVmcz4KICAgIDxzdHlsZT4KICAgICAgLmNscy0xIHsKICAgICAgICBvcGFjaXR5OiAwOwogICAgICB9CgogICAgICAuY2xzLTEsIC5jbHMtMiB7CiAgICAgICAgZmlsbDogIzFhMWExYTsKICAgICAgfQogICAgPC9zdHlsZT4KICA8L2RlZnM+CiAgPGcgaWQ9IlJvdWdoIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cGF0aCBjbGFzcz0iY2xzLTIiIGQ9Ik01MC4zOSw1OS40OGMtLjA0LS41My0uMTctMS4wNS0uMzgtMS41NC0uMDktLjIxLS4xOS0uNDItLjMyLS42MWwtNi44My0xMC43OGguMTljMS4xLDAsMi0uOSwyLTJ2LTIuMDVjMC0xLjEtLjktMi0yLTJoLS41NWMyLjQtMS45MSwzLjk0LTQuODUsMy45NC04LjE2LDAtNS43Ny00LjY3LTEwLjQ0LTEwLjQ0LTEwLjQ0cy0xMC40NCw0LjY3LTEwLjQ0LDEwLjQ0YzAsMy4zLDEuNTQsNi4yNSwzLjk0LDguMTZoLS41NWMtMS4xLDAtMiwuOS0yLDJ2Mi4wNWMwLDEuMSwuOSwyLDIsMmguMTlsLTYuODMsMTAuNzhjLS4xMiwuMi0uMjMsLjQtLjMyLC42MS0uMjEsLjQ5LS4zNCwxLjAxLS4zOCwxLjU0LDAsLjEyLS4wMywuMjQtLjAzLC4zNnYyLjQ5YzAsLjY1LC41MywxLjE3LDEuMTcsMS4xN2gyNi40OGMuNjUsMCwxLjE3LS41MywxLjE3LTEuMTd2LTIuNDljMC0uMTItLjAyLS4yNC0uMDMtLjM2WiIvPgogICAgPC9nPgogIDwvZz4KPC9zdmc+',
};

const BOARDS_RHOSGFX = {
  'blue': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA1NzYgNTc2IiB3aWR0aD0iNTc2IiBoZWlnaHQ9IjU3NiI+CiAgPGRlZnM+CiAgICA8c3R5bGU+CiAgICAgIC5jbHMtMSB7CiAgICAgICAgZmlsbDogI2ZmZjsKICAgICAgfQoKICAgICAgLmNscy0yIHsKICAgICAgICBmaWxsOiAjOTZkYmZmOwogICAgICB9CiAgICA8L3N0eWxlPgogIDwvZGVmcz4KICA8ZyBpZD0iQm9hcmRzIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHk9IjcyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSI3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iNzIiIHk9IjcyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIxNDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjE0NCIgeT0iNzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjIxNiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMjE2IiB5PSI3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMjg4IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIyODgiIHk9IjcyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjM2MCIgeT0iNzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHk9IjE0NCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeT0iMjE2IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSI3MiIgeT0iMTQ0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSI3MiIgeT0iMjE2IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIxNDQiIHk9IjE0NCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMTQ0IiB5PSIyMTYiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjIxNiIgeT0iMTQ0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIyMTYiIHk9IjIxNiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMjg4IiB5PSIxNDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjI4OCIgeT0iMjE2IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIzNjAiIHk9IjE0NCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMzYwIiB5PSIyMTYiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjQzMiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iNDMyIiB5PSI3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iNTA0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSI1MDQiIHk9IjcyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSI0MzIiIHk9IjE0NCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iNDMyIiB5PSIyMTYiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjUwNCIgeT0iMTQ0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSI1MDQiIHk9IjIxNiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeT0iMjg4IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB5PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjcyIiB5PSIyODgiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjcyIiB5PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjE0NCIgeT0iMjg4IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIxNDQiIHk9IjM2MCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMjE2IiB5PSIyODgiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjIxNiIgeT0iMzYwIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIyODgiIHk9IjI4OCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMjg4IiB5PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjM2MCIgeT0iMjg4IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIzNjAiIHk9IjM2MCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeT0iNDMyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB5PSI1MDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjcyIiB5PSI0MzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjcyIiB5PSI1MDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjE0NCIgeT0iNDMyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIxNDQiIHk9IjUwNCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMjE2IiB5PSI0MzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjIxNiIgeT0iNTA0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIyODgiIHk9IjQzMiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMjg4IiB5PSI1MDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjM2MCIgeT0iNDMyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIzNjAiIHk9IjUwNCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iNDMyIiB5PSIyODgiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjQzMiIgeT0iMzYwIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSI1MDQiIHk9IjI4OCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iNTA0IiB5PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjQzMiIgeT0iNDMyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSI0MzIiIHk9IjUwNCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iNTA0IiB5PSI0MzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjUwNCIgeT0iNTA0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgIDwvZz4KICA8L2c+Cjwvc3ZnPg==',
  'brown': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA1NzYgNTc2IiB3aWR0aD0iNTc2IiBoZWlnaHQ9IjU3NiI+CiAgPGRlZnM+CiAgICA8c3R5bGU+CiAgICAgIC5jbHMtMSB7CiAgICAgICAgZmlsbDogI2RlOTI1YTsKICAgICAgfQoKICAgICAgLmNscy0yIHsKICAgICAgICBmaWxsOiAjZmZmMmQ0OwogICAgICB9CiAgICA8L3N0eWxlPgogIDwvZGVmcz4KICA8ZyBpZD0iQm9hcmRzIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHk9IjcyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSI3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iNzIiIHk9IjcyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIxNDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjE0NCIgeT0iNzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjIxNiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMjE2IiB5PSI3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMjg4IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIyODgiIHk9IjcyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjM2MCIgeT0iNzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjAiIHk9IjE0NCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeT0iMjE2IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSI3MiIgeT0iMTQ0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSI3MiIgeT0iMjE2IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIxNDQiIHk9IjE0NCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMTQ0IiB5PSIyMTYiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjIxNiIgeT0iMTQ0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIyMTYiIHk9IjIxNiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMjg4IiB5PSIxNDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjI4OCIgeT0iMjE2IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIzNjAiIHk9IjE0NCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMzYwIiB5PSIyMTYiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjQzMiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iNDMyIiB5PSI3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iNTA0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSI1MDQiIHk9IjcyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSI0MzIiIHk9IjE0NCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iNDMyIiB5PSIyMTYiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjUwNCIgeT0iMTQ0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSI1MDQiIHk9IjIxNiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMCIgeT0iMjg4IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB5PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjcyIiB5PSIyODgiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjcyIiB5PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjE0NCIgeT0iMjg4IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIxNDQiIHk9IjM2MCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMjE2IiB5PSIyODgiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjIxNiIgeT0iMzYwIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIyODgiIHk9IjI4OCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMjg4IiB5PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjM2MCIgeT0iMjg4IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIzNjAiIHk9IjM2MCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMCIgeT0iNDMyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB5PSI1MDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjcyIiB5PSI0MzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjcyIiB5PSI1MDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjE0NCIgeT0iNDMyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIxNDQiIHk9IjUwNCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMjE2IiB5PSI0MzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjIxNiIgeT0iNTA0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIyODgiIHk9IjQzMiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMjg4IiB5PSI1MDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjM2MCIgeT0iNDMyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIzNjAiIHk9IjUwNCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iNDMyIiB5PSIyODgiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjQzMiIgeT0iMzYwIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSI1MDQiIHk9IjI4OCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iNTA0IiB5PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjQzMiIgeT0iNDMyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSI0MzIiIHk9IjUwNCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iNTA0IiB5PSI0MzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjUwNCIgeT0iNTA0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgIDwvZz4KICA8L2c+Cjwvc3ZnPg==',
  'green': 'data:image/svg+xml;base64,PHN2ZyBpZD0iTGF5ZXJfMiIgZGF0YS1uYW1lPSJMYXllciAyIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA1NzYgNTc2IiB3aWR0aD0iNTc2IiBoZWlnaHQ9IjU3NiI+CiAgPGRlZnM+CiAgICA8c3R5bGU+CiAgICAgIC5jbHMtMSB7CiAgICAgICAgZmlsbDogIzhjYzkzNjsKICAgICAgfQoKICAgICAgLmNscy0yIHsKICAgICAgICBmaWxsOiAjZmZmMmQ0OwogICAgICB9CiAgICA8L3N0eWxlPgogIDwvZGVmcz4KICA8ZyBpZD0iQm9hcmRzIj4KICAgIDxnPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHk9IjcyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSI3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iNzIiIHk9IjcyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIxNDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjE0NCIgeT0iNzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjIxNiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMjE2IiB5PSI3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMjg4IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIyODgiIHk9IjcyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjM2MCIgeT0iNzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjAiIHk9IjE0NCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeT0iMjE2IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSI3MiIgeT0iMTQ0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSI3MiIgeT0iMjE2IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIxNDQiIHk9IjE0NCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMTQ0IiB5PSIyMTYiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjIxNiIgeT0iMTQ0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIyMTYiIHk9IjIxNiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMjg4IiB5PSIxNDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjI4OCIgeT0iMjE2IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIzNjAiIHk9IjE0NCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMzYwIiB5PSIyMTYiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjQzMiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iNDMyIiB5PSI3MiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iNTA0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSI1MDQiIHk9IjcyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSI0MzIiIHk9IjE0NCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iNDMyIiB5PSIyMTYiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjUwNCIgeT0iMTQ0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSI1MDQiIHk9IjIxNiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMCIgeT0iMjg4IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB5PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjcyIiB5PSIyODgiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjcyIiB5PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjE0NCIgeT0iMjg4IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIxNDQiIHk9IjM2MCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMjE2IiB5PSIyODgiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjIxNiIgeT0iMzYwIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIyODgiIHk9IjI4OCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMjg4IiB5PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjM2MCIgeT0iMjg4IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIzNjAiIHk9IjM2MCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iMCIgeT0iNDMyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB5PSI1MDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjcyIiB5PSI0MzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjcyIiB5PSI1MDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjE0NCIgeT0iNDMyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSIxNDQiIHk9IjUwNCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMjE2IiB5PSI0MzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjIxNiIgeT0iNTA0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIyODgiIHk9IjQzMiIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iMjg4IiB5PSI1MDQiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjM2MCIgeT0iNDMyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0yIiB4PSIzNjAiIHk9IjUwNCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iNDMyIiB5PSIyODgiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTEiIHg9IjQzMiIgeT0iMzYwIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSI1MDQiIHk9IjI4OCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMiIgeD0iNTA0IiB5PSIzNjAiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjQzMiIgeT0iNDMyIiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgICAgPHJlY3QgY2xhc3M9ImNscy0xIiB4PSI0MzIiIHk9IjUwNCIgd2lkdGg9IjcyIiBoZWlnaHQ9IjcyIi8+CiAgICAgIDxyZWN0IGNsYXNzPSJjbHMtMSIgeD0iNTA0IiB5PSI0MzIiIHdpZHRoPSI3MiIgaGVpZ2h0PSI3MiIvPgogICAgICA8cmVjdCBjbGFzcz0iY2xzLTIiIHg9IjUwNCIgeT0iNTA0IiB3aWR0aD0iNzIiIGhlaWdodD0iNzIiLz4KICAgIDwvZz4KICA8L2c+Cjwvc3ZnPg==',
};

// ── Current piece set ────────────────────────────────────────────────
let currentPieceSet = 'staunton';

function getPieceImg(color, piece) {
  const key = color + piece;
  switch(currentPieceSet) {
    case 'staunton':        return PIECES_STAUNTON[key];
    case 'rhosgfx_solid':  return PIECES_RHOSGFX_SOLID[key];
    case 'rhosgfx_outline':return PIECES_RHOSGFX_OUTLINE[key];
    case 'rhosgfx_wood':   return PIECES_RHOSGFX_WOOD[key];
    case 'rhosgfx_flat':   return PIECES_RHOSGFX_FLAT[key];
    default: return null;
  }
}

// Preloaded Image cache for drawImage
const pieceImgCache = {};
function preloadPieceImages(setName) {
  const sets = {
    staunton: PIECES_STAUNTON,
    rhosgfx_solid: PIECES_RHOSGFX_SOLID,
    rhosgfx_outline: PIECES_RHOSGFX_OUTLINE,
    rhosgfx_wood: PIECES_RHOSGFX_WOOD,
    rhosgfx_flat: PIECES_RHOSGFX_FLAT,
  };
  const setData = sets[setName];
  if (!setData) return Promise.resolve();
  const promises = [];
  for (const key of ['wK','wQ','wR','wB','wN','wP','bK','bQ','bR','bB','bN','bP']) {
    const cacheKey = setName+key;
    if (!pieceImgCache[cacheKey]) {
      const img = new Image();
      // Use decode() for more reliable SVG loading
      const p = new Promise(res => {
        img.onload = () => { img.decode ? img.decode().then(res).catch(res) : res(); };
        img.onerror = res;
      });
      img.src = setData[key];
      pieceImgCache[cacheKey] = img;
      promises.push(p);
    }
  }
  // Re-render once all loaded
  return Promise.all(promises).then(() => {
    if(typeof render === 'function') render();
  });
}

function setPieceSet(name) {
  currentPieceSet = name;
  const sel = document.getElementById('pieceSetSelect');
  if (sel) sel.value = name;
  if (name !== 'unicode') {
    preloadPieceImages(name).then(() => render());
  } else { render(); }
  document.querySelectorAll('.piece-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.set === name));
  localStorage.setItem('bm_pieceSet', name);
  // Keep the bot panel's Appearance popover in sync (guarded: defined below)
  if (typeof _syncPanelTheme === 'function' && typeof BG_THEMES !== 'undefined') {
    _syncPanelTheme(BG_THEMES[currentBgTheme] || BG_THEMES.navy);
  }
}

// ── Theme system ─────────────────────────────────────────────────────
const BOARD_THEMES = {
  classic:      {light:'#f0d9b5', dark:'#b58863', name:'Classic',     texture:false},
  blue:         {light:'#dee3e6', dark:'#8ca2ad', name:'Blue',        texture:false},
  green:        {light:'#ffffdd', dark:'#86a666', name:'Green',       texture:false},
  walnut:       {light:'#f0e9d0', dark:'#7a5c3a', name:'Walnut',      texture:true},
  purple:       {light:'#e8d8f0', dark:'#7050a0', name:'Purple',      texture:false},
  brick:        {light:'#f5f0eb', dark:'#c4785a', name:'Brick',       texture:true},
  rose:         {light:'#f8eded', dark:'#c47070', name:'Rose',        texture:true},
  slate:        {light:'#e8edf2', dark:'#6a8aaa', name:'Slate',       texture:false},
  highcontrast: {light:'#ffffff', dark:'#404040', name:'Hi-contrast', texture:false},
};
const BG_THEMES = {
  light:      {bg:'#f0ede8', panel:'#e8e4de', panel2:'#dedad4', border:'#c8c4bc', border2:'#d8d4cc', text:'#1a1a1a', textDim:'#5c564f', textSec:'#504840', name:'Warm white'},
  lightblue:  {bg:'#e8eef4', panel:'#dde4ec', panel2:'#d0dae4', border:'#b8c8d8', border2:'#cad4e0', text:'#1a2530', textDim:'#495766', textSec:'#405060', name:'Cool blue'},
  lightgreen: {bg:'#e8f0e8', panel:'#dce8dc', panel2:'#d0e0d0', border:'#b0c8b0', border2:'#c4d8c4', text:'#1a2a1a', textDim:'#435e43', textSec:'#406040', name:'Sage'},
  lighttan:   {bg:'#f4efe0', panel:'#ece7d8', panel2:'#e4dece', border:'#d0c8b0', border2:'#dcd4c0', text:'#2a2010', textDim:'#66573a', textSec:'#584830', name:'Parchment'},
  lightgray:  {bg:'#f0f0f0', panel:'#e8e8e8', panel2:'#e0e0e0', border:'#c8c8c8', border2:'#d4d4d4', text:'#1a1a1a', textDim:'#5a5a5a', textSec:'#484848', name:'Silver'},
  // The "Field Journal" paper palette from bot_config_restyle_brief.md as a
  // regular background theme, with its terracotta accent carried alongside so
  // the bot panel picks it up (themes without `accent` use the amber default).
  clay:       {bg:'#f2e3d3', panel:'#f8eee1', panel2:'#e9d7c1', border:'#d3bfa4', border2:'#e0cfb8', text:'#3d2a22', textDim:'#665243', textSec:'#4a3226', name:'Clay',
               accent:{main:'#b3644f', bright:'#c97a63', dim:'#8a4a3a', glow:'rgba(179,100,79,0.1)', glowS:'rgba(179,100,79,0.22)', border:'rgba(179,100,79,0.4)'}},
  navy:       {bg:'#1a1a2e', panel:'#0d1b2a', panel2:'#060f18', border:'#2a3a4a', border2:'#1a2a3a', text:'#c8d8e8', textDim:'#8294a6', textSec:'#8594a3', name:'Navy'},
  green:      {bg:'#0d1a0d', panel:'#0a1a0a', panel2:'#060e06', border:'#1a3a1a', border2:'#0f220f', text:'#c0dcc0', textDim:'#719c71', textSec:'#70a070', name:'Forest'},
  charcoal:   {bg:'#1a1a1a', panel:'#111111', panel2:'#080808', border:'#333333', border2:'#222222', text:'#d0d0d0', textDim:'#8f8f8f', textSec:'#909090', name:'Charcoal'},
  burgundy:   {bg:'#1f0d0d', panel:'#150808', panel2:'#0a0404', border:'#3a1a1a', border2:'#220d0d', text:'#dcc0c0', textDim:'#b38181', textSec:'#ad8484', name:'Burgundy'},
  slate:      {bg:'#0d1520', panel:'#0a1018', panel2:'#060a10', border:'#1a2a3a', border2:'#101820', text:'#c0ccd8', textDim:'#7d93a8', textSec:'#84929f', name:'Slate'},
};
let currentBoardTheme = 'slate';
let currentBgTheme = 'lightblue';

function applyBoardTheme(name) {
  currentBoardTheme = name;
  document.querySelectorAll('#boardSwatches .swatch').forEach(s =>
    s.classList.toggle('active', s.dataset.theme === name));
  localStorage.setItem('bm_boardTheme', name);
  render();
  // Keep the bot panel's Appearance popover in sync with the new selection
  _syncPanelTheme(BG_THEMES[currentBgTheme] || BG_THEMES.navy);
}
function applyBgTheme(name) {
  const t = BG_THEMES[name] || BG_THEMES.navy;
  currentBgTheme = name;
  const root = document.documentElement;
  root.style.setProperty('--bg-page',   t.bg);
  root.style.setProperty('--bg-panel',  t.panel);
  root.style.setProperty('--bg-panel2', t.panel2);
  root.style.setProperty('--border',    t.border);
  root.style.setProperty('--border2',   t.border2);
  root.style.setProperty('--text-primary',   t.text);
  root.style.setProperty('--text-secondary', t.textSec);
  root.style.setProperty('--text-dim',       t.textDim);
  // Indicator/launch state colours. These were authored as single hardcoded
  // values for a LIGHT panel — a #14713c label on Slate's #0a1018 panel
  // measured 1.97:1, and the "while exploring" blue 1.69:1, against a 4.5:1
  // floor. The tint has to flip with the panel it sits on, so it lives here
  // with the rest of the theme rather than being frozen into the stylesheet.
  const _lt = _isLightTheme(t);
  const V = {
    '--st-on-fg'  : _lt ? '#0d5a2e'                 : '#5ad490',
    '--st-on-bd'  : _lt ? '#22a85a'                 : '#3fae74',
    '--st-on-bg'  : _lt ? 'rgba(34,168,90,0.14)'    : 'rgba(90,212,144,0.14)',
    '--st-on-ring': _lt ? 'rgba(34,168,90,0.18)'    : 'rgba(90,212,144,0.20)',
    '--st-exp-fg' : _lt ? '#3a44a0'                 : '#9fb0ff',
    '--st-exp-bd' : _lt ? 'rgba(90,104,200,0.55)'   : 'rgba(150,162,255,0.60)',
    '--st-exp-bg' : _lt ? 'rgba(90,104,200,0.10)'   : 'rgba(120,134,255,0.13)',
    '--st-go-fg'  : _lt ? '#175838'                 : '#5ad490',
    '--st-go-bd'  : _lt ? '#4aab74'                 : '#3fae74',
    '--st-go-bg'  : _lt ? 'rgba(90,212,144,0.16)'   : 'rgba(90,212,144,0.13)',
    '--st-go-hv'  : _lt ? 'rgba(90,212,144,0.22)'   : 'rgba(90,212,144,0.22)',
    // 2-Player carries the blue half of the same pair.
    '--st-mp-fg'  : _lt ? '#1a5d88'                 : '#7fc4ee',
    '--st-mp-bd'  : _lt ? '#3f8cc0'                 : '#4a9fd4',
    '--st-mp-bg'  : _lt ? 'rgba(74,159,212,0.14)'   : 'rgba(74,159,212,0.16)',
    '--st-mp-hv'  : _lt ? 'rgba(74,159,212,0.24)'   : 'rgba(74,159,212,0.26)',
    '--st-danger'  : _lt ? '#993d3d'                : '#c06060',
    // The wordmark accent. #4a9fd4 is tuned for a dark header and drops to
    // 2.3-2.6:1 on the paper themes.
    '--st-word-accent': _lt ? '#1d6a99'             : '#4a9fd4',
    '--st-danger-bd': _lt ? 'rgba(153,61,61,0.55)'  : 'rgba(110,26,26,0.6)',
  };
  Object.keys(V).forEach(k => root.style.setProperty(k, V[k]));
  document.querySelectorAll('#bgSwatches .swatch').forEach(s =>
    s.classList.toggle('active', s.dataset.theme === name));
  localStorage.setItem('bm_bgTheme', name);
  _syncPanelTheme(t);
}
function _isLightTheme(t) {
  const m = (t.text || '').match(/#([0-9a-f]{2})/i);
  return m ? parseInt(m[1], 16) < 128 : false;
}
function _syncPanelTheme(t) {
  if (!t) return;
  const light = _isLightTheme(t);
  // Accent family: themes may carry their own (e.g. Clay's terracotta);
  // everything else uses the amber pair tuned for light/dark surfaces.
  const ac = t.accent || (light
    ? {main:'#9a6820', bright:'#c8922a', dim:'#6a4a10', glow:'rgba(154,104,32,0.14)', glowS:'rgba(154,104,32,0.26)', border:'rgba(154,104,32,0.40)'}
    : {main:'#c8922a', bright:'#e8aa40', dim:'#8a6420', glow:'rgba(200,146,42,0.12)', glowS:'rgba(200,146,42,0.22)', border:'rgba(200,146,42,0.30)'});
  const vars = {
    '--carbon':         t.bg,
    '--carbon-mid':     t.panel,
    '--carbon-light':   t.panel,
    '--carbon-surface': t.panel2,
    '--carbon-raise':   light ? t.border : t.panel2,
    '--text-primary':   t.text,
    '--text-secondary': t.textSec,
    // For dark themes textDim is darker than the panel — invisible. Use textSec
    // (a readable mid-tone) as the dim color inside the bot panel instead.
    '--text-dim':       light ? t.textDim : t.textSec,
    '--border':         t.border,
    '--amber':          ac.main,
    // On a light surface "bright" has to mean MORE contrast, not a lighter
    // shade. It is the colour of every value readout and emphasised word in
    // the panel, and the lighter amber (#c8922a) measured 1.6:1 on a selected
    // card, so the Duration readout under Fixed interval was all but
    // invisible. The dark shade reads at about 4.7:1 or better on every light
    // theme. Dark themes keep the bright one, which is what it was made for.
    '--amber-bright':   light ? ac.dim : ac.bright,
    '--amber-dim':      ac.dim,
    '--amber-glow':     ac.glow,
    '--amber-glow-s':   ac.glowS,
    '--border-amber':   ac.border,
    '--radar-ring':     light ? 'rgba(0,0,0,0.10)'       : 'rgba(255,255,255,0.06)',
    '--radar-axis':     light ? 'rgba(0,0,0,0.10)'       : 'rgba(255,255,255,0.07)',
    '--radar-node-inactive': light ? '#708090' : '#4a5060',
    '--radar-node-fill':     light ? ac.main   : ac.bright,
    '--radar-node-active':   light ? ac.bright : '#ffcc55',
    '--radar-label-badge':   light ? ac.dim    : '#ffcc55',
    // Theme-aware fixes for two inline-styled elements in the panel: the
    // Maia-model veil over the Elometer and the green download button.
    '--overlay-veil': light ? 'rgba(248,244,238,0.93)' : 'rgba(14,15,17,0.90)',
    '--dl-green':     light ? '#2e7d4f' : '#5ad490',
    '--dl-green-bg':  light ? 'rgba(46,125,79,0.10)' : 'rgba(90,212,144,0.12)',
    '--dl-green-bd':  light ? 'rgba(46,125,79,0.50)' : 'rgba(90,212,144,0.40)',
  };
  try { localStorage.setItem('bm_panelTheme', JSON.stringify(vars)); } catch(e) {}
  try {
    const frame = document.getElementById('botModalFrame');
    if (frame && frame.contentWindow) {
      // Include the current selection names so the panel's Appearance popover
      // can highlight what's active.
      frame.contentWindow.postMessage({
        type: 'setTheme', vars,
        bg: currentBgTheme, board: currentBoardTheme, pieces: currentPieceSet,
        shell: (typeof proMode !== 'undefined' && proMode) ? 'pro' : 'amateur'
      }, location.origin);
    }
  } catch(e) {}
}

// ── Format: Carbon (dark dashboard type) vs Journal (editorial serif) ────────
// App-wide setting shared with the bot panel (same localStorage key + a live
// postMessage push). Format controls typography/texture; COLOR stays with the
// background theme — so "Journal + Cool Blue" or "Journal + Clay" both work.
let currentFormat = 'carbon';
function applyFormat(f, fromPanel) {
  currentFormat = (f === 'journal') ? 'journal' : 'carbon';
  document.body.classList.toggle('journal', currentFormat === 'journal');
  try { localStorage.setItem('bm_format', currentFormat); } catch(e) {}
  document.querySelectorAll('[data-format]').forEach(b =>
    b.classList.toggle('active', b.dataset.format === currentFormat));
  if (!fromPanel) {
    try {
      const frame = document.getElementById('botModalFrame');
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage({ type: 'setFormat', format: currentFormat }, location.origin);
      }
    } catch(e) {}
  }
}

// ── Panel system ─────────────────────────────────────────────────────
function openPanel(id) {
  closeAllPanels();
  document.getElementById(id).classList.add('open');
  document.getElementById('panelOverlay').classList.add('open');
  // The Appearance rows show current values, and a theme or piece set can be
  // changed from the panel this one links to — so they are repainted every
  // time it opens rather than only at startup.
  if (id === 'boardSettingsPanel' && typeof bsSyncAppearance === 'function') bsSyncAppearance();
  if (id === 'blindfoldPanel' && typeof bfSync === 'function') bfSync();
  // Refresh lobby list whenever the 2-player panel opens, then auto-refresh every 5s
  // The haiku box is open each time, whatever was done with it last.
  if (id === 'donatePanel') document.getElementById('haikuBox').style.display = '';
  if (id === 'mpPanel') {
    mpLoadInfo();           // restore last-entered handle / rating / range / TC
    mpHideAnonPrompt();
    if (typeof _mpRefreshStartPosBanner === 'function') _mpRefreshStartPosBanner();
    if (!mpRoomId) mpSetMode('idle');  // default view unless mid-game / waiting
    mpBuildTimeGrid();      // prebuild the matrix (reflects current selection)
    if (typeof mpQsCloseAll === 'function') mpQsCloseAll();  // pills closed, values fresh
    mpRefreshLobby();
    clearInterval(mpLobbyRefreshTimer);
    // 2s while the board is actually on screen. The server pushes a lobby_list
    // the moment a challenge appears or is withdrawn, so this poll is only a
    // backstop for a missed push — but it is the difference between a withdrawn
    // challenge vanishing and someone clicking Join on a room that is gone.
    mpLobbyRefreshTimer = setInterval(mpRefreshLobby, MP_LOBBY_POLL_MS);
  }
  // The marker is redundant while the panel managing it is open.
  if (typeof mpUpdateChallengeMarker === 'function') mpUpdateChallengeMarker();
}
function closeAllPanels() {
  document.querySelectorAll('.slide-panel').forEach(p => p.classList.remove('open'));
  document.getElementById('panelOverlay').classList.remove('open');
  clearInterval(mpLobbyRefreshTimer); // stop polling when panel closes
  // Closing the 2-player panel is exactly when a standing offer goes invisible.
  if (typeof mpUpdateChallengeMarker === 'function') mpUpdateChallengeMarker();
}

// ── Help content ──────────────────────────────────────────────────────
const PIN_SVG_PURPLE = '<svg width="48" height="16" style="vertical-align:middle"><ellipse cx="9" cy="7" rx="8" ry="6" fill="#9b59b6"/><ellipse cx="7" cy="5" rx="3" ry="2" fill="rgba(255,255,255,0.3)"/><line x1="17" y1="7" x2="40" y2="7" stroke="#7d3db3" stroke-width="2" stroke-linecap="round"/><polygon points="40,5 40,9 48,7" fill="#5a2a8a"/></svg>';
const PIN_SVG_BLUE    = '<svg width="48" height="16" style="vertical-align:middle"><ellipse cx="9" cy="7" rx="8" ry="6" fill="#3578e0"/><ellipse cx="7" cy="5" rx="3" ry="2" fill="rgba(255,255,255,0.3)"/><line x1="17" y1="7" x2="40" y2="7" stroke="#1a5ab8" stroke-width="2" stroke-linecap="round"/><polygon points="40,5 40,9 48,7" fill="#0a3a90"/></svg>';

const HELP = {
  checkthreats:{title:'Check Threats',body:`<p>Highlights squares where a piece could move to give check — shown for <strong>both sides</strong>.</p>
<p><span style="color:#ff8c00">■</span> <strong>Orange</strong> — squares where White can move a piece to put the Black king in check.</p>
<p><span style="color:#b428dc">■</span> <strong>Purple</strong> — squares where Black can move a piece to put the White king in check.</p>
<p>Useful for spotting forcing moves, escape routes, and tactical sequences involving check. Not shown when a king is already in check.</p>`},
  threats:{title:'Threats',body:`<p>Coloured circles show what an attack on a piece actually costs — so how loud the circle is depends on <em>what</em> is attacked, not only on how many pieces are pointing at it.</p>
<p><span style="color:#d02828">✳</span> <strong>Red sawtooth — an attacked queen.</strong> Always, however many defenders it has. Three defenders do not make losing a queen for a knight acceptable, so this one never gets a calm circle.</p>
<p><span style="color:#d02828">●</span> <strong>Red</strong> — undefended, attacked by something cheaper, or simply outnumbered. Immediate danger.</p>
<p><span style="color:#e0a814">●</span> <strong>Yellow — a rook, bishop or knight, defended as often as it is attacked.</strong> Evaluate it: the count is level, but the exchange still changes the position.</p>
<p><span style="color:#e0a814">◐</span><span style="color:#1eb446">◑</span> <strong>Yellow/green — the same piece, over-defended.</strong> It is held. Keep half an eye on it rather than your full attention.</p>
<p><span style="color:#8888a0">●</span> <strong>Grey</strong> — a pawn with equal attackers and defenders. Contested, and genuinely calm.</p>
<p><span style="color:#1eb446">●</span> <strong>Green</strong> — an over-defended pawn.</p>
<p>No circle = piece is not currently under attack.</p>`},
  captures:{title:'Captures',body:`<p>The same circles, read from the other side of the board — how safe each capture would be. Opponent pieces are graded by what taking them is worth, not just by the counts:</p>
<p><span style="color:#d02828">✳</span> <strong>Red sawtooth</strong> — their queen is attacked. Worth looking at whatever is defending it.</p>
<p><span style="color:#d02828">●</span> <strong>Red</strong> — undefended, takeable by something cheaper, or outnumbered. A safe or winning capture.</p>
<p><span style="color:#e0a814">●</span> <strong>Yellow</strong> — a rook, bishop or knight with defenders equal to attackers. The trade is a real decision.</p>
<p><span style="color:#e0a814">◐</span><span style="color:#1eb446">◑</span> <strong>Yellow/green</strong> — the same piece, over-defended. Taking it probably loses material.</p>
<p><span style="color:#8888a0">●</span> <strong>Grey</strong> — an evenly contested pawn. <span style="color:#1eb446">●</span> <strong>Green</strong> — an over-defended pawn.</p>
<p>No circle means you cannot currently capture that piece.</p>`},
  unprotected:{title:'Unprotected Pieces',body:`<p>An <strong>unprotected piece</strong> has no friendly defender.</p><p>🎯 <strong>Bullseye</strong> — unprotected, not currently attacked (quietly vulnerable)<br>🔴 <strong>Red ring</strong> — unprotected AND under attack (immediate danger)</p><p>Good habit: keep all pieces protected.</p>`},
  pins:{title:'Pins',body:`<p>A piece is <strong>"pinned"</strong> if moving it would expose a more valuable friendly piece behind it to capture.</p><hr><h3>${PIN_SVG_PURPLE} Absolute pin — to the king</h3><p>The piece <strong>cannot legally move</strong>. Always excluded from threat and defense counts.</p><p><em>Exception: it can capture the pinner — that resolves the pin.</em></p><hr><h3>${PIN_SVG_BLUE} Relative pin — to the queen</h3><p>The piece <strong>can legally move</strong> but doing so loses the queen.</p><p>When Queen Pins is enabled, these pieces are also excluded from counts — a defender pinned to the queen doesn't actually defend.</p>`},
  ghostresponses:{title:'Ghost Responses',body:`<p>After you hover or drag a piece to a candidate square, Stockfish calculates up to two likely opponent responses and shows them as semi-transparent <strong>ghost pieces</strong> on the board.</p><p>This lets you see the position one move deeper without committing — useful for spotting immediate threats or refutations you might otherwise miss.</p><hr><p><strong>Depth settings</strong></p><ul><li><strong>Off</strong> — no ghost responses shown.</li><li><strong>Fast (depth 4)</strong> — near-instant, good for quick checks.</li><li><strong>Medium (depth 8)</strong> — recommended balance of speed and quality.</li><li><strong>Deep (depth 12)</strong> — stronger analysis, slightly slower response.</li></ul><p><em>Stockfish runs locally in your browser. Higher depths use more CPU.</em></p><hr><p>⚔ <strong>Not available in 2-player online games</strong> — engine hints would undercut human-vs-human play. The control is disabled while an online game is live.</p>`},
  batteriessetting:{title:'Batteries in Threat Counts',body:`<p>A <strong>battery</strong> is two or more sliding pieces (rooks, bishops, or the queen) lined up on the same rank, file, or diagonal so they reinforce each other's attacks.</p><p>When this setting is <strong>on</strong>, the threat and defense counts shown on pieces use Static Exchange Evaluation (SEE) — the full sequence of captures is simulated, so a rook behind another rook counts as a second attacker on the same square.</p><p>When <strong>off</strong>, only direct attackers are counted (faster, simpler, but undercounts battery strength).</p><p><em>Also controlled by the Battery Counts indicator button in the indicator grid.</em></p>`},
  queenpinssetting:{title:'Include Queen Pins',body:`<p>A piece is <strong>relatively pinned to the queen</strong> if moving it would expose the queen to capture. The piece can legally move, but doing so loses the queen.</p><p>When this setting is <strong>on</strong>, pieces pinned to the queen are treated as non-defenders — they are excluded from threat and defense counts, because a piece that would cost you your queen to move isn't truly defending anything.</p><p>When <strong>off</strong>, only absolute pins to the king are excluded from counts; queen-pinned pieces are counted as normal defenders.</p><p><em>See the Pins indicator for a visual display of all pinned pieces.</em></p>`},
    forksw:{title:"My Forks & Skewers",body:`<h3>Forks &amp; skewers — what are they?</h3>
<p>A <strong>fork</strong> is a single move that simultaneously attacks two or more enemy pieces, forcing the opponent to abandon one. Knights are especially dangerous forkers because their L-shaped move is hard to see in advance.</p>
<p>A <strong>skewer</strong> is the reverse of a pin — a high-value piece is attacked directly, and when it moves to safety it exposes a less valuable piece behind it to capture.</p>
<hr><h3>How this button works</h3><p>Showing fork opportunities can feel like move suggestion — crossing from "see the board" into "here's your strategy." Use it as a double-check after you've done your own calculation, not as a first-look shortcut.</p><p><em>Opponent forks work the same way — those are danger warnings for you.</em></p><hr><h3>What it does and does not judge</h3><p>The colours are <strong>facts about the landing square</strong>, not verdicts on the move. Whether a fork is worth playing is yours to work out.</p><table class="help-table"><tr><th>Color</th><th>Meaning</th></tr><tr><td style="color:#28c850">■ Green</td><td>Nothing attacks the square you would land on</td></tr><tr><td style="color:#3578e0">■ Blue</td><td>The landing square is attacked <em>and</em> defended — contested</td></tr><tr><td>⬛ Not shown</td><td>The forking piece would simply <strong>hang</strong> there: attacked, with nothing defending it</td></tr></table><p>That last one is the only fork withheld, and it is withheld to keep the board readable rather than because it is a bad move. Nothing here weighs what a fork wins against what it costs — the overlay used to do exactly that, and it was doing your job for you.</p>`},
  forksb:{title:"Fork &amp; Skewer Threats",body:`<h3>What is a fork or skewer?</h3><p>A <strong>fork</strong> simultaneously attacks two or more enemy pieces — the opponent can only save one. A <strong>skewer</strong> forces a high-value piece to move, exposing a lesser piece behind it.</p><hr><p>Shows opponent fork and skewer threats — danger warnings for you.</p><table class="help-table"><tr><th>Color</th><th>Meaning</th></tr><tr><td style="color:#dc3232">■ Red</td><td>Nothing of yours attacks the square they would land on</td></tr><tr><td style="color:#dc50b4">■ Pink</td><td>You attack that square and they defend it — contested</td></tr><tr><td>⬛ Not shown</td><td>A fork that would leave their piece hanging on the landing square</td></tr></table><p>As with your own forks, these are facts about the landing square rather than a judgement of whether the threat is worth their while.</p><p>During move exploration, a target symbol appears on your destination square if moving there creates fork danger.</p>`},
  discoveredopp:{title:'Opponent Discovered Attack Threats',body:`<p>Shows potential discovered attacks the opponent can make — warning you of hidden threats.</p>
<p><span style="color:#dc8200">●</span> <strong>Amber</strong> — moving the marked opponent piece would reveal a slider attack on your pieces.</p>
<p>A dashed ring marks the piece that opens the discovery. A solid ring marks the revealed attacker. A target marks the threatened piece.</p>
<p>Can be kept always-on for passive threat awareness — similar to Check threats.</p>`},
discoveredself:{title:'My Discovered Attacks',body:`<p>Shows discovered attack opportunities available to you.</p>
<p><span style="color:#a050dc">●</span> <strong>Purple</strong> — moving the marked piece would reveal a slider attacking an opponent piece behind it.</p>
<p>Use this as a double-check after your own calculation rather than a first-look prompt, so that spotting the discovery stays your own work.</p><p><strong>Single click</strong> — momentary peek. <strong>Double-click</strong> — toggles permanently on or off.</p>`},
  xray:{title:'X-ray Pressure &amp; Threats',body:`<p>Shows all cases where a sliding piece's attack passes through a friendly blocker to a piece behind it — "hidden pressure" whether or not the blocker can legally move.</p>
<p><span style="color:#000">■</span> <strong>Black</strong> — your own x-ray pressure on opponent pieces (opportunity).</p>
<p><span style="color:#c87800">■</span> <strong>Amber</strong> — opponent x-ray pressure on your pieces (threat/warning).</p>
<p>A dashed ring marks the slider, a dashed ring marks the blocker, a target marks the x-rayed piece. Unlike Discovered Attacks, this includes cases where the blocker cannot legally move off the ray.</p>`},
  overloaded:{title:'Overloaded Pieces',body:`<p>An overloaded piece is the <em>sole</em> defender of two or more pieces. If the opponent attacks both, it can only save one.</p><p>🟡 <strong>Gold ring + number</strong> — overloaded; number = dependent pieces<br>🟡 <strong>Gold dashed ring</strong> — depends on an overloaded defender<br>🟡 <strong>Dashed lines</strong> — connecting to each dependent piece</p>`},
  weakw:{title:'My Uncontrolled Squares',body:`<p>Empty squares not controlled by any of your pieces — the opponent could safely place a piece there.</p><p>Uncontrolled squares near your king are entry points for attack.</p>`},
  weakb:{title:"Opponent's Uncontrolled Squares",body:`<p>Empty squares the opponent doesn't control — squares you could safely occupy.</p>`},
  rings:{title:'Threat/Defense Halos',body:`<p>Stacked arc halos drawn around each piece show defender and attacker counts at a glance.</p>
<p>🟢 <strong>Green arcs above</strong> — each arc represents one friendly defender</p>
<p>🔴 <strong>Red arcs below</strong> — each arc represents one enemy attacker</p>
<p>More red than green means the piece is outnumbered. Use alongside Threat/Defense Counts for exact numbers.</p>
<p><em>Note: Pieces pinned to the king are never included in counts as they cannot legally move to defend. See the Pins indicator for details.</em></p>`},
  counts:{title:'Threat/Defense Counts',body:`<p>Numbers on each piece show exact defender and attacker counts.</p>
<p>🟢 <strong>Top number (green)</strong> — friendly defenders<br>🔴 <strong>Bottom number (red)</strong> — enemy attackers</p>
<p><strong>What's included in counts:</strong></p>
<p>• <strong>King pins</strong> (absolute): Never included — pinned pieces cannot legally move to attack or defend.</p>
<p>• <strong>Queen pins</strong> (relative): Included when "Include Queen Pins" is <em>off</em>. Excluded when it is <em>on</em> — because a piece pinned to the queen doesn't truly defend if capturing would cost the queen.</p>
<p>• Pieces pinned to a rook, bishop, or knight are always included (they can still legally move to defend in most cases).</p>`},
  influence:{title:'Piece Influence',body:`<p>Every square each piece controls — not just squares with enemy pieces.</p><p>🔵 Blue — white controls · 🟠 Orange — black controls</p><p>Most useful during move exploration to understand positional consequences. Pawns show diagonal attack squares only.</p>`},
  battery:{title:'Battery Counts',body:`<p>A battery is two or more sliding pieces lined up so they support each other's attacks — two rooks on a file, or queen+bishop on a diagonal.</p><p>With batteries enabled, counts include all pieces in the line. Uses Static Exchange Evaluation (SEE).</p>`},
  legal:{title:'Show Legal Moves',body:`<p>Highlights all legal destination squares when a piece is selected.</p><p>Respects pins, check, castling, and en passant.</p><p><em>Tip: Turn this off to practice visualizing legal moves yourself — a key skill in real games.</em></p>`},
  howto:{title:'Training Tips — Decide First, Then Look',body:`
<p>The overlays never tell you what to play. They show you what is <em>true</em> on the board — who attacks what, what's defended, what's hanging — and leave the judgment to you. To turn that into lasting chess strength, use this loop:</p>
<p><strong>1. Calculate first.</strong> Look at the position and choose your move entirely in your head. No hovering, no exploring.</p>
<p><strong>2. Commit.</strong> Settle on it: <em>"I'm playing Nf5."</em></p>
<p><strong>3. Then explore that one move.</strong> Pick the piece up and set it on your square. Now let the board talk — the rings, counts, and fork markers show the interactions you spotted, and the ones you missed. The ghost piece shows what your opponent might do about it.</p>
<p><strong>4. Recalculate.</strong> Saw something new? Put the piece back and start again from step 1 with better eyes.</p>
<p>The overlays work best as a <em>check on calculation you already did</em> — not a substitute for it. Decide first, then look. Over time, the things the board has to show you will be things you already saw.</p>`},
};

function openHelp(key, e) {
  if (e) { e.stopPropagation(); e.preventDefault(); }
  const h = HELP[key];
  if (!h) return;
  document.getElementById('helpPanelTitle').textContent = h.title;
  document.getElementById('helpPanelBody').innerHTML = h.body;
  openPanel('helpPanel');
}

// ── IND system ────────────────────────────────────────────────────────
const PIECE_VALUE = {K:0,Q:9,R:5,B:3,N:3,P:1};

const IND = {
  // A first visit starts with exactly three overlays set to "while exploring"
  // (`pre:true`): Threats & captures, Threat/defense counts and Unprotected —
  // enough to show what the overlays are for without covering the first move
  // someone explores in nine layers. Nothing is always-on (`on:false`), and
  // every other button starts off and is one tap away. ibRefreshAll() syncs
  // every button's highlight to these flags, so what the buttons show always
  // matches what actually renders. A returning visitor gets their own saved
  // state instead (bm_ind, loadPrefs).
  checkthreats:  {on:false,pre:false,pressing:false},
  threats:       {on:false,pre:true, pressing:false},
  // captures merged into threats button
  unprotected:   {on:false,pre:true, pressing:false},
  pins:          {on:false,pre:false,pressing:false},
  forksw:        {on:false,pre:false,pressing:false},
  forksb:        {on:false,pre:false,pressing:false},
  discoveredopp: {on:false,pre:false,pressing:false},
  discoveredself:{on:false,pre:false,pressing:false},
  xray:          {on:false,pre:false,pressing:false},
  overloaded:    {on:false,pre:false,pressing:false},
  weakw:         {on:false,pre:false,pressing:false},
  weakb:         {on:false,pre:false,pressing:false},
  // No button and no drawing ("Halos disabled" in drawPieceUnder), so off.
  rings:         {on:false,pre:false,pressing:false},
  counts:        {on:false,pre:true, pressing:false},
  influence:     {on:false,pre:true, pressing:false},
  battery:       {on:false,pre:false,pressing:false},
  legal:         {on:false,pre:true, pressing:false},
};

function indActive(key) {
  // Pro shell: no board-vision indicators at all (pieces + last move only)
  if (typeof proMode !== 'undefined' && proMode) return false;
  if (typeof peActive === 'function' && peActive()) return false;   // plain while setting up
  if (typeof IND==='undefined') return false;
  const ind=IND[key]; if(!ind) return false;
  if(key==='legal'){const el=document.getElementById('cbLegalToggle');return el?el.checked:true;}
  if(key==='battery'){const el=document.getElementById('cbBattery');return el?el.checked:false;}
  if(key==='influence'){
    const el=document.getElementById('cbInfluenceToggle');
    if(el&&!el.checked) return false;
    return !!previewBoard||currentlyPreviewing;
  }
  // Resting visibility — what the indicator's saved state alone would draw.
  //
  // "Show During Exploration" (pre) indicators stay active for the whole
  // exploration, INCLUDING while the piece is dragged off its origin square.
  // That is the point of beginner/visualization mode: the overlays are
  // computed on previewBoard (piece placed on its destination), so a threat
  // circle appears on the destination square — e.g. a queen dragged to a
  // square where it hangs shows the threat ring BEFORE the move is committed.
  // The dragged piece itself is drawn as a separate translucent glyph
  // following the cursor, so the circle sits on the board, not on the
  // carried piece.
  let vis = false;
  if(ind.on) vis = true;
  else if(ind.pre&&(!!previewBoard||currentlyPreviewing)) vis = true;
  // A held button INVERTS that, it does not force it on. Forcing it on made the
  // gesture a no-op for anything already showing, which is exactly the case
  // where you want the opposite — "what does this board look like WITHOUT this
  // overlay". Peek and un-peek are the same gesture, resolved by current state.
  if(ind.pressing) vis = !vis;
  return vis;
}

function ibPress(key,e){
  if(e) e.preventDefault();
  if(!IND[key]) return;
  // forksw allowed during exploration
  IND[key].pressing=true;
  ibUpdateUI(key);
  indApply();
}
function ibRelease(key){
  if(!IND[key]) return;
  IND[key].pressing=false;
  ibUpdateUI(key);
  indApply();
}
function ibTogglePre(key){
  IND[key].pre=!IND[key].pre;
  ibUpdateUI(key);
  indApply();
}
function ibUpdateUI(key){
  const ind=IND[key]; if(!ind) return;
  // An overlay can be on screen twice: as a button in the tray and as a chip
  // pinned beside the board. They are two views of ONE value, so they are
  // painted in one pass from IND rather than each keeping its own idea of the
  // state — which is the only way the tray stays trustworthy once the chip is
  // the thing being pressed.
  let cls = '';
  if(ind.pressing && ibHeld[key]) cls = 'pressing';
  else if(ind.on)  cls = 'on';   // always-on: full green
  else if(ind.pre) cls = 'pre';  // exploration-only
  const chip=document.getElementById('pin-'+key);
  if(chip){
    chip.classList.remove('on','pre','pressing');
    if(cls) chip.classList.add(cls);
  }
  if(typeof visPaintRow === 'function') visPaintRow(key);
  const el=document.getElementById('ib-'+key); if(!el) return;
  el.classList.remove('on','pre','pressing');
  if(cls) el.classList.add(cls);
  // The word tracks the SAVED state only, never `pressing` — a peek deliberately
  // leaves it alone, so the button keeps telling you what you will still have
  // once you let go.
  const st=el.querySelector('.ib-state');
  if(st) st.textContent = ind.on ? 'on' : (ind.pre ? 'exp' : 'off');
  // Colour and a glyph are what a sighted user gets; this is the same fact for
  // anyone reading the button aloud, which it never carried before.
  const btn=el.querySelector('.ib-main');
  const lbl=el.querySelector('.ib-lbl');
  if(btn&&lbl){
    const name=lbl.getAttribute('data-full')||lbl.textContent.trim();
    btn.setAttribute('aria-label',
      name+' — '+(ind.on?'always on':(ind.pre?'shown while exploring':'off')));
  }
}
function ibRefreshAll(){Object.keys(IND).forEach(k=>ibUpdateUI(k));}

// The "drawing now" bar that used to live here is gone. It answered "why is
// the board covered in circles?" with a list of the always-on overlays — a
// question the pinned strip beside the board now answers better, because every
// overlay that is drawing has a chip there, in its own state colour, and the
// chip is also the control that turns it off.

// Aliases so indApply and newer code can call these by either name
function indUpdateUI(key){ ibUpdateUI(key); }
function indRefreshPremoveUI(){ ibRefreshAll(); }
function indInitAll(){ ibRefreshAll(); }
function indMode(key, mode, e){
  if(e){ e.stopPropagation(); e.preventDefault(); }
  if(!IND[key]) return;
  // forksw mode changes allowed
  // Map new mode names to on/pre flags
  IND[key].on  = (mode === 'always');
  IND[key].pre = (mode === 'premove' || mode === 'always');
  ibUpdateUI(key);
  indApply();
}

// ── Indicator button gestures ─────────────────────────────────────────
// TWO SURFACES, DELIBERATELY DIFFERENT GESTURES.
//
// The grid of indicator buttons now lives in a bottom tray that COVERS the
// board while it is open (see the bv-tray block). Hold-to-peek there would be
// a gesture whose entire payoff — watching the board change — is behind the
// panel your thumb is holding down, so the grid is a plain tap:
//
//   tap   advance the cycle  off → while exploring → always on → off
//
// The peek gesture is not gone; it moved to the surface where it still works.
// The pinned strip (#pinStrip) sits with the board, in full view, and keeps
// both gestures:
//
//   tap          advance the cycle
//   hold ≥350ms  peek: invert the overlay while held, revert on release
//
// The peek arms on a timer rather than on pointerdown so that `.pressing`
// (cyan) means exactly one thing: this press is a peek and nothing will stick.
// If it lit on every press it would carry no information. :active covers the
// sub-threshold gap so a plain tap still feels responsive.
//
// How long a press has to last before it counts as a peek rather than a tap.
// The overlay itself flips on press either way; this is only the line between
// "you tapped it" and "you are holding it to look".
const IB_HOLD_MS = 350;

// ── Explain mode ──────────────────────────────────────────────────────────
// Thirteen 16px "?" circles used to sit inside thirteen targets whose whole
// job is to toggle. On a phone that is thirteen chances to open a help panel
// when you meant to switch an overlay on, and thirteen specks of chrome in a
// grid that is trying to be scannable. They are gone.
//
// Help itself is not. One control in the board-vision panel arms this mode,
// and then any overlay you tap explains itself instead of toggling. It STAYS
// armed until you press it again — reading three overlays in a row is the
// normal way anyone uses this, and disarming after each one would charge a
// press per question. One target instead of thirteen, and it cannot be hit by
// accident because arming it is a deliberate, separate press.
let ibExplain = false;

function ibExplainToggle(on){
  ibExplain = (on === undefined) ? !ibExplain : !!on;
  const btn = document.getElementById('visInfo');
  if(btn){
    btn.classList.toggle('armed', ibExplain);
    btn.setAttribute('aria-pressed', ibExplain ? 'true' : 'false');
    btn.title = ibExplain ? 'Tap any overlay to read what it draws — press again to stop'
                          : 'Explain an overlay';
  }
  // The list says so too — an armed mode that only marks its own button is a
  // mode you forget you are in.
  const list = document.getElementById('visList');
  if(list) list.classList.toggle('explain-armed', ibExplain);
  document.querySelectorAll('.ind-grid').forEach(g =>
    g.classList.toggle('explain-armed', ibExplain));
  const sub = document.getElementById('visSub');
  if(sub){
    sub.classList.toggle('armed', ibExplain);
    sub.textContent = ibExplain
      ? 'Tap any overlay to read what it draws. Press ? again to stop.'
      : 'Tap to cycle · swipe right to close';
  }
}

// Set by a grid button whose press turned out to be a peek. The browser still
// delivers a click after that pointerup, and the button's onclick would cycle
// the overlay the peek was careful not to change. Cleared by the next press
// either way, so it can never swallow an unrelated tap.
let _ibHeldRelease = false;

// The grid's tap. One entry point, so explain mode cannot be bypassed by a
// button that forgot about it.
function ibTap(key){
  if(!IND[key]) return;
  if(_ibHeldRelease){ _ibHeldRelease = false; return; }
  if(ibExplain){ openHelp(key); return; }   // stays armed for the next question
  ibReleaseHideLock();
  ibCycle(key);
}

// A locked "hide everything" is a state you get out of by touching any
// indicator — otherwise the next tap appears to do nothing at all.
function ibReleaseHideLock(){
  if(typeof hideShowLocked!=='undefined' && hideShowLocked && !hideShowPeeking){
    hideShowLocked=false;
    hideShowRestore();
    updateHideShowBtn();
  }
}
const ibPressTime = {};
const ibHoldTimer = {};
const ibPeekTimer = {};
const ibStart     = {};
const ibHeld      = {};

// How long a press has to settle before the board flips. The peek used to fire
// on pointerdown, which was right when a chip could only be tapped — but the
// chips now sit in a strip you scroll sideways, and every drag across one lit
// its overlay for as long as the finger was moving and then dropped it again.
// A flash you did not ask for, on every scroll.
//
// 90ms is under the threshold at which a delay reads as lag, and comfortably
// longer than the gap between a finger landing and a scroll starting to move —
// so a drag never flashes, and a genuine press still feels immediate.
const IB_PEEK_DELAY_MS = 90;
// How far a finger may wander before the press is a scroll rather than a press.
const IB_SLOP_PX = 9;

function ibMainDown(key,e){
  if(e && e.cancelable) e.preventDefault();
  if(!IND[key]) return;
  // If hide is locked, any IND button press releases it and restores state
  ibReleaseHideLock();
  ibPressTime[key] = Date.now();
  ibHeld[key] = false;
  clearTimeout(ibHoldTimer[key]);
  clearTimeout(ibPeekTimer[key]);
  // Where the finger landed, so a drag can be told from a press.
  ibStart[key] = e ? {x:e.clientX, y:e.clientY} : null;
  // Two timers, not one. The first draws the peek; the second labels the press
  // as a hold, which is what turns the chip cyan and promises nothing sticks.
  ibPeekTimer[key] = setTimeout(function(){
    if(!IND[key]) return;
    IND[key].pressing = true;
    indApply();
  }, IB_PEEK_DELAY_MS);
  ibHoldTimer[key] = setTimeout(function(){
    ibHeld[key] = true;
    ibUpdateUI(key);           // cyan appears; the board is already showing it
  }, IB_HOLD_MS);
}

// Called from the chip's own pointermove. A press that travels is a scroll:
// drop it before it draws anything, and leave the strip to scroll in peace.
function ibMainMove(key,e){
  const st = ibStart[key];
  if(!st || !e) return;
  if(Math.abs(e.clientX - st.x) > IB_SLOP_PX || Math.abs(e.clientY - st.y) > IB_SLOP_PX){
    ibMainCancel(key);
  }
}

// Returns TRUE when the press lasted long enough to have been a peek — in
// which case it deliberately changed nothing, and the caller must not also
// treat it as a tap. The two callers want opposite things with that answer:
// a pinned chip has no click handler and cycles itself, while a grid button
// carries onclick="ibTap(...)" and needs the trailing click swallowed.
function ibMainUp(key){
  if(!IND[key]) return false;
  clearTimeout(ibHoldTimer[key]);
  clearTimeout(ibPeekTimer[key]);
  ibStart[key] = null;
  const held = !!ibHeld[key];
  ibHeld[key] = false;
  IND[key].pressing = false;
  // Either way the optimistic peek from ibMainDown has to come off the board.
  ibUpdateUI(key);
  indApply();
  return held;
}

// Pointer left the button, or the touch was stolen (scroll, call, app switch).
// Must cancel, never commit: dragging off a control is how people back out of
// a press, and a stolen touch would otherwise leave `pressing` stuck on.
function ibMainCancel(key){
  if(!IND[key]) return;
  clearTimeout(ibHoldTimer[key]);
  clearTimeout(ibPeekTimer[key]);
  ibStart[key] = null;
  ibHeld[key] = false;
  if(IND[key].pressing){
    IND[key].pressing = false;
    ibUpdateUI(key);
    indApply();
  }
}

// off → exp → on → off. Monotonically more visible until it resets, which is
// what makes it learnable without a legend.
//
// Key invariant, unchanged: once a user explicitly turns an indicator OFF it is
// completely off (pre=false too). "Off means off."
function ibCycle(key){
  const ind = IND[key]; if(!ind) return;
  if(!ind.on && !ind.pre)     { ind.on = false; ind.pre = true;  }  // off → exp
  else if(!ind.on && ind.pre) { ind.on = true;  ind.pre = true;  }  // exp → on
  else                        { ind.on = false; ind.pre = false; }  // on  → off
  ibUpdateUI(key);
  indApply();
}

// ══════════════════════════════════════════════════════════════════════════
// THE BOARD-VISION PANEL (phones)
// --------------------------------------------------------------------------
// One surface, four states, no gesture to discover. A right-side sheet on the
// same idiom as every other panel here, holding one control per overlay:
//
//   0  unselected   off, and no chip beside the board
//   1  selected     a chip is beside the board; the overlay is not drawing
//   2  exploring    drawn while you explore a move
//   3  always on    drawn all the time
//
// Selection and state are ONE axis on purpose. Anything drawing on the board
// also has a chip next to it, so there is never an overlay running that you
// cannot see the name of or reach in one tap — which is exactly the situation
// the old thirteen-button panel produced.
//
// The chips beside the board cycle the three DISPLAY states (1→2→3→1) and
// never unselect: dropping an overlay off the strip is a decision, and it is
// made here, where the full list is in view.
// ══════════════════════════════════════════════════════════════════════════

// The panel is the control surface only where the sidebar is not on screen.
function visIsPhone(){
  return window.matchMedia('(max-width:760px)').matches &&
         !(typeof proMode !== 'undefined' && proMode);
}

// ── State, and remembering it ─────────────────────────────────────────────
// The app never used to remember your overlay choices at all — every reload
// started from the IND defaults. Now that "selected" is persisted, the state
// has to be too, or a chip would come back in a state you never left it in.
const PIN_STORE = 'bm_pins';
let pinnedInds = [];               // keys, in the order they were added
// First visit: the "start with these" four as chips beside the board. Three
// draw while you explore a move; Pins sits there switched off, one tap away —
// the same as its button in the desktop sidebar.
const PIN_FIRST_RUN = [['threats',2],['counts',2],['unprotected',2],['pins',1]];

// Ghost replies ride in the same panel and strip as the overlays, with one
// state fewer: they only ever draw while you explore a move, so there is no
// "always on". Not in pinnedInds, which everything else here treats as IND
// keys — a flag of its own, and the on/off is the ghost selector's value.
let ghostPinned = false;

function visState(key){
  if(key === 'ghost'){
    // Running means beside the board, however it was switched on — the
    // invariant holds by definition rather than by every path remembering it.
    const on = typeof ghostIsOn === 'function' && ghostIsOn();
    if(on) return 2;
    return ghostPinned ? 1 : 0;
  }
  const ind = IND[key];
  if(!ind || pinnedInds.indexOf(key) < 0) return 0;
  if(ind.on)  return 3;
  if(ind.pre) return 2;
  return 1;
}

const VIS_WORDS = ['', 'beside board', 'exploring', 'always on'];

function pinLabel(key, full){
  const l = document.querySelector('#ib-' + key + ' .ib-lbl');
  if(!l) return key;
  return (full && l.getAttribute('data-full')) || l.textContent.trim();
}

function pinSave(){
  const out = {};
  pinnedInds.forEach(function(k){ out[k] = visState(k); });
  if(ghostPinned) out.ghost = visState('ghost');
  try{ localStorage.setItem(PIN_STORE, JSON.stringify(out)); }catch(e){}
}

function pinLoad(){
  pinnedInds = [];
  ghostPinned = false;
  // Desktop keeps the sidebar column, where pinning does not exist and the IND
  // defaults are what a first visit is supposed to see. Only the phone layout
  // takes its state from here.
  if(!visIsPhone()) return;
  let stored = null;
  try{ stored = JSON.parse(localStorage.getItem(PIN_STORE) || 'null'); }catch(e){}
  // Everything starts off; whatever is stored then switches itself back on.
  // Without this the IND defaults (twelve overlays at "while exploring") would
  // draw on the board with no chip anywhere naming them.
  Object.keys(IND).forEach(function(k){
    if(document.getElementById('ib-' + k)){ IND[k].on = false; IND[k].pre = false; }
  });
  let entries;
  if(stored && !Array.isArray(stored) && typeof stored === 'object'){
    entries = Object.keys(stored).map(function(k){ return [k, stored[k]]; });
  } else if(Array.isArray(stored)){
    entries = stored.map(function(k){ return [k, 1]; });   // older format
  } else {
    entries = PIN_FIRST_RUN.map(function(e){ return e.slice(); });
  }
  entries.forEach(function(pair){
    const k = pair[0], st = pair[1] | 0;
    if(k === 'ghost'){ ghostPinned = st >= 1; return; }
    if(!IND[k] || !document.getElementById('ib-' + k)) return;   // gone in a later build
    if(st <= 0) return;
    pinnedInds.push(k);
    IND[k].on  = (st === 3);
    IND[k].pre = (st >= 2);
  });
  // Whether ghosts run is the selector's saved value (ghostLoadPref), not this
  // store — but anything drawing on the board has a chip beside it.
  if(typeof ghostIsOn === 'function' && ghostIsOn()) ghostPinned = true;
}

// Chips beside the board, overlays and ghost together.
function ghostChipShown(){ return visState('ghost') > 0; }
function pinCount(){ return pinnedInds.length + (ghostChipShown() ? 1 : 0); }

// ── The chips beside the board ────────────────────────────────────────────
function pinRender(){
  const box = document.getElementById('pinChips');
  if(!box) return;
  box.textContent = '';
  pinnedInds.forEach(function(k){
    const b = document.createElement('button');
    b.type = 'button';
    b.id = 'pin-' + k;
    b.className = 'pin-chip';
    // textContent, not innerHTML: these names carry apostrophes and ampersands.
    b.textContent = pinLabel(k, false);
    b.title = pinLabel(k, true) + ' — tap to cycle, hold to peek';
    b.setAttribute('aria-label', pinLabel(k, true));
    b.addEventListener('pointerdown', function(ev){
      if(ibExplain) return;         // an armed tap explains; it never peeks
      ibMainDown(k, ev);
    });
    // A finger that travels is scrolling the strip, not pressing this chip.
    b.addEventListener('pointermove', function(ev){ ibMainMove(k, ev); });
    // No click handler on a chip, so the short-press tap is dispatched here.
    b.addEventListener('pointerup',     function(){ if(!ibMainUp(k)) ibTap(k); });
    b.addEventListener('pointercancel', function(){ ibMainCancel(k); });
    box.appendChild(b);
    ibUpdateUI(k);
  });
  // The ghost chip: a tap switches ghosts on and off. No hold — there is no
  // standing drawing to peek behind.
  if(ghostChipShown()){
    const g = document.createElement('button');
    g.type = 'button';
    g.id = 'pin-ghost';
    g.className = 'pin-chip';
    g.textContent = '👻 Ghosts';
    g.title = 'Ghost replies — tap to switch on or off';
    g.addEventListener('click', function(){
      if(ibExplain){ openHelp('ghostresponses'); return; }
      ghostPinned = true;   // a chip switched off stays beside the board
      ghostToggle();
    });
    box.appendChild(g);
    visPaintGhost();
  }
  // Two rows once there are enough chips to fill them; one while there are
  // not, because a half-empty second row is just a taller oval. Four is the
  // threshold because that is two per row — the first count at which a second
  // row is carrying its own weight.
  //
  // The column count is what makes the grid fill across-then-down rather than
  // down-then-across: ceil(n/2) columns over two rows puts chips 1..k on the
  // top row and the rest underneath, in the order they were pinned.
  const n = pinCount();
  const twoRow = n >= 4;
  box.style.gridTemplateColumns = twoRow
    ? 'repeat(' + Math.ceil(n / 2) + ', max-content)'
    : 'repeat(' + n + ', max-content)';
  // Measured after layout: the fade is a signal that there is more to scroll
  // to, so it has no business showing when there is not.
  requestAnimationFrame(function(){
    box.classList.toggle('fits', box.scrollWidth <= box.clientWidth + 1);
  });
  const hint = document.getElementById('pinHint');
  if(hint) hint.hidden = n > 0;
  const lbl = document.querySelector('.pin-lbl');
  if(lbl) lbl.hidden = n === 0;
}

// ── The panel ─────────────────────────────────────────────────────────────
function visRender(){
  const list = document.getElementById('visList');
  if(!list) return;
  list.textContent = '';
  // Built from the overlay buttons themselves, in the order the sidebar shows
  // them, so this list can never offer an overlay the app does not have.
  document.querySelectorAll('.ind-grid .ib[id^="ib-"]').forEach(function(el){
    const k = el.id.slice(3);
    if(!IND[k]) return;
    const row = document.createElement('button');
    row.type = 'button';
    row.id = 'vis-' + k;
    // The one overlay with no opposite number spans the pair, so the grid does
    // not carry a hole. Everything else comes in mine/theirs couples.
    row.className = 'vis-row' + (k === 'checkthreats' ? ' vis-wide' : '');
    const tick = document.createElement('span');
    tick.className = 'vis-tick';
    tick.textContent = '✓';
    tick.setAttribute('aria-hidden', 'true');
    const txt = document.createElement('span');
    txt.className = 'vis-txt';
    const nm = document.createElement('span');
    nm.className = 'vis-nm';
    // Short name in the cell, full name in the accessible name — a half-width
    // cell cannot hold "Opponent's discovered attacks" without an ellipsis.
    nm.textContent = pinLabel(k, false);
    const st = document.createElement('span');
    st.className = 'vis-st';
    txt.appendChild(nm); txt.appendChild(st);
    row.appendChild(tick); row.appendChild(txt);
    row.addEventListener('click', function(){ visCycle(k); });
    list.appendChild(row);
    visPaintRow(k);
  });
  list.appendChild(visGhostRow(false));
  visPaintGhost();
}

const VIS_GHOST_WORDS = ['', 'beside board', 'exploring'];

// The ghost row: the same row as an overlay's, with the engine-and-depth
// picker beside it — the choice that, on desktop, sits in the sidebar select.
// `picture` builds an inert copy for the tour card: no ids, no handlers.
function visGhostRow(picture){
  const wrap = document.createElement('div');
  wrap.className = 'vis-ghost';
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'vis-row';
  const tick = document.createElement('span');
  tick.className = 'vis-tick';
  tick.textContent = '✓';
  tick.setAttribute('aria-hidden', 'true');
  const txt = document.createElement('span');
  txt.className = 'vis-txt';
  const nm = document.createElement('span');
  nm.className = 'vis-nm';
  nm.textContent = '👻 Ghost replies';
  const st = document.createElement('span');
  st.className = 'vis-st';
  txt.appendChild(nm); txt.appendChild(st);
  row.appendChild(tick); row.appendChild(txt);
  // Depths only: on and off is the row's own job.
  const sel = document.createElement('select');
  sel.className = 'vis-ghost-sel';
  sel.setAttribute('aria-label', 'Ghost reply engine and depth');
  const real = document.getElementById('soloGhostDepth');
  if(real){
    Array.from(real.options).forEach(function(o){
      if(o.value === '0') return;
      const c = document.createElement('option');
      c.value = o.value; c.textContent = o.textContent;
      sel.appendChild(c);
    });
  }
  wrap.appendChild(row); wrap.appendChild(sel);
  if(picture){
    _visPaintGhostInto(wrap);
    return wrap;
  }
  wrap.id = 'vis-ghost';
  row.addEventListener('click', visGhostCycle);
  sel.addEventListener('change', function(){ ghostPickDepth(sel.value); });
  return wrap;
}

function _visPaintGhostInto(wrap){
  const st = visState('ghost');
  const row = wrap.querySelector('.vis-row');
  const sel = wrap.querySelector('select');
  if(row){
    row.classList.remove('sel','exp','on');
    if(st >= 1) row.classList.add('sel');
    if(st === 2) row.classList.add('exp');
    const w = row.querySelector('.vis-st');
    // Maia ghosts without the model fall back to Flounder; say so here, where
    // the choice was made, since the desktop warning box is not on a phone.
    const noMaia = st === 2 && typeof ghostMode === 'function' && ghostMode() === 'maia' &&
                   !(typeof _maiaReady !== 'undefined' && _maiaReady);
    // The desktop's 2-player note is in the sidebar, which a phone hides.
    const mpLive = st === 2 && typeof ghostEnabled === 'function' && !ghostEnabled();
    if(w) w.textContent = mpLive ? 'paused in 2-player games'
                        : noMaia ? 'exploring · Maia not downloaded' : VIS_GHOST_WORDS[st];
    row.setAttribute('aria-label', 'Ghost replies — ' + (VIS_GHOST_WORDS[st] || 'off'));
    row.setAttribute('aria-pressed', st >= 1 ? 'true' : 'false');
  }
  if(sel){
    const real = document.getElementById('soloGhostDepth');
    const v = (real && real.value !== '0') ? real.value : _ghostLastDepth;
    sel.value = v;
    // The attribute as well as the property: the tour card is built from
    // outerHTML, which carries only attributes.
    Array.from(sel.options).forEach(function(o){ o.toggleAttribute('selected', o.value === v); });
  }
}

function visPaintGhost(){
  const wrap = document.getElementById('vis-ghost');
  if(wrap) _visPaintGhostInto(wrap);
  const chip = document.getElementById('pin-ghost');
  if(chip){
    chip.classList.remove('on','pre','pressing');
    if(visState('ghost') === 2) chip.classList.add('pre');
    chip.setAttribute('aria-label', 'Ghost replies — ' + (visState('ghost') === 2 ? 'on' : 'off'));
  }
}

// off → beside board → exploring → off, like an overlay row minus "always on".
function visGhostCycle(){
  if(ibExplain){ openHelp('ghostresponses'); return; }
  const had = pinCount();
  const next = (visState('ghost') + 1) % 3;
  ghostPinned = next >= 1;
  const on = next === 2;
  if(on !== ghostIsOn()) ghostToggle();   // saves, repaints, and pins
  pinSave();
  pinRender();
  visPaintGhost();
  if((had === 0) !== (pinCount() === 0) && typeof resizeBoard === 'function') resizeBoard();
}


// Painted from IND by ibUpdateUI, alongside the sidebar button and the chip —
// one pass, so the three views of a value cannot disagree.
function visPaintRow(key){
  const row = document.getElementById('vis-' + key);
  if(!row) return;
  const st = visState(key);
  row.classList.remove('sel','exp','on');
  if(st >= 1) row.classList.add('sel');
  if(st === 2) row.classList.add('exp');
  if(st === 3) row.classList.add('on');
  const w = row.querySelector('.vis-st');
  if(w) w.textContent = VIS_WORDS[st];
  row.setAttribute('aria-label', pinLabel(key, true) + ' — ' + (VIS_WORDS[st] || 'off'));
  row.setAttribute('aria-pressed', st >= 1 ? 'true' : 'false');
}

// off → beside board → exploring → always on → off.
function visCycle(key){
  const ind = IND[key]; if(!ind) return;
  if(ibExplain){ openHelp(key); return; }   // stays armed; see ibExplainToggle
  const had = pinCount();
  const next = (visState(key) + 1) % 4;
  const i = pinnedInds.indexOf(key);
  if(next === 0){
    if(i >= 0) pinnedInds.splice(i, 1);
    ind.on = false; ind.pre = false;
  } else {
    if(i < 0) pinnedInds.push(key);
    ind.on  = (next === 3);
    ind.pre = (next >= 2);
  }
  pinSave();
  pinRender();
  ibUpdateUI(key);
  indApply();
  // The strip appears with its first chip and goes with its last, and the
  // board is sized around it — but only then, not on every tap.
  if((had === 0) !== (pinCount() === 0) && typeof resizeBoard === 'function') resizeBoard();
}

// Both footer buttons used to be hold-to-peek utilities in the sidebar. Held
// gestures only pay off where the controls sit BESIDE the board; from a panel
// that covers it, they are ordinary actions.
function visClearAll(){
  pinnedInds.slice().forEach(function(k){ IND[k].on = false; IND[k].pre = false; });
  pinnedInds = [];
  // Everything off the board means the ghosts too. (Show all leaves them be:
  // it is "every overlay", and ghosts are an engine's guess, not an overlay.)
  ghostPinned = false;
  if(ghostIsOn()) ghostToggle();
  pinSave(); pinRender(); visRender();
  if(typeof ibRefreshAll === 'function') ibRefreshAll();
  indApply();
  if(typeof resizeBoard === 'function') resizeBoard();
}

function visShowAll(){
  document.querySelectorAll('.ind-grid .ib[id^="ib-"]').forEach(function(el){
    const k = el.id.slice(3);
    if(!IND[k]) return;
    if(pinnedInds.indexOf(k) < 0) pinnedInds.push(k);
    IND[k].on = true; IND[k].pre = true;
  });
  pinSave(); pinRender(); visRender();
  if(typeof ibRefreshAll === 'function') ibRefreshAll();
  indApply();
  if(typeof resizeBoard === 'function') resizeBoard();
}

// The frame between "in the layout" and "animate to open" is a frame in which
// a close can arrive — and did, leaving the panel open because the pending
// callback added .in after close had removed it. The id is held so close can
// cancel it.
let _visOpenRaf = 0;

function visPanelOpen(){
  const w = document.getElementById('visPanel');
  if(!w) return;
  visRender();
  w.hidden = false;
  cancelAnimationFrame(_visOpenRaf);
  _visOpenRaf = requestAnimationFrame(function(){ w.classList.add('in'); });
}

function visPanelClose(){
  const w = document.getElementById('visPanel');
  if(!w || w.hidden) return;
  cancelAnimationFrame(_visOpenRaf);   // an open that has not painted yet
  const card = document.getElementById('visCard');
  if(card){ card.classList.remove('vis-dragging'); card.style.transform = ''; }
  w.classList.remove('in');
  // Leave it in the layout until the slide-out has finished.
  setTimeout(function(){ if(!w.classList.contains('in')) w.hidden = true; }, 200);
  // An armed explanation is scoped to the visit that armed it.
  if(ibExplain) ibExplainToggle(false);
}

// ── Swipe right to close, on every panel ──────────────────────────────────
// The board-vision panel got this gesture first and it should not have been
// special: every panel here slides in from the right edge, so pushing one back
// off that edge is the obvious way to dismiss it. Bound once, over the whole
// .slide-panel family.
//
// The listener sits on the panel and NOT on its scroller, and it deliberately
// does not care what is under the finger — a swipe that starts on a button is
// still a swipe, which is the bug this replaces. The click that a browser
// delivers after that pointerup is swallowed (see _panelSwipeClick).
function bindPanelSwipe(el, onClose){
  if(!el || el._swipeBound) return;
  el._swipeBound = true;
  let d = null;
  const CLS = el.classList.contains('vis-card') ? 'vis-dragging' : 'panel-dragging';

  el.addEventListener('pointerdown', function(e){
    if(e.pointerType === 'mouse' && e.button !== 0) return;
    d = { x:e.clientX, y:e.clientY, dx:0, live:false, id:e.pointerId };
  });
  el.addEventListener('pointermove', function(e){
    if(!d || e.pointerId !== d.id) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if(!d.live){
      // Not a swipe until it is unambiguously horizontal and rightward. A
      // mostly-vertical drag is the panel's own scroller and is handed back.
      if(Math.abs(dy) > Math.abs(dx) || dx < 10){
        if(Math.abs(dy) > 12) d = null;
        return;
      }
      d.live = true;
      el.classList.add(CLS);
      try{ el.setPointerCapture(e.pointerId); }catch(err){}
    }
    d.dx = Math.max(0, dx);
    el.style.transform = 'translateX(' + d.dx + 'px)';
    if(e.cancelable) e.preventDefault();
  });
  const end = function(){
    if(!d) return;
    const wasLive = d.live, dist = d.dx;
    d = null;
    if(!wasLive) return;
    el.classList.remove(CLS);
    // The press that just ended was a drag, so the click the browser is about
    // to deliver must not also press whatever is under the finger.
    _panelSwipeClick = true;
    if(dist > 60){ el.style.transform = ''; onClose(); }
    else { el.style.transform = ''; }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', function(){
    if(d && d.live){ el.classList.remove(CLS); el.style.transform = ''; }
    d = null;
  });
}

// Set the instant a swipe ends; cleared by the click it swallows, or by the
// next press if no click arrives.
let _panelSwipeClick = false;
document.addEventListener('click', function(e){
  if(!_panelSwipeClick) return;
  _panelSwipeClick = false;
  e.stopPropagation(); e.preventDefault();
}, true);
document.addEventListener('pointerdown', function(){ _panelSwipeClick = false; }, true);

function bindAllPanelSwipes(){
  document.querySelectorAll('.slide-panel').forEach(function(p){
    bindPanelSwipe(p, closeAllPanels);
  });
}

// ── The board-vision panel's own wiring ───────────────────────────────────
// The list scrolls vertically, so the card declares touch-action:pan-y and
// only horizontal movement reaches this. A drag that turns out to be vertical
// is handed straight back.
function visBindPanel(){
  const card = document.getElementById('visCard');
  const scrim = document.getElementById('visScrim');
  // Tapping the board behind the panel closes it.
  if(scrim) scrim.addEventListener('click', visPanelClose);
  // Same gesture as every other panel — including the part that made this one
  // work over a button rather than only over the gaps between them.
  bindPanelSwipe(card, visPanelClose);
  bindAllPanelSwipes();
}

// ── Hold-to-peek on the grid, where the grid is beside the board ──────────
// The gesture is not on the phone at all: the overlay controls are in a panel
// that covers the board, and the chips beside the board have their own binding
// in pinRender(). At desktop widths the grid sits in a column NEXT TO the
// board, nothing is covered, and holding a button to see the position without
// that overlay is as useful as it ever was.
//
// Bound here rather than inline because the condition is a media query rather
// than a piece of markup — the same button is tap-only or holdable depending
// on how wide the screen is, and that can change under the user's hands when
// a phone is turned sideways.
function ibBindHold(){
  document.querySelectorAll('.ind-grid .ib[id^="ib-"]').forEach(function(ib){
    const key = ib.id.slice(3);
    const btn = ib.querySelector('.ib-main');
    if(!btn || !IND[key]) return;
    btn.addEventListener('pointerdown', function(e){
      _ibHeldRelease = false;       // a fresh press; nothing to swallow
      // Explain mode is a single deliberate tap, never a peek.
      if(visIsPhone() || ibExplain) return;
      ibMainDown(key, e);
    });
    btn.addEventListener('pointermove', function(e){ ibMainMove(key, e); });
    btn.addEventListener('pointerup', function(){
      if(!IND[key].pressing && ibHeld[key] === undefined) return;
      if(ibMainUp(key)) _ibHeldRelease = true;
    });
    ['pointerleave','pointercancel'].forEach(function(t){
      btn.addEventListener(t, function(){ ibMainCancel(key); });
    });
  });
}

// ── The style palette, opened on one of its two halves ────────────────────
function openThemePanel(view){
  const p = document.getElementById('themePanel');
  if(p){
    p.dataset.view = (view === 'pieces') ? 'pieces' : 'board';
    const t = document.getElementById('themePanelTitle');
    if(t) t.textContent = (view === 'pieces') ? 'Piece style' : 'Board & background';
  }
  openPanel('themePanel');
  // The swatch grids and the piece list are built lazily on first open; the
  // panel's transitionend handler does that too, but a panel that is already
  // open has no transition to end.
  if(typeof setupThemePanel === 'function') setupThemePanel();
}

// ── Appearance rows in Board settings ─────────────────────────────────────
const PIECE_SET_NAMES = {
  unicode:'Unicode', staunton:'Staunton', rhosgfx_solid:'RhosGFX Solid',
  rhosgfx_outline:'RhosGFX Outline', rhosgfx_wood:'RhosGFX Wood', rhosgfx_flat:'RhosGFX Flat',
};

function bsToggleShell(){
  if(typeof setShell === 'function') setShell((typeof proMode !== 'undefined' && proMode) ? 'amateur' : 'pro');
  bsSyncAppearance();
}

// Each Appearance row carries its current value, so the panel answers "which
// board am I on, which pieces am I using" without opening anything further.
function bsSyncAppearance(){
  const pt = document.getElementById('selPassTurns');
  if(pt) pt.value = passTurns ? 'turn' : 'stay';
  const b = document.getElementById('bsBoardVal');
  if(b) b.textContent = (typeof proMode !== 'undefined' && proMode) ? 'Plain Board' : 'Visualization Board';
  const p = document.getElementById('bsPieceVal');
  if(p) p.textContent = PIECE_SET_NAMES[typeof currentPieceSet !== 'undefined' ? currentPieceSet : ''] || '—';
  const t = document.getElementById('bsThemeVal');
  if(t){
    const bt = (typeof BOARD_THEMES !== 'undefined' && typeof currentBoardTheme !== 'undefined' &&
                BOARD_THEMES[currentBoardTheme] && BOARD_THEMES[currentBoardTheme].name) || currentBoardTheme || '';
    t.textContent = bt ? String(bt) : '';
  }
}

// ══════════════════════════════════════════════════════════════════════════
// THE PHONE GAME BAR
// --------------------------------------------------------------------------
// Every button here calls the same function its sidebar twin calls, so there
// is one behaviour with two front doors. syncPhoneBar() answers only "which of
// them is on screen", and takes that from the same conditions syncActionRow()
// uses for the sidebar row — they are called together so the two cannot drift.
// ══════════════════════════════════════════════════════════════════════════
function syncPhoneBar(){
  const bar = document.getElementById('phoneBar');
  if(!bar) return;
  const show = function(id, on){
    const el = document.getElementById(id);
    if(el) el.style.display = on ? '' : 'none';
  };
  const inGame = (typeof _gameInProgress === 'function') ? _gameInProgress() : false;
  // "Solo" is an exploration with no opponent: there is nobody to resign to
  // and nobody to offer a draw.
  const isSolo = !sameScreenGame && !(typeof botActive !== 'undefined' && botActive) &&
                 !(typeof mpRoomId !== 'undefined' && mpRoomId &&
                   typeof mpMode !== 'undefined' && mpMode === 'ingame');
  const vs = inGame && !isSolo;
  show('pbResign', vs);
  show('pbDraw',   vs);
  show('pbReset',  typeof soloResetAvailable === 'function' && soloResetAvailable());
  // The moment a game ends, the slot Resign and Draw held carries Rematch and
  // Review — the sidebar row's end-of-game pair (syncActionRow). That row is
  // hidden on a phone, and until this bar carried them a finished game on a
  // phone could not be reviewed at all.
  const over = typeof gameOver !== 'undefined' && gameOver;
  // A bot game's review keeps Rematch (it opens by itself when the game ends).
  show('pbRematch', over || (inReplay && typeof _reviewRematchBot !== 'undefined' && _reviewRematchBot));
  show('pbReview',  over && typeof gameMovesAlgebraic !== 'undefined' &&
                    gameMovesAlgebraic.length > 0 && !inReplay);
  // Chat follows the chat box itself rather than re-deriving "is this a
  // 2-player game" a fourth time.
  const cb = document.getElementById('chatBox');
  show('pbChat', !!(cb && cb.style.display && cb.style.display !== 'none'));
  // The labels shrink a half point when all seven are up; see #phoneBar.seven.
  const n = [...bar.children].filter(el => el.style.display !== 'none').length;
  bar.classList.toggle('seven', n >= 7);
}

// Expand the chat and put it where it can be read. It sits below the board in
// the same column, so this is a scroll, not a panel.
function phoneChatOpen(){
  const box = document.getElementById('chatBox');
  if(!box) return;
  if(typeof chatExpanded !== 'undefined' && !chatExpanded &&
     typeof chatToggleExpand === 'function') chatToggleExpand();
  try{ box.scrollIntoView({block:'nearest', behavior:'smooth'}); }catch(e){}
  const inp = document.getElementById('chatInput');
  if(inp) try{ inp.focus({preventScroll:true}); }catch(e){}
}

// ── Which way round the board is drawn ────────────────────────────────────
// Two separate facts used to be one variable. `boardFlipped` means "the seat
// you are sitting in" — the bot and multiplayer code set it when you are
// playing Black — and every renderer ALSO or-ed in `mpRole === 'black'` on
// top. That left no way to express "turn the board round for a moment", which
// is all a flip button is: setting boardFlipped=false while playing Black
// online was simply overruled by the or-ed clause, and the button did nothing.
//
// `viewFlip` is that second fact, and it is a pure view state — it never
// changes whose pieces are whose, whose clock is running, or which colour you
// are playing. It is reset when you sit down at a new board, because the seat
// changing is exactly when "turned round from the seat" stops meaning anything.
let viewFlip = false;

// Two people sharing one device: the board stays as it is, or turns to face
// whoever is to move. `var`s because start-up draws the board before some of
// what these read exists.
var passTurns = false;
try{ passTurns = localStorage.getItem('bm_pass_turns') === '1'; }catch(e){}
var _passSide = 'w', _passTimer = 0;

// Only on a board with no opponent: no bot, room, review, Lichess, puzzle or
// position editor.
function passTurning(){
  if(!passTurns) return false;
  try{
    return !((typeof botActive !== 'undefined' && botActive) ||
             (typeof mpRoomId !== 'undefined' && mpRoomId) ||
             (typeof inReplay !== 'undefined' && inReplay) ||
             (typeof peActive === 'function' && peActive()) ||
             (typeof lichessHostTab === 'function' && lichessHostTab()) ||
             (typeof pzGameOnBoard === 'function' && pzGameOnBoard()));
  }catch(e){ return false; }
}

// Called on every turn change. The turn waits half a second so the player who
// moved sees the piece land; a new or reset game turns at once.
function passSync(){
  clearTimeout(_passTimer);
  if(!passTurning() || _passSide === turn) return;
  if(!gameMovesAlgebraic.length){ _passSide = turn; return; }
  _passTimer = setTimeout(function(){
    _passSide = turn;
    updatePlayerBoxes(); render();
  }, 500);
}

function setPassTurns(on){
  passTurns = !!on;
  try{ localStorage.setItem('bm_pass_turns', passTurns ? '1' : '0'); }catch(e){}
  _passSide = turn; viewFlip = false;
  updatePlayerBoxes();
  if(typeof resizeBoard === 'function') resizeBoard();
  render();
}

// ── A two-player game on this screen ─────────────────────────────────────
// Both sides are played here, with a clock, a result and a rematch. No server.
// `var`: resetGame and the buttons read it before this line has run.
var sameScreenGame = null;   // { tc: '10-0' } while one is on the board

function mpPick(where){
  _mpPicked = where;
  _mpShowPick();
}
var _mpPicked = 'online';
function _mpShowPick(){
  const local = _mpPicked === 'local' && !mpRoomId;
  const show = (id, on, how) => { const el = document.getElementById(id); if(el) el.style.display = on ? how : 'none'; };
  show('mpChoice', !mpRoomId, 'flex');
  show('mpLocalView', local, 'flex');
  if(local){ show('mpMainView', false); show('mpServerNote', false); }
  else {
    show('mpServerNote', true, '');
    if(typeof mpMode === 'undefined' || mpMode === 'idle') show('mpMainView', true, 'flex');
  }
  for(const [id, on] of [['mpPickLocal', local], ['mpPickOnline', !local]]){
    const b = document.getElementById(id);
    if(!b) continue;
    b.className = on ? 'mp-action-primary' : 'mp-action-secondary';
    b.setAttribute('aria-pressed', String(on));
  }
  if(local){
    const el = document.getElementById('ssBoard');
    if(el) el.value = passTurns ? 'turn' : 'stay';
  }
}

function startSameScreenGame(){
  if(typeof lichessHosting === 'function' && lichessHosting()){ lichessExplainLock(); return; }
  if(!confirmAbandonLiveGame('Start a new game')) return;
  abandonLiveGameContexts();
  const flip = document.getElementById('ssBoard').value === 'turn';
  _sameScreenBegin(document.getElementById('ssTime').value);
  setPassTurns(flip);
  closeAllPanels();
}
// Also the rematch.
function _sameScreenBegin(tc){
  _sameScreenClock(tc);
  clockInit(TIME_CONTROLS.sameScreen.time ? 'sameScreen' : 'untimed');
  resetGame();
  sameScreenGame = { tc };
  boardFlipped = false; viewFlip = false;
  const bc = document.getElementById('board-col');
  if(bc) bc.classList.remove('board-flipped');
  _passSide = turn;
  updatePlayerBoxes(); updateActionBtn(); render();
  if(typeof proSync === 'function') proSync();
  if(typeof speechEvent === 'function') speechEvent('New game. White to move');
}
// Its own entry: "custom" belongs to the bot builder and the online lobby,
// which rewrite it whenever their panels open.
function _sameScreenClock(tc){
  const [min, inc] = String(tc).split('-').map(Number);
  TIME_CONTROLS.sameScreen = { label: min + '+' + inc, time: min * 60, inc: inc || 0 };
}
function _sameScreenEndDrawn(){
  if(gameOver) return;
  gameOver = true;
  gameOverMsg = 'Draw by agreement ½-½';
  clockStop(); updatePlayerBoxes(); render(); showRematchBtn(true);
}

function boardViewFlipped(){
  // `boardFlipped` is a `let` in 30-board-ui.js and this is called from
  // 20-chess-core.js, which sits between them in the concatenation — so the
  // read is guarded rather than direct. typeof on a let in its temporal dead
  // zone still throws, hence the try.
  let seat = false;
  try {
    seat = (typeof boardFlipped !== 'undefined' && boardFlipped) ||
           (typeof mpRole !== 'undefined' && mpRole === 'black' &&
            typeof mpInGame === 'function' && mpInGame());
  } catch(e) { return false; }
  if(passTurning()) seat = _passSide === 'b';
  return viewFlip ? !seat : seat;
}

// The clocks follow the board: your own clock belongs next to your own pieces
// whichever way round it is drawn. Called from updatePlayerBoxes(), which
// already runs after every move and turn change, so any code that sets
// boardFlipped directly gets the class corrected without knowing this exists.
function syncBoardOrientation(){
  const bc = document.getElementById('board-col');
  if(bc) bc.classList.toggle('board-flipped', boardViewFlipped());
}

function flipPerspective(){
  if(typeof proMode !== 'undefined' && proMode){
    if(typeof proFlipBoard === 'function') proFlipBoard();
    return;
  }
  viewFlip = !viewFlip;
  syncBoardOrientation();
  if(typeof syncCommitChipMount === 'function') syncCommitChipMount();
  if(typeof resizeBoard === 'function') resizeBoard();
  if(typeof render === 'function') render();
}

// ── Board square color helper ─────────────────────────────────────────
function sqColor(r,c){
  const t=BOARD_THEMES[currentBoardTheme]||BOARD_THEMES.classic;
  return (r+c)%2===0?t.light:t.dark;
}

// ── State vars ────────────────────────────────────────────────────────
let replayMoves=[],replayIdx=0,inReplay=false;
let cleanMode=false;
let gameMovesAlgebraic=[];


// ── Chat system ───────────────────────────────────────────────────────────────
let chatExpanded = false;

function chatShow(visible){
  const box = document.getElementById('chatBox');
  if(box) box.style.display = visible ? 'flex' : 'none';
  if(typeof syncPhoneBar === 'function') syncPhoneBar();
  if(visible){
    // Always start collapsed when a game begins
    chatExpanded = false;
    const body = document.getElementById('chatBody');
    if(body) body.style.display = 'none';
    const chev = document.getElementById('chatChevron');
    if(chev) chev.style.transform = '';   // ▼ = collapsed, no rotation
  }
  if(!visible) chatClearUnread();
}

function chatToggleExpand(noFocus){
  chatExpanded = !chatExpanded;
  const body = document.getElementById('chatBody');
  const chev = document.getElementById('chatChevron');
  if(body) body.style.display = chatExpanded ? 'flex' : 'none';
  // ▼ rotated 180° = ▲ when expanded
  if(chev) chev.style.transform = chatExpanded ? 'rotate(180deg)' : '';
  if(chatExpanded){
    chatClearUnread();
    const msgs = document.getElementById('chatMessages');
    if(msgs) msgs.scrollTop = msgs.scrollHeight;
    // Focus the input so the user can type immediately — but NOT when the
    // expand was triggered by an incoming message (stealing focus mid-game,
    // or popping the mobile keyboard, would be worse than the message).
    if(!noFocus){
      const inp = document.getElementById('chatInput');
      if(inp) inp.focus();
    }
  }
}

function chatSend(){
  const input = document.getElementById('chatInput');
  if(!input) return;
  const text = input.value.trim();
  if(!text) return;
  if(!mpWs || mpWs.readyState !== WebSocket.OPEN) return;
  mpWs.send(JSON.stringify({type:'chat', text}));
  chatAppend('You', text, true);
  input.value = '';
}

function chatAppend(from, text, isMe){
  const msgs = document.getElementById('chatMessages');
  if(!msgs) return;
  const safe = text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const line = document.createElement('div');
  line.className = 'chat-msg ' + (isMe ? 'mine' : 'theirs');
  line.innerHTML = '<span class="chat-sender">' + (isMe ? 'You' : from) + ':</span> ' + safe;
  msgs.appendChild(line);
  msgs.scrollTop = msgs.scrollHeight;
  // Auto-expand chat on an incoming message so it's immediately visible —
  // no unread dot to click. Expand without stealing keyboard focus.
  if(!isMe && !chatExpanded) chatToggleExpand(true);
}

// ══════════════════════════════════════════════════════════════════════════
// PRO SHELL — in-app switchable mode. Reuses the live board/engine/game state;
// only the surrounding chrome changes. Additive: amateur shell is untouched
// unless proMode is on.
// ══════════════════════════════════════════════════════════════════════════
let proMode = false;
let _proSaved = null;   // amateur board settings, restored on exit

function setShell(mode){
  const toPro = (mode === 'pro');
  if(toPro === proMode) return;
  proMode = toPro;
  document.body.classList.toggle('pro-mode', proMode);
  try{ localStorage.setItem('bm_shell', proMode ? 'pro' : 'amateur'); }catch(e){}
  if(proMode){
    proMountChat();
    proMountChip();
    proApplyBoardClean();   // slate board + indicators off (minimal look)
    proSync();
  } else {
    proUnmountChat();
    proUnmountChip();
    proRestoreBoard();
  }
  if(typeof render === 'function') render();
  if(typeof distUpdateVisibility === 'function') distUpdateVisibility();
  // Board experience lives in the style palettes now — sync their buttons and
  // let the bot panel's Appearance popover know.
  document.querySelectorAll('[data-shell-btn]').forEach(b =>
    b.classList.toggle('active', b.dataset.shellBtn === (proMode ? 'pro' : 'amateur')));
  // The header switch paints its lit half from body.pro-mode; this is the
  // same fact for a screen reader.
  const st = document.getElementById('shellToggle');
  if(st) st.setAttribute('aria-pressed', proMode ? 'true' : 'false');
  // A review carried across from the Expert board: the odds panel was off
  // there, so it holds no position yet. Rebuilding the current step hands it
  // one without moving the review.
  if(!proMode && typeof inReplay !== 'undefined' && inReplay &&
     typeof rebuildToReplayIdx === 'function'){
    rebuildToReplayIdx(replayIdx);
    if(typeof distOpenForReview === 'function') distOpenForReview();
  }
  // The board reserves room for what its column carries, and the two shells
  // carry different things (a review's controls, for one).
  if(typeof resizeBoard === 'function') resizeBoard();
  if (typeof _syncPanelTheme === 'function' && typeof BG_THEMES !== 'undefined') {
    _syncPanelTheme(BG_THEMES[currentBgTheme] || BG_THEMES.navy);
  }
}
function toggleShell(){ setShell(proMode ? 'amateur' : 'pro'); }

// proToggleGear() lived here. The menu it opened held six items, five of which
// were already buttons on the same column — so "More" led to a copy of the
// screen you were looking at. ⚙ opens Board settings now, and the tour, the one
// item with nowhere else to be, is a row in it.

function proFlipBoard(){
  if(passTurning()) viewFlip = !viewFlip;   // the seat is set by the turn
  else if(typeof boardFlipped !== 'undefined') boardFlipped = !boardFlipped;
  if(typeof render === 'function') render();
  proSync();
}

// Minimal board: slate squares, no legal dots, no ghosts, no indicator overlays
function proApplyBoardClean(){
  _proSaved = {
    boardTheme: (typeof currentBoardTheme !== 'undefined') ? currentBoardTheme : null,
    legal: document.getElementById('cbLegalToggle') ? document.getElementById('cbLegalToggle').checked : null,
    ghost: document.getElementById('soloGhostDepth') ? document.getElementById('soloGhostDepth').value : null,
    // The overlay choices too. clearAllSelections below used to be a one-way
    // trip: a visit to the Expert board came back to a Visualization board
    // with every overlay off — and with the board switch in the header now,
    // that round trip is one click each way.
    ind: (typeof IND !== 'undefined') ? _indSnapshot() : null,
  };
  if(typeof applyBoardTheme === 'function') applyBoardTheme('slate');
  const lg = document.getElementById('cbLegalToggle'); if(lg) lg.checked = false;
  const gh = document.getElementById('soloGhostDepth');
  if(gh){ gh.value = '0'; if(typeof ghostModeChanged === 'function') ghostModeChanged(); }
  if(typeof clearAllSelections === 'function') clearAllSelections();
  if(typeof indApply === 'function') indApply();   // recompute → all showing* flags off
}
function proRestoreBoard(){
  if(!_proSaved) return;
  if(_proSaved.boardTheme && typeof applyBoardTheme === 'function') applyBoardTheme(_proSaved.boardTheme);
  const lg = document.getElementById('cbLegalToggle'); if(lg && _proSaved.legal != null){ lg.checked = _proSaved.legal; }
  const gh = document.getElementById('soloGhostDepth');
  if(gh && _proSaved.ghost != null){ gh.value = _proSaved.ghost; if(typeof ghostModeChanged === 'function') ghostModeChanged(); }
  if(_proSaved.ind){
    Object.keys(_proSaved.ind).forEach(k => {
      if(IND[k]){ IND[k].on = _proSaved.ind[k].on; IND[k].pre = _proSaved.ind[k].pre; }
    });
    if(typeof ibRefreshAll === 'function') ibRefreshAll();
  }
  if(typeof ghostSyncUI === 'function') ghostSyncUI();
  _proSaved = null;
  if(typeof indApply === 'function') indApply();   // recompute the amateur indicators
}

// The commit chip belongs with the player's OWN clock in both shells — it is a
// control for your moves, so it sits where your time sits. That target moves:
// the pro shell has its own panel, and in the amateur shell .board-flipped
// swaps the two player boxes so "your" box is playerBoxB when you play Black.
// Rather than hunt down every place the flip can change, this is called from
// updatePlayerBoxes() (which already runs after every move and turn change)
// and no-ops when the chip is already where it belongs.
function syncCommitChipMount(){
  const chip = document.getElementById('commitModeChip');
  if(!chip) return;
  let mount;
  if(typeof proMode !== 'undefined' && proMode){
    mount = document.getElementById('proChipMount');
  } else {
    // The bottom box is the player's own. boardFlipped is set when the human
    // plays Black, which moves playerBoxB to the bottom.
    const flipped = (typeof boardFlipped !== 'undefined' && boardFlipped) ||
                    (typeof mpRole !== 'undefined' && mpRole === 'black' &&
                     typeof mpRoomId !== 'undefined' && mpRoomId);
    mount = document.getElementById(flipped ? 'chipMountB' : 'chipMountW');
  }
  if(mount && chip.parentNode !== mount) mount.appendChild(chip);
}
function proMountChip(){ syncCommitChipMount(); }
function proUnmountChip(){ syncCommitChipMount(); }

function proMountChat(){
  const chat = document.getElementById('chatBox');
  const mount = document.getElementById('proChatMount');
  if(chat && mount && chat.parentNode !== mount) mount.appendChild(chat);
}
function proUnmountChat(){
  const chat = document.getElementById('chatBox');
  const col = document.getElementById('board-col');
  if(chat && col && chat.parentNode !== col){
    const pw = document.getElementById('playerBoxW');
    if(pw && pw.nextSibling) col.insertBefore(chat, pw.nextSibling);
    else col.appendChild(chat);
  }
}

// Phone only: the move list is collapsed under its header (the caret and peek
// are display:none above 760px, where the list is always open), so the header
// is the toggle. Harmless on desktop — nothing there is hidden to reveal.
function proToggleNotation(){
  const card = document.getElementById('proNotationCard');
  if(card) card.classList.toggle('open');
}

// Last two full moves, for the collapsed notation strip. Kept to two pairs so
// it fits the strip at phone width without truncating — the newest move is the
// point of the peek, and an ellipsis would eat it.
// The position the Expert board's move list counts from: a review's own
// start, or a live game's set position (see moveNumberStart).
function _proNotationStart(){
  return moveNumberStart((typeof inReplay !== 'undefined' && inReplay)
    ? (typeof replayBaseFen !== 'undefined' ? replayBaseFen : null) : _pgnSetupFen());
}
function proNotationPeekText(){
  if(typeof gameMovesAlgebraic === 'undefined' || !gameMovesAlgebraic.length) return '';
  const st = _proNotationStart(), off = st.black ? 1 : 0;
  const plies = gameMovesAlgebraic.length + off;
  let out = [];
  for(let r = Math.floor(Math.max(0, plies - 4) / 2); r*2 < plies; r++){   // whole move pairs
    const i = r*2 - off;
    out.push((st.num + r) + '.' + (i >= 0 ? gameMovesAlgebraic[i] : '…') +
             (gameMovesAlgebraic[i+1] ? ' ' + gameMovesAlgebraic[i+1] : ''));
  }
  return out.join('  ');
}

function proRenderNotation(){
  const peek = document.getElementById('proNotationPeek');
  if(peek) peek.textContent = proNotationPeekText();
  const el = document.getElementById('proMoves');
  if(!el || typeof gameMovesAlgebraic === 'undefined') return;
  const _vt = (typeof variantTagText === 'function') ? variantTagText() : '';
  const _vtHtml = _vt ? '<div class="pro-moves-empty" style="font-style:normal;">' + _vt + '</div>' : '';
  if(!gameMovesAlgebraic.length){ el.innerHTML = _vtHtml + '<div class="pro-moves-empty">No moves yet</div>'; return; }
  // During replay, highlight the move at the current replay position.
  const hiIdx = (typeof inReplay !== 'undefined' && inReplay && typeof replayIdx !== 'undefined')
    ? replayIdx - 1 : -1;
  // Outside live play, moves are clickable — jump the board to that position
  const clickable = typeof _isLiveGame === 'function' && !_isLiveGame();
  const attrs = i => clickable ? ' pro-mclick" onclick="proMoveClick(' + i + ')"' : '"';
  let html = _vtHtml;
  // A game from a set position counts from its move, and when Black moved
  // first the first row's White column is empty ("30. … h6").
  const st = _proNotationStart();
  const off = st.black ? 1 : 0;   // the list's index i is ply i + off of the rows
  for(let r=0; r*2 < gameMovesAlgebraic.length + off; r++){
    const i = r*2 - off;          // White's move in this row (-1: before the start)
    const n = st.num + r;
    const w = i >= 0 ? gameMovesAlgebraic[i] || '' : '…';
    const b = gameMovesAlgebraic[i+1] || '';
    const wHi = i >= 0 && i === hiIdx ? ' pro-mhi' : '';
    const bHi = i+1 === hiIdx ? ' pro-mhi' : '';
    html += '<div class="pro-moverow"><span class="pro-mnum">' + n + '.</span>' +
            (i >= 0 ? '<span class="pro-mw' + wHi + attrs(i) + '>' + w + '</span>'
                    : '<span class="pro-mw">' + w + '</span>') +
            (b ? '<span class="pro-mb' + bHi + attrs(i+1) + '>' + b + '</span>'
               : '<span class="pro-mb"></span>') + '</div>';
  }
  el.innerHTML = html;
  // Keep the highlighted move in view during replay; otherwise stick to the end
  const hi = el.querySelector('.pro-mhi');
  if(hi && typeof hi.scrollIntoView === 'function') hi.scrollIntoView({ block:'nearest' });
  else el.scrollTop = el.scrollHeight;
}

// The rating the bot's engine is set to, as the Expert board shows it: the
// Flounder dial for Flounder (book or not), the Elometer for Maia. A Hybrid
// blend plays a different rating move by move and has no one number, so it
// shows none rather than an average it never plays at.
function proBotRatingText(){
  if(typeof botTab === 'undefined' || botTab === 'hybrid') return '';
  if(botTab === 'sf' || botTab === 'lcsf') return 'ELO ' + flounderSliderElo();
  const r = parseInt(maia3SelectedRating, 10);
  return Number.isFinite(r) ? 'ELO ' + r : '';
}

// Mirror live game state into the pro side column (clocks, names, turn, moves)
function proSync(){
  if(!proMode) return;
  proRenderNotation();
  // As the board is drawn — the seat and any view flip together (a Lichess
  // host's board is turned to the bot's side) — not the seat alone.
  const flipped = boardViewFlipped();
  const topIsWhite = flipped;             // top strip = side at top of the board
  const tTime = document.getElementById(topIsWhite ? 'timeW' : 'timeB');
  const bTime = document.getElementById(topIsWhite ? 'timeB' : 'timeW');
  const ct = document.getElementById('proClockTop'), cb = document.getElementById('proClockBottom');
  if(ct && tTime) ct.textContent = tTime.textContent;
  if(cb && bTime) cb.textContent = bTime.textContent;
  const whiteToMove = (typeof turn !== 'undefined') && (turn === 'w');
  const over = (typeof gameOver !== 'undefined') && gameOver;
  const topActive = topIsWhite ? whiteToMove : !whiteToMove;
  const pt = document.getElementById('proPlayerTop'), pb = document.getElementById('proPlayerBottom');
  if(pt) pt.classList.toggle('active', topActive && !over);
  if(pb) pb.classList.toggle('active', !topActive && !over);
  const pnW = document.querySelector('#playerBoxW .player-name');
  const pnB = document.querySelector('#playerBoxB .player-name');
  const wName = pnW ? pnW.textContent : 'White';
  const bName = pnB ? pnB.textContent : 'Black';
  const nt = document.getElementById('proNameTop'), nb = document.getElementById('proNameBottom');
  const at = document.getElementById('proAvatarTop'), ab = document.getElementById('proAvatarBottom');
  if(nt) nt.textContent = topIsWhite ? wName : bName;
  if(nb) nb.textContent = topIsWhite ? bName : wName;
  if(at) at.textContent = topIsWhite ? '♔' : '♚';
  if(ab) ab.textContent = topIsWhite ? '♚' : '♔';
  // The bot's rating, beside its name, for the whole of a bot game. The name
  // carries it only when it was generated ("Flounder 1200"); a bot with a
  // name of its own showed no rating anywhere on this board.
  const vsBot = (typeof botActive !== 'undefined') && botActive;
  let botRating = '';
  if(vsBot){ try{ botRating = proBotRatingText(); }catch(e){} }
  const botOnTop = vsBot && ((botPlayerColor === 'white') !== topIsWhite);
  const rt = document.getElementById('proRatingTop'), rb = document.getElementById('proRatingBottom');
  if(rt) rt.textContent = botOnTop ? botRating : '';
  if(rb) rb.textContent = (vsBot && !botOnTop) ? botRating : '';
  // Material advantage
  if(typeof computeMaterial === 'function' && typeof board !== 'undefined'){
    const mat = computeMaterial(board);
    const diff = mat.w - mat.b;
    const topMat  = document.getElementById('proMatTop');
    const botMat  = document.getElementById('proMatBottom');
    // Same rule as the amateur boxes: glyphs on both sides, the number only on
    // whoever is actually ahead. Showing the leader's surplus alone overstated
    // every uneven trade — see matAdvString in 30-board-ui.js.
    if(typeof matAdvString==='function'){
      const topAhead = topIsWhite  ? diff > 0 : diff < 0;
      const botAhead = !topIsWhite ? diff > 0 : diff < 0;
      if(topMat) topMat.innerHTML = matAdvString(topAhead ? Math.abs(diff) : 0,
        topIsWhite ? mat.wPieces : mat.bPieces, topIsWhite ? mat.bPieces : mat.wPieces);
      if(botMat) botMat.innerHTML = matAdvString(botAhead ? Math.abs(diff) : 0,
        !topIsWhite ? mat.wPieces : mat.bPieces, !topIsWhite ? mat.bPieces : mat.wPieces);
    }
  }
  // Result bar and button state
  const resultBar = document.getElementById('proResultBar');
  if(resultBar){
    resultBar.style.display = over ? 'block' : 'none';
    if(over){
      const msg = (typeof gameOverMsg !== 'undefined' && gameOverMsg) ? gameOverMsg : 'Game over';
      resultBar.textContent = msg;
    }
  }
  // Resign/Draw only exist while a game is actually live; otherwise the side
  // column shows the idle actions (Rematch after a finish, start a bot or
  // 2-player game, save/load, save the current bot).
  const liveGame = !over && (
    !!sameScreenGame ||
    (typeof botActive !== 'undefined' && botActive) ||
    (typeof mpRoomId !== 'undefined' && mpRoomId &&
     typeof mpMode !== 'undefined' && mpMode === 'ingame'));
  const resignBtn = document.getElementById('proResignBtn');
  const drawBtn   = document.getElementById('proDrawBtn');
  if(resignBtn) resignBtn.style.display = liveGame ? '' : 'none';
  if(drawBtn)   drawBtn.style.display   = liveGame ? '' : 'none';
  const resetBtn = document.getElementById('proResetBtn');
  if(resetBtn) resetBtn.style.display =
    (typeof soloResetAvailable === 'function' && soloResetAvailable()) ? '' : 'none';
  const idleRow = document.getElementById('proIdleActions');
  if(idleRow) idleRow.style.display = liveGame ? 'none' : 'flex';
  const rematchBtn = document.getElementById('proRematchBtn');
  if(rematchBtn) rematchBtn.style.display = over ? '' : 'none';
  // Review is available whenever there are moves and no live game (finished
  // games, but also explore mode after the fact)
  const reviewBtn = document.getElementById('proReviewBtn');
  const canReview = !liveGame && typeof gameMovesAlgebraic !== 'undefined' &&
                    gameMovesAlgebraic.length > 0;
  if(reviewBtn) reviewBtn.style.display = (canReview && !inReplay) ? '' : 'none';
  // Offered during an Expert-board review too: that is when someone finds
  // they want the odds.
  const reviewVisBtn = document.getElementById('proReviewVisBtn');
  if(reviewVisBtn) reviewVisBtn.style.display = canReview ? '' : 'none';
  // Their row under the board is up whenever any of the three is.
  const postRow = document.getElementById('proPostGame');
  if(postRow) postRow.style.display =
    [rematchBtn, reviewBtn, reviewVisBtn].some(b => b && b.style.display !== 'none') ? 'flex' : 'none';
  const saveBotBtn = document.getElementById('proSaveBotBtn');
  if(saveBotBtn) saveBotBtn.style.display = window._lastAppliedBotConfig ? '' : 'none';
}

// Rematch from the pro idle row and the phone bar — same dispatch as the
// amateur action button.
function gameRematch(){
  if (typeof mpRoomId !== 'undefined' && mpRoomId) mpOfferRematch();
  else if (sameScreenGame) _sameScreenBegin(sameScreenGame.tc);
  else if (typeof pzRematch === 'function' && pzRematch()) return;
  else if (typeof botActive !== 'undefined' && botActive) botStart();
  // Reviewing a bot game: the review stopped the bot, and its settings are
  // still the ones it played with, so this is the same bot again.
  else if (inReplay && _reviewRematchBot) botStart();
  else resetGame();
}
function proRematch(){ gameRematch(); }

// Review an Expert-board game on the Visualization board: the overlays show
// what was on the board at each step, and Maia's odds — off on the Expert
// board by design — say how likely each move was. The bot context is read
// inside startReplayOfCurrentGame, before the review tears it down, so the
// odds are read at the opponent's own rating.
function reviewOnVisualizationBoard(){
  if(typeof _isLiveGame === 'function' && _isLiveGame()) return;
  if(typeof setShell === 'function') setShell('amateur');
  if(typeof bsSyncAppearance === 'function') bsSyncAppearance();
  if(!inReplay) startReplayOfCurrentGame();
  if(typeof distOpenForReview === 'function') distOpenForReview();
}

// Download the last bot config that was actually started, as a shareable file
// the panel's "Load bot" understands. No config yet → open the Bot Builder.
function proSaveCurrentBot(){
  const cfg = window._lastAppliedBotConfig;
  if(!cfg){ if(typeof openBotModal === 'function') openBotModal(); return; }
  const suggested = (cfg.engine || 'bot') + (cfg.elo ? '-' + cfg.elo : '');
  const name = prompt('Name this bot:', suggested);
  if(!name) return;
  const clean = Object.assign({}, cfg); delete clean.type;
  const payload = JSON.stringify({ name: name, config: clean, savedAt: Date.now() }, null, 2);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([payload], { type: 'application/json' }));
  a.download = name.replace(/[^a-z0-9_\-]/gi, '_') + '.json';
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Restore the saved shell on load. window.__bmShell is resolved by the inline
// script next to the landing markup: the stored choice if there is one, else
// the first-visit default for this domain (Expert on buildabotchess.com).
// Falling back to localStorage keeps this working if that script didn't run.
document.addEventListener('DOMContentLoaded', () => {
  try{
    const want = window.__bmShell || localStorage.getItem('bm_shell');
    if(want === 'pro') setShell('pro');
  }catch(e){}
});

// ── "Also on the web" cross-links ───────────────────────────────────────────
// The installed app serves the same HTML as the websites, so the note telling
// people this is an adaptation of the browser version can only be shown by
// detecting the app at runtime — on blundermindchess.com itself it would be
// circular. Several signals, because a Trusted Web Activity does not always
// report the same one: TWAs set an android-app:// referrer, installed PWAs
// report a non-browser display-mode, and iOS uses navigator.standalone.
// `?app=1` forces it on for testing in a desktop browser.
function bmIsAppContext(){
  try{
    if(/[?&]app=1\b/.test(location.search)) return true;
    if(document.referrer && document.referrer.startsWith('android-app://')) return true;
    if(window.navigator.standalone === true) return true;   // iOS home-screen
    return ['standalone','fullscreen','minimal-ui'].some(m =>
      window.matchMedia('(display-mode: ' + m + ')').matches);
  }catch(e){ return false; }
}

// Two mirrored sets, and exactly one of them is ever shown. In the app: "this is
// an adaptation of the web version." In a browser: "there is an app, and it is in
// closed testing." Each would be circular in the other context.
function bmRevealWebNotes(){
  const inApp = bmIsAppContext();
  const show = (ids) => ids.forEach(id => {
    const el = document.getElementById(id);
    if(el) el.hidden = false;
  });
  // The web-side counterpart (#aboutAppNote — "there is an Android app") is
  // parked while the app is in closed testing, so on the web there is nothing
  // to reveal. Restore that element and add it back here to bring it out.
  if(inApp) show(['landingWebNote','aboutWebNote']);
}
document.addEventListener('DOMContentLoaded', bmRevealWebNotes);

// ── Android back gesture ─────────────────────────────────────────────────
// In the Play app (a Trusted Web Activity) and an installed PWA, the system
// back gesture is browser history. The page never pushed any — the URL work it
// does is all replaceState — so back from an open panel or the Bot Builder had
// nowhere to go but out of the app. On Android, back closes what is on top.
//
// So while any layer below is open there is exactly ONE extra history entry,
// and a back press spends it closing the topmost layer (re-arming if another is
// still open underneath). A layer closed from inside — ✕, Esc, a swipe, a
// choice — gives the entry back with history.back(), so the next press leaves
// the app instead of doing nothing visible.
//
// Open/close is observed on the layers' own attributes rather than hooked into
// each open function: there are many ways in and out of these (postMessage from
// the builder iframe, tours, share links), and an observer catches all of them.
//
// App context only. In a browser tab, back leaving the page is what a visitor
// expects, and changing that on the website is a separate decision.
//
// Listed topmost first (z-index order). isOpen() must read "closing" as
// closed: the landing and the vis panel animate out, and a layer that still
// counted as open while it faded would re-arm the entry back had just spent.
// #bmWelcome is deliberately absent: it is the first-visit front door, and
// back from a front door should leave.
function _bmShown(id){
  const el = document.getElementById(id);
  return !!el && !el.hidden && getComputedStyle(el).display !== 'none';
}
const BM_BACK_LAYERS = [
  { ids: ['botModal'],
    isOpen: () => _bmShown('botModal'),
    close:  () => closeBotModal() },
  { ids: ['bmOverview'],
    isOpen: () => _bmShown('bmOverview'),
    close:  () => bmOverviewClose() },
  { ids: ['tourOverlay', 'tourOutro'],
    isOpen: () => _bmShown('tourOverlay'),
    close:  () => { if(_bmShown('tourOutro')) tourOutroClose(); else endTour(false); } },
  { ids: ['landingOverlay'],
    isOpen: () => _bmShown('landingOverlay') &&
                  !document.getElementById('landingOverlay').classList.contains('fade-out'),
    close:  () => landingDismiss() },
  { ids: ['visPanel'],
    isOpen: () => _bmShown('visPanel') && document.getElementById('visPanel').classList.contains('in'),
    close:  () => visPanelClose() },
  { sel: '.slide-panel',
    isOpen: () => !!document.querySelector('.slide-panel.open'),
    close:  () => closeAllPanels() },
  { ids: ['pzPop'],                       // same as its ✕ and Esc: close, play on
    isOpen: () => _bmShown('pzPop'),
    close:  () => pzAct('play') },
];
const _bmBack = { on: false, armed: false, giving: false };

function _bmBackTop(){
  return BM_BACK_LAYERS.find(l => { try{ return l.isOpen(); }catch(e){ return false; } });
}

function _bmBackSync(){
  // A give-back is in flight: its popstate re-syncs. Pushing now would race
  // the traversal it queued.
  if(!_bmBack.on || _bmBack.giving) return;
  const open = !!_bmBackTop();
  if(open && !_bmBack.armed){
    try{
      history.pushState(Object.assign({}, history.state, { bmBack: 1 }), '');
      _bmBack.armed = true;
    }catch(e){}
  }else if(!open && _bmBack.armed){
    _bmBack.armed = false;
    _bmBack.giving = true;
    history.back();
    // A traversal that never reports back must not leave back handling dead.
    setTimeout(() => { if(_bmBack.giving){ _bmBack.giving = false; _bmBackSync(); } }, 1000);
  }
}

window.addEventListener('popstate', () => {
  if(!_bmBack.on) return;
  if(_bmBack.giving){ _bmBack.giving = false; _bmBackSync(); return; }
  if(!_bmBack.armed) return;
  _bmBack.armed = false;
  const top = _bmBackTop();
  if(top){ try{ top.close(); }catch(e){ console.warn('back', e); } }
  _bmBackSync();                          // another layer still open: arm for it
});

function bmBackInit(){
  if(!bmIsAppContext()) return;
  _bmBack.on = true;
  const mo = new MutationObserver(_bmBackSync);
  const opts = { attributes: true, attributeFilter: ['class', 'style', 'hidden'] };
  BM_BACK_LAYERS.forEach(l => {
    (l.ids || []).forEach(id => { const el = document.getElementById(id); if(el) mo.observe(el, opts); });
    if(l.sel) document.querySelectorAll(l.sel).forEach(el => mo.observe(el, opts));
  });
  _bmBackSync();                          // something may already be up (landing, tour)
}
document.addEventListener('DOMContentLoaded', bmBackInit);

// Start pulling the Maia model in the background on app launch, so a fresh
// install can play a Maia bot without first hunting for a download button.
// Deferred past load so it never competes with first paint or the engines the
// user can already play against.
window.addEventListener('load', () => {
  setTimeout(() => {
    try { if(typeof maiaMaybePrefetch === 'function') maiaMaybePrefetch(); }
    catch(e){ console.warn('maia prefetch', e); }
  }, 2500);
  // Build id in the About panel. server.js injects window.__BM_BUILD as the
  // content hash of this very page, so it answers "is this device running the
  // deploy I just made, or a shell the service worker cached weeks ago?" —
  // which is otherwise unanswerable on a phone with no devtools.
  try {
    const el = document.getElementById('buildStamp');
    if (el && window.__BM_BUILD) el.textContent = window.__BM_BUILD;
  } catch(e){}
});

// ══════════════════════════════════════════════════════════════════════════
// GUIDED TOUR — spotlight overlay with per-shell step sequences. The overlay
// is click-through (pointer-events:none) so users can jump straight into an
// action; clicking anything outside the tour panel ends the tour.
// ══════════════════════════════════════════════════════════════════════════
const TOURS = {
  amateur: [
    { sel:'#startArea', title:'Start playing',
      body:'Play a bot, challenge a friend online, or just explore. You can click any button here right now — or keep touring.' },
    { sel:'#commitModeChip', title:'How your moves get played',
      body:'This chip sits with your clock and switches how a move is committed. <b>✋ Release to move</b> plays the move the moment you let go. <b>👆 Tap to confirm</b> instead <i>parks</i> the piece on the square with every overlay live, so you can take your finger off the board, read what the move actually does, and only then tap again to play it — or tap a different square to change your mind. On a phone your finger covers the very squares you moved there to read, so this is the difference between seeing the answer and guessing. Tap the chip to switch, even mid-game.' },
    { sel:'#quickBot', title:'Start a game',
      body:'The fastest way in. The row underneath sets the two things that matter: which opponent — 600 is the gentlest, 1400 the strongest offered here; the builder goes on up to 2400 — and which colour you play. Picking here changes only the engine and its rating: a bot you built keeps its personality. <b>Play as Random</b> re-rolls every game. Pick <b>Open Bot-Builder…</b> from the same list to build your own instead.' },
    { sel:'#botSidebarBtn', title:'Custom Bot Builder',
      body:'Build an opponent rather than pick one. Choose the engine — including <b>Maia-3</b>, which is trained on human games and blunders like a person instead of like a weakened engine — then set a rating, an opening repertoire, and how it behaves under time pressure. Give it a personality and a name, and you get opponents like <i>Attacky McTackerson</i>. Whatever you build becomes the bot the Start button plays.' },
    { sel:'#mpSidebarBtn', title:'Play a friend',
      body:'Two people, one board, over the internet. <b>Inviting a friend with a private link is the recommended way</b> — you know who you are playing. You can post an open challenge instead if you would rather take on a stranger. Either way it runs on the honour system: there is <b>no cheat detection</b>, and once a move is committed there are <b>no take-backs</b>.' },
    // On a phone the overlay grid is not on the page: it lives in the
    // board-vision panel, and what the page shows instead is the pinned strip
    // under the board. selPhone points these steps at the strip and its chips,
    // or the filter in startTour() drops all of them. "Three ways" is about one
    // chip, so it is skipped on a phone where threats has been unpinned.
    { sel:'.ind-grid', selPhone:'#pinStrip', title:'Board-vision indicators', indSection:true,
      body:'These overlays draw what a stronger player sees — threats, pins, forks and more. We’ll light each one up on the board so you can see exactly what it does.',
      bodyPhone:'These overlays draw what a stronger player sees — threats, pins, forks and more. On a phone they live in this strip under the board: each chip is one overlay, and <b>+</b> opens the full list to choose from. We’ll light each one up on the board so you can see exactly what it does.' },
    { sel:'#ib-threats', selPhone:'#pin-threats', title:'Three ways to show an indicator', indSection:true, modes:'threats',
      body:'Every indicator button carries three states, and its colour says which one it is in — the key at the top of this panel spells them out. Watch it cycle: <b>off</b> — <b>while exploring</b>, drawn only while you explore a move — <b>always on</b>, drawn all the time. <b>Click</b> to step through them. Or <b>press and hold</b> to peek: the overlay flips on if it was off (and off if it was on) for as long as you hold, then goes straight back. While the button is blue, nothing you are doing will stick.',
      bodyPhone:'Every chip carries three states, and its colour says which one it is in. Watch this one cycle: <b>off</b> — <b>while exploring</b>, drawn only while you explore a move — <b>always on</b>, drawn all the time. <b>Tap</b> a chip to step through them. Or <b>press and hold</b> to peek: the overlay flips on if it was off (and off if it was on) for as long as you hold, then goes straight back. While the chip is blue, nothing you are doing will stick.' },
    { sel:'.ind-grid', selPhone:'#pinStrip', title:'How to train with these', indSection:true,
      body:'Best habit: <b>look first and try to spot it yourself</b> — plan your move and picture the threats and replies in your head. <i>Then</i> switch an indicator on as instant feedback to catch anything you missed.' },
    // One step the visitor drives, replacing thirteen they had to sit through.
    // Reading a paragraph per overlay is the slow way round, and it made the
    // tour long enough that people skipped it before reaching anything else.
    // On a phone it spotlights the board and the chips come to the panel (see
    // _tourBoardFocus), so it needs no selPhone.
    { sel:'.ind-grid', title:'Try them yourself', indSection:true, explore:true,
      body:'Thirteen overlays — and the fast way to learn them is to press one. <b>Any button in the highlighted panel</b> switches fully on, the board shows what it draws, and its explanation appears here. Go in any order, try as many as you like, then press Next when you have had enough.',
      bodyPhone:'Thirteen overlays — and the fast way to learn them is to press one. <b>Tap any chip above</b> and it switches fully on, the board shows what it draws, and its explanation appears here. Go in any order, try as many as you like, then press Next when you have had enough.' },
    // Ghosts are off until they are switched on, so this step brings both
    // halves to the user: a picture of the control (the sidebar's on desktop,
    // the board-vision panel's row on a phone) in the card, and real ghosts
    // drawn on the demo position (see _tourGhostDemoStart).
    { sel:'#cv', title:'Ghost moves', ghostDemo:true, wide:true,
      body:'Pick up a piece and hover it over a square: after a moment, the bot’s likeliest replies appear as faint “ghost” pieces — outlined blue for its first choice, purple for its second. Ghosts start switched off: turn them on with <b>👻 Ghost replies</b> under the overlay buttons, pictured above, where you also pick the engine.',
      bodyPhone:'Drag a piece onto a square and hold it there: after a moment, the bot’s likeliest replies appear as faint “ghost” pieces — outlined blue for its first choice, purple for its second. With <b>👆 Tap to confirm</b> on, once they are up you can let go and they stay. Ghosts start switched off: turn them on in the <b>Board vision</b> panel (the <b>+</b> beside the board), pictured above, where you also pick the engine. Switched on, they get a chip beside the board like the overlays.',
      // Only when the demo is on the board; during a game there is none.
      demoNote:'On the board, White is weighing <b>h3</b>, and the ghosts say the bishop takes on f3 or drops back to e6.' },
    { sel:'#distPanel', title:'Maia move odds',
      body:'Everything else here shows you the position <i>before</i> you commit. This closes the loop <i>after</i>: expand <b>📊 Maia move odds</b> and it shows the move just played, from the position it was played in, against how a real human pool weighted the options there — one tall bar means the move was near-forced, several close bars mean it was a genuine decision. Playing a Maia bot reads the odds at <b>that bot’s rating</b>, so it is your actual opponent’s judgement, not a generic one. <b>Collapsed by default</b>; it reviews the move behind you rather than helping with the one in front of you.' },
    // #pbSettings is the phone bar's ⚙, which opens the same panel.
    { sel:'#bs-open', selPhone:'#pbSettings', title:'Board settings & appearance',
      body:'Sound, legal-move dots and the two rules that decide what counts as a threat live here — and so does <b>Theme & pieces</b>: colors, piece sets, Carbon vs Journal format, and the switch between this Visualization board and the clean Plain board.' },
    { sel:'#site-name', title:'Home',
      body:'Click the Blundermind logo anytime to return Home and switch between the Visualization and Plain boards.' },
  ],
  pro: [
    // selPhone: the same step, aimed at something that HAS a box at phone
    // width. #proSide is display:contents there (the column dissolves so its
    // parts can be ordered around the board), and a step whose target has no
    // geometry is dropped by the filter in startTour() — which is how the
    // Expert tour came to be one step long on a phone: of its four targets,
    // #proSide and #proMoves had no box and .pro-actions resolved to the
    // hidden idle row, leaving only the commit chip.
    { sel:'#proSide', selPhone:'#proPlayerTop', title:'The Plain board',
      body:'A clean tournament view — minimal chrome, live notation, and no coaching overlays.' },
    { sel:'#commitModeChip', title:'How your moves get played',
      body:'Under your clock: <b>✋ Release to move</b> plays the move as soon as you let go. <b>👆 Tap to confirm</b> parks the piece on the square first, so you can sit with the position for a moment — and take your finger off a touchscreen — before a second tap commits it. Tapping a different square moves the parked piece there instead. Worth having on for phone play and in time scrambles, where a mis-drop costs a game. Tap the chip to switch, even mid-game.' },
    { sel:'#proLiveActions', title:'Board controls',
      body:'Resign, offer a draw, flip the board, or open the 🎨 style palette. <b>⚙ opens Board settings</b> — move sounds, legal-move dots, which board you are on and which pieces it uses.' },
    { sel:'#proMoves', selPhone:'#proNotationHd', title:'Move list',
      body:'Your game notation updates here live as you play. On a phone it is collapsed to this header — tap it to open the list, and the header itself keeps showing the last few moves.' },
  ],
};

let _tourSteps = [], _tourIdx = 0, _tourActive = false, _tourShell = 'amateur';

// ── Indicator demo: light each overlay on a sample position during the tour ──
// A tactic-rich position so threats/pins/counts/weak-squares actually appear.
const _TOUR_DEMO_FEN = 'r2q1rk1/ppp2ppp/2np1n2/2b1p1B1/2B1P1b1/2NP1N2/PPP2PPP/R2Q1RK1 w - - 0 1';
// The move the Ghost moves step explores in that position, and the two replies
// the ghost engine gives it: Stockfish's first and second choice at depth 8,
// the level the dropdown restores to (depth 12 agrees). Canned so the step
// never waits on an engine, and the step's text names them — change all three
// together.
const _TOUR_GHOST_DEMO = { move:'h2h3', replies:['g4f3', 'g4e6'] };
let _tourSavedInd = null, _tourSavedFen = null, _tourDidDemo = false, _tourModeTimer = null;

// The sample position is only for a board with nothing on it that matters.
// "No moves yet" is not enough: a game is running from the moment it starts.
// The bot can be thinking about White's first move (it played that move on the
// sample board, then stalled when the tour put the old position back), an
// online opponent can be about to send theirs, and a standing challenge can be
// accepted mid-tour. In any of those, a replay, or a game under way, the tour
// demonstrates on the board as it is instead.
function _tourSafeToDemo(){
  if(typeof _isLiveGame === 'function' && _isLiveGame()) return false;
  if(typeof mpRoomId !== 'undefined' && mpRoomId) return false;   // waiting, playing, or a rematch away
  if(typeof clockActive !== 'undefined' && clockActive) return false;
  if(typeof inReplay !== 'undefined' && inReplay) return false;
  return (typeof gameMovesAlgebraic === 'undefined' || !gameMovesAlgebraic.length ||
          (typeof gameOver !== 'undefined' && gameOver));
}
function _tourSnapshotInd(){
  if(typeof IND === 'undefined'){ _tourSavedInd = null; return; }
  _tourSavedInd = {};
  Object.keys(IND).forEach(k => { _tourSavedInd[k] = { on:IND[k].on, pre:IND[k].pre, pressing:IND[k].pressing }; });
}
function _tourLoadFen(fen){
  try{
    board = parseFen(fen);
    if(typeof buildAtk === 'function') atkMap = buildAtk(board);
    if(typeof computePins === 'function'){ const p = computePins(board); pinnedWSquares = p.w; pinnedBSquares = p.b; }
    if(typeof indApply === 'function') indApply();
    if(typeof render === 'function') render();
  }catch(e){}
}
function _tourEnsureDemo(){
  if(_tourDidDemo || !_tourSafeToDemo()) return;
  try{ _tourSavedFen = boardToFen(board, turn, castling, epSq); }catch(e){ _tourSavedFen = null; }
  _tourLoadFen(_TOUR_DEMO_FEN);
  _tourDidDemo = true;
}
// ── Interactive overlay step ────────────────────────────────────────────────
// The visitor presses the real buttons and reads the real board. Two things
// have to be true for that to work: the board must NOT be dimmed (it is the
// thing being demonstrated), and a press has to produce something visible at
// once — a normal press cycles off → while-exploring, which draws nothing
// until you start exploring a move, so during the tour we switch the pressed
// overlay fully on instead.
let _tourExploring = false, _tourTried = null;

function _tourExploreStop(){
  _tourExploring = false;
  document.querySelectorAll('.ind-grid.tour-invite')
    .forEach(g => g.classList.remove('tour-invite'));
}

function _tourExploreStart(){
  _tourExploring = true;
  _tourTried = new Set();
  document.querySelectorAll('.ind-grid')
    .forEach(g => g.classList.add('tour-invite'));
  _tourShowIndicator(null);
}

// The chips have to be in the body the moment the step opens, not only after
// the first pick, or there is nothing to tap on a phone.
function _tourExploreSeedBody(step){
  const b = document.getElementById('tourBody');
  if(b) b.innerHTML = _tourExploreChips(null) + _tourBody(step);
}

// Total overlays offered, so the counter matches what is on screen.
function _tourExploreTotal(){
  return document.querySelectorAll('.ind-grid .ib-main').length;
}

// One chip per overlay, built from the real buttons so the labels can never
// drift. Tapping a chip does exactly what pressing the button does.
function _tourExploreChips(active){
  const out = [];
  document.querySelectorAll('.ind-grid .ib').forEach(box => {
    const key = box.id ? box.id.replace(/^ib-/, '') : '';
    const lbl = box.querySelector('.ib-lbl');
    if(!key || !lbl) return;
    const tried = _tourTried && _tourTried.has(key);
    out.push('<button type="button" class="tour-chip' +
      (key === active ? ' on' : '') + (tried ? ' tried' : '') +
      '" data-ind="' + key + '">' + lbl.textContent.trim() + '</button>');
  });
  return '<div class="tour-chips">' + out.join('') + '</div>';
}

// Delegated so it survives every re-render of the panel body.
document.addEventListener('click', function(e){
  if(!_tourExploring || !e.target.closest) return;
  const chip = e.target.closest('.tour-chip');
  if(!chip) return;
  e.preventDefault();
  _tourExplorePick(chip.dataset.ind);
});

// Called from the capture-phase click handler when a real indicator button is
// pressed during the explore step.
function _tourExplorePick(key){
  if(!_tourExploring || !key) return;
  if(_tourTried) _tourTried.add(key);
  _tourShowIndicator(key);           // one at a time, fully on, so it is legible
  const h = (typeof HELP !== 'undefined') ? HELP[key] : null;
  const t = document.getElementById('tourTitle');
  const b = document.getElementById('tourBody');
  if(t) t.textContent = h ? h.title : 'Overlay';
  if(b){
    const tried = _tourTried ? _tourTried.size : 0;
    const total = _tourExploreTotal();
    b.innerHTML = _tourExploreChips(key) + (h ? h.body : '') +
      '<p style="opacity:0.75;margin-top:8px;">Tried ' + tried + ' of ' + total +
      ' — pick another, or Next when you are done.</p>';
  }
  // Help bodies vary a lot in length, and the dock is measured from the panel's
  // own height — so it has to be re-measured AFTER the new text is in, or a
  // long one pushes Back/Next off the bottom of the screen.
  if(typeof _positionTourPanel === 'function') _positionTourPanel(null);
}

function _tourShowIndicator(key){
  if(typeof IND === 'undefined') return;
  Object.keys(IND).forEach(k => { IND[k].on = false; IND[k].pressing = false; });
  if(key && IND[key]) IND[key].on = true;   // always-on so the overlay shows now
  if(typeof ibRefreshAll === 'function') ibRefreshAll();
  if(typeof indApply === 'function') indApply();
  if(typeof render === 'function') render();
}
function _tourCycleModes(key){
  if(typeof IND === 'undefined' || !IND[key]) return;
  const seq = [ {on:false,pre:false}, {on:false,pre:true}, {on:true,pre:true} ]; // off → exp → on, matching ibCycle
  let i = 0;
  const apply = () => {
    IND[key].on = seq[i].on; IND[key].pre = seq[i].pre; IND[key].pressing = false;
    if(typeof ibUpdateUI === 'function') ibUpdateUI(key);
    if(typeof indApply === 'function') indApply();
    if(typeof render === 'function') render();
    i = (i + 1) % seq.length;
  };
  apply();
  _tourModeTimer = setInterval(apply, 1100);
}
function _tourRestoreBoard(){
  if(_tourModeTimer){ clearInterval(_tourModeTimer); _tourModeTimer = null; }
  _tourExploreStop();
  if(_tourSavedInd && typeof IND !== 'undefined'){
    Object.keys(_tourSavedInd).forEach(k => { if(IND[k]){ IND[k].on=_tourSavedInd[k].on; IND[k].pre=_tourSavedInd[k].pre; IND[k].pressing=_tourSavedInd[k].pressing; } });
  }
  if(_tourDidDemo && _tourSavedFen) _tourLoadFen(_tourSavedFen);
  _tourDidDemo = false;
  if(typeof ibRefreshAll === 'function') ibRefreshAll();
  if(typeof indApply === 'function') indApply();
  if(typeof render === 'function') render();
}

// ── Ghost replies, drawn for real on the demo position ───────────────────────
// The demo move is explored the way a player explores one (startPreview: the
// piece on its new square, its old square dimmed), and the replies go through
// the same drawing code and styles as in play. Every move is checked for
// legality first, so a changed demo position draws nothing rather than
// nonsense. Only on the demo position — never over a live game.
let _tourGhosting = false;

function _tourGhostDemoStart(){
  // startPreview on a live board is exactly what must never happen, so the
  // safety test is asked again rather than trusted from when the sample went up.
  if(!_tourDidDemo || !_tourSafeToDemo() || typeof startPreview !== 'function' ||
     typeof _drawGhostReply !== 'function' || typeof uciToSq !== 'function') return;
  const mv = uciToSq(_TOUR_GHOST_DEMO.move);
  if(!mv || !legalMovesFor(mv.from, board, epSq, castling).includes(mv.to)) return;
  // Only the ghosts: overlays set to "while exploring" would draw as well, all
  // over the move being explored. The tour puts them back on the way out.
  if(typeof IND !== 'undefined'){
    Object.keys(IND).forEach(k => { IND[k].on = false; IND[k].pre = false; IND[k].pressing = false; });
  }
  if(typeof ibRefreshAll === 'function') ibRefreshAll();
  startPreview(mv.from, mv.to);
  _tourGhosting = true;
  // A frame later: after the preview's own redraw, and after any resize has
  // re-sized the ghost layer, which clears it.
  requestAnimationFrame(() => {
    if(!_tourGhosting || !previewBoard) return;
    if(typeof clearGhostPieces === 'function') clearGhostPieces();
    _TOUR_GHOST_DEMO.replies.forEach((u, rank) => {
      const r = uciToSq(u);
      if(r && legalMovesFor(r.from, previewBoard, previewEpSq, previewCastling).includes(r.to)){
        _drawGhostReply(previewBoard, r.from, r.to, rank);
      }
    });
  });
}

function _tourGhostDemoStop(){
  if(!_tourGhosting) return;
  _tourGhosting = false;
  if(typeof clearGhostPieces === 'function') clearGhostPieces();
  if(typeof clearPreview === 'function') clearPreview();
  if(typeof render === 'function') render();
}

// While the sample position is up, the board is a picture, not a game. A move
// made on it went into the real move list — a knight that exists only in the
// sample, or on the ghost step the explored h3, which a press on an empty
// square commits — and the tour then put the old position back underneath.
// So presses on the board go nowhere until the real position is back. Capture
// phase, so the board's own handlers never see them; a desktop click still
// reaches the tour, which ends it as before. Touch is cancelled outright, as
// the board itself does, so no mouse events or click are made from it.
['mousedown', 'mouseup', 'touchstart', 'touchmove', 'touchend'].forEach(function(type){
  document.addEventListener(type, function(e){
    if(!_tourActive || !_tourDidDemo || !e.target.closest ||
       !e.target.closest('#board-canvas-wrap')) return;
    if(type.indexOf('touch') === 0 && e.cancelable) e.preventDefault();
    e.stopPropagation();
  }, { capture:true, passive:false });
});

// Started from the landing, the tour opens on the landing itself: the board
// choice is the first decision the site asks for, and explaining it after
// dismissing the page that offers it would be backwards. The step is prepended
// rather than living in TOURS, because it only makes sense on that entry path.
const _TOUR_LANDING_STEP = {
  landing: true, sel:'.landing-shell-pick', title:'Two boards, one site',
  body:'Start by picking how the board looks. <b>Visualization</b> marks threats, pins and hanging pieces while you play — the one to choose while you are still building board vision. <b>Plain</b> is a clean tournament view for players who would rather not have overlays. Either can be switched at any time, so this is not a decision you are stuck with.'
};

function startTour(opts){
  _tourShell = (typeof proMode !== 'undefined' && proMode) ? 'pro' : 'amateur';
  _tourDidDemo = false; _tourSavedFen = null;
  if(_tourShell === 'amateur') _tourSnapshotInd();
  const all = (opts && opts.fromLanding)
    ? [_TOUR_LANDING_STEP].concat(TOURS[_tourShell] || [])
    : (TOURS[_tourShell] || []);
  // Keep only steps whose target is present and visible (drops hidden chrome).
  // _tourTarget picks selPhone at phone width, and the board for a step that
  // spotlights it, so a step is only dropped when it genuinely has nothing to
  // point at rather than when its desktop target happens to be laid out
  // differently here.
  _tourSteps = all.filter(s => {
    if(!_tourSel(s)) return true;
    const el = _tourTarget(s);
    return el && el.getBoundingClientRect().width > 0;
  });
  if(!_tourSteps.length) return;
  _tourIdx = 0; _tourActive = true;
  // A previous run may have left the outro up in place of the step panel.
  const _p = document.getElementById('tourPanel'); if(_p) _p.style.display = '';
  const _o = document.getElementById('tourOutro'); if(_o) _o.style.display = 'none';
  const ov = document.getElementById('tourOverlay'); if(ov) ov.style.display = 'block';
  _renderTourStep();
}

// ── Tour outro — hand off to the other half of the site ──────────────────────
// The board tour and the bot-builder tour cover the two things this site is,
// so finishing one is the moment to offer the other. The bot tour lives in the
// panel iframe, so the handoff goes through startBotTour()'s postMessage.
function _tourShowOutro(){
  const ov = document.getElementById('tourOverlay');
  const panel = document.getElementById('tourPanel');
  const outro = document.getElementById('tourOutro');
  const ring = document.getElementById('tourRing');
  const back = document.getElementById('tourBackdrop');
  if(!ov || !outro){ if(ov) ov.style.display = 'none'; return; }
  // There are three tours, so finishing one offers the other two by name. The
  // board option is whichever board this run wasn't — and taking it switches
  // shells, because TOURS.pro points at chrome that only exists in pro mode.
  const other = (_tourShell === 'pro') ? 'amateur' : 'pro';
  const otherName = (other === 'pro') ? 'Plain board' : 'Visualization board';
  const t = document.getElementById('tourOutroTitle');
  if(t) t.textContent = (_tourShell === 'pro') ? "That's the Plain board" : "That's the Visualization board";
  const b = document.getElementById('tourOutroBody');
  if(b) b.textContent = 'Two more to try: the ' + otherName.toLowerCase()
    + ', and the bot builder, where you shape an opponent’s personality before playing it.';
  const bb = document.getElementById('tourOutroBoard');
  if(bb){
    bb.textContent = 'Tour the ' + otherName + ' →';
    bb.onclick = function(){ tourGoBoardTour(other); };
  }
  const bot = document.getElementById('tourOutroBot');
  if(bot) bot.onclick = function(){ tourGoBotTour(); };
  if(ring) ring.style.display = 'none';
  if(back) back.style.display = 'block';
  if(panel) panel.style.display = 'none';
  outro.style.display = 'block';
  ov.style.display = 'block';
  if(bb) bb.focus();
}
// Switching shells first: TOURS.pro targets #proSide / .pro-actions / #proMoves,
// which startTour()'s visibility filter would drop in the amateur shell.
function tourGoBoardTour(shell){
  _tourHideOutro();
  if(typeof setShell === 'function') setShell(shell === 'pro' ? 'pro' : 'amateur');
  setTimeout(function(){ startTour(); }, 460);
}
function _tourHideOutro(){
  const ov = document.getElementById('tourOverlay');
  const panel = document.getElementById('tourPanel');
  const outro = document.getElementById('tourOutro');
  const back = document.getElementById('tourBackdrop');
  if(outro) outro.style.display = 'none';
  if(panel) panel.style.display = '';
  if(back) back.style.display = 'none';
  if(ov) ov.style.display = 'none';
}
function tourOutroClose(){ _tourHideOutro(); }
function tourGoBotTour(){
  _tourHideOutro();
  if(typeof openBotModal === 'function') openBotModal();
  if(typeof startBotTour === 'function') startBotTour();
}
function endTour(completed){
  _tourActive = false;
  const ov = document.getElementById('tourOverlay');
  // The ring and the backdrop are set per step and were never cleared here —
  // only the overlay above them was hidden. Clear them explicitly so a tour
  // that is skipped leaves nothing behind, whichever way it was skipped.
  const _ring = document.getElementById('tourRing');
  if(_ring) _ring.style.display = 'none';
  const _back = document.getElementById('tourBackdrop');
  if(_back) _back.style.display = 'none';
  _tourExploring = false;
  if(_tourModeTimer){ clearInterval(_tourModeTimer); _tourModeTimer = null; }
  _tourGhostDemoStop();
  if(_tourShell === 'amateur') _tourRestoreBoard();
  try{ localStorage.setItem('bm_tour_' + _tourShell, '1'); }catch(e){}
  // Reaching the end offers the other tour; skipping out just closes. Passing
  // the distinction in rather than inferring it from _tourIdx keeps "Skip tour"
  // on the final step behaving like a skip.
  if(completed === true){ _tourShowOutro(); return; }
  if(ov) ov.style.display = 'none';
}
function tourNext(){ if(_tourIdx < _tourSteps.length - 1){ _tourIdx++; _renderTourStep(); } else endTour(true); }
function tourPrev(){ if(_tourIdx > 0){ _tourIdx--; _renderTourStep(); } }

// ── Phone: point the overlay step at the board, not at the buttons ───────────
// On a phone the board-vision buttons are not on the page at all — they are in
// a panel that slides over the board. The overlay step is about what gets
// drawn *on the board*, so there the spotlight goes to the board and the
// controls come to the user, inside the tour panel. Desktop keeps pointing at
// the real buttons — there both are on screen at once, and the real ones are
// better. The steps that introduce the controls point at the pinned strip
// under the board instead (their selPhone).
//
// Which selector this step should point at, at this width. A step without a
// selPhone uses its one selector everywhere.
function _tourSel(step){
  if(!step) return null;
  if(step.selPhone && window.matchMedia('(max-width:760px)').matches) return step.selPhone;
  return step.sel || null;
}

// The words to go with that target: a step aimed at a different control on a
// phone describes that control, not the desktop one.
function _tourBody(step){
  if(step.bodyPhone && window.matchMedia('(max-width:760px)').matches) return step.bodyPhone;
  return step.body;
}

function _tourBoardFocus(step){
  return !!(step && (step.ind || step.explore)) &&
         window.innerWidth <= 760 &&
         !!document.getElementById('cv');
}

// The element a step rings. startTour() keeps a step only if this has a box
// and _renderTourStep() rings it, so the two cannot disagree — they did, and
// the overlay step was dropped on phones for its hidden grid even though it
// was going to spotlight the board.
function _tourTarget(step){
  if(_tourBoardFocus(step)) return document.getElementById('cv');
  const sel = _tourSel(step);
  return sel ? document.querySelector(sel) : null;
}

// Ids would be duplicated into the document, and handlers would make a
// decorative copy clickable. Strip both, and keep the copy out of the tab
// order: it is hidden from assistive tech, so it must not take focus either.
function _tourInert(clone){
  [clone].concat(Array.from(clone.querySelectorAll('*'))).forEach(n => {
    n.removeAttribute('id');
    Array.from(n.attributes).forEach(a => { if(/^on/i.test(a.name)) n.removeAttribute(a.name); });
    if(/^(BUTTON|SELECT|INPUT|A)$/.test(n.tagName)) n.setAttribute('tabindex', '-1');
  });
  return clone;
}

// Where ghosts are switched on, pictured, in whatever state the player has
// them. Desktop: the sidebar control under its heading, copied from the real
// markup so it cannot drift. Phone: the board-vision panel's ghost row, built
// by the same function that builds the real one. The ⋯ stands for what sits
// above it.
function _tourGhostShot(){
  let copy, head;
  if(typeof visIsPhone === 'function' && visIsPhone()){
    copy = visGhostRow(true);
    const t = document.getElementById('visTitle');
    head = (t ? t.textContent : 'Board vision') + '  ·  the + beside the board';
  } else {
    const ctl = document.getElementById('ib-ghost');
    if(!ctl) return '';
    copy = ctl.cloneNode(true);
    // A <select>'s current choice is a property, which cloning does not carry.
    const real = document.getElementById('soloGhostDepth');
    const sel = copy.querySelector('select');
    if(real && sel){
      Array.from(sel.options).forEach((o, i) => o.toggleAttribute('selected', i === real.selectedIndex));
    }
    head = 'Under the overlay buttons';
  }
  _tourInert(copy);
  const wrap = document.createElement('div');
  wrap.className = 'tour-replica tour-shot';
  wrap.setAttribute('aria-hidden', 'true');
  const card = document.createElement('div');
  card.className = 'tour-shot-card';
  const hd = document.createElement('div');
  hd.className = 'tour-shot-hd';
  hd.textContent = head;
  const gap = document.createElement('div');
  gap.className = 'tour-shot-gap';
  gap.textContent = '⋯';
  card.append(hd, gap, copy);
  wrap.appendChild(card);
  return wrap.outerHTML;
}

// A non-interactive copy of the control this step is about, in whatever state
// the step just put it in — so the lit button in the panel matches the overlay
// now on the board.
function _tourControlReplica(step){
  const _sel = _tourSel(step);
  const src = _sel ? document.querySelector(_sel) : null;
  if(!src) return '';
  const clone = _tourInert(src.cloneNode(true));
  const wrap = document.createElement('div');
  wrap.className = 'tour-replica';
  wrap.setAttribute('aria-hidden', 'true');
  const lbl = document.createElement('div');
  lbl.className = 'tour-replica-lbl';
  lbl.textContent = 'In Board vision settings:';
  wrap.appendChild(lbl);
  wrap.appendChild(clone);
  return wrap.outerHTML;
}

function _renderTourStep(){
  const step = _tourSteps[_tourIdx];
  const ring = document.getElementById('tourRing');
  const back = document.getElementById('tourBackdrop');
  if(!step || !ring) return;
  // The landing step needs the landing up; every other step needs it gone, and
  // stepping back to it should bring it back. Driven off the step rather than a
  // one-shot dismiss so Back works as well as Next.
  const _lo = document.getElementById('landingOverlay');
  if(_lo){
    if(step.landing){
      if(getComputedStyle(_lo).display === 'none' && typeof landingShow === 'function') landingShow();
    } else if(getComputedStyle(_lo).display !== 'none' && typeof landingDismiss === 'function'){
      landingDismiss();
    }
  }
  // Indicator demo (Beginner shell): show each overlay on a sample position.
  if(_tourModeTimer){ clearInterval(_tourModeTimer); _tourModeTimer = null; }
  if(_tourShell === 'amateur'){
    if(step.explore !== true) _tourExploreStop();
    _tourGhostDemoStop();          // the explored move and its ghosts are one step's
    if(step.indSection || step.ghostDemo){
      _tourEnsureDemo();
      if(step.explore) _tourExploreStart();
      else if(step.modes) _tourCycleModes(step.modes);
      else if(step.ghostDemo){ _tourShowIndicator(null); _tourGhostDemoStart(); }
      else _tourShowIndicator(step.ind || null);
    } else if(_tourDidDemo){
      _tourRestoreBoard();         // left the demo steps — restore the board
    } else {
      _tourShowIndicator(null);    // earlier steps: keep the board free of overlays
    }
  }
  // Cloned after the indicator block above has lit the control, so the copy in
  // the panel is in the same state as the overlay now on the board.
  const boardFocus = _tourBoardFocus(step);
  const el = _tourTarget(step);
  let rect = null;
  if(el){ try{ el.scrollIntoView({block:'nearest'}); }catch(e){} rect = el.getBoundingClientRect(); }
  const _tp = document.getElementById('tourPanel');
  if(_tp){
    _tp.classList.toggle('tour-explore', !!step.explore);
    _tp.classList.toggle('tour-wide', !!step.wide);
    if(!step.explore) _tp.style.maxHeight = '';   // inline cap is explore-only
  }
  if(rect && rect.width > 0){
    ring.classList.toggle('tour-nodim', !!step.indSection);
    ring.style.display = 'block';
    ring.style.top = (rect.top - 6) + 'px';
    ring.style.left = (rect.left - 6) + 'px';
    ring.style.width = (rect.width + 12) + 'px';
    ring.style.height = (rect.height + 12) + 'px';
    if(back) back.style.display = 'none';
  } else {
    ring.style.display = 'none';
    if(back) back.style.display = 'block';
  }
  const cEl = document.getElementById('tourCount'); if(cEl) cEl.textContent = (_tourIdx + 1) + ' / ' + _tourSteps.length;
  const tEl = document.getElementById('tourTitle'); if(tEl) tEl.textContent = step.title;
  const bEl = document.getElementById('tourBody');
  if(bEl){
    if(step.explore) _tourExploreSeedBody(step);
    else bEl.innerHTML = (boardFocus ? _tourControlReplica(step) : '') +
      (step.ghostDemo ? _tourGhostShot() : '') + _tourBody(step) +
      (step.demoNote && _tourGhosting ? '<p class="tour-demo-note">' + step.demoNote + '</p>' : '');
  }
  const pv = document.getElementById('tourPrev'); if(pv) pv.style.visibility = _tourIdx === 0 ? 'hidden' : 'visible';
  const nx = document.getElementById('tourNext'); if(nx) nx.textContent = (_tourIdx === _tourSteps.length - 1) ? 'Done ✓' : 'Next →';
  _positionTourPanel(rect);
}

function _positionTourPanel(rect){
  const panel = document.getElementById('tourPanel');
  if(!panel) return;
  const pw = panel.offsetWidth || 288, ph = panel.offsetHeight || 170;
  const vw = window.innerWidth, vh = window.innerHeight, gap = 14;
  // Docked bottom-left for the interactive step: the sidebar has to stay
  // clickable end to end, and the board's lower-left is the quietest place to
  // put a card while overlays are being read on the rest of it.
  if(panel.classList.contains('tour-explore')){
    const cv = document.getElementById('cv');
    const cb = cv ? cv.getBoundingClientRect() : null;
    // Narrow: the board is spotlighted above, so sit strictly BELOW it and
    // take only the room that is left. A panel describing an overlay must not
    // cover the overlay — with thirteen chips and a long help body it would
    // otherwise grow straight over the position.
    if(vw <= 760 && cb && cb.width > 0){
      const top = Math.min(cb.bottom + gap, vh - 120);
      panel.style.left = gap + 'px';
      panel.style.top  = top + 'px';
      panel.style.maxHeight = Math.max(110, vh - top - gap) + 'px';
      return;
    }
    panel.style.maxHeight = '';
    panel.style.left = gap + 'px';
    panel.style.top  = Math.max(gap, vh - panel.offsetHeight - gap) + 'px';
    return;
  }
  if(!(rect && rect.width > 0)){
    panel.style.top = Math.max(gap, (vh - ph) / 2) + 'px';
    panel.style.left = Math.max(gap, (vw - pw) / 2) + 'px';
    return;
  }
  const clampL = x => Math.max(gap, Math.min(vw - pw - gap, x));
  const clampT = y => Math.max(gap, Math.min(vh - ph - gap, y));
  const cx = clampL(rect.left + rect.width / 2 - pw / 2);
  const cy = clampT(rect.top + rect.height / 2 - ph / 2);
  let top, left;

  // ── Narrow screens ──
  // The panel is nearly as wide as the viewport, so the beside-the-target
  // cases can never fit and the below/above cases rarely do — the old logic
  // fell through to the corner case and landed on top of the very control it
  // was describing. Put it in whichever half the target is NOT in, which
  // guarantees they never overlap.
  if(vw <= 760){
    // A target taller than the leftover space can't be cleared by any
    // placement. Dock to the bottom there so the top of the highlighted block
    // stays visible — least-bad, and better than hiding the card.
    if(rect.height > vh - ph - gap * 3){
      panel.style.top = (vh - ph - gap) + 'px';
      panel.style.left = '';
      return;
    }
    const targetMid = rect.top + rect.height / 2;
    if(targetMid < vh / 2){
      top = Math.max(rect.bottom + gap, vh - ph - gap);   // target up top → panel low
    } else {
      top = Math.min(rect.top - gap - ph, gap);           // target down low → panel high
    }
    panel.style.top = Math.max(gap, Math.min(vh - ph - gap, top)) + 'px';
    panel.style.left = '';   // CSS pins left/right on mobile
    return;
  }
  if(rect.bottom + gap + ph <= vh){            // below
    top = rect.bottom + gap; left = cx;
  } else if(rect.top - gap - ph >= 0){          // above
    top = rect.top - gap - ph; left = cx;
  } else if(rect.right + gap + pw <= vw){       // right
    left = rect.right + gap; top = cy;
  } else if(rect.left - gap - pw >= 0){          // left
    left = rect.left - gap - pw; top = cy;
  } else {                                       // opposite corner (least overlap)
    const tcx = rect.left + rect.width / 2, tcy = rect.top + rect.height / 2;
    left = (tcx < vw / 2) ? (vw - pw - gap) : gap;
    top  = (tcy < vh / 2) ? (vh - ph - gap) : gap;
  }
  panel.style.top = clampT(top) + 'px';
  panel.style.left = clampL(left) + 'px';
}

// Start the tour automatically the first time per shell (called after the user
// lands on the board from the landing page).
function maybeAutoTour(){
  const shell = (typeof proMode !== 'undefined' && proMode) ? 'pro' : 'amateur';
  let seen = null; try{ seen = localStorage.getItem('bm_tour_' + shell); }catch(e){}
  if(!seen) startTour();
}

// Click outside the tour panel ends the tour (capture phase, before the click
// reaches the app, so e.g. the welcome step's buttons still fire).
document.addEventListener('click', function(e){
  if(!_tourActive) return;
  if(e.target.closest && e.target.closest('#tourPanel')) return;
  // During the explore step the indicator panel is part of the tour, not
  // "outside" it: pressing a button is the step. Everything else still ends it.
  if(_tourExploring && e.target.closest){
    const btn = e.target.closest('.ind-grid .ib-main');
    if(btn){
      // The "?" opens the full help panel and should keep doing that.
      if(e.target.closest('.ib-help')) return;
      const box = btn.closest('.ib');
      const key = box && box.id ? box.id.replace(/^ib-/, '') : null;
      // After ibMainUp has done its own cycling, so the tour's "fully on" wins.
      setTimeout(() => _tourExplorePick(key), 0);
      return;
    }
    if(e.target.closest('#board-canvas-wrap')) return;   // reading the board
  }
  endTour();
}, true);
window.addEventListener('resize', function(){ if(_tourActive) _renderTourStep(); });

// ── Ghost availability indicator (amateur shell) ────────────────────────────
// Ghost responses are gated off during a LIVE 2-player game (see ghostEnabled()
// in 50-bot-engine.js). Reflect that in the settings UI: disable the depth
// selector and surface a note so the player knows it's intentional.
function mpUpdateGhostAvailability(){
  const live = (typeof mpRoomId !== 'undefined' && mpRoomId &&
                typeof mpMode   !== 'undefined' && mpMode === 'ingame' &&
                typeof gameOver  !== 'undefined' && !gameOver);
  const sel  = document.getElementById('soloGhostDepth');
  const note = document.getElementById('ghostMpNote');
  const row  = document.getElementById('ghostRow');
  if(sel)  sel.disabled = live;
  if(note) note.style.display = live ? '' : 'none';
  if(row)  row.style.opacity  = live ? '0.5' : '';
}

function chatShowUnread(){
  const dot = document.getElementById('chatUnread');
  // Only show dot if chat is collapsed
  if(dot && !chatExpanded) dot.style.display = '';
}
function chatClearUnread(){
  const dot = document.getElementById('chatUnread');
  if(dot) dot.style.display = 'none';
}

// Clear unread when user focuses the chat input
document.addEventListener('DOMContentLoaded', () => {
  const inp = document.getElementById('chatInput');
  if(inp) inp.addEventListener('focus', chatClearUnread);
});


// ══════════════════════════════════════════════════════════════════════════════
// CHESS CLOCK — Fischer increment support
// ══════════════════════════════════════════════════════════════════════════════
const TIME_CONTROLS = {
  untimed:    {label:'Untimed',        time:0,    inc:0},
  bullet:     {label:'Bullet 1+0',     time:60,   inc:0},
  blitz3:     {label:'Blitz 3+2',      time:180,  inc:2},
  blitz5:     {label:'Blitz 5+0',      time:300,  inc:0},
  rapid10:    {label:'Rapid 10+0',     time:600,  inc:0},
  rapid15:    {label:'Rapid 15+10',    time:900,  inc:10},
  tournament:    {label:'Tournament 30+0',  time:1800, inc:0},
  classical90:   {label:'Classical 90+0',  time:5400, inc:0},
  classical90_30:{label:'Classical 90+30', time:5400, inc:30},
  // Custom: built dynamically from base+increment selectors
  custom:        {label:'Custom',          time:0,    inc:0},
};

let clockActive = false;
let clockInterval = null;
let clockTimeW = 0;   // seconds remaining for white
let clockTimeB = 0;   // seconds remaining for black
let clockInc = 0;     // increment in seconds
let clockBonusApplied = false; // true once the mid-game bonus time has been awarded
let clockControl = 'untimed';
let _clockAnchorMs  = 0;  // Date.now() when the current player's turn began
let _clockAnchorSec = 0;  // seconds that player had at that moment
// Seconds each move took, by ply (index into gameMovesAlgebraic), written as
// each timed move lands: Stoat reads the last seven of them
// (_stoatLiveClocks). A move replayed in one go (setup, resync) leaves a gap.
let _bmPlySpent = [];

function clockInit(controlKey) {
  clockStop();
  clockControl = controlKey || 'untimed';
  const tc = TIME_CONTROLS[clockControl] || TIME_CONTROLS.untimed;
  clockTimeW = tc.time;
  clockTimeB = tc.time;
  clockInc = tc.inc;
  clockBonusApplied = false;
  clockActive = false;
  _bmPlySpent = [];
  clockUpdateDisplay();
}

function clockStart() {
  if(!clockActive && clockTimeW > 0 && clockTimeB > 0 && !gameOver) {
    clockActive = true;
    clockTick();
  }
}

function clockStop() {
  if(clockInterval){ clearInterval(clockInterval); clockInterval=null; }
  clockActive = false;
}

// One step of the running clock. The ANCHOR is the source of truth, never the
// previous displayed value, so a step that arrives late — a throttled timer, a
// tab that was hidden, a laptop that slept — charges the whole elapsed wall
// time rather than a single interval's worth.
function _clockStep() {
  if(!clockActive || gameOver) { clockStop(); return; }
  const elapsed    = Math.floor((Date.now() - _clockAnchorMs) / 1000);
  const remaining  = Math.max(0, _clockAnchorSec - elapsed);
  if(turn === 'w') clockTimeW = remaining;
  else             clockTimeB = remaining;
  if(remaining === 0) {
    clockStop();
    // Lichess flags the game, not the page: wait for the server's result
    if(typeof lichessGameLive==='function' && lichessGameLive()) { clockUpdateDisplay(); return; }
    clockTimeout(turn); return;
  }
  clockUpdateDisplay();
}

// Restart the repaint interval WITHOUT moving the anchor, so any time that
// passed while it was not running is charged on the very first step.
function _clockRunInterval() {
  if(clockInterval) clearInterval(clockInterval);
  clockInterval = setInterval(_clockStep, 250);
}

function clockTick() {
  // Re-anchoring means "a new turn starts now". Only call this when that is
  // true — clockResume() is the entry point for picking the timer back up.
  _clockAnchorMs  = Date.now();
  _clockAnchorSec = turn === 'w' ? clockTimeW : clockTimeB;
  _clockRunInterval();
}

// Pick the clock back up after the repaint timer was stopped (tab hidden, OS
// sleep) WITHOUT refunding the gap: the player was still on move throughout, so
// the anchor stands and the first step charges every second that passed.
function clockResume() {
  if(gameOver || clockControl === 'untimed') return;
  if(clockTimeW <= 0 || clockTimeB <= 0) return;
  if(!_clockAnchorMs) { clockStart(); return; } // never anchored — a fresh turn
  clockActive = true;
  _clockRunInterval();
  _clockStep();   // charge the hidden stretch immediately, don't wait 250 ms
}

function clockAfterMove() {
  const tc = TIME_CONTROLS[clockControl] || {};
  const movesSoFar = (typeof gameMovesAlgebraic !== 'undefined') ? gameMovesAlgebraic.length : 0;
  const fullMoveNum = Math.ceil(movesSoFar / 2);

  // Snap: record the just-moved player's exact remaining time from the wall clock
  // before applying increment (turn has already switched at this point).
  const justMoved = turn === 'w' ? 'b' : 'w';
  if (clockActive && _clockAnchorMs) {
    const elapsed   = Math.floor((Date.now() - _clockAnchorMs) / 1000);
    const remaining = Math.max(0, _clockAnchorSec - elapsed);
    if (justMoved === 'w') clockTimeW = remaining;
    else                   clockTimeB = remaining;
    if (movesSoFar > 0) _bmPlySpent[movesSoFar - 1] = Math.max(0, _clockAnchorSec - remaining);
  }

  // Mid-game bonus time (e.g. +30 min after move 40 in 90+30 format)
  if (tc.bonusSecs && tc.bonusAtMove && !clockBonusApplied && fullMoveNum >= tc.bonusAtMove) {
    clockTimeW = Math.min(clockTimeW + tc.bonusSecs, 59940);
    clockTimeB = Math.min(clockTimeB + tc.bonusSecs, 59940);
    clockBonusApplied = true;
  }

  // Increment — only applied starting from incFromMove (default: move 1)
  const incFromMove = tc.incFromMove || 1;
  if (clockInc > 0 && fullMoveNum >= incFromMove) {
    if (justMoved === 'w') clockTimeW = Math.min(clockTimeW + clockInc, 59940);
    else clockTimeB = Math.min(clockTimeB + clockInc, 59940);
  }

  // Reset anchor for the new active player so their clock counts from now
  if (clockActive) {
    _clockAnchorMs  = Date.now();
    _clockAnchorSec = turn === 'w' ? clockTimeW : clockTimeB;
  }

  if(!clockActive && clockControl !== 'untimed' && !gameOver) clockStart();
  clockUpdateDisplay();
}

function clockTimeout(color) {
  gameOver = true;
  gameOverMsg = color==='w' ? 'White ran out of time — Black wins! ⏰' : 'Black ran out of time — White wins! ⏰';
  updatePlayerBoxes();
  render();
  showRematchBtn(true);
  // Notify multiplayer opponent
  if (typeof mpRoomId !== 'undefined' && mpRoomId && typeof mpWs !== 'undefined' && mpWs) {
    try { mpWs.send(JSON.stringify({ type: 'timeout', color })); } catch(e) {}
  }
}

function clockFmtTime(secs) {
  if(secs <= 0) return '0:00';
  const m = Math.floor(secs/60);
  const s = Math.floor(secs%60);
  return m + ':' + (s<10?'0':'') + s;
}

function clockUpdateDisplay() {
  const tc = TIME_CONTROLS[clockControl];
  const isUntimed = !tc || tc.time===0;
  const twEl = document.getElementById('timeW');
  const tbEl = document.getElementById('timeB');
  if(twEl){
    twEl.textContent = isUntimed ? '—' : clockFmtTime(clockTimeW);
    twEl.className = 'player-time' + (turn==='w'&&clockActive&&!isUntimed?' active':isUntimed?' solo':'');
    if(clockTimeW < 30 && clockActive && turn==='w' && !isUntimed)
      twEl.style.color='#e03535'; else twEl.style.color='';
  }
  if(tbEl){
    tbEl.textContent = isUntimed ? '—' : clockFmtTime(clockTimeB);
    tbEl.className = 'player-time' + (turn==='b'&&clockActive&&!isUntimed?' active':isUntimed?' solo':'');
    if(clockTimeB < 30 && clockActive && turn==='b' && !isUntimed)
      tbEl.style.color='#e03535'; else tbEl.style.color='';
  }
  // Keep pro-mode clock column in sync without waiting for a move
  if(typeof proMode !== 'undefined' && proMode && !isUntimed){
    const _fl = boardViewFlipped();
    const ct = document.getElementById('proClockTop');
    const cb = document.getElementById('proClockBottom');
    if(ct){ ct.textContent = clockFmtTime(_fl ? clockTimeW : clockTimeB);
            ct.style.color = (_fl ? (turn==='w'&&clockTimeW<30) : (turn==='b'&&clockTimeB<30)) ? '#e03535' : ''; }
    if(cb){ cb.textContent = clockFmtTime(_fl ? clockTimeB : clockTimeW);
            cb.style.color = (_fl ? (turn==='b'&&clockTimeB<30) : (turn==='w'&&clockTimeW<30)) ? '#e03535' : ''; }
  }
}

function clockSetControl(key) {
  clockControl = key;
  clockInit(key);
  // Close the clock panel
  const panel = document.getElementById('clockPanel');
  if(panel) panel.style.display='none';
}


// ══════════════════════════════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════════════════════════════
// MULTIPLAYER — WebSocket room system (Lobby + Private + Code join)
// ══════════════════════════════════════════════════════════════════════════════
let mpRoomId = null, mpRole = null, mpWs = null;
// Identifies our seat in the room so the server can hand it back after a reload.
let mpSeatToken = null;
let mpConnected = false;
let mpOriginalRole = null;  // role as assigned by server (never changes per session)
let mpCurrentTab = 'lobby';
let mpLobbyRefreshTimer = null;
// Only ticks while the 2-player panel is open, so it costs nothing when closed.
const MP_LOBBY_POLL_MS = 2000;

// ── Presence / heartbeat ─────────────────────────────────────────────────────
let _mpPingTimer       = null;  // interval sending our ping to the server
let _mpPresenceTimer   = null;  // interval checking opponent last-seen time
let _mpLastOpponentPing = 0;    // Date.now() of last opponent_ping received

// Warn browser-close/navigate while in a live game. Skipped for a navigation
// that bmConfirmLeaveSite() has already asked about — that dialog names the
// game being forfeited, which the browser's generic one cannot, so stacking
// both only makes the visitor answer the same question twice.
let _bmLeaveConfirmed = false;
window.addEventListener('beforeunload', e => {
  if (_bmLeaveConfirmed) return;
  if (typeof mpRoomId !== 'undefined' && mpRoomId &&
      typeof gameOver !== 'undefined' && !gameOver) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// ── Leaving for the other site ───────────────────────────────────────────────
// The two cross-site links in the footer navigate away IN PLACE, which ends
// whatever is on the board. beforeunload did not cover it: that guard only
// fires for an online game, so a bot game — or a standing challenge — was
// thrown away silently on a mis-click. Route the links through the same
// confirmation every other game-ending control uses, and actually resign an
// online game on the way out rather than leaving the opponent staring at a
// clock. Returns false to cancel the navigation.
function bmConfirmLeaveSite(e, siteName) {
  if (typeof confirmAbandonLiveGame !== 'function') return true;
  if (!confirmAbandonLiveGame('Go to ' + (siteName || 'the other site'))) {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    return false;
  }
  // Confirmed. Tear down an online game so the opponent is told, then let the
  // navigation run without the browser asking a second time.
  if (typeof abandonLiveGameContexts === 'function' &&
      typeof mpRoomId !== 'undefined' && mpRoomId) {
    try { abandonLiveGameContexts(); } catch (err) {}
  }
  _bmLeaveConfirmed = true;
  // If the navigation does not actually happen (blocked popup, cancelled load),
  // the browser's own guard has to come back — otherwise one declined trip to
  // the other site would leave the rest of the session unprotected.
  setTimeout(function(){ _bmLeaveConfirmed = false; }, 4000);
  return true;
}

// ── Panel flow helpers — replace old tab system ──────────────────────────────
// "mode" is 'idle' | 'private-waiting' | 'join' | 'lobby-waiting' | 'ingame'
let mpGameCount = 0;        // counts games played; used for color alternation
let mpMode = 'idle';

function mpSetMode(mode) {
  mpMode = mode;
  const mainView  = document.getElementById('mpMainView');
  const joinBlock = document.getElementById('mpJoinBlock');
  const inviteRow = document.getElementById('mpInviteRow');
  const leaveRow  = document.getElementById('mpLeaveRow');
  // Hide all conditional regions first
  if (mainView)  mainView.style.display  = 'none';
  if (joinBlock) joinBlock.style.display = 'none';
  if (inviteRow) inviteRow.style.display = 'none';
  if (leaveRow)  leaveRow.style.display  = 'none';

  if (mode === 'idle') {
    if (mainView) mainView.style.display = '';
  } else if (mode === 'join') {
    if (joinBlock) joinBlock.style.display = '';
    if (leaveRow)  leaveRow.style.display  = '';   // doubles as Cancel/Back
  } else if (mode === 'private-waiting' || mode === 'lobby-waiting') {
    if (inviteRow) inviteRow.style.display = '';
    if (leaveRow)  leaveRow.style.display  = '';
  } else if (mode === 'ingame') {
    if (leaveRow) leaveRow.style.display = '';
  }
  _mpShowPick();
  mpUpdateChallengeMarker();
  // mpMode is what _gameInProgress() and syncPhoneBar() read to decide whether
  // a game is running, so every transition through here has to repaint the
  // buttons that answer to it — Resign, Offer draw, and the starters that must
  // not be one mis-tap away from abandoning the game.
  if (typeof updateActionBtn === 'function') updateActionBtn();
}

// ── Standing-challenge marker ────────────────────────────────────────────────
// A posted challenge is invisible once you leave the panel, so it is easy to
// wander off and explore the board having forgotten it — and then have a game
// begin without warning twenty minutes later. This says, on the board itself,
// that an offer is still out, and gives it a way to be taken back.
function mpUpdateChallengeMarker() {
  const el = document.getElementById('mpChallengeMarker');
  if (!el) return;
  const standing = typeof _isPendingChallenge === 'function' && _isPendingChallenge();
  // Redundant while the panel that manages it is open.
  const panelOpen = !!document.getElementById('mpPanel')?.classList.contains('open');
  const show = standing && !panelOpen;
  el.hidden = !show;
  if (!show) return;
  const txt = el.querySelector('.mcm-txt');
  if (txt) {
    txt.textContent = (mpMode === 'lobby-waiting')
      ? 'Open challenge posted — anyone can accept it'
      : 'Private invite open — waiting for your friend';
  }
}

// Take the offer back without disturbing whatever is on the board: someone who
// has been exploring a position should not lose it to a housekeeping action.
function mpWithdrawChallenge() {
  if (typeof _isPendingChallenge !== 'function' || !_isPendingChallenge()) {
    mpUpdateChallengeMarker();
    return;
  }
  const open = (mpMode === 'lobby-waiting');
  if (!confirm(open
    ? 'Withdraw your open challenge? It comes off the board and nobody can accept it.'
    : 'Cancel your private invite? The link and code stop working.')) return;
  mpLeave(true);            // keepBoard — the position stays as it is
  mpUpdateChallengeMarker();
}

/* ── Quick-setup pill bar ────────────────────────────────────────────────────
   Handle / Rating / Opponent / Time each show their current value in a
   stationary pill; clicking a pill opens just that editor beneath the row
   (bot-panel quickstart pattern). The action buttons act immediately using
   whatever the pills show — no confirm/review step.
──────────────────────────────────────────────────────────────────────────────*/
const MP_QS_KEYS = ['handle', 'rating', 'range', 'time', 'color', 'variant'];

function mpQsToggle(key) {
  const opening = !document.getElementById('mpQsEd-' + key).classList.contains('open');
  MP_QS_KEYS.forEach(k => {
    const ed   = document.getElementById('mpQsEd-' + k);
    const pill = document.getElementById('mpQsPill-' + k);
    const on   = opening && k === key;
    if (ed)   ed.classList.toggle('open', on);
    if (pill) pill.classList.toggle('active', on);
  });
  if (opening && key === 'time')   mpBuildTimeGrid();   // reflect current selection
  if (opening && key === 'handle') setTimeout(() => document.getElementById('mpLobbyName')?.focus(), 80);
  if (opening && key === 'rating') setTimeout(() => document.getElementById('mpLobbyRating')?.focus(), 80);
  if (!opening) mpQsRefresh();      // closing an editor commits its value to the pill
}

function mpQsCloseAll() {
  MP_QS_KEYS.forEach(k => {
    document.getElementById('mpQsEd-' + k)?.classList.remove('open');
    document.getElementById('mpQsPill-' + k)?.classList.remove('active');
  });
  mpQsRefresh();
}

// Sync every pill's value text with the underlying state
function mpQsRefresh() {
  const name   = document.getElementById('mpLobbyName')?.value.trim();
  const rating = document.getElementById('mpLobbyRating')?.value.trim();
  const hv = document.getElementById('mpQsHandleVal');
  const rv = document.getElementById('mpQsRatingVal');
  const gv = document.getElementById('mpQsRangeVal');
  if (hv) hv.textContent = name || 'Anonymous';
  if (rv) rv.textContent = rating ? rating + ' ' + mpRatingType : '—';
  if (gv) gv.textContent = mpRatingRange >= 9999 ? 'Any' : '±' + mpRatingRange;
  const cv = document.getElementById('mpQsColorVal');
  if (cv) cv.textContent = mpHostColor === 'white' ? 'White ♔'
                         : mpHostColor === 'black' ? 'Black ♚' : 'Random';
  const vv = document.getElementById('mpQsVariantVal');
  if (vv) vv.textContent = mpVariant === 'chess960' ? 'Chess960' : 'Standard';
  mpUpdateTCDisplay();   // time pill (#mpTCDisplay)
}

// Action buttons act immediately with the current pill settings.
// Each confirms first if a game is in progress — starting a new online game
// forfeits whatever is being played.
// Posting is the one action here that becomes public and cannot be edited
// afterwards, so it reviews first. Nothing is given up until the user confirms:
// the abandon guard deliberately runs in mpPostConfirmGo() and not here, so
// backing out of the review costs nothing.
function mpStartPost() {
  mpShowPostConfirm();
}

// Handles come from a text field and are shown in innerHTML, both here and in
// every other player's challenge list. Escape at the point of interpolation.
function mpEscape(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Label/value pairs describing exactly what is about to be posted.
function mpPostSummaryRows() {
  const name   = (document.getElementById('mpLobbyName')?.value || '').trim();
  const rating = (document.getElementById('mpLobbyRating')?.value || '').trim();
  const rows = [];
  rows.push(['Handle', name || 'Anonymous', !name]);
  rows.push(['Rating', rating ? rating + ' ' + mpRatingType : 'Unrated', !rating]);
  // A rating band is meaningless without a rating to centre it on — say so
  // rather than showing a filter that will not actually be applied.
  rows.push(['Accepts',
    !rating ? 'Anyone (no rating set)'
    : mpRatingRange >= 9999 ? 'Any rating'
    : 'Within ±' + mpRatingRange + ' of ' + rating,
    !rating || mpRatingRange >= 9999]);
  rows.push(['Time', mpBaseMin === 0 ? 'Untimed'
    : mpBaseMin + ' min + ' + mpIncSec + ' sec', false]);
  rows.push(['Variant', mpVariant === 'chess960'
    ? 'Chess960 — a random start position, dealt when you post' : 'Standard chess',
    mpVariant !== 'chess960']);
  rows.push(['You play',
    mpHostColor === 'white' ? 'White ♔'
    : mpHostColor === 'black' ? 'Black ♚'
    : 'Random — decided when someone joins',
    mpHostColor !== 'white' && mpHostColor !== 'black']);
  return rows;
}

function mpShowPostConfirm() {
  const box = document.getElementById('mpPostSummary');
  if (box) {
    box.innerHTML = mpPostSummaryRows().map(([k, v, dim]) =>
      '<div class="mp-ps-row"><span class="mp-ps-k">' + k + '</span>' +
      '<span class="mp-ps-v' + (dim ? ' dim' : '') + '">' + mpEscape(v) + '</span></div>'
    ).join('');
  }
  const el = document.getElementById('mpPostConfirm');
  if (el) el.classList.add('open');
}

function mpHidePostConfirm() {
  const el = document.getElementById('mpPostConfirm');
  if (el) el.classList.remove('open');
}

function mpPostConfirmCancel() { mpHidePostConfirm(); }

function mpPostConfirmGo() {
  mpHidePostConfirm();
  if (!confirmAbandonLiveGame('Post an open challenge')) return;
  abandonLiveGameContexts();
  mpQsCloseAll(); mpPostChallenge();
}

function mpStartPrivateGame() {
  if (!confirmAbandonLiveGame('Start a private game')) return;
  abandonLiveGameContexts();
  mpQsCloseAll(); mpCreatePrivate();
}

function mpStartJoinFlow() {
  mpQsCloseAll();
  mpSetMode('join');
  mpShowStatus('Enter the code your friend shared with you.');
  mpRefreshLobby();
}

// Legacy aliases — keep older call sites (deep links, landing page) working
function mpStartPrivateFlow() { mpStartPrivateGame(); }
function mpStartLobbyFlow()   { mpStartPost(); }
function mpSwitchTab() {}

// ── WebSocket connection ─────────────────────────────────────────────────────
function getWsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return proto + '//' + location.host;
}

// ── Multiplayer resume ───────────────────────────────────────────────────────
// A dropped connection used to be fatal: the server kept no game state, the
// room was deleted the moment both sockets went, and `opponent_disconnected`
// ended the game on the spot. A phone locking for a few seconds could destroy
// a game two people had spent hours on.
//
// The server now holds the move list, the clocks and a seat token per player.
// This half stores that token, presents it after a reload, and — just as
// importantly — stops treating a disconnect as a loss while the other player
// is on their way back.
const MP_SESSION_KEY = 'bm_mpSession';
// Must not exceed the server's MP_RESUME_GRACE_MS, or we would offer to resume
// a room the server has already collected.
const MP_RESUME_GRACE_MS = 15 * 60 * 1000;

let _mpResumePending = false;   // true while a resume attempt is in flight
let _mpWaitTimer     = null;    // countdown while the opponent is away
let _mpWaitUntil     = 0;

function mpSessionSave() {
  if (!mpRoomId || !mpRole || !mpSeatToken) return;
  try {
    localStorage.setItem(MP_SESSION_KEY, JSON.stringify({
      code: mpRoomId, role: mpRole, token: mpSeatToken, ts: Date.now(),
    }));
  } catch (e) { console.warn('mpSessionSave failed — game will not be resumable:', e); }
}

function mpSessionClear() {
  try { localStorage.removeItem(MP_SESSION_KEY); } catch (e) {}
}

function mpSessionRead() {
  try {
    const raw = localStorage.getItem(MP_SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || !s.code || !s.token) return null;
    if (Date.now() - (s.ts || 0) > MP_RESUME_GRACE_MS) { mpSessionClear(); return null; }
    return s;
  } catch (e) { return null; }
}

// Called on page load. Returns true if a resume is being attempted, so the
// local single-player snapshot restore knows to stand down.
function mpTryResume() {
  const s = mpSessionRead();
  if (!s) return false;
  _mpResumePending = true;
  mpConnect(() => {
    try {
      mpWs.send(JSON.stringify({ type: 'resume', code: s.code, token: s.token }));
    } catch (e) { _mpResumePending = false; }
  });
  // If the server never answers (offline, or it was restarted), give up rather
  // than leaving the user staring at "Connecting…" forever.
  setTimeout(() => {
    if (_mpResumePending) {
      _mpResumePending = false;
      mpSessionClear();
      mpShowStatus('Could not rejoin the previous game.', true);
    }
  }, 12000);
  return true;
}

// Rebuild the game from the server's authoritative state.
function mpApplyResume(msg) {
  _mpResumePending = false;
  mpRoomId    = msg.code;
  mpSeatToken = (mpSessionRead() || {}).token || mpSeatToken;
  mpRole      = msg.role;
  mpOriginalRole = msg.role;
  // mpStartGame does `mpGameCount++` and then swaps colours on even counts, so
  // 0 here becomes 1 and leaves the server's assignment untouched. This is the
  // same value the normal 'joined' path uses.
  mpGameCount = 0;

  if (msg.tcBaseMin !== undefined) {
    mpBaseMin = msg.tcBaseMin;
    mpIncSec  = msg.tcIncSec || 0;
    mpUpdateTCDisplay();
  }
  mpStartFen  = (typeof msg.startFen === 'string' && msg.startFen) ? msg.startFen : null;
  mpStartSans = Array.isArray(msg.startSans) ? msg.startSans : [];
  mpStartBase = (typeof msg.startBase === 'string' && msg.startBase) ? msg.startBase : null;
  mpChess960  = !!msg.chess960 && !!mpStartFen;

  mpSetMode('ingame');
  mpStartGame(msg.tc || mpSelectedTC);

  // Replay the recorded moves. These go through executeMove directly rather
  // than mpReceiveMove: that path deliberately rejects moves made on our own
  // turn, and a replay legitimately contains both players' moves. Legality is
  // still checked per move, so a corrupt list stops the replay rather than
  // corrupting the board.
  const moves = Array.isArray(msg.moves) ? msg.moves : [];
  let replayed = 0;
  for (const mv of moves) {
    if (!mv || !Number.isInteger(mv.from) || !Number.isInteger(mv.to)) break;
    const p = board[mv.from];
    if (!p || p.color !== turn) break;
    if (!legalMovesFor(mv.from, board, epSq, castling).includes(mv.to)) break;
    const promo = ['Q', 'R', 'B', 'N'].includes(mv.promo) ? mv.promo : null;
    executeMove(mv.from, mv.to, promo);
    replayed++;
  }

  if (replayed !== moves.length) {
    mpShowStatus('⚠ Rejoined, but the move history did not replay cleanly.', true);
  }

  // Clocks are the server's last recorded values; re-anchor so the running
  // side is charged from now rather than from a stale anchor.
  if (typeof msg.timeW === 'number' && typeof msg.timeB === 'number' && !gameOver) {
    clockTimeW = msg.timeW;
    clockTimeB = msg.timeB;
    if (clockActive) {
      _clockAnchorMs  = Date.now();
      _clockAnchorSec = turn === 'w' ? clockTimeW : clockTimeB;
    }
    clockUpdateDisplay();
  }

  mpSessionSave();
  render();
  updatePlayerBoxes();
  mpUpdateTurnIndicator();
  if (typeof landingDismiss === 'function') landingDismiss();
  mpShowStatus('✓ Rejoined your game as ' + (mpRole === 'white' ? 'White ♔' : 'Black ♚'));
}

// ── Opponent-away grace ──────────────────────────────────────────────────────
// A disconnect is no longer a result. The opponent has the same window we do
// to come back, and the game only ends if they do not use it.
function mpStartWaitForOpponent() {
  mpStopWaitForOpponent();
  _mpWaitUntil = Date.now() + MP_RESUME_GRACE_MS;
  const tick = () => {
    const left = Math.max(0, _mpWaitUntil - Date.now());
    if (left <= 0) {
      mpStopWaitForOpponent();
      if (!gameOver) {
        gameOver = true;
        gameOverMsg = 'Opponent did not reconnect — you win! 🏆';
        if (typeof clockStop === 'function') clockStop();
        mpSessionClear();
        updatePlayerBoxes();
        if (typeof showRematchBtn === 'function') showRematchBtn(true);
      }
      return;
    }
    const mins = Math.floor(left / 60000);
    const secs = Math.floor((left % 60000) / 1000);
    mpShowStatus('⏳ Opponent disconnected — waiting for them to rejoin (' +
      mins + ':' + String(secs).padStart(2, '0') + ')', true);
  };
  tick();
  _mpWaitTimer = setInterval(tick, 1000);
}

function mpStopWaitForOpponent() {
  if (_mpWaitTimer) { clearInterval(_mpWaitTimer); _mpWaitTimer = null; }
  _mpWaitUntil = 0;
}

// Try the multiplayer resume before anything else on load: it is the only
// restore path that is authoritative, because the server holds the real game.
window.addEventListener('load', () => {
  setTimeout(() => {
    try { mpTryResume(); } catch (e) { console.warn('mp resume', e); }
  }, 200);
});

function mpConnect(onOpen) {
  if (mpWs && mpWs.readyState === WebSocket.OPEN) { onOpen(); return; }
  if (mpWs) { try { mpWs.close(); } catch(e){} mpWs = null; }
  mpShowStatus('Connecting…');
  try { mpWs = new WebSocket(getWsUrl()); }
  catch(e) {
    mpShowStatus('⚠ Cannot connect — requires the deployed server.', true);
    return;
  }
  mpWs.onopen  = () => { mpConnected = true; onOpen(); };
  mpWs.onclose = () => {
    mpConnected = false;
    clearInterval(mpLobbyRefreshTimer);
    // Reloading now genuinely does restore the game: the seat token is in
    // localStorage and the server holds the position for the grace window.
    if (mpRoomId) mpShowStatus('Connection lost — reload to rejoin your game.', true);
    else mpShowStatus('⚠ Server not reachable — multiplayer needs the deployed server.', true);
  };
  mpWs.onerror = () => mpShowStatus('⚠ Connection error.', true);
  mpWs.onmessage = (evt) => {
    let msg; try { msg = JSON.parse(evt.data); } catch { return; }
    mpHandleMessage(msg);
  };
}

// ── Message handler ──────────────────────────────────────────────────────────
function mpHandleMessage(msg) {
  switch (msg.type) {

    case 'created':
      mpRoomId = msg.code; mpRole = msg.role;
      mpSeatToken = msg.token || null; mpSessionSave();
      // Build and show invite link
      const inviteUrl = location.origin + location.pathname + '?join=' + msg.code;
      const linkEl = document.getElementById('mpInviteLink');
      if (linkEl) linkEl.value = inviteUrl;
      document.getElementById('mpRoomCode').textContent = msg.code;
      mpSetMode(msg.lobby ? 'lobby-waiting' : 'private-waiting');
      mpShowStatus(msg.lobby
        ? '⏳ Challenge posted! Waiting for someone to accept…'
        : '⏳ Private room ready — share the link or code with your opponent…');
      break;

    case 'joined':
      mpRoomId = msg.code; mpRole = msg.role;
      mpSeatToken = msg.token || null; mpSessionSave();
      mpGameCount = 0;
      mpOriginalRole = msg.role;
      // Apply host's time control so clocks match
      if (msg.tcBaseMin !== undefined) {
        mpBaseMin = msg.tcBaseMin;
        mpIncSec  = msg.tcIncSec || 0;
        mpUpdateTCDisplay();   // updates mpSelectedTC and TIME_CONTROLS.custom
      }
      // Custom start position from the host (a "play from here" invite)
      mpStartFen  = (typeof msg.startFen === 'string' && msg.startFen) ? msg.startFen : null;
      mpStartSans = Array.isArray(msg.startSans) ? msg.startSans : [];
      mpStartBase = (typeof msg.startBase === 'string' && msg.startBase) ? msg.startBase : null;
      mpChess960  = !!msg.chess960 && !!mpStartFen;
      mpSetMode('ingame');
      mpShowStatus('✓ Joined as ' + (msg.role === 'white' ? 'White ♔' : 'Black ♚') + '. Starting…');
      mpStartGame(mpSelectedTC);
      speechEvent('Game started. You are ' + (mpRole === 'white' ? 'White' : 'Black'));
      break;

    case 'opponent_joined':
      mpSessionSave();
      mpGameCount = 0;
      mpOriginalRole = mpRole;
      // Server echoes TC back to confirm — re-apply to ensure consistency
      if (msg.tcBaseMin !== undefined) {
        mpBaseMin = msg.tcBaseMin;
        mpIncSec  = msg.tcIncSec || 0;
        mpUpdateTCDisplay();
      }
      // Server echo of the start position is authoritative for both sides
      if (typeof msg.startFen === 'string' && msg.startFen) {
        mpStartFen  = msg.startFen;
        mpStartSans = Array.isArray(msg.startSans) ? msg.startSans : [];
        mpStartBase = (typeof msg.startBase === 'string' && msg.startBase) ? msg.startBase : null;
        mpChess960  = !!msg.chess960;
      }
      mpSetMode('ingame');
      mpShowStatus('✓ Opponent joined! You are ' + (mpRole === 'white' ? 'White ♔' : 'Black ♚'));
      mpStartGame(mpSelectedTC);
      speechEvent('Opponent joined. You are ' + (mpRole === 'white' ? 'White' : 'Black'));
      break;

    case 'lobby_list':
      mpRenderLobby(msg.challenges || []);
      break;

    case 'move':
      mpReceiveMove(msg.move, msg.timeW, msg.timeB);
      break;

    case 'chat':
      chatAppend('Opponent', msg.text || '', false);
      speechChat(msg.text || '');
      break;

    case 'resign':
      gameOver = true;
      gameOverMsg = 'Opponent resigned — You win! 🏆';
      updatePlayerBoxes(); render(); showRematchBtn(true);
      break;

    case 'timeout': {
      // Both clients tick both clocks, so both detect the same flag and both
      // send 'timeout'. If our local clock already ended the game, keep that
      // (correct) result — don't let the echo overwrite it with the wrong winner.
      if (gameOver) break;
      gameOver = true;
      // Trust the color in the message; fall back to "sender flagged" only
      // for old servers that strip it.
      const flagged = (msg.color === 'w' || msg.color === 'b')
        ? msg.color
        : (mpRole === 'white' ? 'b' : 'w');
      gameOverMsg = flagged === 'w' ? 'White ran out of time — Black wins! ⏰' : 'Black ran out of time — White wins! ⏰';
      updatePlayerBoxes(); render(); showRematchBtn(true);
      break;
    }

    case 'rematch_offer':
      const status = document.getElementById('mpStatus');
      if (status) {
        status.innerHTML = 'Opponent wants a rematch! &nbsp;' +
          '<button onclick="mpAcceptRematch()" style="padding:2px 8px;font-size:9px;background:rgba(34,168,90,0.15);border:0.5px solid #22a85a;border-radius:3px;color:#5ad490;cursor:pointer;margin-right:4px;">Accept</button>' +
          '<button onclick="mpDeclineRematch()" style="padding:2px 8px;font-size:9px;background:rgba(200,40,40,0.08);border:0.5px solid rgba(200,40,40,0.3);border-radius:3px;color:#c84040;cursor:pointer;">Decline</button>';
      }
      speechOffer('Your opponent wants a rematch');
      break;

    case 'rematch':
      // Restore original server-assigned role; mpStartGame will apply the alternating swap
      mpRole = mpOriginalRole || mpRole;
      mpStartGame(mpSelectedTC);
      mpShowStatus('Rematch! ' + (mpRole === 'white' ? 'You are White ♔' : 'You are Black ♚'));
      speechEvent('Rematch. You are ' + (mpRole === 'white' ? 'White' : 'Black'));
      break;

    case 'rematch_declined':
      mpShowStatus('Rematch declined. Thanks for playing!');
      speechEvent('Rematch declined');
      break;

    case 'draw_offer': {
      const status = document.getElementById('mpStatus');
      if (status) {
        status.innerHTML = 'Opponent offers a draw! &nbsp;' +
          '<button onclick="mpAcceptDraw()" style="padding:2px 8px;font-size:9px;background:rgba(34,168,90,0.15);border:0.5px solid #22a85a;border-radius:3px;color:#5ad490;cursor:pointer;margin-right:4px;">Accept</button>' +
          '<button onclick="mpDeclineDraw()" style="padding:2px 8px;font-size:9px;background:rgba(200,40,40,0.08);border:0.5px solid rgba(200,40,40,0.3);border-radius:3px;color:#c84040;cursor:pointer;">Decline</button>';
      }
      speechOffer('Your opponent offers a draw');
      break;
    }

    case 'draw_accept':
      gameOver = true;
      gameOverMsg = 'Draw by agreement ½-½';
      speechEvent('Draw offer accepted');
      updatePlayerBoxes(); render(); showRematchBtn(true);
      break;

    case 'draw_decline':
      mpShowStatus('Draw offer declined.');
      speechEvent('Draw offer declined');
      // Re-enable the draw button
      const drawBtn = document.querySelector('#gameActions .draw-btn');
      if (drawBtn) drawBtn.disabled = false;
      break;

    case 'opponent_ping':
      _mpLastOpponentPing = Date.now();
      mpSetPresenceDot('green');
      break;

    case 'resumed':
      mpApplyResume(msg);
      break;

    case 'resume_failed':
      // The room is gone, or the token no longer matches. Clear the stored
      // seat and fall through to a normal session — nothing to rejoin.
      _mpResumePending = false;
      mpSessionClear();
      mpShowStatus(msg.reason === 'gone'
        ? 'That game has finished or expired.'
        : 'Could not rejoin that game.', true);
      break;

    case 'opponent_reconnected':
      mpStopWaitForOpponent();
      mpSetPresenceDot('green');
      mpShowStatus('✓ Opponent is back.');
      speechEvent('Your opponent is back');
      mpUpdateTurnIndicator();
      break;

    case 'opponent_disconnected':
      // NOT a result. The opponent has the same grace window we do to come
      // back; ending the game here used to throw away hours of play because
      // someone's phone locked.
      mpSetPresenceDot('red');
      speechEvent('Your opponent disconnected');
      if (mpMode === 'ingame' && !gameOver) mpStartWaitForOpponent();
      else mpShowStatus('Opponent disconnected.', true);
      updatePlayerBoxes();
      break;

    case 'error':
      mpShowStatus(msg.message, true);
      break;
  }
}

// ── Lobby ────────────────────────────────────────────────────────────────────
function mpRefreshLobby() {
  // Connect silently just to fetch the current open challenges
  mpConnect(() => {
    if (mpWs && mpWs.readyState === WebSocket.OPEN)
      mpWs.send(JSON.stringify({ type: 'lobby_list' }));
  });
}

function mpPostChallenge() {
  const nameEl   = document.getElementById('mpLobbyName');
  const ratingEl = document.getElementById('mpLobbyRating');
  const name     = (nameEl && nameEl.value.trim()) || 'Anonymous';
  const rating   = (ratingEl && ratingEl.value.trim()) ? parseInt(ratingEl.value) : null;
  const tcLabel  = mpBaseMin === 0 ? 'Untimed' : mpBaseMin + '+' + mpIncSec;
  // A Chess960 challenge carries its position, dealt now, so whoever accepts
  // plays the same one (and a rematch does too, colours swapped).
  mpChess960  = mpVariant === 'chess960';
  mpStartFen  = mpChess960 ? chess960StartFen(chess960RandomNumber()) : null;
  mpStartSans = []; mpStartBase = null;
  mpConnect(() => {
    if (mpWs && mpWs.readyState === WebSocket.OPEN) {
      const payload = {
        type: 'create', lobby: true,
        tc: mpSelectedTC, tcLabel,
        tcBaseMin: mpBaseMin, tcIncSec: mpIncSec,
        name, rating,
        ratingType: rating != null ? mpRatingType : null,
        ratingRange: mpRatingRange,
        hostColor: mpHostColor
      };
      if (mpChess960) { payload.chess960 = true; payload.startFen = mpStartFen; }
      mpWs.send(JSON.stringify(payload));
    } else {
      mpShowStatus('Connection failed — try again', true);
    }
  });
}

function mpRenderLobby(challenges) {
  const list  = document.getElementById('mpLobbyList');
  const empty = document.getElementById('mpLobbyEmpty');
  const count = document.getElementById('mpLobbyCount');
  if (!list) return;
  Array.from(list.querySelectorAll('.mp-challenge-row')).forEach(el => el.remove());
  if (challenges.length === 0) {
    if (empty) empty.style.display = '';
    if (count) count.textContent = '';
    return;
  }
  if (empty) empty.style.display = 'none';
  if (count) count.textContent = '(' + challenges.length + ')';
  challenges.forEach(ch => {
    // Handle and time label originate on another player's machine. The server
    // bounds their length but not their content, and both land in innerHTML
    // here — on every client watching the board, not just the poster's.
    const tcLabel = mpEscape(ch.tcLabel || (ch.tc && TIME_CONTROLS[ch.tc] ? TIME_CONTROLS[ch.tc].label : 'Untimed'));
    const nameStr = mpEscape(ch.name || 'Anonymous');
    const ratingStr = ch.rating ? (' · ' + Number(ch.rating) + (ch.ratingType ? ' ' + mpEscape(ch.ratingType) : '')) : '';
    const rangeStr = ch.ratingRange && ch.ratingRange < 9999 ? (' ±' + ch.ratingRange) : '';
    const row = document.createElement('div');
    row.className = 'mp-challenge-row';
    row.style.cssText = 'display:flex;align-items:center;gap:6px;padding:7px 9px;background:var(--mp-carbon-surface);border:0.5px solid var(--mp-border);border-radius:4px;';
    row.innerHTML =
      '<div style="flex:1;min-width:0;">' +
        '<div style="font-family:var(--mp-font-u);font-size:9.5px;font-weight:500;color:var(--mp-text-1);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' +
          nameStr + ratingStr + rangeStr +
        '</div>' +
        '<div style="font-family:var(--mp-font-m);font-size:8px;color:var(--mp-text-dim);margin-top:1px;">⏱ ' + tcLabel +
          (ch.chess960 ? ' · <span style="color:var(--mp-amber);">Chess960</span>' : '') + '</div>' +
      '</div>' +
      '<button onclick="mpAcceptLobbyChallenge(\'' + ch.code + '\')" ' +
      'style="padding:5px 14px;font-family:var(--mp-font-u);font-size:9px;font-weight:500;letter-spacing:0.08em;text-transform:uppercase;background:rgba(50,160,100,0.14);' +
      'border:0.5px solid rgba(50,160,100,0.5);border-radius:3px;color:#60c880;cursor:pointer;flex-shrink:0;">Join</button>';
    list.appendChild(row);
  });
}

function mpAcceptLobbyChallenge(code) {
  // If the user hasn't entered a handle OR a rating, prompt before joining
  const nameEl   = document.getElementById('mpLobbyName');
  const ratingEl = document.getElementById('mpLobbyRating');
  const hasName   = nameEl   && nameEl.value.trim();
  const hasRating = ratingEl && ratingEl.value.trim();
  if (!hasName && !hasRating) {
    mpShowAnonPrompt(code);
    return;
  }
  mpDoAcceptLobby(code);
}

function mpDoAcceptLobby(code) {
  if (!confirmAbandonLiveGame('Join this game')) return;
  abandonLiveGameContexts();
  mpConnect(() => {
    if (mpWs && mpWs.readyState === WebSocket.OPEN)
      mpWs.send(JSON.stringify({ type: 'join', code }));
    else mpShowStatus('Connection failed — try again', true);
  });
}

// ── Anonymous-join confirm prompt ───────────────────────────────────────────
let mpAnonPendingCode = null;
function mpShowAnonPrompt(code) {
  mpAnonPendingCode = code;
  // Prefill the inline fields from Your Info so anything already typed carries over
  const an = document.getElementById('mpAnonName');
  const ar = document.getElementById('mpAnonRating');
  const nameEl   = document.getElementById('mpLobbyName');
  const ratingEl = document.getElementById('mpLobbyRating');
  if (an && nameEl)   an.value = nameEl.value;
  if (ar && ratingEl) ar.value = ratingEl.value;
  const el = document.getElementById('mpAnonPrompt');
  if (el) el.classList.add('open');
  if (an) setTimeout(() => an.focus(), 150);
}
function mpHideAnonPrompt() {
  const el = document.getElementById('mpAnonPrompt');
  if (el) el.classList.remove('open');
}
function mpAnonJoinAnon() {
  const code = mpAnonPendingCode;
  mpAnonPendingCode = null;
  mpHideAnonPrompt();
  if (code) mpDoAcceptLobby(code);
}
// Save the inline handle/rating into Your Info, then join the pending challenge
// directly — the user never has to go back and find the room again.
function mpAnonSaveJoin() {
  const an = document.getElementById('mpAnonName');
  const ar = document.getElementById('mpAnonRating');
  const nameEl   = document.getElementById('mpLobbyName');
  const ratingEl = document.getElementById('mpLobbyRating');
  if (an && nameEl)   nameEl.value   = an.value.trim();
  if (ar && ratingEl) ratingEl.value = ar.value.trim();
  mpSaveInfo();
  const code = mpAnonPendingCode;
  mpAnonPendingCode = null;
  mpHideAnonPrompt();
  if (code) mpDoAcceptLobby(code);
}

// ── Private game ─────────────────────────────────────────────────────────────
function mpCreatePrivate() {
  const tcLabel = mpBaseMin === 0 ? 'Untimed' : mpBaseMin + '+' + mpIncSec;
  // "Play from here": a pending start position rides along on room creation.
  // The server stores it and hands it to the joiner, so both clients start
  // the game from the same position. Never posted to the open-challenge board.
  const sp = window._pendingStartPos || null;
  window._pendingStartPos = null;
  if (typeof _mpRefreshStartPosBanner === 'function') _mpRefreshStartPosBanner();
  mpStartFen  = sp && sp.fen ? sp.fen : null;
  mpStartSans = sp && sp.sans ? sp.sans.slice() : [];
  mpStartBase = sp && sp.base && mpStartSans.length ? sp.base : null;
  // A position from a Chess960 game stays one. Otherwise the Variant pill
  // decides, and Chess960 deals a fresh position for the room.
  mpChess960  = sp ? !!sp.chess960 : mpVariant === 'chess960';
  if (!sp && mpChess960) { mpStartFen = chess960StartFen(chess960RandomNumber()); mpStartSans = []; mpStartBase = null; }
  mpConnect(() => {
    if (mpWs && mpWs.readyState === WebSocket.OPEN) {
      const payload = {
        type: 'create', lobby: false,
        tc: mpSelectedTC, tcLabel,
        tcBaseMin: mpBaseMin, tcIncSec: mpIncSec,
        hostColor: mpHostColor
      };
      if (mpStartFen) {
        payload.startFen = mpStartFen; payload.startSans = mpStartSans;
        if (mpStartBase) payload.startBase = mpStartBase;
      }
      if (mpChess960) payload.chess960 = true;
      mpWs.send(JSON.stringify(payload));
    }
    else mpShowStatus('Connection failed — try again', true);
  });
}

// ── Link sharing helpers ──────────────────────────────────────────────────────
function mpCopyLink() {
  const link = document.getElementById('mpInviteLink');
  if (!link) return;
  navigator.clipboard.writeText(link.value).then(() => {
    const btn = document.getElementById('mpCopyLinkBtn');
    if (btn) { btn.textContent = '✓ Copied!'; setTimeout(() => btn.textContent = 'Copy', 2000); }
  }).catch(() => { link.select(); document.execCommand('copy'); });
}

function mpShareText() {
  const link = document.getElementById('mpInviteLink');
  if (!link) return;
  if (navigator.share) {
    navigator.share({ title: 'Blundermind chess', text: '♟ Join my game:', url: link.value });
  } else {
    navigator.clipboard.writeText(link.value).then(() => mpShowStatus('Link copied — paste it in a message!'));
  }
}

// ── Check URL for ?join= on load ──────────────────────────────────────────────
function mpCheckInviteUrl() {
  const params = new URLSearchParams(location.search);
  const code = params.get('join');
  if (!code) return;
  // Clean the URL without reloading
  history.replaceState({}, '', location.pathname);
  // Dismiss landing overlay immediately
  landingDismiss();
  // Open the mp panel, show join block with pre-filled code, then connect and join
  setTimeout(() => {
    openPanel('mpPanel');
    mpSetMode('join');
    const joinEl = document.getElementById('mpJoinCode');
    if (joinEl) joinEl.value = code.toUpperCase();
    mpShowStatus('Joining from invite link…');
    // Join directly via connect callback — don't rely on mpJoinRoom reading the input
    mpConnect(() => {
      if (mpWs && mpWs.readyState === WebSocket.OPEN)
        mpWs.send(JSON.stringify({ type: 'join', code: code.toUpperCase() }));
      else mpShowStatus('Connection failed — try again', true);
    });
  }, 350);
}

// ── Core join / leave ────────────────────────────────────────────────────────
function mpJoinRoom() {
  const code = document.getElementById('mpJoinCode').value.trim().toUpperCase();
  if (!code) { mpShowStatus('Enter a room code', true); return; }
  if (!confirmAbandonLiveGame('Join this game')) return;
  abandonLiveGameContexts();
  mpConnect(() => {
    if (mpWs && mpWs.readyState === WebSocket.OPEN)
      mpWs.send(JSON.stringify({ type: 'join', code }));
    else mpShowStatus('Connection failed — try again', true);
  });
}

// Keep mpCreateRoom as alias for backward compat with landing page
function mpCreateRoom() { mpCreatePrivate(); }

function mpSetPresenceDot(color) {
  // color: 'green' | 'amber' | 'red' | 'off'
  ['mpPresenceDotW','mpPresenceDotB'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    if (color === 'off') { el.style.display = 'none'; return; }
    el.style.display = 'inline-block';
    el.style.background = color === 'green' ? '#22c55e'
                        : color === 'amber' ? '#f59e0b'
                        : '#ef4444';
    el.title = color === 'green' ? 'Opponent is online'
             : color === 'amber' ? 'Opponent may have left'
             : 'Opponent disconnected';
  });
  // Only show on the opponent's box
  if (mpRole) {
    const ownBox = mpRole === 'white' ? 'mpPresenceDotW' : 'mpPresenceDotB';
    const el = document.getElementById(ownBox);
    if (el) el.style.display = 'none'; // never show dot on own box
  }
}

function _mpStartPresence() {
  _mpLastOpponentPing = Date.now(); // assume online at game start
  clearInterval(_mpPingTimer);
  clearInterval(_mpPresenceTimer);
  _mpPingTimer = setInterval(() => {
    if (mpWs && mpWs.readyState === WebSocket.OPEN && mpRoomId) {
      try { mpWs.send(JSON.stringify({ type: 'ping' })); } catch(e) {}
    }
  }, 12000);
  _mpPresenceTimer = setInterval(() => {
    if (!mpRoomId || (typeof gameOver !== 'undefined' && gameOver)) return;
    const ago = Date.now() - _mpLastOpponentPing;
    if (ago < 20000)      mpSetPresenceDot('green');
    else if (ago < 45000) mpSetPresenceDot('amber');
    else                  mpSetPresenceDot('red');
  }, 3000);
}

function _mpStopPresence() {
  clearInterval(_mpPingTimer);
  clearInterval(_mpPresenceTimer);
  _mpPingTimer = null;
  _mpPresenceTimer = null;
  mpSetPresenceDot('off');
}

function mpMaybeLeave() {
  if (mpRoomId && !(typeof gameOver !== 'undefined' && gameOver)) {
    if (!confirm('Leave this game? You will forfeit to your opponent.')) return;
    // Send forfeit so opponent sees the result immediately
    if (mpWs && mpWs.readyState === WebSocket.OPEN) {
      try { mpWs.send(JSON.stringify({ type: 'resign' })); } catch(e) {}
    }
  }
  mpLeave();
}

// keepBoard: leave the room without resetting the position. Used when the user
// withdraws a standing offer mid-exploration — they gave up the challenge, not
// the board they were looking at. Every other caller is ending a game and wants
// the reset, so the default is unchanged.
function mpLeave(keepBoard) {
  _mpStopPresence();
  mpStopWaitForOpponent();
  mpSessionClear();          // deliberate leave: the seat is not coming back
  if (mpWs) { mpWs.close(); mpWs = null; }
  mpRoomId = null; mpRole = null; mpConnected = false;
  mpSeatToken = null;
  mpOriginalRole = null; mpGameCount = 0;
  mpStartFen = null; mpStartSans = []; mpStartBase = null;   // don't leak a from-position start into the next room
  mpChess960 = false;
  clearInterval(mpLobbyRefreshTimer);
  chatShow(false);
  const cm = document.getElementById('chatMessages'); if (cm) cm.innerHTML = '';
  const boardCol = document.getElementById('board-col');
  if (boardCol) boardCol.classList.remove('board-flipped');
  document.getElementById('mpRoomCode').textContent = '';
  const jc = document.getElementById('mpJoinCode'); if (jc) jc.value = '';
  mpShowStatus('');
  mpQsCloseAll();
  mpHideAnonPrompt();
  mpSetMode('idle');
  const ga = document.getElementById('gameActions');
  if (ga) ga.style.display = 'none';
  if (!keepBoard) resetGame();
}

// ── Game flow ────────────────────────────────────────────────────────────────
function mpStartGame(tcKey) {
  mpGameCount++;
  // On odd game counts (2nd, 4th…) swap roles from the original
  const originalRole = mpRole;  // 'white' or 'black' as assigned by server
  // Swap on every even-numbered game (game 2, 4, 6…)
  const swap = (mpGameCount % 2 === 0);
  const effectiveRole = swap
    ? (originalRole === 'white' ? 'black' : 'white')
    : originalRole;
  mpRole = effectiveRole;

  resetGame();
  // Use tc key if provided (for Black who receives it from server)
  const tc = tcKey || mpSelectedTC || 'untimed';
  clockInit(tc);
  // From-position room: both clients set up the agreed position (rematches
  // restart from the same position too, with colors swapped as usual)
  if (mpChess960) setChess960(true);
  if (mpStartFen) applyStartPosition(mpStartFen, mpStartSans, mpStartBase);
  chatShow(true);
  boardFlipped = (mpRole === 'black');
  viewFlip = false;   // a new seat; "turned round" no longer means anything
  const _bcEl = document.getElementById('board-col');
  if (_bcEl) _bcEl.classList.toggle('board-flipped', boardFlipped);
  render();
  if (tc !== 'untimed') clockStart();
  updatePlayerBoxes();
  mpUpdateTurnIndicator();
  // Show draw/resign buttons while game is active
  const ga = document.getElementById('gameActions');
  if (ga) ga.style.display = 'flex';
  closeAllPanels();
  _mpStartPresence();
  // Swap the pro column's idle actions for Resign/Draw NOW. Left to the next
  // move, the column reflows one move into the game — see botStart.
  if (typeof proSync === 'function') proSync();
}

function mpUpdateTurnIndicator() {
  if (!mpRoomId) return;
  const myTurn = (turn === 'w' && mpRole === 'white') || (turn === 'b' && mpRole === 'black');
  mpShowStatus(myTurn ? '▶ Your turn' : "⏳ Opponent's turn…");
  updatePlayerBoxes();
}

function mpSendMove(from, to, promo) {
  if (!mpWs || mpWs.readyState !== WebSocket.OPEN) return;
  // Include post-move clock state so receiver uses our values as ground truth
  mpWs.send(JSON.stringify({ type: 'move', move: { from, to, promo }, timeW: clockTimeW, timeB: clockTimeB }));
}

function mpReceiveMove(move, syncTimeW, syncTimeB) {
  if (promotionPending) { setTimeout(() => mpReceiveMove(move, syncTimeW, syncTimeB), 300); return; }
  // Never trust the wire: verify shape, turn, ownership, and legality before
  // executing. A malformed or malicious message must not corrupt the board.
  if (!move || !Number.isInteger(move.from) || !Number.isInteger(move.to) ||
      move.from < 0 || move.from > 63 || move.to < 0 || move.to > 63) {
    mpShowStatus('⚠ Ignored malformed move from opponent', true); return;
  }
  if (gameOver) return;
  if (mpIsMyTurn()) {
    mpShowStatus('⚠ Desync: opponent moved out of turn', true); return;
  }
  const oppColor = mpRole === 'white' ? 'b' : 'w';
  const p = board[move.from];
  if (!p || p.color !== oppColor) {
    mpShowStatus('⚠ Desync: opponent move references wrong piece', true); return;
  }
  if (!legalMovesFor(move.from, board, epSq, castling).includes(move.to)) {
    mpShowStatus('⚠ Desync: opponent sent an illegal move', true); return;
  }
  const promo = ['Q','R','B','N'].includes(move.promo) ? move.promo : null;
  executeMove(move.from, move.to, promo);
  // Overwrite local clock state with sender's authoritative post-move values.
  // This eliminates accumulated drift from anchor-reset timing differences.
  if (typeof syncTimeW === 'number' && typeof syncTimeB === 'number' && !gameOver) {
    clockTimeW = syncTimeW;
    clockTimeB = syncTimeB;
    if (clockActive) {
      _clockAnchorMs  = Date.now();
      _clockAnchorSec = turn === 'w' ? clockTimeW : clockTimeB;
    }
    clockUpdateDisplay();
  }
  mpUpdateTurnIndicator();
  // Fire queued premove if any
  if(premoveQueue.length) setTimeout(tryFirePremove, 50);
}

// True only when a real game is under way. mpRoomId alone is not enough: a room
// also exists while a challenge is merely posted, and until someone accepts it
// the board belongs entirely to its owner — free to explore with either colour,
// and sending nothing to anybody.
function mpInGame() {
  return typeof mpRoomId !== 'undefined' && !!mpRoomId &&
         typeof mpMode !== 'undefined' && mpMode === 'ingame';
}

function mpIsMyTurn() {
  if (!mpInGame()) return true;
  return (turn === 'w' && mpRole === 'white') || (turn === 'b' && mpRole === 'black');
}

function mpShowStatus(msg, isError) {
  const el = document.getElementById('mpStatus');
  if (el) {
    el.textContent = msg;
    el.style.color = isError ? '#c03030' : 'var(--text-secondary)';
  }
}

// ── Time control — two-row base + increment selectors ───────────────────────
let mpSelectedTC = 'custom';
let mpBaseMin = 0;   // 0 = untimed
let mpIncSec  = 0;

function mpSetBase(min) {
  mpBaseMin = min;
  document.querySelectorAll('[id^="mpbase-"]').forEach(b => b.classList.remove('tc-active'));
  const btn = document.getElementById('mpbase-' + min); if (btn) btn.classList.add('tc-active');
  mpUpdateTCDisplay();
}

function mpSetInc(sec) {
  mpIncSec = sec;
  document.querySelectorAll('[id^="mpinc-"]').forEach(b => b.classList.remove('tc-active'));
  const btn = document.getElementById('mpinc-' + sec); if (btn) btn.classList.add('tc-active');
  mpUpdateTCDisplay();
}

function mpUpdateTCDisplay() {
  const disp = document.getElementById('mpTCDisplay');
  // Build a custom TC object and register it (independent of the DOM)
  TIME_CONTROLS.custom = {
    label: mpBaseMin === 0 ? 'Untimed' : mpBaseMin + '+' + mpIncSec,
    time:  mpBaseMin * 60,
    inc:   mpIncSec
  };
  mpSelectedTC = mpBaseMin === 0 ? 'untimed' : 'custom';
  if (!disp) return;
  disp.textContent = mpBaseMin === 0
    ? 'Untimed'
    : mpBaseMin + ' min + ' + mpIncSec + 's · ' + mpTcCategory(mpBaseMin, mpIncSec).n;
}

/* ══════════════════════════════════════════════════════════════════════════
   TIME-CONTROL GRID — 2D matrix (increment × base time), ported from the
   bot-control-panel design. A single click sets both base + increment.
   ══════════════════════════════════════════════════════════════════════════ */
const MP_TC_TIMES   = [1, 2, 3, 5, 10, 15, 20, 30, 60, 90, 0];
const MP_TC_LABELS  = ['1', '2', '3', '5', '10', '15', '20', '30', '60', '90', '∞'];
const MP_TC_INCS    = [0, 1, 2, 3, 5, 10, 20, 30];
// "Famous" presets get a rounded card + category badge; everything else is a plain cell
const MP_TC_PRESETS = new Set([
  '1-0', '2-1', '3-0', '3-2', '5-0', '5-3',
  '10-0', '10-5', '15-0', '15-10', '20-0', '30-0', '30-20',
  '60-0', '90-0', '90-30', '0-0'
]);

function mpTcCategory(t, i) {
  if (t === 0) return { n: 'Untimed', c: 'rapid' };
  const total = t + i * 0.5;
  if (total < 3)  return { n: 'Bullet',    c: 'bullet'  };
  if (total < 8)  return { n: 'Blitz',     c: 'blitz'   };
  if (total < 25) return { n: 'Rapid',     c: 'rapid'   };
  return             { n: 'Classical', c: 'classic' };
}

function mpBuildTimeGrid() {
  const panel = document.getElementById('mpTgPanel');
  if (!panel) return;

  let thead = '<thead><tr><th style="width:0;padding:0;border:none;"></th>';
  MP_TC_LABELS.forEach(l => { thead += '<th>' + l + '</th>'; });
  thead += '</tr></thead>';

  let tbody = '<tbody>';
  MP_TC_INCS.forEach(inc => {
    tbody += '<tr><td class="mp-tg-inclbl">' + (inc === 0 ? '0s' : inc + 's') + '</td>';
    MP_TC_TIMES.forEach(t => {
      const key        = t + '-' + inc;
      const isPreset   = MP_TC_PRESETS.has(key);
      const isSelected = t === mpBaseMin && inc === mpIncSec;
      const cat        = mpTcCategory(t, inc);
      const cls        = 'mp-tg-cell ' + (isPreset ? 'preset' : 'custom') + (isSelected ? ' selected' : '');
      const lbl        = t === 0 ? '∞' : (t + (inc > 0 ? '+' + inc : ''));
      const inner      = isPreset
        ? '<span class="mp-tg-cname">' + lbl + '</span>' +
          '<span class="mp-tg-cbadge badge-' + cat.c + '">' + cat.n + '</span>'
        : '<span class="mp-tg-cval">' + lbl + '</span>';
      tbody += '<td><div class="' + cls + '" data-t="' + t + '" data-i="' + inc +
               '" onclick="mpSelectTC(' + t + ',' + inc + ',this)">' + inner + '</div></td>';
    });
    tbody += '</tr>';
  });
  tbody += '</tbody>';

  panel.innerHTML =
    '<div class="mp-tg-wrap">' +
      '<div class="mp-tg-yaxis">Increment</div>' +
      '<div class="mp-tg-cols">' +
        '<div class="mp-tg-xaxis">Minutes</div>' +
        '<table class="mp-tg">' + thead + tbody + '</table>' +
      '</div>' +
    '</div>';
}

function mpSelectTC(t, inc, cell) {
  mpBaseMin = t;
  mpIncSec  = inc;
  document.querySelectorAll('#mpPanel .mp-tg-cell').forEach(c => c.classList.remove('selected'));
  if (cell) cell.classList.add('selected');
  mpUpdateTCDisplay();
  // Remember the choice — next session's 2-player games start from it
  try {
    localStorage.setItem('bm_mpTcBase', String(t));
    localStorage.setItem('bm_mpTcInc',  String(inc));
  } catch (e) {}
  // Grid has done its job — close the editor after a beat so the selection
  // highlight registers, leaving the pill row showing the new time.
  setTimeout(() => {
    const ed = document.getElementById('mpQsEd-time');
    if (ed && ed.classList.contains('open')) mpQsToggle('time');
  }, 280);
}

// Legacy alias kept for any old calls
function mpSetTC(key) {
  // Map old preset keys to base+inc
  const map = { untimed:{min:0,inc:0}, bullet:{min:1,inc:0}, blitz3:{min:3,inc:2},
                blitz5:{min:5,inc:0}, rapid10:{min:10,inc:0}, rapid15:{min:15,inc:10},
                tournament:{min:30,inc:0} };
  const m = map[key] || {min:0, inc:0};
  mpSetBase(m.min);
  mpSetInc(m.inc);
}

// ── Rating range ─────────────────────────────────────────────────────────────
// Range buttons exist in two places (Your Info card + game-setup overlay), so
// selection toggles every button carrying data-mprange, keeping both sets live.
let mpRatingRange = 9999;
function mpSetRatingRange(r) {
  mpRatingRange = r;
  document.querySelectorAll('[data-mprange]').forEach(b =>
    b.classList.toggle('tc-active', parseInt(b.dataset.mprange) === r));
  try { localStorage.setItem('bm_mpRange', String(r)); } catch (e) {}
  if (typeof mpQsRefresh === 'function') mpQsRefresh();
}

// ── Rating type (Lichess default — Maia is trained on Lichess games) ─────────
let mpRatingType = 'Lichess';
function mpSetRatingType(t) {
  if (!['Lichess', 'Chess.com', 'FIDE'].includes(t)) t = 'Lichess';
  mpRatingType = t;
  document.querySelectorAll('[data-mprt]').forEach(b =>
    b.classList.toggle('tc-active', b.dataset.mprt === t));
  try { localStorage.setItem('bm_mpRatingType', t); } catch (e) {}
  if (typeof mpQsRefresh === 'function') mpQsRefresh();
}

// ── Host colour: the game creator picks White / Black / Random ───────────────
// The server resolves 'random' and assigns roles authoritatively. Matters most
// for from-position games, where you may want to replay a position as either
// side — but applies to any private game or open challenge you create.
let mpHostColor = 'random';
function mpSetHostColor(c) {
  if (!['white', 'black', 'random'].includes(c)) c = 'random';
  mpHostColor = c;
  document.querySelectorAll('[data-mpcolor]').forEach(b =>
    b.classList.toggle('tc-active', b.dataset.mpcolor === c));
  try { localStorage.setItem('bm_mpHostColor', c); } catch (e) {}
  if (typeof mpQsRefresh === 'function') mpQsRefresh();
}

// ── Variant: standard chess or Chess960 ──────────────────────────────────────
// For games you create. A Chess960 room is dealt its position when it is made,
// and the server hands that position to whoever joins; rematches replay it with
// colours swapped, so each player gets both sides of it.
let mpVariant = 'standard';
function mpSetVariant(v) {
  if (v !== 'chess960') v = 'standard';
  mpVariant = v;
  document.querySelectorAll('[data-mpvariant]').forEach(b =>
    b.classList.toggle('tc-active', b.dataset.mpvariant === v));
  try { localStorage.setItem('bm_mpVariant', v); } catch (e) {}
  if (typeof mpQsRefresh === 'function') mpQsRefresh();
}

// ── Persist "Your Info" (handle / rating / range) across sessions ────────────
function mpSaveInfo() {
  const nameEl   = document.getElementById('mpLobbyName');
  const ratingEl = document.getElementById('mpLobbyRating');
  try {
    if (nameEl)   localStorage.setItem('bm_mpHandle', nameEl.value || '');
    if (ratingEl) localStorage.setItem('bm_mpRating', ratingEl.value || '');
  } catch (e) {}
  if (typeof mpQsRefresh === 'function') mpQsRefresh();  // live pill update while typing
}
function mpLoadInfo() {
  const nameEl   = document.getElementById('mpLobbyName');
  const ratingEl = document.getElementById('mpLobbyRating');
  try {
    const h = localStorage.getItem('bm_mpHandle'); if (nameEl   && h != null) nameEl.value   = h;
    const r = localStorage.getItem('bm_mpRating'); if (ratingEl && r != null) ratingEl.value = r;
    const rng = parseInt(localStorage.getItem('bm_mpRange'));
    if (!isNaN(rng)) mpSetRatingRange(rng);
    const rt = localStorage.getItem('bm_mpRatingType');
    if (rt) mpSetRatingType(rt);
    const hc = localStorage.getItem('bm_mpHostColor');
    if (hc) mpSetHostColor(hc);
    const vr = localStorage.getItem('bm_mpVariant');
    if (vr) mpSetVariant(vr);
    // Last-used time control ("Untimed" the very first time)
    const tb = parseInt(localStorage.getItem('bm_mpTcBase'));
    const ti = parseInt(localStorage.getItem('bm_mpTcInc'));
    if (!isNaN(tb) && !isNaN(ti)) { mpBaseMin = tb; mpIncSec = ti; }
  } catch (e) {}
  if (typeof mpQsRefresh === 'function') mpQsRefresh();
}

// ── Hide/Show toggle ─────────────────────────────────────────────────────────
// Saves IND on+pre states, sets all to false (hiding), restores on release.
// Hold = peek opposite state. Double-click = lock toggle.
let hideShowLocked = false;   // true = locked into hidden state
let hideShowPeeking = false;  // true = currently peeking (button held)
let hideShowPressTime = 0;
let hideShowLastClick = 0;
let hideShowSavedStates = {}; // saved IND on+pre when hiding

function hideShowSave(){
  hideShowSavedStates = {};
  Object.keys(IND).forEach(k=>{
    hideShowSavedStates[k] = {on:IND[k].on, pre:IND[k].pre};
  });
}
function hideShowApplyOff(){
  Object.keys(IND).forEach(k=>{
    IND[k].on = false;
    IND[k].pre = false;
    IND[k].pressing = false;
  });
  ibRefreshAll();
  indApply();
}
function hideShowRestore(){
  Object.keys(hideShowSavedStates).forEach(k=>{
    if(IND[k]){
      IND[k].on  = hideShowSavedStates[k].on;
      IND[k].pre = hideShowSavedStates[k].pre;
    }
  });
  ibRefreshAll();
  indApply();
}
function hideShowDown(e){
  if(e) e.preventDefault();
  hideShowPressTime = Date.now();
  hideShowPeeking = true;
  if(!hideShowLocked){
    // Currently showing — peek by hiding
    hideShowSave();
    hideShowApplyOff();
  } else {
    // Currently hidden — peek by restoring
    hideShowRestore();
  }
  updateHideShowBtn();
}
function hideShowUp(){
  if(!hideShowPeeking) return;
  const dt = Date.now() - hideShowPressTime;
  hideShowPeeking = false;
  if(dt < 250){
    // Short press — check for double-click to lock toggle
    const now = Date.now();
    if(now - hideShowLastClick < 400){
      // Double-click: lock the current peek state
      hideShowLocked = !hideShowLocked;
      hideShowLastClick = 0;
      // State is already applied from mousedown peek, just keep it
      updateHideShowBtn();
      return;
    } else {
      hideShowLastClick = now;
    }
  }
  // Single press released — revert peek back to locked state
  if(!hideShowLocked){
    // Was showing (peek hid) — restore
    hideShowRestore();
  } else {
    // Was hidden (peek showed) — hide again
    hideShowSave();
    hideShowApplyOff();
  }
  updateHideShowBtn();
}
// ── Peek button — hold to show all exploration indicators ────────────────────
let peekSavedStates = {};
let peekActive = false;

function peekDown(e){
  if(e) e.preventDefault();
  if(peekActive) return;
  peekActive = true;
  // Save current IND states
  peekSavedStates = {};
  Object.keys(IND).forEach(k=>{
    peekSavedStates[k] = {on:IND[k].on, pre:IND[k].pre};
  });
  // Only activate indicators that the user has already enabled (on:true or pre:true)
  // Peek shows those indicators fully ON — not ones the user hasn't selected at all
  Object.keys(IND).forEach(k=>{
    if(IND[k].on || IND[k].pre){
      IND[k].on = true; // fully activate so they show on live board too
    }
    // forksw stays hold-only regardless
  });
  const btn=document.getElementById('btnPeek');
  if(btn){btn.style.borderColor='var(--accent)';btn.style.color='var(--accent)';}
  // The same gesture has a second button on the phone's game bar.
  const pb=document.getElementById('pbPeek');
  if(pb) pb.classList.add('peeking');
  ibRefreshAll(); indApply();
}

function peekUp(){
  if(!peekActive) return;
  peekActive = false;
  // Restore saved states
  Object.keys(peekSavedStates).forEach(k=>{
    if(IND[k]){IND[k].on=peekSavedStates[k].on;IND[k].pre=peekSavedStates[k].pre;}
  });
  const btn=document.getElementById('btnPeek');
  if(btn){btn.style.borderColor='';btn.style.color='';}
  const pb=document.getElementById('pbPeek');
  if(pb) pb.classList.remove('peeking');
  ibRefreshAll(); indApply();
}

// ── Quick start vs bot ───────────────────────────────────────────
// Starting a game used to mean opening the builder, reading five engine tabs
// and finding the Start button inside. Most visitors want one opponent, once,
// and a level they can nudge. This is that: the button starts, the select
// chooses, and Custom hands off to the builder for everyone who wants more.
//
// The select does not hold the state — botTab and the builder's own #sfLevel
// slider do. This reads them, so a bot made in the builder shows up here
// correctly instead of the two disagreeing.
// ── The Stockfish level range ─────────────────────────────────────────────
// The slider stops at 1 because everything below it was measured to be the same
// bot: against a fixed reference, levels -3 through 2 all landed within noise of
// each other, and level 1 scored WORSE than level -3. Skill Level simply has no
// resolution down there, and depth is no better — Stockfish runs quiescence even
// at 1 ply, so it never hands over material however far you turn it down.
//
// Weakening now happens in Flounder instead (see flounderChooseMove), which
// samples how much a turn should cost rather than degrading the search.
const SF_LEVEL_MIN = 1;
const SF_LEVEL_MAX = 20;

// ── The Flounder rating dial ───────────────────────────────────────
// The engine tab no longer carries a Skill Level, because Skill Level was never
// a rating: levels -3 through 2 all measured as the same bot. It carries an ELO
// instead, and flounderChooseMove turns that into how much a turn should cost.
//
// The range is the MEASURED range and nothing more. Nine rungs were calibrated
// by playing Flounder against Maia at the same rating and searching s for a 50%
// score — 756 games, mean absolute error 39 Elo — spanning 732 to 2387, plus a
// tenth rung at 600 measured afterwards (40 games, implied 626).
//
// 600 matters more than the other end: it is the whole promise of this engine,
// a bot a beginner can beat with nothing to download. It was briefly withheld
// from the dial out of caution, on the grounds that the lowest MEASURED rung
// was 732 — but the ladder's own extrapolation to 600 turned out to be right
// when checked, so the caution was costing the product its floor for nothing.
const FLOUNDER_ELO_MIN     = 600;
const FLOUNDER_ELO_MAX     = 2400;
const FLOUNDER_ELO_STEP    = 25;
const FLOUNDER_ELO_DEFAULT = 1200;

// Every read of the rating dial goes through here. Same reason the old level
// reader existed: parseInt('0') is 0, which is FALSY, so the `|| n` idiom
// silently turned the weakest setting on a dial into a middling one.
function flounderSliderElo(fallback){
  const el = document.getElementById('flounderElo');
  const v  = el ? parseInt(el.value, 10) : NaN;
  if(!Number.isFinite(v)) return (fallback === undefined) ? FLOUNDER_ELO_DEFAULT : fallback;
  return Math.max(FLOUNDER_ELO_MIN, Math.min(FLOUNDER_ELO_MAX, v));
}

// Configs saved before the dial existed carry a 1-20 Skill Level. The old map
// was elo = 650 + (lvl-1)/19*1950; this is its inverse, clamped into the
// measured range, so an old "Stockfish 20" opens as Flounder 2400.
function flounderEloFromLegacyLevel(lvl){
  const n = Number.isFinite(+lvl) ? +lvl : 8;
  const elo = 650 + (Math.max(1, Math.min(20, n)) - 1) / 19 * 1950;
  return Math.max(FLOUNDER_ELO_MIN,
         Math.min(FLOUNDER_ELO_MAX, Math.round(elo / FLOUNDER_ELO_STEP) * FLOUNDER_ELO_STEP));
}

// LEGACY SHIM. Nothing in the bot move path should need a Stockfish skill level
// any more — Flounder replaced every bot use of one. This survives for the few
// plain-search fallbacks that still take a level argument, derived from the
// rating dial so the two can never disagree. Delete it when they are gone.
function sfSliderLevel(fallback){
  const el = document.getElementById('flounderElo');
  if(!el) return (fallback === undefined) ? 8 : fallback;
  const elo = flounderSliderElo();
  return Math.max(SF_LEVEL_MIN, Math.min(SF_LEVEL_MAX,
    Math.round(1 + (elo - 650) * 19 / 1950)));
}

const QUICK_FLOUNDER_MIN = FLOUNDER_ELO_MIN, QUICK_FLOUNDER_MAX = FLOUNDER_ELO_MAX;

// A first visit should start at the gentlest opponent, which is now the bottom
// of the measured ladder rather than "level 1".
const QUICK_FLOUNDER_DEFAULT = 600;

// Coarser than the dial on purpose: a picker is for choosing an opponent, not
// for tuning one. The same five steps as the Maia list below, so the two
// engines read straight across the dropdown and neither offers a strength the
// other does not: this block is on the training board, and someone who wants a
// 2400 opponent is already in the builder. Any other rating (one set in the
// builder) still runs — quickBotSync just shows it under the bot's name.
const QUICK_FLOUNDER_ELOS = [600, 800, 1000, 1200, 1400];

// Maia3 is one 23MB network that answers "what would a human of rating R play
// here", so a rating is the whole choice — there is no separate strength dial
// to get wrong. Only the bottom of its range is offered here: this block is on
// the training board, and someone who wants a 2400 opponent is already in the
// builder. The full 600-2600 ladder still lives there.
const QUICK_MAIA_RATINGS = [600, 800, 1000, 1200, 1400];

// Temperature 1.0 is Maia's own sampling — the distribution the network
// actually returns, undistorted. Anything else is a personality choice, and a
// quick-start opponent should not be carrying one silently.
const QUICK_MAIA_TEMP = 1.0;

// Base minutes + increment seconds, in the format botSetBaseMin/botSetIncSec
// already speak. These are the same controls the builder's time-control rows
// drive, so choosing 5+0 here lights 5+0 there and vice versa.
const QUICK_TIMES = [
  [0,  0,  'Untimed'],
  [3,  2,  'Blitz 3 + 2'],
  [5,  0,  'Blitz 5 min'],
  [10, 0,  'Rapid 10 min'],
  [15, 10, 'Rapid 15 + 10'],
  [30, 0,  'Classical 30 min'],
];

// Fills BOTH level lists: the sidebar's quick-start block and the first-visit
// welcome panel's mirror of it. One list, so the two can never offer different
// opponents.
function quickBotFillLevels(){
  ['quickBotLevels','bmwBotLevels'].forEach(function(id){
    const g = document.getElementById(id);
    if(!g || g.children.length) return;
    for(const r of QUICK_FLOUNDER_ELOS){
      const o = document.createElement('option');
      o.value = String(r);
      o.textContent = 'Flounder ' + r;
      g.appendChild(o);
    }
  });
}

// Maia's entry depends on whether the 23MB model is on this device, so unlike
// the Flounder list it is rebuilt on every sync rather than filled once. The
// download states are options too: a dropdown that simply omits Maia until
// some other screen has been visited never tells anyone Maia exists.
function _quickBotFillMaia(){
  const net   = (typeof botNetStatus === 'function') ? botNetStatus() : { status: 'idle' };
  const name  = (typeof botNetName === 'function') ? botNetName() : 'Maia';
  const ready = net.status === 'ready';
  const busy  = net.status === 'downloading';
  ['quickBotMaia','bmwBotMaia'].forEach(function(id){
    const g = document.getElementById(id);
    if(!g) return;
    // Rebuilding drops the selection, so put it back afterwards if it was ours.
    const sel  = g.closest('select');
    const held = sel ? sel.value : '';
    g.textContent = '';
    const add = function(value, text){
      const o = document.createElement('option');
      o.value = value; o.textContent = text;
      g.appendChild(o);
    };
    if(ready){
      for(const r of QUICK_MAIA_RATINGS) add('maia:' + r, name + ' ' + r);
    } else if(busy){
      add('maia-busy', name + ' — downloading… ' + (net.progress || 0) + '%');
    } else {
      add('maia-get', name + (name === 'Stoat' ? ' — download 11 MB, once' : ' — download 23 MB, once'));
    }
    if(sel && held && sel.value !== held){
      const still = sel.querySelector('option[value="' + held + '"]');
      if(still) sel.value = held;
    }
  });
}

// Both time selects, from one list, for the same reason the level lists share
// quickBotFillLevels: two pickers that can offer different clocks are two
// pickers that will eventually disagree about what is about to start.
function quickBotFillTimes(){
  ['quickBotTime','bmwBotTime'].forEach(function(id){
    const sel = document.getElementById(id);
    if(!sel || sel.children.length) return;
    for(const [min, inc, label] of QUICK_TIMES){
      const o = document.createElement('option');
      o.value = min + '+' + inc;
      o.textContent = label;
      sel.appendChild(o);
    }
  });
}

// Rest the time selects on whatever the bot config's clock currently is. A
// clock built in the builder (7+5, say) has no entry here, so it gets its own
// option rather than letting the select rest on a control it is not running.
function _quickBotPaintTime(){
  // _botBaseMin/_botIncSec are `let`s declared in 60-bot-ui.js, and every part
  // is concatenated into ONE script scope — so during 30-board-ui's start-up
  // block they are still in their temporal dead zone. `typeof` does not save
  // you there: on a let-before-initialisation it throws rather than returning
  // 'undefined', and an uncaught throw at top level abandons every part after
  // it, which is how a clock picker takes the whole app down. Untimed is the
  // right answer at that moment anyway; the real value is painted on the next
  // sync, once the bot UI has run.
  let min = 0, inc = 0;
  try { min = _botBaseMin || 0; inc = _botIncSec || 0; } catch(e) { min = 0; inc = 0; }
  const val = min + '+' + inc;
  const known = QUICK_TIMES.some(function(t){ return t[0] === min && t[1] === inc; });
  const CUR = '__curtime';
  ['quickBotTime','bmwBotTime'].forEach(function(id){
    const sel = document.getElementById(id);
    if(!sel) return;
    const old = sel.querySelector('option[value="' + CUR + '"]');
    if(known){
      if(old) old.remove();
      sel.value = val;
    } else {
      let cur = old;
      if(!cur){
        cur = document.createElement('option');
        cur.value = CUR;
        sel.insertBefore(cur, sel.firstChild);
      }
      cur.textContent = min === 0 ? 'Untimed'
                      : min + ' min' + (inc ? ' + ' + inc + 's' : '');
      sel.value = CUR;
    }
  });
}

// Set the clock through the builder's own controls, so the two stay one value.
function quickBotSetTime(v){
  if(v === '__curtime'){ quickBotSync(); return; }
  const m = /^(\d+)\+(\d+)$/.exec(String(v || ''));
  if(!m){ quickBotSync(); return; }
  if(typeof botSetBaseMin === 'function') botSetBaseMin(parseInt(m[1], 10));
  if(typeof botSetIncSec  === 'function') botSetIncSec(parseInt(m[2], 10));
  quickBotSync();
}

// Paint the block from whatever the bot config currently is.
function quickBotSync(){
  quickBotFillLevels();
  quickBotFillTimes();
  _quickBotFillMaia();
  _quickBotPaintTime();
  // The welcome panel shows the same two selects as the sidebar block, so both
  // are painted from the same config here — the panel can never announce an
  // opponent the block would then contradict.
  document.querySelectorAll('#quickBotSel, #bmwBotSel').forEach(_quickBotPaintSel);
  _quickBotPaintPersona();
  if(typeof botColorPref === 'undefined') return;
  document.querySelectorAll('#quickBotColor, #bmwBotColor').forEach(function(c){
    if(c.value !== botColorPref) c.value = botColorPref;
  });
}

// Rest one opponent-select on whatever the bot config currently is.
function _quickBotPaintSel(sel){
  if(!sel) return;
  const elo = flounderSliderElo(QUICK_FLOUNDER_DEFAULT);
  // A bot somebody actually NAMED is called that, whatever engine is under it.
  // Only an unnamed plain-Flounder bot rests on its rating, which is the more
  // useful label when there is no name to use. Without the name check, a shared
  // bot called "Test Bot" running Flounder 1500 was announced as "Flounder 1500"
  // by the very control you press to play it, while the notice beside it and
  // the player box both said "Test Bot".
  const _nameEl = document.getElementById('botNameInput');
  const _named  = !!(_nameEl && _nameEl.value.trim());
  const plainSf = !_named && (typeof botTab === 'undefined' || botTab === 'sf' || botTab === 'lcsf') &&
                  QUICK_FLOUNDER_ELOS.includes(elo);
  // The same test one tab over. Gated on the model actually being here: with
  // Maia absent the tab falls back to Flounder, so resting the picker on
  // "Maia 1000" would name an opponent that is not the one playing.
  const plainMaia = !_named && typeof botTab !== 'undefined' && (botTab === 'maia3' || botTab === 'maia') &&
                    typeof maia3SelectedRating !== 'undefined' &&
                    QUICK_MAIA_RATINGS.includes(maia3SelectedRating) &&
                    typeof botNetStatus === 'function' && botNetStatus().status === 'ready';
  const CUR = '__current';
  if(plainSf || plainMaia){
    const old = sel.querySelector('option[value="'+CUR+'"]');
    if(old) old.remove();
    sel.value = plainMaia ? ('maia:' + maia3SelectedRating) : String(elo);
  } else {
    // A bot built in the panel has no level to sit on. Give it its own option
    // carrying its name — otherwise the select would rest on "Open
    // Bot-Builder…", which names an action rather than the opponent, and
    // would misreport what pressing Start is about to play.
    let n = '';
    try{ n = (typeof botGenerateName === 'function') ? botGenerateName() : ''; }catch(e){}
    let cur = sel.querySelector('option[value="'+CUR+'"]');
    if(!cur){
      cur = document.createElement('option');
      cur.value = CUR;
      sel.insertBefore(cur, sel.firstChild);
    }
    cur.textContent = n || 'Custom bot';
    sel.value = CUR;
  }
}

// The quick block is the builder's engine card and rating dial, on the board.
// It changes WHICH engine plays and HOW STRONG — nothing else. A bot someone
// spent time giving a personality keeps it when they turn the rating up here,
// exactly as it would if they moved the dial in the builder; the readout under
// the picker says so. (An earlier version reset the whole bot to a plain
// engine on every pick, which made the most prominent control on the page a
// personality eraser.)
//
// The one thing set here is draw behaviour on a first visit: the opponent takes
// a draw unless it is more than 200cp ahead (the default every bot now has),
// judged on the true eval rather than a rating-blurred one. Once a builder
// config has been applied, the builder's own draw settings are the bot's and
// are left alone.
const DRAW_ACCEPT_DEFAULT_CP = 200;
function _quickBotFirstVisitDefaults(){
  if(window._lastAppliedBotConfig) return;
  botAcceptDraws          = true;
  botDrawAcceptMargin     = DRAW_ACCEPT_DEFAULT_CP;
  botDrawUseObjectiveEval = true;
}

// Does the current config carry a personality at all? Anything the attractor
// machinery would act on: attractor or piece preferences, custom controls that
// are not at 0, the bad-day or hustler modes. The CP budget alone is not one —
// with nothing to spend it on it is inert. botGenerateName reads this for the
// "Custom" in a bot's name; the builder's Personality pill is the same test.
function _quickBotPersonaInfo(){
  const av = window._bcpAttractorValues || {}, pv = window._bcpPieceValues || {};
  const cc = Array.isArray(window._bcpCustomControls) ? window._bcpCustomControls : [];
  const nz = o => Object.keys(o).some(k => +o[k]);
  let badDay = false, hustler = false;
  try{ badDay = !!botBadDayMode; }catch(e){}
  hustler = !!window._bcpHustlerTempMode;
  const has = nz(av) || nz(pv) || cc.some(c => +c.value) || badDay || hustler;
  const budget = (window._bcpCpBudget != null) ? Math.max(0, +window._bcpCpBudget || 0) : 0;
  const nameEl = document.getElementById('botNameInput');
  const name = nameEl ? nameEl.value.trim() : '';
  let book = false;
  try{ book = !!botEngineBook; }catch(e){}
  return { has: has, budget: has ? budget : 0, name: name, book: book };
}

// The readout under the opponent picker. Two jobs: tell someone who built a
// bot that its personality is still riding along at the new rating, and tell
// a first-time visitor that "0 cp" is a dial they have not touched yet.
function _quickBotPaintPersona(){
  const p = _quickBotPersonaInfo();
  const text = p.has
    ? (p.name ? p.name + ' · ' : 'Personality · ') + p.budget + ' cp budget' + (p.book ? ' · book' : '')
    : 'No personality · 0 cp' + (p.book ? ' · book' : '') + ' — build one…';
  document.querySelectorAll('#quickBotPersona, #bmwBotPersona').forEach(function(el){
    el.textContent = text;
    el.classList.toggle('has', p.has);
    el.title = p.has
      ? 'This bot keeps its personality at whatever rating you pick here. Click to open the Bot-Builder.'
      : 'A plain engine at this rating. Click to give it a personality in the Bot-Builder.';
  });
}

// Tell the builder what the quick block just chose. The builder is an iframe
// with its own state; before this it opened on whatever it last showed (Maia
// 1500 on a fresh visit) while the board was about to start Flounder 600 — two
// controls naming two opponents. The iframe may not have finished loading when
// the start-up pick runs, so the flag lets openBotModal repeat the push once.
function _quickBotPushToPanel(engine, elo){
  window._quickBotPanelPick = { engine: engine, elo: elo };
  try{
    const f = document.getElementById('botModalFrame');
    if(f && f.contentWindow){
      f.contentWindow.postMessage({ type: 'quickPick', engine: engine, elo: elo }, location.origin);
    }
  }catch(e){}
}

// `fromSave`: re-applying the last bot played (bmLastBotRestore), at a moment
// when the Maia worker has not reported yet — so "not ready" means "not known
// yet", and the guard below would turn a returning Maia player's opponent
// into a download prompt. botStart's engine check still warns if the model
// really is gone.
function _quickBotDownloadNet(){
  if(typeof botMaiaNet !== 'undefined' && botMaiaNet === 'stoat') stoatDownloadModel();
  else if(typeof maiaDownloadModel === 'function') maiaDownloadModel();
}

function quickBotPick(v, fromSave){
  // Re-selecting the bot already loaded is a no-op, not a reason to rebuild it.
  if(v === '__current'){ quickBotSync(); return; }
  // Already downloading: the option is a progress readout, not a choice.
  if(v === 'maia-busy'){ quickBotSync(); return; }
  if(v === 'maia-get'){
    quickBotSync();
    _quickBotDownloadNet();
    return;
  }
  if(v === 'builder'){
    // The select is a view, not the value: put it back and let the builder be
    // the thing that decides. Reopening it on every change would be a trap.
    quickBotSync();
    if(typeof openBotModal === 'function') openBotModal();
    return;
  }
  const maiaPick = /^maia:(\d+)$/.exec(String(v || ''));
  if(maiaPick){
    // The list is only built when the model is ready, but a stale select — one
    // painted before a cache eviction — must not quietly start Stockfish under
    // a Maia label.
    if(!fromSave && (typeof botNetStatus !== 'function' || botNetStatus().status !== 'ready')){
      quickBotSync();
      _quickBotDownloadNet();
      return;
    }
    const mr = parseInt(maiaPick[1], 10);
    window._quickBotLastPick = 'maia:' + mr;
    // With the builder's book in front, the same engine runs under the
    // book-fronted tab; the book's own rating follows when it is pinned.
    if(typeof botSetTab === 'function') botSetTab(botEngineBook ? 'maia' : 'maia3');
    if(typeof maia3SetRating === 'function') maia3SetRating(mr);
    if(typeof botDefaultCut === 'function') botDefaultCut();
    _quickBotSyncBookRating(mr);
    _quickBotFirstVisitDefaults();
    _quickBotPushToPanel('maia3', mr);
    quickBotSync();
    return;
  }
  const elo = Math.max(QUICK_FLOUNDER_MIN,
              Math.min(QUICK_FLOUNDER_MAX, parseInt(v, 10) || QUICK_FLOUNDER_DEFAULT));
  window._quickBotLastPick = String(elo);
  if(typeof botSetTab === 'function') botSetTab(botEngineBook ? 'lcsf' : 'sf');
  const eloEl = document.getElementById('flounderElo');
  if(eloEl){
    eloEl.value = elo;
    const out = document.getElementById('flounderEloVal');
    if(out) out.textContent = elo;
  }
  _quickBotSyncBookRating(elo);
  _quickBotFirstVisitDefaults();
  _quickBotPushToPanel('stockfish', elo);
  quickBotSync();
}

// The builder's book rating is pinned to the engine's unless its config says
// otherwise, so a rating picked here moves the book's band with it — the same
// thing the pin does inside the builder.
function _quickBotSyncBookRating(elo){
  if(!botEngineBook) return;
  const cfg = window._lastAppliedBotConfig;
  if(cfg && cfg.lcMaiaEloLinked === false) return;
  const band = (typeof _snapToLcBand === 'function') ? _snapToLcBand(elo) : String(elo);
  if(typeof lcsfSetRating === 'function') lcsfSetRating(band);
  if(typeof lcSetRating   === 'function') lcSetRating(band);
}

function quickBotStart(){
  if(typeof botStart === 'function') botStart();
}

// ── Ghost replies toggle — button and selector are one value ─────────────
// The selector alone gave no hint that ghosts were a board overlay like any
// other, and "Off" buried in a dropdown is not a state anyone reads at a
// glance. The button now carries the state; the selector carries the depth.
// Turning the button off parks the depth so switching back restores the choice
// rather than snapping to a default.
let _ghostLastDepth = '8';

function ghostIsOn(){
  const sel = document.getElementById('soloGhostDepth');
  return !!sel && sel.value !== '0';
}

// Paint the button from the selector, never the other way round: the selector
// is the value ghostMode() already reads, so it stays the single source.
function ghostSyncUI(){
  const sel = document.getElementById('soloGhostDepth');
  const el  = document.getElementById('ib-ghost');
  if(!sel) return;
  const on = sel.value !== '0';
  if(el) el.classList.toggle('on', on);
  sel.disabled = !on;
  const btn = el && el.querySelector('.ib-main');
  if(btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  // The phone's views of the same value: the panel row and the chip.
  if(typeof visPaintGhost === 'function') visPaintGhost();
}

// Everything a user-made change to ghosts needs, in one place: repaint every
// view of it, remember it, tell the engine, and — on a phone — make sure
// anything drawing has its chip beside the board.
function _ghostAfterChange(){
  const sel = document.getElementById('soloGhostDepth');
  if(sel && sel.value !== '0') _ghostLastDepth = sel.value;
  if(ghostIsOn() && !ghostPinned && typeof visIsPhone === 'function' && visIsPhone()){
    ghostPinned = true;
    if(typeof pinRender === 'function') pinRender();
    if(typeof resizeBoard === 'function') resizeBoard();
  }
  ghostSyncUI();
  ghostSavePref();
  if(typeof pinSave === 'function' && typeof visIsPhone === 'function' && visIsPhone()) pinSave();
  if(typeof ghostModeChanged === 'function') ghostModeChanged();
}

function ghostToggle(){
  const sel = document.getElementById('soloGhostDepth');
  if(!sel) return;
  if(sel.value !== '0'){
    _ghostLastDepth = sel.value;
    sel.value = '0';
  } else {
    sel.value = (_ghostLastDepth === '0') ? '8' : _ghostLastDepth;
  }
  _ghostAfterChange();
}

// The sidebar select (desktop), which carries "Off" as one of its choices.
function ghostDepthChanged(){ _ghostAfterChange(); }

// The phone panel's picker, which carries depths only: while ghosts are off it
// chooses the depth they will come back on at, rather than switching them on.
function ghostPickDepth(v){
  const sel = document.getElementById('soloGhostDepth');
  if(!sel || !v || v === '0') return;
  _ghostLastDepth = v;
  if(sel.value !== '0') sel.value = v;
  _ghostAfterChange();
}

// Remembered across visits, like the overlays. Written only from the user's
// own changes — never from the Expert board's clean slate or the tour's demo,
// which set the selector for a while and put it back.
function ghostSavePref(){
  const sel = document.getElementById('soloGhostDepth');
  if(!sel) return;
  try{
    localStorage.setItem('bm_ghost', sel.value);
    localStorage.setItem('bm_ghostLast', _ghostLastDepth);
  }catch(e){}
}

function ghostLoadPref(){
  const sel = document.getElementById('soloGhostDepth');
  if(!sel) return;
  let v = null, last = null;
  try{ v = localStorage.getItem('bm_ghost'); last = localStorage.getItem('bm_ghostLast'); }catch(e){}
  const valid = function(x){ return x != null && Array.from(sel.options).some(function(o){ return o.value === x; }); };
  if(valid(last) && last !== '0') _ghostLastDepth = last;
  if(valid(v)) sel.value = v;
}

// ── Show All button — hold to see board with every indicator active ──────────
let showAllActive = false;
let showAllSavedStates = {};
let showAllSavedChecks = {};
const SHOW_ALL_CHECKS = ['cbBattery','cbQPins','cbEnPassant','cbInfluenceToggle'];

function showAllDown(e){
  if(e) e.preventDefault();
  if(showAllActive) return;
  showAllActive = true;
  // Save current IND states
  showAllSavedStates = {};
  Object.keys(IND).forEach(k=>{
    showAllSavedStates[k] = {on:IND[k].on, pre:IND[k].pre, pressing:IND[k].pressing};
  });
  // Set ALL indicators fully on. `pressing` must stay FALSE: indActive()
  // treats it as an inversion, not a force-on ("A held button INVERTS that, it
  // does not force it on"), so setting it here turned every overlay on and then
  // immediately back off — every button lit cyan and the board drew nothing.
  // on:true alone is what makes an indicator render.
  Object.keys(IND).forEach(k=>{
    IND[k].on = true;
    IND[k].pre = true;
    IND[k].pressing = false;
  });
  // Also turn on all checkboxes (battery, queen pins, etc.) — remembering how
  // they were, because this is a hold that springs back, and it used to leave
  // them all ticked afterwards (Influence, off for a first visit, stuck on).
  showAllSavedChecks = {};
  SHOW_ALL_CHECKS.forEach(id=>{
    const el=document.getElementById(id);
    if(el){ showAllSavedChecks[id]=el.checked; el.checked=true; }
  });
  const btn=document.getElementById('btnShowAll');
  if(btn){btn.style.borderColor='var(--accent)';btn.style.color='var(--accent)';}
  ibRefreshAll(); indApply();
}

function showAllUp(){
  if(!showAllActive) return;
  showAllActive = false;
  // Restore saved states
  Object.keys(showAllSavedStates).forEach(k=>{
    if(IND[k]){
      IND[k].on = showAllSavedStates[k].on;
      IND[k].pre = showAllSavedStates[k].pre;
      IND[k].pressing = showAllSavedStates[k].pressing;
    }
  });
  Object.keys(showAllSavedChecks).forEach(id=>{
    const el=document.getElementById(id);
    if(el) el.checked=showAllSavedChecks[id];
  });
  showAllSavedChecks = {};
  const btn=document.getElementById('btnShowAll');
  if(btn){btn.style.borderColor='';btn.style.color='';}
  ibRefreshAll(); indApply();
}

function toggleClockPanel(){
  const p=document.getElementById('clockPanel');
  if(p) p.style.display=(p.style.display==='none'?'block':'none');
  // Highlight active time control
  Object.keys(TIME_CONTROLS).forEach(k=>{
    const btn=document.getElementById('tc-'+k);
    if(btn) btn.classList.toggle('active',k===clockControl);
  });
}

function updateHideShowBtn(){
  const btn = document.getElementById('btnHideShow');
  if(!btn) return;
  const currentlyHidden = hideShowLocked !== hideShowPeeking;
  btn.textContent = currentlyHidden ? '👁 Show' : '👁 Hide';
  btn.title = 'Hold to peek · Double-click to lock Hide/Show';
  btn.style.borderColor = hideShowLocked ? 'rgba(74,159,212,0.5)' : '';
  btn.style.color       = hideShowLocked ? 'var(--accent)' : '';
}

// ── Clear all selections (all IND on+pre → false) ────────────────────────────
function clearAllSelections(){
  // Also reset hide/show state so newly cleared state is the baseline
  hideShowLocked = false;
  hideShowPeeking = false;
  hideShowSavedStates = {};
  Object.keys(IND).forEach(k=>{
    IND[k].on=false;
    IND[k].pre=false;
    IND[k].pressing=false;
  });
  updateHideShowBtn();
  ibRefreshAll();
  indApply();
}

// ── Multiplayer actions ────────────────────────────────────────────────
function resign() {
  if (typeof lichessHosting === 'function' && lichessHosting()) { lichessExplainLock(); return; }
  if (typeof gameOver !== 'undefined' && gameOver) return;
  // Works vs a bot as well as online — confirmResign() only notifies the server
  // when actually in a room, so this is safe for solo bot games too.
  if (mpRoomId || sameScreenGame || (typeof botActive !== 'undefined' && botActive)) showResignConfirm();
}

// Every draw button (sidebar, phone bar, Expert board) asks first, the way
// Resign does: a bot that likes the offer ends the game on the spot.
function offerDraw() {
  if (typeof lichessHosting === 'function' && lichessHosting()) { lichessExplainLock(); return; }
  if (typeof gameOver !== 'undefined' && gameOver) return;
  const vsBot = typeof botActive !== 'undefined' && botActive;
  const vsMp  = mpRoomId && mpWs && mpWs.readyState === WebSocket.OPEN;
  if (!vsBot && !vsMp && !sameScreenGame) return;
  showDrawConfirm();
}

// The offer itself, once confirmed.
function _offerDrawNow() {
  if (typeof gameOver !== 'undefined' && gameOver) return;
  // Vs a bot: the bot decides based on its draw-behaviour settings
  if (typeof botActive !== 'undefined' && botActive) {
    if (typeof botConsiderDrawOffer === 'function') botConsiderDrawOffer();
    return;
  }
  // Across one screen: the other player answers, by button or by voice.
  if (sameScreenGame) {
    const who = turn === 'w' ? 'White' : 'Black';
    speechOffer(who + ' offers a draw');
    _botDrawToast(who + ' offers a draw.', [
      { label: 'Accept ½-½', fn: _sameScreenEndDrawn },
      { label: 'Decline', fn: () => {} },
    ]);
    return;
  }
  if (!mpRoomId || !mpWs || mpWs.readyState !== WebSocket.OPEN) return;
  mpWs.send(JSON.stringify({ type: 'draw_offer' }));
  mpShowStatus('Draw offered — waiting for response…');
  // Disable every draw button for 10 s to prevent spamming — the phone bar's
  // and the Expert board's as well as the sidebar's.
  const btns = [document.querySelector('#gameActions .draw-btn'),
                document.getElementById('pbDraw'), document.getElementById('proDrawBtn')];
  btns.forEach(b => { if (b) { b.disabled = true; b.classList.add('disabled'); } });
  setTimeout(() => btns.forEach(b => { if (b) { b.disabled = false; b.classList.remove('disabled'); } }), 10000);
}

function mpAcceptDraw() {
  if (mpWs && mpWs.readyState === WebSocket.OPEN)
    mpWs.send(JSON.stringify({ type: 'draw_accept' }));
  gameOver = true;
  gameOverMsg = 'Draw by agreement ½-½';
  updatePlayerBoxes(); render(); showRematchBtn(true);
}

function mpDeclineDraw() {
  if (mpWs && mpWs.readyState === WebSocket.OPEN)
    mpWs.send(JSON.stringify({ type: 'draw_decline' }));
  mpShowStatus('Draw offer declined.');
}

// ── Feedback ──────────────────────────────────────────────────────────
// What a bug report needs and a tester cannot easily give: which deploy, which
// board, which screen, which phone. "It froze on the bot screen" is a guess
// without these; the build id alone answers "was this already fixed?". Nothing
// here identifies a person — no stored ids, no position, no settings — and the
// panel says what is attached (privacy.html too). The UA string is reduced on
// Chrome, so the phone model comes from UA Client Hints where offered.
async function _feedbackContext(){
  const ctx = {
    build:  window.__BM_BUILD || 'unknown',
    where:  (typeof bmIsAppContext === 'function' && bmIsAppContext()) ? 'app' : 'web',
    shell:  (typeof proMode !== 'undefined' && proMode) ? 'plain' : 'visualization',   // the Plain Board (proMode)
    screen: innerWidth + 'x' + innerHeight + ' @' + (window.devicePixelRatio || 1) + 'x',
    browser: navigator.userAgent,
  };
  try{
    const d = navigator.userAgentData;
    if(d && typeof d.getHighEntropyValues === 'function'){
      const h = await Promise.race([
        d.getHighEntropyValues(['model', 'platformVersion']),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 800)),
      ]);
      const dev = [h.platform, h.platformVersion, h.model].filter(Boolean).join(' ');
      if(dev) ctx.device = dev;
    }
  }catch(e){}
  return ctx;
}

async function sendFeedback(){
  const text=document.getElementById('feedbackText').value.trim();
  if(!text) return;
  const ACTION_URL='https://formspree.io/f/mojrdakw';
  let extra = {};
  try{ extra = await _feedbackContext(); }catch(e){}
  fetch(ACTION_URL,{method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify(Object.assign({message:text,_subject:'Blundermind Feedback'}, extra))})
    .then(r=>{
      if(r.ok){
        document.getElementById('feedbackText').value='';
        document.getElementById('feedbackThanks').style.display='block';
        setTimeout(()=>{
          document.getElementById('feedbackThanks').style.display='none';
        }, 4000);
      } else { alert('Could not send right now — please try again later.'); }
    }).catch(()=>alert('Could not send right now — please try again later.'));
}

// ── Theme panel setup ─────────────────────────────────────────────────
function setupThemePanel(){
  const bsw=document.getElementById('boardSwatches');
  if(bsw&&!bsw.children.length){
    for(const[key,t] of Object.entries(BOARD_THEMES)){
      const wrap=document.createElement('div');wrap.className='swatch-wrap';
      const sw=document.createElement('div');
      sw.className='swatch'+(key===currentBoardTheme?' active':'');
      sw.dataset.theme=key;
      sw.style.background='linear-gradient(135deg,'+t.light+' 50%,'+t.dark+' 50%)';
      sw.onclick=()=>applyBoardTheme(key);
      const lbl=document.createElement('div');lbl.className='swatch-label';lbl.textContent=t.name;
      wrap.appendChild(sw);wrap.appendChild(lbl);bsw.appendChild(wrap);
    }
  }
  const bgsw=document.getElementById('bgSwatches');
  if(bgsw&&!bgsw.children.length){
    for(const[key,t] of Object.entries(BG_THEMES)){
      const wrap=document.createElement('div');wrap.className='swatch-wrap';
      const sw=document.createElement('div');
      sw.className='swatch'+(key===currentBgTheme?' active':'');
      sw.dataset.theme=key;sw.style.background=t.bg;
      if(key==='light')sw.style.border='2px solid #ccc';
      sw.onclick=()=>applyBgTheme(key);
      const lbl=document.createElement('div');lbl.className='swatch-label';lbl.textContent=t.name;
      wrap.appendChild(sw);wrap.appendChild(lbl);bgsw.appendChild(wrap);
    }
  }
  const pb=document.getElementById('pieceBtns');
  if(pb&&!pb.children.length){
    [['unicode','Unicode'],['staunton','Staunton'],['rhosgfx_solid','RhosGFX Solid'],
     ['rhosgfx_outline','RhosGFX Outline'],['rhosgfx_wood','RhosGFX Wood'],['rhosgfx_flat','RhosGFX Flat']
    ].forEach(([key,name])=>{
      const btn=document.createElement('button');
      btn.className='piece-btn'+(key===currentPieceSet?' active':'');
      btn.dataset.set=key;btn.textContent=name;
      btn.onclick=()=>setPieceSet(key);
      pb.appendChild(btn);
    });
  }
}
// Setup theme panel when opened
document.getElementById('themePanel').addEventListener('transitionend',()=>{
  if(document.getElementById('themePanel').classList.contains('open')) setupThemePanel();
});

// ── PGN Export ────────────────────────────────────────────────────────
// ── PGN build + save (auto-save to history · prompt to save-as a file) ───────
let _gameAutoSaved = false;   // guards one auto-save per finished game

function _pgnResultToken(){
  // A review has cleared the game-over state; it kept the result.
  if(!(typeof gameOverMsg !== 'undefined' && gameOverMsg) && typeof inReplay !== 'undefined' && inReplay &&
     typeof _reviewResult !== 'undefined' && _reviewResult) return _reviewResult.token;
  const m = (typeof gameOverMsg !== 'undefined' ? gameOverMsg : '') || '';
  if(/1-0|white wins/i.test(m)) return '1-0';
  if(/0-1|black wins/i.test(m)) return '0-1';
  if(/draw|½-½|1\/2|stalemate|insufficient|repetition|fifty/i.test(m)) return '1/2-1/2';
  // Multiplayer "Opponent resigned — You win!" — derive from whose turn it is
  // (the winner just moved, so turn is now the loser's color).
  if(/you win|opponent resigned/i.test(m)){
    return (typeof turn !== 'undefined' && turn === 'w') ? '0-1' : '1-0';
  }
  return '*';
}

// Where a move list starts counting, read off the position it starts from:
// the FEN's move number, and whether Black moves first. A game from a set
// position (a Lichess "From Position" game, say, at move 30 with Black to
// move) is numbered "30... h6 31. g3"; without one it is "1. e4".
function moveNumberStart(fen){
  if(!fen) return { num: 1, black: false };
  const f = String(fen).trim().split(/\s+/);
  return { num: Math.max(1, parseInt(f[5], 10) || 1), black: f[1] === 'b' };
}
// Where the game's whole move list starts, and so the start the PGN's [FEN]
// tag names and the review replays from (null = the standard start). A game
// begun from a bare position starts there. One begun with moves before it
// ("Play from here") starts where those moves do: move 1 of a normal game, or
// the set position or Chess960 deal the reviewed game began from. Replaying
// the earlier moves from the position after them broke the review.
function _pgnSetupFen(){
  if(typeof _gameStartFen==='undefined' || !_gameStartFen) return null;
  if(_gameStartSans && _gameStartSans.length) return _gameStartBase || null;
  return _gameStartFen;
}

function buildPgnText(){
  // PGN standard requires YYYY.MM.DD — dashes cause Lichess import to fail.
  const isoDate = new Date().toISOString().split('T')[0];
  const date    = isoDate.replace(/-/g, '.');
  const result  = _pgnResultToken();
  let pgn = '[Event "Blundermind Game"]\n[Site "Blundermindchess.com"]\n[Date "' + date +
            '"]\n[White "White"]\n[Black "Black"]\n[Result "' + result + '"]\n';
  // Chess960 says so, the way Lichess and other readers expect it: without the
  // tag a castle reads as a standard one and the game will not load.
  if(typeof chess960!=='undefined' && chess960) pgn += '[Variant "Chess960"]\n';
  // Games started from a bare position (no SAN prefix) need SetUp/FEN tags so
  // the PGN reloads correctly; games with a SAN prefix are complete from move 1.
  const setup = _pgnSetupFen();
  if(setup) pgn += '[SetUp "1"]\n[FEN "' + setup + '"]\n';
  pgn += '\n';
  if(gameMovesAlgebraic.length === 0){ pgn += result + '\n'; }
  else{
    const st = moveNumberStart(setup);
    let line = '';
    for(let i=0;i<gameMovesAlgebraic.length;i++){
      const ply = i + (st.black ? 1 : 0), num = st.num + Math.floor(ply/2);
      const token = (ply%2===0 ? num + '. ' : i===0 ? num + '... ' : '') + gameMovesAlgebraic[i];
      if(line && line.length + 1 + token.length > 79){ pgn += line + '\n'; line = ''; }
      line += (line ? ' ' : '') + token;
    }
    if(line) pgn += line + '\n';
    pgn += result + '\n';
  }
  return { pgn, date: isoDate, result };
}

function downloadPgn(pgn, filename){
  const blob = new Blob([pgn], {type:'application/x-chess-pgn'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Prompt the user for a filename, then download — "save as a specific file"
function savePgnAs(){
  const { pgn, date } = buildPgnText();
  const def = 'blundermind_' + date + '.pgn';
  let name = prompt('Save game as:', def);
  if(name === null) return;              // cancelled
  name = name.trim() || def;
  if(!/\.pgn$/i.test(name)) name += '.pgn';
  downloadPgn(pgn, name);
}
// Existing "Save game" button entry point
function savePgn(){ savePgnAs(); }

// Silent auto-save of every finished game to a rolling local history
function autoSaveGame(){
  if(!gameMovesAlgebraic.length) return;
  const { pgn, date, result } = buildPgnText();
  try{
    const hist = JSON.parse(localStorage.getItem('bm_gameHistory') || '[]');
    hist.push({ date, ts: Date.now(), result, moves: gameMovesAlgebraic.length, pgn });
    while(hist.length > 50) hist.shift();   // keep the last 50 games
    localStorage.setItem('bm_gameHistory', JSON.stringify(hist));
  }catch(e){}
}

// Called from updatePlayerBoxes() — fires once when a game ends
function maybeAutoSaveGame(){
  if(typeof gameOver === 'undefined') return;
  if(gameOver && !_gameAutoSaved && gameMovesAlgebraic.length > 0){
    _gameAutoSaved = true;
    autoSaveGame();
    showSaveGameToast();
  } else if(!gameOver){
    _gameAutoSaved = false;               // a new game is in progress
  }
}

// Non-blocking offer to also download the finished game as a file
function showSaveGameToast(){
  const old = document.getElementById('bm-save-toast'); if(old) old.remove();
  const d = document.createElement('div');
  d.id = 'bm-save-toast';
  d.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);' +
    'background:#14161a;border:0.5px solid rgba(200,146,42,0.5);border-radius:6px;' +
    'color:#e8e6e0;font-family:system-ui,sans-serif;font-size:12px;padding:10px 14px;' +
    'z-index:9999;display:flex;align-items:center;gap:12px;box-shadow:0 8px 30px rgba(0,0,0,0.6);';
  d.innerHTML = '<span>💾 Game auto-saved.</span>';
  const btn = document.createElement('button');
  btn.textContent = 'Download .pgn';
  btn.style.cssText = 'background:rgba(200,146,42,0.15);border:0.5px solid rgba(200,146,42,0.5);' +
    'border-radius:4px;color:#e8aa40;font-family:inherit;font-size:11px;padding:4px 10px;cursor:pointer;';
  btn.onclick = () => savePgnAs();
  d.appendChild(btn);
  const x = document.createElement('button');
  x.textContent = '✕';
  x.style.cssText = 'background:none;border:none;color:#717a8a;cursor:pointer;font-size:12px;line-height:1;';
  x.onclick = () => d.remove();
  d.appendChild(x);
  document.body.appendChild(d);
  setTimeout(() => { if(d.parentNode) d.remove(); }, 12000);
}

// ── PGN Import & Replay ───────────────────────────────────────────────
function loadPgnFile(event){
  const file=event.target.files[0];if(!file)return;
  // Loading a game ends whatever is being played — confirm first
  if(!confirmAbandonLiveGame('Load this game')){ event.target.value=''; return; }
  const reader=new FileReader();
  reader.onload=e=>parsePgnAndStartReplay(e.target.result);
  reader.readAsText(file);
  event.target.value='';
}
function parsePgnAndStartReplay(pgnText){
  // Safety net: never run a replay on top of a live game (the bot would keep
  // moving on the replay board). Normal entry paths confirm before this.
  if(typeof _isLiveGame==='function'&&_isLiveGame()) abandonLiveGameContexts();
  // A [FEN "..."] header means the game starts from a set-up position
  const fenTag=pgnText.match(/\[FEN\s+"([^"]+)"\]/);
  // A Chess960 game (Lichess writes "Chess960"; older files "Fischerandom").
  // Set before the position is read: it decides which rooks castle.
  const _v=pgnText.match(/\[Variant\s+"([^"]+)"\]/i);
  setChess960(!!(_v&&/960|fischer/i.test(_v[1])));
  // Strip header tags ([...]) and comments ({...}) line by line
  let moves=pgnText.split('\n')
    .filter(l=>!l.trim().startsWith('['))
    .join(' ');
  // Remove inline comments
  moves=moves.replace(/{[^}]*}/g,'');
  // Remove move numbers, result tokens
  moves=moves.replace(/\d+\.{1,3}/g,'');
  moves=moves.replace(/1-0|0-1|1\/2-1\/2|\*/g,'');
  const tokens=moves.trim().split(/\s+/).filter(t=>t&&t.length>0&&!t.match(/^\d+\.?$/));
  if(!tokens.length&&!fenTag){alert('No moves found in PGN.');return;}
  replayBaseFen=fenTag?fenTag[1]:null;
  gameMovesAlgebraic=[];gameOverMsg='';gameOver=false;
  selSq=-1;legalMoves=[];clearPreview();
  replayMoves=tokens;inReplay=true;
  _reviewResult=null;_reviewRematchBot=false;
  if(typeof distSetReviewCtx==='function') distSetReviewCtx(null,null);
  const rc=document.getElementById('replayControls');
  if(rc) rc.style.display='block';
  _syncReviewExtras();
  // Position-only PGNs open at the position itself; games open at move 0
  rebuildToReplayIdx(tokens.length?0:0);
  if(typeof distOpenForReview==='function') distOpenForReview();
  if(typeof resizeBoard==='function') resizeBoard();
  updatePlayerBoxes();
}
function replayStep(delta){
  if(!inReplay)return;
  rebuildToReplayIdx(Math.max(0,Math.min(replayMoves.length,replayIdx+delta)));
}
function replayGo(idx){
  if(!inReplay)return;
  rebuildToReplayIdx(idx<0?replayMoves.length:idx);
}
function rebuildToReplayIdx(targetIdx){
  // Show all moves in the notation panel; highlight the current position.
  gameMovesAlgebraic=replayMoves.slice();
  // Reconstruct from the replay's base position (custom FEN or standard start).
  // parseFen sets turn/castling/epSq globals as side effects — capture them.
  const baseFen=replayBaseFen||FENS[0];
  let _bd=parseFen(baseFen);
  let _turn=turn,_cst={...castling},_ep=epSq;
  let _hm=parseInt(baseFen.split(' ')[4])||0;
  let _fm=parseInt(baseFen.split(' ')[5])||1;
  let _lastFrom=-1,_lastTo=-1;
  // Position the LAST replayed move was played from, for the Maia odds panel:
  // the loop already passes through it, so capturing it here costs nothing and
  // saves reconstructing the game a second time.
  let _distSnap=null,_distUci=null;
  for(let i=0;i<targetIdx&&i<replayMoves.length;i++){
    const mv=algebraicToMove(replayMoves[i],_bd,_turn,_ep,_cst);
    if(!mv){break;}
    if(i===targetIdx-1){
      _distSnap={board:_bd,turn:_turn,castling:{..._cst},epSq:_ep,
                 fen:boardToFen(_bd,_turn,_cst,_ep,_hm,_fm)};
      _distUci=sqToUci(mv.from,mv.to,mv.promo?String(mv.promo).toLowerCase():null);
    }
    const prevBoard=_bd;
    _bd=applyMove(mv.from,mv.to,_bd,_ep,mv.promo||'Q');
    const movedPiece=prevBoard[mv.from];
    // Halfmove clock: reset on pawn moves and captures, else increment
    _hm=(movedPiece&&movedPiece.piece==='P')||moveCaptures(prevBoard,mv.from,mv.to,_ep)?0:_hm+1;
    _cst=updateCastling(mv.from,mv.to,movedPiece,_cst);
    _ep=computeEP(mv.from,mv.to,prevBoard);
    _turn=_turn==='w'?'b':'w';
    if(_turn==='w')_fm++;              // a black move completed the full move
    _lastFrom=mv.from;_lastTo=mv.to;
  }
  board=_bd;turn=_turn;castling=_cst;epSq=_ep;
  _replayHalfmove=_hm;
  lastMoveFrom=_lastFrom;lastMoveTo=_lastTo; // last-move highlight, as in live play
  replayIdx=targetIdx;
  atkMap=buildAtk(board);
  const pins=computePins(board);
  pinnedWSquares=pins.w;pinnedBSquares=pins.b;
  // Anything the pointer had started belongs to the position being left. The
  // board stays clickable in a review, and a piece picked up there (a click or
  // tap, then the hover that follows it) is previewed on a COPY of the board,
  // which render() draws instead of the real one. Left standing, every later
  // step redrew that copy: the move counter and Maia's odds moved on while the
  // pieces stood still (Dec 2026, Ben). A premove still queued from the game
  // would hide pieces the same way.
  promotionPending=null;premoveQueue=[];
  selSq=-1;legalMoves=[];dragFrom=-1;dragMoved=false;hoverSq=-1;
  if(typeof setAwaitingConfirm==='function') setAwaitingConfirm(false);
  clearPreview();
  if(typeof clearGhostPieces==='function') clearGhostPieces();
  updateReplayInfo();indApply();
  if(typeof distSetReplayPos==='function') distSetReplayPos(_distSnap,_distUci);
  if(typeof render==='function') render();
  if(typeof proSync==='function') proSync();
}
// ── Take moves back in a live game ───────────────────────────────────────────
// Rewinds the live game by k plies: the position is rebuilt from the game's
// base (the standard start, or a from-position game's FEN) through the moves
// that remain, the way review rebuilds it, so the board, side to move,
// castling, en passant, the fifty-move count, the repetition counts and the
// last-move highlight all come back exactly as they were. The moves a
// "Play from here" game started with are never taken back.
//
// The clocks are not rewound (as on Lichess): the side that was on move is
// charged up to now, and the side now on move runs from now. Nothing pauses.
// Returns the number of plies taken back (0 when nothing could be).
function gameRewindPlies(k){
  const prefix=(typeof _gameStartSans!=='undefined'&&_gameStartSans)?_gameStartSans.length:0;
  const keep=Math.max(prefix,gameMovesAlgebraic.length-Math.max(0,k|0));
  const n=gameMovesAlgebraic.length-keep;
  if(n<=0) return 0;
  // Replay first, on copies; the live game changes only if every move replays.
  const baseFen=_gameStartFen||FENS[0];
  const sv={turn,castling,epSq};
  let bd=parseFen(baseFen);            // parseFen writes turn/castling/epSq
  let t=turn,cst={...castling},ep=epSq;
  turn=sv.turn;castling=sv.castling;epSq=sv.epSq;
  let hm=parseInt(baseFen.split(' ')[4])||0;
  const counts={};
  counts[positionKey(bd,t,cst,ep)]=1;
  let lf=-1,lt=-1,distSnap=null,distUci=null;
  const moves=gameMovesAlgebraic.slice(prefix,keep);
  for(let i=0;i<moves.length;i++){
    const mv=algebraicToMove(moves[i],bd,t,ep,cst);
    if(!mv){ console.warn('Takeback: could not replay '+moves[i]+'; nothing taken back'); return 0; }
    if(i===moves.length-1){
      distSnap={board:bd,turn:t,castling:{...cst},epSq:ep,fen:boardToFen(bd,t,cst,ep,hm,Math.floor((prefix+i)/2)+1)};
      distUci=sqToUci(mv.from,mv.to,mv.promo?String(mv.promo).toLowerCase():null);
    }
    const prev=bd,piece=prev[mv.from];
    bd=applyMove(mv.from,mv.to,prev,ep,mv.promo||'Q');
    hm=(piece&&piece.piece==='P')||moveCaptures(prev,mv.from,mv.to,ep)?0:hm+1;
    cst=updateCastling(mv.from,mv.to,piece,cst);
    ep=computeEP(mv.from,mv.to,prev);
    t=t==='w'?'b':'w';
    const key=positionKey(bd,t,cst,ep);
    counts[key]=(counts[key]||0)+1;
    lf=mv.from;lt=mv.to;
  }
  // Charge the side on move for its time so far, before the turn changes.
  if(clockActive&&_clockAnchorMs){
    const rem=Math.max(0,_clockAnchorSec-Math.floor((Date.now()-_clockAnchorMs)/1000));
    if(turn==='w') clockTimeW=rem; else clockTimeB=rem;
  }
  board=bd;turn=t;castling=cst;epSq=ep;
  halfmoveClock=hm;positionCounts=counts;
  gameMovesAlgebraic.length=keep;
  lastMoveFrom=lf;lastMoveTo=lt;
  promotionPending=null;premoveQueue=[];
  selSq=-1;legalMoves=[];dragFrom=-1;dragMoved=false;hoverSq=-1;
  clearPreview();
  if(typeof setAwaitingConfirm==='function') setAwaitingConfirm(false);
  if(clockActive){ _clockAnchorMs=Date.now(); _clockAnchorSec=turn==='w'?clockTimeW:clockTimeB; }
  if(typeof clockUpdateDisplay==='function') clockUpdateDisplay();
  atkMap=buildAtk(board);
  const pins=computePins(board);
  pinnedWSquares=pins.w;pinnedBSquares=pins.b;
  // The Maia odds panel shows the move now last on the board.
  if(typeof distSetReplayPos==='function') distSetReplayPos(distSnap,distUci);
  if(typeof IND!=='undefined'&&typeof indApply==='function') indApply(); else render();
  return n;
}

function updateReplayInfo(){
  document.getElementById('replayInfo').textContent='Move '+replayIdx+' / '+replayMoves.length;
}
function exitReplay(){
  inReplay=false;replayMoves=[];replayIdx=0;replayBaseFen=null;
  _reviewResult=null;_reviewRematchBot=false;_syncReviewExtras();
  document.getElementById('replayControls').style.display='none';
  if(typeof distEndReview==='function') distEndReview();
  if(typeof resizeBoard==='function') resizeBoard();
  resetGame();
}

// Leave replay mode without touching the board (used by "play from here")
function _exitReplayKeepBoard(){
  inReplay=false;replayMoves=[];replayIdx=0;replayBaseFen=null;
  _reviewResult=null;_reviewRematchBot=false;_syncReviewExtras();
  const rc=document.getElementById('replayControls');
  if(rc) rc.style.display='none';
  if(typeof distEndReview==='function') distEndReview();
  if(typeof resizeBoard==='function') resizeBoard();
}

// ── Live-game abandonment guard ──────────────────────────────────────────────
// Any control that would end a game in progress must confirm first. Returns
// true when it is safe to proceed (no live game, or the user confirmed).
function confirmAbandonLiveGame(actionLabel){
  // A standing offer is checked first: it can coexist with a finished game, so
  // the _isLiveGame() early-return below would otherwise wave it straight past.
  if(typeof _isPendingChallenge==='function'&&_isPendingChallenge()&&!_isLiveGame()){
    const open=(typeof mpMode!=='undefined'&&mpMode==='lobby-waiting');
    return confirm((actionLabel||'Continue')+'? This will withdraw '+
      (open?'your open challenge':'your private invite')+
      ', and anyone about to accept it will find it gone.');
  }
  if(typeof _isLiveGame!=='function'||!_isLiveGame()) return true;
  const isMp=typeof mpRoomId!=='undefined'&&mpRoomId;
  if(!isMp){
    // A bot game with nothing actually played yet (beyond a continuation
    // prefix) loses nothing — don't nag while the user is still configuring.
    const played=(typeof gameMovesAlgebraic!=='undefined'?gameMovesAlgebraic.length:0)
      -(typeof _gameStartSans!=='undefined'&&_gameStartSans?_gameStartSans.length:0);
    if(played<=0) return true;
  }
  const what=isMp?'your online game':sameScreenGame?'the two-player game':'your bot game';
  return confirm((actionLabel||'Continue')+'? This will forfeit '+what+' in progress.');
}

// Tear down whatever live game is running (resign online / stop the bot) so a
// new game, replay, or loaded PGN starts from a clean slate. Call only after
// confirmAbandonLiveGame() returned true.
function abandonLiveGameContexts(){
  if(sameScreenGame){ sameScreenGame=null; clockStop(); }
  if(typeof mpRoomId!=='undefined'&&mpRoomId){
    // Resign only a game actually under way. A room still waiting for an
    // opponent has nobody to resign to — mpLeave() withdraws the offer, and
    // the server drops the challenge off the board when the socket closes.
    const _waiting=typeof _isPendingChallenge==='function'&&_isPendingChallenge();
    if(!_waiting&&typeof gameOver!=='undefined'&&!gameOver&&
       typeof mpWs!=='undefined'&&mpWs&&mpWs.readyState===WebSocket.OPEN){
      try{ mpWs.send(JSON.stringify({type:'resign'})); }catch(e){}
    }
    if(typeof mpLeave==='function') mpLeave();
  }
  if(typeof botActive!=='undefined'&&botActive&&typeof botStop==='function') botStop();
}

// ── Review the game that just ended ──────────────────────────────────────────
// Drops the bot/2-player context (like explore mode) but keeps the move list,
// entering replay at the final position so the user can step back anywhere and
// restart play from there.
//
// What a review keeps of the game it was opened from (Nov 2026): the result,
// shown under the review controls and used for a .pgn saved from the review,
// and whether it was a bot game, so Rematch can still play that bot.
let _reviewResult=null;        // { msg, token } or null
let _reviewRematchBot=false;
function _syncReviewExtras(){
  const res=document.getElementById('replayResult');
  if(res){
    const m=inReplay&&_reviewResult?_reviewResult.msg:'';
    res.textContent=m;res.style.display=m?'':'none';
  }
  const rb=document.getElementById('replayRematchBtn');
  if(rb) rb.style.display=(inReplay&&_reviewRematchBot)?'':'none';
}

// A bot game that ends opens its own review (Nov 2026, Ben), on whichever
// board it was played: the Maia odds come up under the review controls, and
// Rematch stays in reach (gameRematch). Not a 2-player game, where reviewing
// closes the room and with it the rematch offer and the chat; not a tab
// hosting the Lichess bot, whose next game is Lichess's to start; not a
// premove puzzle, which has its own next step. Once per game, on the next
// tick, so whatever ended the game (the bot's own move code, a flag) has
// finished first, and only if nothing has started since. Not later: the
// end-of-game buttons would flash up and vanish, and the review opens on the
// final position with the result under its controls anyway.
let _autoReviewDone=false;
function _autoReviewApplies(){
  return typeof botActive!=='undefined'&&botActive&&gameOver&&!inReplay&&
    gameMovesAlgebraic.length>0&&
    !(typeof mpRoomId!=='undefined'&&mpRoomId)&&
    !(typeof lichessHostTab==='function'&&lichessHostTab())&&
    !(typeof lichessGameLive==='function'&&lichessGameLive())&&
    !(typeof pzGameOnBoard==='function'&&pzGameOnBoard());
}
function maybeAutoReview(){
  if(typeof gameOver==='undefined') return;
  if(!gameOver){ _autoReviewDone=false; return; }
  if(_autoReviewDone||!_autoReviewApplies()) return;
  _autoReviewDone=true;
  const moves=gameMovesAlgebraic.length;
  setTimeout(()=>{
    if(_autoReviewApplies()&&gameMovesAlgebraic.length===moves) startReplayOfCurrentGame();
  },0);
}
function startReplayOfCurrentGame(){
  if(typeof gameMovesAlgebraic==='undefined'||!gameMovesAlgebraic.length) return;
  const liveBot=(typeof botActive!=='undefined'&&botActive&&!gameOver);
  const liveMp=(typeof mpRoomId!=='undefined'&&mpRoomId&&typeof mpMode!=='undefined'&&mpMode==='ingame'&&!gameOver);
  if(liveBot||liveMp||(sameScreenGame&&!gameOver)) return;   // only once the game is over
  sameScreenGame=null;
  const moves=gameMovesAlgebraic.slice();
  // From-position games replay from their FEN; "Play from here" games from
  // where the moves before that point began (_pgnSetupFen).
  const baseFen=_pgnSetupFen();
  // Read the bot context BEFORE botStop() clears it — the Maia odds panel wants
  // the opponent's own rating and which side the reviewer sat on.
  if(typeof distSetReviewCtx==='function'){
    distSetReviewCtx(null,null);       // clear first: _distRefRating reads it
    const _ctxRating=(typeof _distRefRating==='function')?_distRefRating():null;
    const _ctxHuman=(typeof botActive!=='undefined'&&botActive&&typeof botPlayerColor!=='undefined')
      ?(botPlayerColor==='white'?'w':'b'):null;
    distSetReviewCtx(_ctxRating,_ctxHuman);
  }
  // What the review shows of the game's end, and whether Rematch can play the
  // same bot again: both are cleared below, with the game-over state.
  _reviewResult=(gameOver&&gameOverMsg)?{msg:gameOverMsg,token:_pgnResultToken()}:null;
  _reviewRematchBot=(typeof botActive!=='undefined'&&!!botActive);
  if(typeof botActive!=='undefined'&&botActive&&typeof botStop==='function') botStop();
  if(typeof mpRoomId!=='undefined'&&mpRoomId){
    if(mpWs){try{mpWs.close();}catch(e){} mpWs=null;}
    if(typeof mpSessionClear==='function') mpSessionClear();
    if(typeof mpStopWaitForOpponent==='function') mpStopWaitForOpponent();
    mpRoomId=null;mpRole=null;mpConnected=false;mpSeatToken=null;
    mpOriginalRole=null;mpGameCount=0;
    const rc=document.getElementById('mpRoomCode');if(rc)rc.textContent='';
    if(typeof chatShow==='function')chatShow(false);
    const cm=document.getElementById('chatMessages');if(cm)cm.innerHTML='';
    const ga=document.getElementById('gameActions');if(ga)ga.style.display='none';
    if(typeof mpSetMode==='function')mpSetMode('idle');
  }
  if(typeof clockStop==='function') clockStop();
  if(typeof speechResult==='function') speechResult();
  gameOver=false;gameOverMsg='';
  selSq=-1;legalMoves=[];clearPreview();
  replayBaseFen=baseFen;
  replayMoves=moves;inReplay=true;
  const rc=document.getElementById('replayControls');
  if(rc) rc.style.display='block';
  _syncReviewExtras();
  rebuildToReplayIdx(moves.length);
  if(typeof distOpenForReview==='function') distOpenForReview();
  if(typeof resizeBoard==='function') resizeBoard();   // room for the replay controls
  updatePlayerBoxes();
  // The end-of-game buttons (Review among them) give way to the review.
  if(typeof updateActionBtn==='function') updateActionBtn();
}

// ── Apply a custom starting position to the live game ────────────────────────
// Shared by bot games and MP games started "from here". Sets the board, the
// SAN prefix (so notation shows the loaded game so far), and records the
// start FEN for PGN saves and post-game review. `base` is where the SAN prefix
// starts (null = the standard start); it means nothing without a prefix.
function applyStartPosition(fen, sans, base){
  try{
    board=parseFen(fen);                 // sets turn/castling/epSq globals
    halfmoveClock=parseInt(fen.split(' ')[4])||0;
    gameMovesAlgebraic=(sans||[]).slice();
    _gameStartFen=fen;
    _gameStartSans=gameMovesAlgebraic.slice();
    _gameStartBase=(_gameStartSans.length&&base)?base:null;
    lastMoveFrom=-1;lastMoveTo=-1;
    selSq=-1;legalMoves=[];clearPreview();
    atkMap=buildAtk(board);
    const _p=computePins(board);pinnedWSquares=_p.w;pinnedBSquares=_p.b;
    if(typeof render==='function') render();
    if(typeof updatePlayerBoxes==='function') updatePlayerBoxes();
    return true;
  }catch(e){
    console.warn('applyStartPosition failed:',e);
    return false;
  }
}

// ── Play from the current replay position ────────────────────────────────────
// `base`: where the moves before it start, the replay's own start (null = the
// standard start). The move number counts on from that start's, so a game
// loaded from move 30 carries on from move 30 plus however far it has got.
function _replayCurrentPos(){
  const st=moveNumberStart(replayBaseFen);
  const fullmove=st.num+Math.floor((replayIdx+(st.black?1:0))/2);
  return {
    fen: boardToFen(board,turn,castling,epSq,_replayHalfmove,fullmove),
    sans: replayMoves.slice(0,replayIdx),
    base: replayBaseFen||null,
    chess960: !!chess960
  };
}

// Start a bot game from the current replay position: stash the position and
// open the Bot Builder — botStart() consumes the pending position.
function playFromHereBot(){
  if(!inReplay) return;
  window._pendingStartPos=_replayCurrentPos();
  _exitReplayKeepBoard();
  if(typeof openBotModal==='function') openBotModal();
}

// Invite a friend to play from the current replay position. Opens the
// 2-player panel with the position staged (banner shown) rather than creating
// the room immediately — so the initiator can pick their colour (White /
// Black / Random) first, regardless of whose move it is or how the board is
// oriented. From-position games are private-invite only, never posted to the
// open-challenge board.
function playFromHereInvite(){
  if(!inReplay) return;
  window._pendingStartPos=_replayCurrentPos();
  _exitReplayKeepBoard();
  openPanel('mpPanel');
  _mpRefreshStartPosBanner();
  mpShowStatus('Pick your colour, then Start Private Game — it will begin from the selected position.');
}

// Banner above the 2-player action buttons while a start position is staged
function _mpRefreshStartPosBanner(){
  const b=document.getElementById('mpStartPosBanner');
  if(!b) return;
  const sp=window._pendingStartPos;
  if(sp&&sp.fen){
    const t=document.getElementById('mpStartPosText');
    const n=(sp.sans||[]).length;
    if(t) t.textContent='♟ Start Private Game will begin from the selected position'+
      (n?' (after move '+Math.ceil(n/2)+')':'');
    b.style.display='flex';
  } else {
    b.style.display='none';
  }
}
function mpClearStartPos(){
  window._pendingStartPos=null;
  _mpRefreshStartPosBanner();
}

// Expert-board notation click → jump the replay to that position. Enters
// review mode first if the (finished) game isn't in replay yet.
function proMoveClick(i){
  if(_isLiveGame()) return;
  if(!inReplay){
    startReplayOfCurrentGame();
    if(!inReplay) return; // still live or no moves
  }
  rebuildToReplayIdx(i+1);
}

// Shared "a game is actually being played right now" test
function _isLiveGame(){
  const over=(typeof gameOver!=='undefined')&&gameOver;
  return !over&&(
    !!sameScreenGame||
    (typeof botActive!=='undefined'&&botActive)||
    (typeof mpRoomId!=='undefined'&&mpRoomId&&
     typeof mpMode!=='undefined'&&mpMode==='ingame'));
}

// An offer that is still standing: a challenge on the open board, or a private
// room whose link has been shared. No game is running, but one can begin at any
// moment without warning — the opponent's click, not ours, is what starts it.
// That makes it a commitment, and it has to be given up deliberately rather
// than silently overrun by a bot game that the accept would then abort.
function _isPendingChallenge(){
  return typeof mpRoomId!=='undefined'&&!!mpRoomId&&
         typeof mpMode!=='undefined'&&
         (mpMode==='lobby-waiting'||mpMode==='private-waiting');
}

// algebraicToMove (the SAN parser) lives in 20-chess-core.js: it is pure, and
// the repertoire engine in 50-bot-engine.js needs it under the unit tests too.
function updateCastlingRights(from,to){
  if(from===rcSq(7,4)||to===rcSq(7,4)){castling.wK=false;castling.wQ=false;}
  if(from===rcSq(0,4)||to===rcSq(0,4)){castling.bK=false;castling.bQ=false;}
  if(from===rcSq(7,7)||to===rcSq(7,7))castling.wK=false;
  if(from===rcSq(7,0)||to===rcSq(7,0))castling.wQ=false;
  if(from===rcSq(0,7)||to===rcSq(0,7))castling.bK=false;
  if(from===rcSq(0,0)||to===rcSq(0,0))castling.bQ=false;
}

// ── Persistence ───────────────────────────────────────────────────────
function _indSnapshot(){
  const st={};Object.keys(IND).forEach(k=>{st[k]={on:IND[k].on,pre:IND[k].pre};});
  return st;
}
function savePrefs(){
  localStorage.setItem('bm_boardTheme',currentBoardTheme);
  localStorage.setItem('bm_bgTheme',currentBgTheme);
  localStorage.setItem('bm_pieceSet',currentPieceSet);
  // On the Expert board the live overlays are its cleared slate; the
  // Visualization board's own choices are the ones parked in _proSaved.
  const st=(typeof proMode!=='undefined'&&proMode&&_proSaved&&_proSaved.ind)?_proSaved.ind:_indSnapshot();
  localStorage.setItem('bm_ind',JSON.stringify(st));
}
function loadPrefs(){
  const bt=localStorage.getItem('bm_boardTheme');if(bt&&BOARD_THEMES[bt])applyBoardTheme(bt);
  const bg=localStorage.getItem('bm_bgTheme');applyBgTheme(bg&&BG_THEMES[bg]?bg:'lightblue');
  const ps=localStorage.getItem('bm_pieceSet');if(ps)setPieceSet(ps);
  // Format (Carbon/Journal). Migrate the old panel-only key on first run so a
  // user who chose Journal for the bot panel keeps that choice app-wide.
  try{
    const fmt = localStorage.getItem('bm_format') || localStorage.getItem('bm_panelStyle') || 'journal';
    applyFormat(fmt === 'fj' ? 'journal' : fmt);
  }catch(e){ applyFormat('journal'); }
  try{
    const ind=JSON.parse(localStorage.getItem('bm_ind')||'{}');
    Object.keys(ind).forEach(k=>{if(IND[k]){IND[k].on=ind[k].on||false;IND[k].pre=ind[k].pre||false;}});
    ibRefreshAll();
  }catch(e){}
}
window.addEventListener('beforeunload',savePrefs);
document.addEventListener('keydown',e=>{
  if(inReplay){
    if(e.key==='ArrowLeft')replayStep(-1);
    if(e.key==='ArrowRight')replayStep(1);
    if(e.key==='Escape')exitReplay();
  }else{
    if(e.key==='Escape'){clearPreview();selSq=-1;render();}
  }
  if(e.key==='Escape')closeAllPanels();
});



// indActive defined in UI layer

// toggleSetting handled by UI


const FENS=[
  "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
  "r1bq1rk1/pp2ppbp/2np1np1/2p5/4P3/2NP1NP1/PPP2PBP/R1BQ1RK1 w - - 0 9",
  "r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4"
];
const UNI={wK:'♔',wQ:'♕',wR:'♖',wB:'♗',wN:'♘',wP:'♙',bK:'♚',bQ:'♛',bR:'♜',bB:'♝',bN:'♞',bP:'♟'};
const SQ=60;
const cv=document.getElementById('cv');
const ctx=cv.getContext('2d');

let board={},turn='w',castling={wK:true,wQ:true,bK:true,bQ:true},epSq=-1;
// mpRoomId declared in UI layer
let showingCheckThreats=false, checkThreatSquaresW=new Set(), checkThreatSquaresB=new Set();
let checkThreatPiecesW=new Set(), checkThreatPiecesB=new Set();
let pinnedWSquares=new Set(), pinnedBSquares=new Set();
let previewPinsW=new Set(), previewPinsB=new Set();
let currentlyPreviewing=false; // set by render() before draw calls
let showingWeakSquares=false, weakSquaresW=new Set(), weakSquaresB=new Set();
let showingOverloaded=false;
// overloadedData: { overloaded: Map<sq, Set<sq>>, dependent: Map<sq, sq> }
// overloaded[sq] = set of piece squares it alone defends
// dependent[sq]  = the sole-defender square it relies on
let overloadedData=null;
let selSq=-1,legalMoves=[];
let dragFrom=-1,dragStartPos=null,dragMoved=false,dragOver=-1,mousePos={x:0,y:0};
const DRAG_THRESHOLD=6;
let atkMap={};
let promotionPending=null,gameOver=false;
let previewBoard=null,previewAtk=null,previewEpSq=-1,previewCastling=null,premoveFrom=-1,premoveTo=-1;
// True when premoveFrom/premoveTo describe a move the board has NOT applied to
// previewBoard, because it is not legal yet — a pawn recapture onto a square
// that is still empty, a slide through a piece the opponent is about to move.
// The squares stay truthful (confirm mode parks on them; the highlights point
// at them); this flag is what stops the exploration overlays from reasoning
// about a position that does not exist. See startPreview().
let previewCollapsed=false;
let hoverSq=-1;
// ── Premove state ────────────────────────────────────────────
// A QUEUE, not a single move: one entry is consumed per opponent reply, so a
// player can pre-commit a whole sequence. That is Chess.com's model; Lichess
// allows only one. Capped because a long chain is near-certain to break at some
// link, and every queued move is another arrow the board has to carry.
let premoveQueue=[];    // [{from,to,promo}] — index 0 fires next
const PREMOVE_MAX=10;

// ---- FEN ----
